import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { probeVsockRdp } from "../src/ffi.ts";
import {
  LockBusyError,
  deleteManifest,
  loadOrInitManifest,
  saveManifest,
  withBottleLock,
} from "../src/manifest.ts";
import { BottleState, canTransition, computeState } from "../src/state.ts";

const ROOT = resolve(import.meta.dir, "..");
const NT_BOTTLE_CLI = join(ROOT, "nt-bottle");

describe("nt-seamless orchestrator", () => {
  test("manifest persistence and flock exclusion", async () => {
    const td = mkdtempSync(join(tmpdir(), "nt-orch-cfg-"));
    const prevCfg = process.env.NT_SEAMLESS_CONFIG_DIR;
    const prevData = process.env.NT_SEAMLESS_DATA_DIR;
    const prevLock = process.env.NT_SEAMLESS_LOCK_DIR;
    process.env.NT_SEAMLESS_CONFIG_DIR = td;
    process.env.NT_SEAMLESS_DATA_DIR = td;
    process.env.NT_SEAMLESS_LOCK_DIR = td;
    try {
      const m = loadOrInitManifest("testbox", { image: "/tmp/testbox.qcow2", persistNew: true });
      expect(m.runner).toBe("realnt");
      m.runner = "wine";
      m.gpu = "intel";
      saveManifest(m);

      const m2 = loadOrInitManifest("testbox");
      expect(m2.runner).toBe("wine");
      expect(m2.gpu).toBe("intel");
      expect(m2.image).toBe("/tmp/testbox.qcow2");

      await withBottleLock("testbox", async () => {
        let busy = false;
        try {
          await withBottleLock("testbox", () => {}, { nonblocking: true });
        } catch (err) {
          busy = err instanceof LockBusyError;
        }
        expect(busy).toBe(true);
      });

      await withBottleLock("testbox", () => {}, { nonblocking: true });

      deleteManifest("testbox");
      expect(existsSync(join(td, "bottles", "testbox.json"))).toBe(false);
    } finally {
      if (prevCfg === undefined) delete process.env.NT_SEAMLESS_CONFIG_DIR;
      else process.env.NT_SEAMLESS_CONFIG_DIR = prevCfg;
      if (prevData === undefined) delete process.env.NT_SEAMLESS_DATA_DIR;
      else process.env.NT_SEAMLESS_DATA_DIR = prevData;
      if (prevLock === undefined) delete process.env.NT_SEAMLESS_LOCK_DIR;
      else process.env.NT_SEAMLESS_LOCK_DIR = prevLock;
      rmSync(td, { recursive: true, force: true });
    }
  });

  test("state machine", () => {
    expect(computeState({ vmState: "running", mountKind: "live", wineActive: false })).toBe(BottleState.REALNT_RUNNING);
    expect(computeState({ vmState: "hibernated", mountKind: "live", wineActive: false })).toBe(BottleState.HIBERNATED);
    expect(computeState({ vmState: "shut off", mountKind: "ntfs3", wineActive: false })).toBe(BottleState.OFFLINE_MOUNTED);
    expect(computeState({ vmState: "shut off", mountKind: "ntfs3", wineActive: true })).toBe(BottleState.WINE_RUNNING);
    expect(computeState({ vmState: "shut off", mountKind: "", wineActive: false })).toBe(BottleState.OFF);
    expect(computeState({ vmState: "no-vm", mountKind: "", wineActive: false })).toBe(BottleState.NO_VM);

    expect(canTransition(BottleState.OFF, BottleState.OFFLINE_MOUNTED)).toBe(true);
    expect(canTransition(BottleState.OFFLINE_MOUNTED, BottleState.WINE_RUNNING)).toBe(true);
    expect(canTransition(BottleState.WINE_RUNNING, BottleState.OFFLINE_MOUNTED)).toBe(true);
    expect(canTransition(BottleState.OFF, BottleState.REALNT_RUNNING)).toBe(true);
    expect(canTransition(BottleState.REALNT_RUNNING, BottleState.HIBERNATED)).toBe(true);
    expect(canTransition(BottleState.REALNT_RUNNING, BottleState.WINE_RUNNING)).toBe(false);
    expect(canTransition(BottleState.HIBERNATED, BottleState.OFFLINE_MOUNTED)).toBe(false);
  });

  test("probeVsockRdp handles invalid/unreachable cid cleanly", () => {
    expect(probeVsockRdp(0, 3389, 50)).toBe(false);
    expect(probeVsockRdp(9999, 3389, 50)).toBe(false);
  });

  test("cli list and rpc ping/refresh", () => {
    const r = Bun.spawnSync([NT_BOTTLE_CLI, "list", "--json"]);
    expect(r.exitCode).toBe(0);
    const d = JSON.parse(r.stdout.toString());
    expect(d.ok).toBe(true);
    expect(Array.isArray(d.bottles)).toBe(true);

    const rpcIn = JSON.stringify({ id: 42, method: "ping", params: {} }) + "\n";
    const rr = Bun.spawnSync([NT_BOTTLE_CLI, "--rpc"], { stdin: Buffer.from(rpcIn) });
    expect(rr.exitCode).toBe(0);
    const resp = JSON.parse(rr.stdout.toString().trim());
    expect(resp.id).toBe(42);
    expect(resp.result.ok).toBe(true);
    expect(resp.result.runtime).toBe("bun");
  });
});
