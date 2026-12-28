import { existsSync, mkdirSync } from "node:fs";
import * as bk from "./backend.ts";
import { loadOrInitManifest, saveManifest, withBottleLock } from "./manifest.ts";
import { regApplyPendingSync, regGetPendingSync, regSyncFromWine, regSyncToWine } from "./reg_bridge.ts";
import { BottleState, computeState } from "./state.ts";
import { execWineApp, isWineRunning, prepareWinePrefix, stopWine, WineRunnerError } from "./wine_runner.ts";

export class OrchestratorError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OrchestratorError";
  }
}

function findBottle(name: string): bk.BottleInfo {
  const b = bk.listBottles().find((x) => x.name === name);
  if (!b) throw new OrchestratorError(`找不到 Bottle: ${name}`);
  return b;
}

function enrichBottle(b: bk.BottleInfo): Record<string, unknown> {
  const m = loadOrInitManifest(b.name, { image: b.image, backing: b.backing });
  const wineActive = isWineRunning(m.wineprefix);
  const st = computeState({ vmState: b.state, mountKind: b.mount_kind, wineActive });
  const pendReg = regGetPendingSync(b.image);
  return {
    name: b.name,
    vm_name: b.vm_name,
    image: b.image,
    backing_name: b.backing_name,
    runner: m.runner,
    orchestrator_state: st,
    vm_state: b.state,
    mountpoint: b.mountpoint,
    mount_kind: b.mount_kind,
    wine_active: wineActive,
    wineprefix: m.wineprefix,
    gpu: m.gpu,
    ip: b.ip,
    actual_size: b.actual_size,
    protected: b.protected,
    queue_pending: b.queue_pending,
    queue_conflicts: b.queue_conflicts,
    reg_pending: pendReg.has_pending,
    reg_pending_stats: pendReg.stats,
    last_runner_switch_at: m.last_runner_switch_at,
    last_reg_sync_at: m.last_reg_sync_at,
  };
}

export function listBottlesStatus(): Array<Record<string, unknown>> {
  return bk.listBottles().map(enrichBottle);
}

export function getBottleStatus(name: string): Record<string, unknown> {
  return enrichBottle(findBottle(name));
}

export function applyPendingRegistryOnBoot(
  name: string,
  vmName: string,
  image: string,
  log?: bk.LogFn,
): Record<string, unknown> | null {
  const pend = regGetPendingSync(image);
  if (!pend.has_pending) return null;
  log?.(`偵測到 Wine 模式的登錄檔變更（${pend.stats.keys_modified ?? 0} 鍵），自動同步回 RealNT (${vmName}) ...`);
  const res = regApplyPendingSync(image, vmName);
  const m = loadOrInitManifest(name, { image });
  m.last_reg_sync_at = Math.floor(Date.now() / 1000);
  saveManifest(m);
  log?.(`已套用 ${String(res.keys_imported ?? 0)} 個登錄檔機碼到 ${vmName}`);
  return res;
}

export async function switchRunner(
  name: string,
  targetRunner: string,
  opts: {
    sync_registry?: boolean;
    backend?: string;
    keep_place?: boolean;
    log?: bk.LogFn;
  } = {},
): Promise<Record<string, unknown>> {
  const target = targetRunner.trim().toLowerCase();
  if (target !== "realnt" && target !== "wine") {
    throw new OrchestratorError(`不支援的執行引擎 '${targetRunner}'（請選 realnt 或 wine）`);
  }
  const syncReg = opts.sync_registry ?? true;
  const backend = opts.backend ?? "auto";
  const keepPlace = opts.keep_place ?? false;

  return withBottleLock(name, async () => {
    const b = findBottle(name);
    const m = loadOrInitManifest(b.name, { image: b.image, backing: b.backing });
    const wineActive = isWineRunning(m.wineprefix);
    const st = computeState({ vmState: b.state, mountKind: b.mount_kind, wineActive });
    let regResult: Record<string, unknown> = {};

    if (target === "wine") {
      if (st === BottleState.REALNT_RUNNING || st === BottleState.HIBERNATED) {
        throw new OrchestratorError(
          `'${b.vm_name}' 目前為 ${b.state}；切換到 Wine (ntfs3) 模式前請先正常關機（休眠狀態不可離線掛載）`,
        );
      }
      let mnt = b.mountpoint;
      if (b.mount_kind !== "ntfs3" && b.mount_kind !== "disk") {
        opts.log?.(`正在為 Wine 模式離線掛載 ${b.name} (${backend}) ...`);
        const mres = bk.mountOffline(b.name, { backend, log: opts.log });
        mnt = String(mres.mountpoint ?? "");
      }
      const wp = prepareWinePrefix(m.wineprefix, mnt, {
        wineBinary: m.wine_binary,
        wineArch: m.wine_arch,
        windowsUser: m.windows_user,
        log: opts.log,
      });
      if (syncReg) {
        opts.log?.("同步 RealNT 應用程式登錄檔 (NTUSER.DAT / SOFTWARE) -> Wine prefix ...");
        regResult = regSyncToWine(mnt, wp, m.windows_user);
        m.last_reg_sync_at = Math.floor(Date.now() / 1000);
        opts.log?.(
          `登錄檔同步完成：HKCU ${String(regResult.hkcu_keys_synced ?? 0)} 鍵，HKLM ${String(regResult.hklm_keys_synced ?? 0)} 鍵`,
        );
      }
      m.runner = "wine";
      m.last_runner_switch_at = Math.floor(Date.now() / 1000);
      saveManifest(m);
      return { ok: true, name: b.name, runner: "wine", mountpoint: mnt, wineprefix: wp, registry_sync: regResult };
    }

    if (wineActive) {
      const ok = await stopWine(m.wineprefix, { wineBinary: m.wine_binary, log: opts.log });
      if (!ok) {
        throw new OrchestratorError(`無法完全結束 ${m.wineprefix} 的 Wine 行程，請先關閉視窗後重試`);
      }
    }
    if (syncReg && existsSync(m.wineprefix)) {
      opts.log?.("比對 Wine 期間的登錄檔變更並排入 RealNT 開機自動重播 ...");
      regResult = regSyncFromWine(b.image, m.wineprefix);
      if (regResult.changed) {
        m.last_reg_sync_at = Math.floor(Date.now() / 1000);
        opts.log?.(`已暫存 Wine 登錄檔變更 (${JSON.stringify(regResult.stats)})，下次 RealNT 開機自動套用`);
      }
    }
    if (b.mount_kind === "ntfs3" || b.mount_kind === "disk") {
      bk.unmountOffline(b.name, { keep_place: keepPlace, log: opts.log });
    }
    m.runner = "realnt";
    m.last_runner_switch_at = Math.floor(Date.now() / 1000);
    saveManifest(m);
    return { ok: true, name: b.name, runner: "realnt", registry_sync: regResult };
  });
}

export async function stopWineRunner(name: string, log?: bk.LogFn): Promise<Record<string, unknown>> {
  return withBottleLock(name, async () => {
    const b = findBottle(name);
    const m = loadOrInitManifest(b.name, { image: b.image, backing: b.backing });
    const stopped = await stopWine(m.wineprefix, { wineBinary: m.wine_binary, log });
    return { ok: stopped, name, wineprefix: m.wineprefix };
  });
}

export async function execApp(
  name: string,
  appExe: string,
  opts: {
    app_args?: string;
    runner?: string;
    gpu?: string;
    use_shm?: boolean;
    use_vsock_video?: boolean;
    cursor_park?: string;
    rdp_transport?: string;
    wait?: boolean;
    log?: bk.LogFn;
  } = {},
): Promise<Record<string, unknown>> {
  const b0 = findBottle(name);
  const m = loadOrInitManifest(b0.name, { image: b0.image, backing: b0.backing });
  const activeRunner = (opts.runner || m.runner || "realnt").toLowerCase();
  const activeGpu = opts.gpu || m.gpu || "nvidia";

  if (activeRunner === "wine") {
    const wp = await withBottleLock(name, () => {
      const b = findBottle(name);
      if (b.state === "running" || b.state === "hibernated") {
        throw new OrchestratorError(`'${b.vm_name}' 正在 ${b.state}，無法同時以 Wine 執行（請先關機或切換回 RealNT）`);
      }
      let mnt = b.mountpoint;
      if (b.mount_kind !== "ntfs3" && b.mount_kind !== "disk") {
        const mres = bk.mountOffline(b.name, { backend: "auto", log: opts.log });
        mnt = String(mres.mountpoint ?? "");
      }
      return prepareWinePrefix(m.wineprefix, mnt, {
        wineBinary: m.wine_binary,
        wineArch: m.wine_arch,
        windowsUser: m.windows_user,
        log: opts.log,
      });
    });
    mkdirSync(bk.RUN_DIR, { recursive: true });
    try {
      return execWineApp(wp, appExe, opts.app_args ?? "", {
        wineBinary: m.wine_binary,
        wineArch: m.wine_arch,
        gpu: activeGpu,
        wait: opts.wait ?? false,
        logPath: `${bk.RUN_DIR}/wine-${name}.log`,
        log: opts.log,
      });
    } catch (err) {
      if (err instanceof WineRunnerError) throw new OrchestratorError(err.message);
      throw err;
    }
  }

  const pid = await bk.launchRailApp(name, appExe, {
    app_args: opts.app_args ?? "",
    gpu: activeGpu,
    use_shm: opts.use_shm ?? true,
    use_vsock_video: opts.use_vsock_video ?? true,
    cursor_park: opts.cursor_park ?? "monitor",
    rdp_transport: opts.rdp_transport ?? "auto",
    log: opts.log,
  });
  return { ok: true, runner: "realnt", pid, exe: appExe, args: opts.app_args ?? "" };
}
