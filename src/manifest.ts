import {
  closeSync,
  existsSync,
  ftruncateSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { flockFd, LOCK_EX, LOCK_NB, LOCK_UN } from "./ffi.ts";

export class LockBusyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LockBusyError";
  }
}

export function configDir(): string {
  if (process.env.NT_SEAMLESS_CONFIG_DIR) return process.env.NT_SEAMLESS_CONFIG_DIR;
  const xdg = process.env.XDG_CONFIG_HOME || join(homedir(), ".config");
  return join(xdg, "nt-seamless");
}

export function dataDir(): string {
  if (process.env.NT_SEAMLESS_DATA_DIR) return process.env.NT_SEAMLESS_DATA_DIR;
  const xdg = process.env.XDG_DATA_HOME || join(homedir(), ".local", "share");
  return join(xdg, "nt-seamless");
}

export function lockDir(): string {
  if (process.env.NT_SEAMLESS_LOCK_DIR) return process.env.NT_SEAMLESS_LOCK_DIR;
  const uid = process.getuid ? process.getuid() : 0;
  const rdir = process.env.XDG_RUNTIME_DIR || `/run/user/${uid}`;
  return join(rdir, "nt-seamless-locks");
}

export function manifestPath(name: string): string {
  return join(configDir(), "bottles", `${name}.json`);
}

export function wineprefixFor(name: string): string {
  return join(dataDir(), "wine-prefixes", name);
}

export interface BottleManifest {
  name: string;
  vm_name: string;
  image: string;
  backing: string;
  runner: string; // "realnt" | "wine"
  gpu: string; // "nvidia" | "intel"
  access_mode: string;
  wine_binary: string;
  wineprefix: string;
  wine_arch: string;
  windows_user: string;
  audio_engine: string; // "hda" | "ivshmem"
  audio_hda_slots: number; // 1..15 (1 = single stereo, 15 = 14+1 dynamic pool)
  audio_hda_backend: string; // "pulse" | "jack"
  audio_hda_target: string; // "auto" | "physical" | "<sink_name>"
  audio_backend: string; // "auto" | "jack" | "pipewire" | "pulse" | "alsa"
  audio_mic_mode: string; // "auto" | "shm-vcable" | "rdp-audin" | "off"
  audio_latency_ms: number; // 0 = minimum automatic
  shm_max_fps: number; // 0 = unlimited, or 60 / 30 / 15 / 3
  auto_power_saver: boolean; // follow Linux power-saver profile (auto E-cores + low weight)
  ac_cpu_shares: number; // saved AC/normal cpu_shares (0 = unset)
  ac_pin_mode: string; // saved AC/normal pin_mode ("auto" | "pcores" | "ecores" | "")
  created_at: number;
  last_runner_switch_at: number;
  last_reg_sync_at: number;
}

const KNOWN_FIELDS = new Set<keyof BottleManifest>([
  "name",
  "vm_name",
  "image",
  "backing",
  "runner",
  "gpu",
  "access_mode",
  "wine_binary",
  "wineprefix",
  "wine_arch",
  "windows_user",
  "audio_engine",
  "audio_hda_slots",
  "audio_hda_backend",
  "audio_hda_target",
  "audio_backend",
  "audio_mic_mode",
  "audio_latency_ms",
  "shm_max_fps",
  "auto_power_saver",
  "ac_cpu_shares",
  "ac_pin_mode",
  "created_at",
  "last_runner_switch_at",
  "last_reg_sync_at",
]);

function defaultWineBin(): string {
  return Bun.which("wine") || "/usr/bin/wine";
}

function makeDefaultManifest(name: string, image = "", backing = ""): BottleManifest {
  return {
    name,
    vm_name: `nt-${name}`,
    image,
    backing,
    runner: "realnt",
    gpu: "nvidia",
    access_mode: "user",
    wine_binary: defaultWineBin(),
    wineprefix: wineprefixFor(name),
    wine_arch: "win64",
    windows_user: "dev",
    audio_engine: "ivshmem",
    audio_hda_slots: 1,
    audio_hda_backend: "pulse",
    audio_hda_target: "auto",
    audio_backend: "auto",
    audio_mic_mode: "auto",
    audio_latency_ms: 0,
    shm_max_fps: 0,
    auto_power_saver: false,
    ac_cpu_shares: 0,
    ac_pin_mode: "",
    created_at: Math.floor(Date.now() / 1000),
    last_runner_switch_at: 0,
    last_reg_sync_at: 0,
  };
}

export function loadOrInitManifest(
  name: string,
  opts: { image?: string; backing?: string; persistNew?: boolean } = {},
): BottleManifest {
  const p = manifestPath(name);
  if (existsSync(p) && statSync(p).isFile()) {
    try {
      const raw = JSON.parse(readFileSync(p, "utf8")) as Record<string, unknown>;
      const m = makeDefaultManifest(name, opts.image ?? "", opts.backing ?? "");
      for (const [k, v] of Object.entries(raw)) {
        if (KNOWN_FIELDS.has(k as keyof BottleManifest) && v !== undefined) {
          (m as unknown as Record<string, unknown>)[k] = v;
        }
      }
      if (opts.image && !m.image) m.image = opts.image;
      if (opts.backing && !m.backing) m.backing = opts.backing;
      if (!m.wineprefix) m.wineprefix = wineprefixFor(name);
      if (!m.wine_binary) m.wine_binary = defaultWineBin();
      return m;
    } catch {
      /* fall through to defaults */
    }
  }
  const m = makeDefaultManifest(name, opts.image ?? "", opts.backing ?? "");
  if (opts.persistNew) saveManifest(m);
  return m;
}

export function saveManifest(m: BottleManifest): string {
  const p = manifestPath(m.name);
  mkdirSync(dirname(p), { recursive: true });
  const tmp = `${p}.tmp.${process.pid}`;
  let fd: number | null = null;
  try {
    fd = openSync(tmp, "w", 0o644);
    const buf = Buffer.from(JSON.stringify(m, null, 2), "utf8");
    let off = 0;
    while (off < buf.length) {
      off += writeSync(fd, buf, off, buf.length - off);
    }
    fsyncSync(fd);
    closeSync(fd);
    fd = null;
    renameSync(tmp, p);
  } catch (err) {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        /* ignore */
      }
    }
    try {
      unlinkSync(tmp);
    } catch {
      /* ignore */
    }
    throw err;
  }
  return p;
}

export function deleteManifest(name: string): void {
  const p = manifestPath(name);
  if (existsSync(p)) {
    try {
      unlinkSync(p);
    } catch {
      /* ignore */
    }
  }
}

export async function withBottleLock<T>(
  name: string,
  fn: () => T | Promise<T>,
  opts: { nonblocking?: boolean; timeoutMs?: number } = {},
): Promise<T> {
  const nonblocking = opts.nonblocking ?? true;
  const timeoutMs = Math.max(0, opts.timeoutMs ?? 0);
  const ld = lockDir();
  mkdirSync(ld, { recursive: true });
  const lp = join(ld, `${name}.lock`);
  const fd = openSync(lp, "a+", 0o600);
  try {
    const deadline = Date.now() + timeoutMs;
    const op = LOCK_EX | (nonblocking ? LOCK_NB : 0);
    while (true) {
      if (flockFd(fd, op)) break;
      if (Date.now() >= deadline) {
        throw new LockBusyError(`Bottle '${name}' 正在執行另一個操作，請稍候再試`);
      }
      await Bun.sleep(50);
    }
    ftruncateSync(fd, 0);
    writeSync(fd, Buffer.from(`${process.pid}\n`, "ascii"), 0);
    return await fn();
  } finally {
    try {
      flockFd(fd, LOCK_UN);
    } finally {
      closeSync(fd);
    }
  }
}
