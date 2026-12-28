#!/usr/bin/env bun
import * as bk from "./backend.ts";
import { applyPendingRegistryOnBoot, execApp, getBottleStatus, listBottlesStatus, OrchestratorError, stopWineRunner, switchRunner } from "./engine.ts";
import { LockBusyError } from "./manifest.ts";
import { runRpcServer } from "./rpc.ts";

function out(obj: unknown, asJson: boolean, textFn: () => void): void {
  if (asJson) console.log(JSON.stringify(obj, null, 2));
  else textFn();
}

function usage(): string {
  return [
    "usage: nt-bottle [--rpc] <command> [args] [--json]",
    "",
    "commands:",
    "  --rpc                                     Run persistent NDJSON RPC server over stdin/stdout",
    "  list                                      List all Bottles with runner and state",
    "  status NAME                               Show detailed status of one Bottle",
    "  runner NAME [realnt|wine] [--no-sync]     Inspect or switch a Bottle's runner",
    "  exec NAME EXE [ARGS...] [--runner R]      Run a Windows exe via RAIL or Wine",
    "  start NAME [--gpu G] [--access M]         Start or wake a Bottle's RealNT VM",
    "  hibernate NAME                            Hibernate a running RealNT Bottle",
    "  stop NAME [--force]                       Shutdown or force-off a Bottle",
    "  wine-stop NAME                            Stop active Wine processes for a Bottle",
    "  reg-apply-pending NAME                    Replay staged Wine->RealNT registry changes",
  ].join("\n");
}

export async function main(argv: string[] = process.argv.slice(2)): Promise<number> {
  if (argv.includes("--rpc")) {
    return runRpcServer();
  }

  let asJson = false;
  const args: string[] = [];
  for (const a of argv) {
    if (a === "--json") asJson = true;
    else if (a === "-h" || a === "--help") {
      console.log(usage());
      return 0;
    } else args.push(a);
  }
  if (args.length === 0) {
    console.error(usage());
    return 2;
  }

  const cmd = args[0];
  const rest = args.slice(1);
  const logFn: bk.LogFn | undefined = asJson
    ? undefined
    : (msg) => console.error(`[nt-bottle] ${msg}`);

  try {
    if (cmd === "list") {
      const items = listBottlesStatus();
      out({ ok: true, bottles: items }, asJson, () => {
        if (items.length === 0) {
          console.log("(no bottles)");
          return;
        }
        console.log(`${"NAME".padEnd(14)} ${"RUNNER".padEnd(8)} ${"STATE".padEnd(16)} ${"MOUNT".padEnd(8)} ${"REG_SYNC".padEnd(9)} IMAGE`);
        for (const r of items) {
          const rs = r.reg_pending ? "pending" : "-";
          console.log(
            `${String(r.name).padEnd(14)} ${String(r.runner).padEnd(8)} ${String(r.orchestrator_state).padEnd(16)} ` +
              `${String(r.mount_kind || "-").padEnd(8)} ${rs.padEnd(9)} ${String(r.image)}`,
          );
        }
      });
      return 0;
    }

    if (cmd === "status") {
      const name = rest[0];
      if (!name) throw new OrchestratorError("status requires NAME");
      const st = getBottleStatus(name);
      out({ ok: true, ...st }, asJson, () => console.log(JSON.stringify(st, null, 2)));
      return 0;
    }

    if (cmd === "runner") {
      let noSync = false;
      let backend = "auto";
      const pos: string[] = [];
      for (let i = 0; i < rest.length; i++) {
        if (rest[i] === "--no-sync") noSync = true;
        else if (rest[i] === "--backend") backend = rest[++i];
        else pos.push(rest[i]);
      }
      const name = pos[0];
      const target = pos[1];
      if (!name) throw new OrchestratorError("runner requires NAME [realnt|wine]");
      if (!target) {
        const st = getBottleStatus(name);
        out(
          { ok: true, name: st.name, runner: st.runner, state: st.orchestrator_state },
          asJson,
          () => console.log(`${st.name}: runner=${st.runner} state=${st.orchestrator_state}`),
        );
        return 0;
      }
      const res = await switchRunner(name, target, { sync_registry: !noSync, backend, log: logFn });
      out(res, asJson, () => console.log(`${String(res.name)} -> runner=${String(res.runner)}`));
      return 0;
    }

    if (cmd === "exec") {
      let runner: string | undefined;
      let gpu: string | undefined;
      let wait = false;
      const pos: string[] = [];
      for (let i = 0; i < rest.length; i++) {
        if (rest[i] === "--runner") runner = rest[++i];
        else if (rest[i] === "--gpu") gpu = rest[++i];
        else if (rest[i] === "--wait") wait = true;
        else pos.push(rest[i]);
      }
      const name = pos[0];
      const exe = pos[1];
      if (!name || !exe) throw new OrchestratorError("exec requires NAME EXE [ARGS...]");
      const res = await execApp(name, exe, {
        app_args: pos.slice(2).join(" "),
        runner,
        gpu,
        wait,
        log: logFn,
      });
      out(res, asJson, () => console.log(`launched via ${String(res.runner)} (pid=${String(res.pid ?? "-")})`));
      return 0;
    }

    if (cmd === "start") {
      let gpu = "nvidia";
      let access = "user";
      let noLiveMount = false;
      const pos: string[] = [];
      for (let i = 0; i < rest.length; i++) {
        if (rest[i] === "--gpu") gpu = rest[++i];
        else if (rest[i] === "--access") access = rest[++i];
        else if (rest[i] === "--no-live-mount") noLiveMount = true;
        else pos.push(rest[i]);
      }
      const name = pos[0];
      if (!name) throw new OrchestratorError("start requires NAME");
      await bk.startBottle(name, {
        gpu,
        access_mode: access,
        auto_mount_live: !noLiveMount,
        switchRunnerFn: (nm, target, opts) =>
          switchRunner(nm, target, {
            sync_registry: Boolean(opts.sync_registry ?? true),
            keep_place: Boolean(opts.keep_place ?? false),
            log: opts.log as bk.LogFn | undefined,
          }),
        log: logFn,
      });
      out({ ok: true, name, action: "start" }, asJson, () => console.log(`started ${name}`));
      return 0;
    }

    if (cmd === "hibernate") {
      const name = rest[0];
      if (!name) throw new OrchestratorError("hibernate requires NAME");
      await bk.hibernateBottle(name, logFn);
      out({ ok: true, name, action: "hibernate" }, asJson, () => console.log(`hibernated ${name}`));
      return 0;
    }

    if (cmd === "stop") {
      let force = false;
      const pos: string[] = [];
      for (const a of rest) {
        if (a === "--force") force = true;
        else pos.push(a);
      }
      const name = pos[0];
      if (!name) throw new OrchestratorError("stop requires NAME");
      await bk.shutdownBottle(name, { force, log: logFn });
      out({ ok: true, name, action: "stop" }, asJson, () => console.log(`stopped ${name}`));
      return 0;
    }

    if (cmd === "wine-stop") {
      const name = rest[0];
      if (!name) throw new OrchestratorError("wine-stop requires NAME");
      const res = await stopWineRunner(name, logFn);
      out(res, asJson, () => console.log(`wine stopped=${String(res.ok)} (${String(res.name)})`));
      return 0;
    }

    if (cmd === "reg-apply-pending") {
      const name = rest[0];
      if (!name) throw new OrchestratorError("reg-apply-pending requires NAME");
      const b = bk.listBottles().find((x) => x.name === name);
      if (!b) throw new OrchestratorError(`找不到 Bottle: ${name}`);
      const res = applyPendingRegistryOnBoot(b.name, b.vm_name, b.image, logFn) ?? { ok: true, applied: false };
      out(res, asJson, () => console.log(JSON.stringify(res, null, 2)));
      return 0;
    }

    throw new OrchestratorError(`Unknown command: ${cmd}`);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (err instanceof OrchestratorError || err instanceof LockBusyError || err instanceof bk.BackendError) {
      if (asJson) console.log(JSON.stringify({ ok: false, error: msg }));
      else console.error(`nt-bottle: ${msg}`);
      return 1;
    }
    if (asJson) console.log(JSON.stringify({ ok: false, error: msg }));
    else console.error(`nt-bottle: ${msg}`);
    return 1;
  }
}

if (import.meta.main) {
  process.exit(await main());
}
