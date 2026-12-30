import { createInterface } from "node:readline";
import * as bk from "./backend.ts";
import { applyPendingRegistryOnBoot, execApp, getBottleStatus, listBottlesStatus, stopWineRunner, switchRunner } from "./engine.ts";

interface RpcRequest {
  id: number;
  method: string;
  params?: Record<string, unknown>;
}

function sendJson(obj: Record<string, unknown>): void {
  process.stdout.write(JSON.stringify(obj) + "\n");
}

async function dispatch(
  method: string,
  params: Record<string, unknown>,
  log: bk.LogFn,
): Promise<unknown> {
  const s = (k: string, def = ""): string => (params[k] != null ? String(params[k]) : def);
  const b = (k: string, def = false): boolean => (params[k] != null ? Boolean(params[k]) : def);
  const n = (k: string, def = 0): number => (params[k] != null ? Number(params[k]) : def);

  switch (method) {
    case "ping":
      return { ok: true, runtime: "bun", version: Bun.version };

    case "refresh_all": {
      const bottles = bk.listBottles({ includeMemstats: true });
      const host = bk.getHostDaemonsStatus();
      const audio_by_bottle: Record<string, unknown> = {};
      const queue_by_bottle: Record<string, unknown> = {};
      const cpu_tune_by_bottle: Record<string, unknown> = {};
      const showAll = b("show_all_queue", false);
      const selected = s("selected_name", "");

      for (const bi of bottles) {
        audio_by_bottle[bi.name] = bk.getAudioStatus(bi);
        if (bi.name === selected || !selected) {
          const qArgs = showAll ? ["status", "--all"] : ["status"];
          queue_by_bottle[bi.name] = bk.queueCmd(bi.image, qArgs);
          cpu_tune_by_bottle[bi.name] = bk.getBottleCpuTune(bi);
        }
      }
      return {
        ok: true,
        base_img: bk.BASE_IMG,
        bottles,
        host,
        audio_by_bottle,
        queue_by_bottle,
        cpu_tune_by_bottle,
      };
    }

    case "list_bottles":
      return bk.listBottles({ includeMemstats: b("include_memstats", true) });

    case "list_bottles_status":
      return listBottlesStatus();

    case "get_bottle_status":
      return getBottleStatus(s("name"));

    case "list_parent_candidates":
      return bk.listParentCandidates();

    case "create_bottle":
      return bk.createBottle({
        name: s("name"),
        backing_path: s("backing_path"),
        vcpus: n("vcpus", 4),
        max_ram_mb: n("max_ram_mb", 8192),
        cur_ram_mb: n("cur_ram_mb", 2048),
        enable_shmem: b("enable_shmem", true),
        shmem_mb: n("shmem_mb", 128),
        enable_vsock: b("enable_vsock", true),
        enable_balloon: b("enable_balloon", true),
        enable_net: b("enable_net", true),
        enable_gatefs: b("enable_gatefs", false),
        log,
      });

    case "reset_bottle":
      bk.resetBottle(s("name"), log);
      return { ok: true };

    case "delete_bottle":
      bk.deleteBottle(s("name"), log);
      return { ok: true };

    case "start_bottle":
      await bk.startBottle(s("name"), {
        gpu: s("gpu", "nvidia"),
        access_mode: s("access_mode", "user"),
        auto_mount_live: b("auto_mount_live", true),
        switchRunnerFn: (nm, target, opts) =>
          switchRunner(nm, target, {
            sync_registry: Boolean(opts.sync_registry ?? true),
            keep_place: Boolean(opts.keep_place ?? false),
            log: opts.log as bk.LogFn | undefined,
          }),
        log,
      });
      return { ok: true };

    case "hibernate_bottle":
      await bk.hibernateBottle(s("name"), log);
      return { ok: true };

    case "shutdown_bottle":
      await bk.shutdownBottle(s("name"), {
        force: b("force", false),
        auto_mount_offline: b("auto_mount_offline", true),
        log,
      });
      return { ok: true };

    case "open_spice_viewer":
      bk.openSpiceViewer(s("name"), log);
      return { ok: true };

    case "ensure_vk_host":
      await bk.ensureVkHost(s("gpu", "nvidia"), log);
      return { ok: true };

    case "install_mount_helper":
      return bk.installMountHelper(log);

    case "mount_live":
      return { ok: true, mountpoint: await bk.mountLive(s("name"), s("access_mode", "user"), log) };

    case "unmount_live":
      bk.unmountLive(s("name"), { keep_place: b("keep_place", false), log });
      return { ok: true };

    case "mount_offline":
      return bk.mountOffline(s("name"), {
        backend: s("backend", "auto"),
        readonly: b("readonly", false),
        no_2c: b("no_2c", false),
        log,
      });

    case "unmount_offline":
      return bk.unmountOffline(s("name"), { keep_place: b("keep_place", false), log });

    case "unmount_any":
      bk.unmountAny(s("name"), log);
      return { ok: true };

    case "deploy_shm_and_gpu_agents":
      return { ok: true, output: bk.deployShmAndGpuAgents(s("name"), { log }) };

    case "get_audio_status": {
      const bi = bk.listBottles().find((x) => x.name === s("name"));
      if (!bi) throw new bk.BackendError(`找不到 Bottle: ${s("name")}`);
      return bk.getAudioStatus(bi);
    }

    case "ensure_audio_host":
      return bk.ensureAudioHost(s("name"), {
        engine: params.engine != null ? s("engine") : undefined,
        hda_slots: params.hda_slots != null ? n("hda_slots", 1) : undefined,
        hda_backend: params.hda_backend != null ? s("hda_backend") : undefined,
        hda_target: params.hda_target != null ? s("hda_target") : undefined,
        backend: params.backend != null ? s("backend") : undefined,
        mic_mode: params.mic_mode != null ? s("mic_mode") : undefined,
        latency_ms: params.latency_ms != null ? n("latency_ms", 0) : undefined,
        restart: b("restart", true),
        log,
      });

    case "authorize_audio_rt":
      return bk.authorizeAudioRt(params.name ? s("name") : undefined, log);

    case "stop_audio_host":
      await bk.stopAudioHost(s("name"), log);
      return { ok: true };

    case "reconnect_rail_transport":
      return {
        ok: true,
        pid: await bk.reconnectRailTransport(s("name"), {
          gpu: s("gpu", "nvidia"),
          use_shm: b("use_shm", true),
          use_vsock_video: b("use_vsock_video", true),
          cursor_park: s("cursor_park", "monitor"),
          rdp_transport: s("rdp_transport", "auto"),
          log,
        }),
      };

    case "send_rail_ctl":
      return { ok: await bk.sendRailCtl(s("name"), s("line")) };

    case "get_default_browser_status":
      return bk.getDefaultBrowserStatus(s("name"));

    case "open_default_browser_settings":
      return bk.openDefaultBrowserSettings(s("name"), {
        gpu: s("gpu", "nvidia"),
        use_shm: b("use_shm", true),
        use_vsock_video: b("use_vsock_video", true),
        cursor_park: s("cursor_park", "monitor"),
        rdp_transport: s("rdp_transport", "auto"),
        log,
      });

    case "close_default_browser_settings":
      await bk.closeDefaultBrowserSettings(s("name"), log);
      return { ok: true };

    case "test_browser_handoff":
      return {
        ok: true,
        pid: await bk.testBrowserHandoff(s("name"), {
          url: s("url", "https://github.com/PenguinTruck"),
          gpu: s("gpu", "nvidia"),
          use_shm: b("use_shm", true),
          use_vsock_video: b("use_vsock_video", true),
          cursor_park: s("cursor_park", "monitor"),
          rdp_transport: s("rdp_transport", "auto"),
          log,
        }),
      };

    case "switch_runner":
      return switchRunner(s("name"), s("target"), {
        sync_registry: b("sync_registry", true),
        backend: s("backend", "auto"),
        keep_place: b("keep_place", false),
        log,
      });

    case "stop_wine":
      return stopWineRunner(s("name"), log);

    case "launch_bottle_app":
      return execApp(s("name"), s("app_exe"), {
        app_args: s("app_args", ""),
        gpu: s("gpu", "nvidia"),
        use_shm: b("use_shm", true),
        use_vsock_video: b("use_vsock_video", true),
        cursor_park: s("cursor_park", "monitor"),
        rdp_transport: s("rdp_transport", "auto"),
        log,
      });

    case "reg_query":
      return bk.regQueryBottle(s("name"), s("key_path"));

    case "reg_export":
      return bk.regExportBottle(s("name"), s("key_path"), s("out_path"), log);

    case "reg_sync":
      return bk.regSyncBottle(s("name"), s("action"), log);

    case "apply_pending_registry_on_boot": {
      const bi = bk.listBottles().find((x) => x.name === s("name"));
      if (!bi) throw new bk.BackendError(`找不到 Bottle: ${s("name")}`);
      return applyPendingRegistryOnBoot(bi.name, bi.vm_name, bi.image, log) ?? { ok: true, applied: false };
    }

    case "queue_cmd":
      return bk.queueCmd(s("image"), (params.subargs as string[]) ?? []);

    case "queue_diff":
      return { ok: true, diff: bk.queueDiff(s("image"), n("cid", 0)) };

    case "get_cpu_tune": {
      const bi = bk.listBottles().find((x) => x.name === s("name"));
      if (!bi) throw new bk.BackendError(`找不到 Bottle: ${s("name")}`);
      return bk.getBottleCpuTune(bi);
    }

    case "set_cpu_tune":
      return bk.setBottleCpuTune(s("name"), {
        cpu_shares: params.cpu_shares != null ? n("cpu_shares") : undefined,
        pin_mode: params.pin_mode != null ? s("pin_mode") : undefined,
        auto_power_saver: params.auto_power_saver != null ? Boolean(params.auto_power_saver) : undefined,
        log,
      });

    case "authorize_cpu_slice":
      return await bk.authorizeVmCpuSlice(s("name") || undefined, log);

    case "set_max_fps":
      return bk.setBottleMaxFps(s("name"), n("max_fps", 0), log);

    case "swap_cmd":
      return bk.swapCmd(s("image"), (params.subargs as string[]) ?? []);

    default:
      throw new Error(`Unknown RPC method: ${method}`);
  }
}

export async function runRpcServer(): Promise<number> {
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  const pending: Set<Promise<void>> = new Set();

  for await (const line of rl) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let req: RpcRequest;
    try {
      req = JSON.parse(trimmed) as RpcRequest;
    } catch (err) {
      sendJson({ id: -1, error: `Invalid JSON: ${err instanceof Error ? err.message : String(err)}` });
      continue;
    }
    const reqId = req.id;
    const logFn: bk.LogFn = (message) => {
      sendJson({ event: "log", id: reqId, message });
    };
    const job = (async () => {
      try {
        const result = await dispatch(req.method, req.params ?? {}, logFn);
        sendJson({ id: reqId, result });
      } catch (err) {
        sendJson({ id: reqId, error: err instanceof Error ? err.message : String(err) });
      }
    })();
    pending.add(job);
    job.finally(() => pending.delete(job));
  }

  await Promise.allSettled(Array.from(pending));
  return 0;
}
