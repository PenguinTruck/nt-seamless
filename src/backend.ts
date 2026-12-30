import {
  accessSync,
  chmodSync,
  closeSync,
  constants,
  existsSync,
  ftruncateSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { createConnection } from "node:net";
import { homedir } from "node:os";
import { basename, dirname, join, normalize, resolve } from "node:path";
import { probeVsockRdp } from "./ffi.ts";
import {
  deleteManifest,
  loadOrInitManifest,
  saveManifest,
} from "./manifest.ts";
import {
  regApplyPendingSync,
  regExport,
  regGetPendingSync,
  regQuery,
  regSyncFromWine,
  regSyncToWine,
} from "./reg_bridge.ts";
import { isWineRunning } from "./wine_runner.ts";

export type LogFn = (msg: string) => void;

export class BackendError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BackendError";
  }
}

const HERE = dirname(new URL(import.meta.url).pathname);
export const REPO_ROOT = resolve(HERE, "..");
const SIBLING_ROOT = resolve(REPO_ROOT, "..");
const MONO_ROOT = REPO_ROOT.endsWith("/orchestrator") ? SIBLING_ROOT : REPO_ROOT;

function resolveTool(envVar: string, siblingRel: string, monoRel: string, cmdName = ""): string {
  const envVal = process.env[envVar];
  if (envVal) return envVal;
  for (const cand of [
    join(MONO_ROOT, monoRel),
    join(SIBLING_ROOT, siblingRel),
    join(REPO_ROOT, monoRel),
    join(SIBLING_ROOT, "PenguinTruck", siblingRel),
  ]) {
    if (existsSync(cand)) return cand;
  }
  if (cmdName) {
    const found = Bun.which(cmdName);
    if (found) return found;
  }
  return join(SIBLING_ROOT, siblingRel);
}

export const VMS_BASE_DIR = process.env.NT_SEAMLESS_VMS_DIR || join(homedir(), "vms", "nt-base");
export const BASE_IMG = join(VMS_BASE_DIR, "win11-ltsc-base.qcow2");
export const LAYERS_DIR = join(VMS_BASE_DIR, "layers");
export const MOUNT_ROOT = process.env.NT_SEAMLESS_MOUNT_ROOT || join(homedir(), "nt-bottles");
const UID = process.getuid ? process.getuid() : 0;
export const RUN_DIR = join(process.env.XDG_RUNTIME_DIR || `/run/user/${UID}`, "nt-seamless-ui");

export const VIRSH = ["virsh", "-c", "qemu:///system"];
export const LSW_BIN = resolveTool("LSW_BIN", "nt-fs/swap/lsw", "storage/swap/lsw", "lsw");
export const NT_FS_HOST = resolveTool("NT_FS_HOST", "nt-fs/nt-fs/nt-fs-host", "storage/nt-fs/nt-fs-host", "nt-fs-host");
export const NT_FS_AGENT = resolveTool("NT_FS_AGENT", "nt-fs/nt-fs/nt-fs-agent.exe", "storage/nt-fs/nt-fs-agent.exe");
export const NT_RAIL_CLIENT = resolveTool("NT_RAIL_CLIENT", "nt-rail/nt-rail-client", "linux-client/nt-rail-client", "nt-rail-client");
export const NT_AUDIO_HOST = resolveTool("NT_AUDIO_HOST", "nt-audio/nt-audio-host", "audio/nt-audio-host", "nt-audio-host");
export const NT_HDA_HOST = resolveTool("NT_HDA_HOST", "nt-audio/nt-hda-host", "audio/nt-hda-host", "nt-hda-host");
export const NT_AUDIO_INSTALL_RT = resolveTool("NT_AUDIO_INSTALL_RT", "nt-audio/scripts/install-rt.sh", "audio/install-rt.sh");
export const NT_VM_CPU_POLKIT_SH = resolveTool(
  "NT_VM_CPU_POLKIT_SH",
  "nt-seamless/scripts/install-vm-cpu-polkit.sh",
  "orchestrator/scripts/install-vm-cpu-polkit.sh",
);
export const NT_VK_HOST = resolveTool("NT_VK_HOST", "penguin-vgpu/host/nt-vk-host", "gpu/nt-vk-host", "nt-vk-host");
export const NT_BALLOON = resolveTool("NT_BALLOON", "nt-rail/src/nt_balloon.py", "linux-client/nt_balloon.py");
export const NT_URL_OPEN_EXE = resolveTool("NT_URL_OPEN_EXE", "nt-shm-agent/nt-url-open.exe", "win-agent/nt-url-open.exe");
export const DEPLOY_SHM_SH = resolveTool("DEPLOY_SHM_SH", "nt-shm-agent/scripts/deploy-shm-agent.sh", "deploy-shm-agent.sh");
export const DEPLOY_GPU_SH = resolveTool("DEPLOY_GPU_SH", "penguin-vgpu/guests/windows/deploy-gpu-icd.sh", "deploy-gpu-icd.sh");
export const MOUNT_INSTALL_SH = resolveTool("MOUNT_INSTALL_SH", "nt-fs/mount/install.sh", "storage/mount/install.sh");
export const MOUNT_DIR = dirname(MOUNT_INSTALL_SH);
export const PENGUIN_PROVIDER_BIN = resolveTool(
  "PENGUIN_PROVIDER_BIN",
  "penguin-providers/penguin-provider",
  "penguin-providers/penguin-provider",
  "penguin-provider",
);

const PROTECTED_BOTTLES = new Set(["dev1", "base"]);
const NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,31}$/;

interface RunResult {
  returncode: number;
  stdout: string;
  stderr: string;
}

function runSync(
  cmd: string[],
  opts: { check?: boolean; timeoutMs?: number; env?: Record<string, string> } = {},
): RunResult {
  const check = opts.check ?? true;
  const r = Bun.spawnSync(cmd, {
    stdout: "pipe",
    stderr: "pipe",
    timeout: opts.timeoutMs ?? 60000,
    env: opts.env,
  });
  const res: RunResult = {
    returncode: r.exitCode ?? -1,
    stdout: r.stdout.toString(),
    stderr: r.stderr.toString(),
  };
  if (check && res.returncode !== 0) {
    const msg = (res.stderr || res.stdout || `exit code ${res.returncode}`).trim();
    throw new BackendError(`${cmd.slice(0, 4).join(" ")}: ${msg}`);
  }
  return res;
}

function envCopy(extra: Record<string, string> = {}): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined) out[k] = v;
  }
  return { ...out, ...extra };
}

function spawnDetached(
  cmd: string[],
  opts: { logPath?: string; env?: Record<string, string> } = {},
): number {
  let logFd: number | null = null;
  try {
    const outOpt = opts.logPath ? (logFd = openSync(opts.logPath, "a")) : "ignore";
    const proc = Bun.spawn(cmd, {
      stdin: "ignore",
      stdout: outOpt,
      stderr: outOpt,
      env: opts.env,
      detached: true,
    });
    proc.unref();
    return proc.pid;
  } finally {
    if (logFd !== null) {
      try {
        closeSync(logFd);
      } catch {
        /* ignore */
      }
    }
  }
}

export function vsockPortFor(name: string): number {
  const hasher = new Bun.CryptoHasher("sha256");
  hasher.update(name);
  const hex = hasher.digest("hex").slice(0, 8);
  return 5600 + (parseInt(hex, 16) % 300);
}

export function mountDirFor(name: string): string {
  return join(MOUNT_ROOT, name, "C");
}

function qemuImgInfo(imgPath: string): Record<string, unknown> {
  const r = runSync(["qemu-img", "info", "-U", "--output=json", imgPath], { check: false, timeoutMs: 10000 });
  if (r.returncode !== 0) return {};
  try {
    return JSON.parse(r.stdout) as Record<string, unknown>;
  } catch {
    return {};
  }
}

function mountFstype(p: string): string {
  const target = normalize(resolve(p));
  try {
    const text = readFileSync("/proc/mounts", "utf8");
    for (const ln of text.split("\n")) {
      const parts = ln.split(" ");
      if (parts.length >= 3) {
        const mp = parts[1].replaceAll("\\040", " ");
        if (normalize(mp) === target) return parts[2];
      }
    }
  } catch {
    /* ignore */
  }
  return "";
}

function isMountpoint(p: string): boolean {
  return mountFstype(p) !== "";
}

function pgrepPids(pattern: string, full = true): number[] {
  const r = runSync(["pgrep", full ? "-f" : "-x", pattern], { check: false, timeoutMs: 5000 });
  if (r.returncode !== 0) return [];
  const out: number[] = [];
  for (const ln of r.stdout.split(/\r?\n/)) {
    const t = ln.trim();
    if (/^\d+$/.test(t)) {
      const pid = Number(t);
      if (pid !== process.pid) out.push(pid);
    }
  }
  return out;
}

function killPids(pids: number[], sig: NodeJS.Signals = "SIGTERM"): void {
  for (const pid of pids) {
    try {
      process.kill(pid, sig);
    } catch {
      /* ignore */
    }
  }
}

function canRW(p: string): boolean {
  try {
    accessSync(p, constants.R_OK | constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

function isFile(p: string): boolean {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
}

function isDir(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

export interface BottleInfo {
  name: string;
  vm_name: string;
  image: string;
  backing: string;
  backing_name: string;
  actual_size: number;
  virtual_size: number;
  state: string; // running, hibernated, shut off, paused, no-vm
  managed_save: boolean;
  protected: boolean;
  children: string[];
  vcpus: number;
  max_ram_mb: number;
  cur_ram_mb: number;
  shmem_name: string;
  shmem_mb: number;
  shmem_path: string;
  has_vsock: boolean;
  vsock_cid: number | null;
  has_balloon: boolean;
  has_tpm: boolean;
  has_gatefs: boolean;
  ip: string;
  mountpoint: string;
  mount_kind: string;
  live_fs_status: string;
  balloon_running: boolean;
  queue_pending: number;
  queue_conflicts: number;
  runner: string;
  wine_active: boolean;
  wineprefix: string;
  reg_pending: boolean;
  reg_pending_count: number;
  shm_max_fps: number;
  memstats?: Record<string, number>;
}

// ---- Libvirt inspection ----
function virshDominfo(vm: string): Record<string, string> | null {
  const r = runSync([...VIRSH, "dominfo", vm], { check: false, timeoutMs: 15000 });
  if (r.returncode !== 0) return null;
  const info: Record<string, string> = {};
  for (const ln of r.stdout.split(/\r?\n/)) {
    const idx = ln.indexOf(":");
    if (idx > 0) info[ln.slice(0, idx).trim()] = ln.slice(idx + 1).trim();
  }
  return info;
}

function parseVmXml(vm: string): Partial<BottleInfo> {
  const r = runSync([...VIRSH, "dumpxml", vm], { check: false, timeoutMs: 15000 });
  if (r.returncode !== 0 || !r.stdout.trim()) return {};
  const xml = r.stdout;
  const out: Partial<BottleInfo> = {};

  const memMatch = /<memory\b([^>]*)>(\d+)<\/memory>/.exec(xml);
  if (memMatch) {
    const unit = /unit=['"]([^'"]+)['"]/.exec(memMatch[1])?.[1] ?? "KiB";
    const val = Number(memMatch[2]);
    out.max_ram_mb = unit.startsWith("K") ? Math.floor(val / 1024) : val;
  }
  const cmemMatch = /<currentMemory\b([^>]*)>(\d+)<\/currentMemory>/.exec(xml);
  if (cmemMatch) {
    const unit = /unit=['"]([^'"]+)['"]/.exec(cmemMatch[1])?.[1] ?? "KiB";
    const val = Number(cmemMatch[2]);
    out.cur_ram_mb = unit.startsWith("K") ? Math.floor(val / 1024) : val;
  }
  const vcpuMatch = /<vcpu\b[^>]*>(\d+)<\/vcpu>/.exec(xml);
  if (vcpuMatch) out.vcpus = Number(vcpuMatch[1]);

  const devsMatch = /<devices>([\s\S]*)<\/devices>/.exec(xml);
  if (devsMatch) {
    const devs = devsMatch[1];
    const shMatch = /<shmem\b[^>]*name=['"]([^'"]+)['"][^>]*>([\s\S]*?)<\/shmem>/.exec(devs);
    if (shMatch) {
      out.shmem_name = shMatch[1];
      out.shmem_path = `/dev/shm/${shMatch[1]}`;
      const szMatch = /<size\b[^>]*>(\d+)<\/size>/.exec(shMatch[2]);
      if (szMatch) out.shmem_mb = Number(szMatch[1]);
    }
    const vsMatch = /<vsock\b[^>]*>([\s\S]*?)<\/vsock>/.exec(devs);
    if (vsMatch) {
      out.has_vsock = true;
      const cidMatch = /<cid\b[^>]*address=['"](\d+)['"]/.exec(vsMatch[1]);
      if (cidMatch) out.vsock_cid = Number(cidMatch[1]);
    }
    if (/<memballoon\b/.test(devs)) out.has_balloon = true;
    if (/<tpm\b/.test(devs)) out.has_tpm = true;
    if (/<target\b[^>]*dir=['"]nt_gatefs['"]/.test(devs)) out.has_gatefs = true;
  }
  return out;
}

export function getVmIp(vm: string): string {
  for (const extra of [["--source", "agent"], []]) {
    const r = runSync([...VIRSH, "domifaddr", vm, ...extra], { check: false, timeoutMs: 5000 });
    if (r.returncode !== 0) continue;
    for (const ln of r.stdout.split(/\r?\n/)) {
      const m = /(\d+\.\d+\.\d+\.\d+)\/\d+/.exec(ln);
      if (m && !m[1].startsWith("127.") && !m[1].startsWith("169.254.")) {
        return m[1];
      }
    }
  }
  return "";
}

export function getVmMemstats(vm: string): Record<string, number> {
  const r = runSync([...VIRSH, "dommemstat", vm], { check: false, timeoutMs: 5000 });
  if (r.returncode !== 0) return {};
  const st: Record<string, number> = {};
  for (const ln of r.stdout.split(/\r?\n/)) {
    const parts = ln.trim().split(/\s+/);
    if (parts.length === 2 && /^\d+$/.test(parts[1])) {
      st[parts[0]] = Number(parts[1]);
    }
  }
  return st;
}

// ---- QGA helpers ----
export function qgaExecRaw(vm: string, payload: Record<string, unknown>, timeoutMs = 10000): unknown {
  const r = runSync([...VIRSH, "qemu-agent-command", vm, JSON.stringify(payload)], { timeoutMs });
  return (JSON.parse(r.stdout) as { return?: unknown }).return;
}

export function qgaPing(vm: string): boolean {
  const r = runSync([...VIRSH, "qemu-agent-command", vm, '{"execute":"guest-ping"}'], {
    check: false,
    timeoutMs: 3000,
  });
  return r.returncode === 0;
}

export async function qgaWait(vm: string, timeoutSec = 60): Promise<boolean> {
  const deadline = Date.now() + timeoutSec * 1000;
  while (Date.now() < deadline) {
    if (qgaPing(vm)) return true;
    await Bun.sleep(1000);
  }
  return false;
}

export async function qgaPowershell(
  vm: string,
  script: string,
  timeoutSec = 30,
  encoded = false,
): Promise<[number, string, string]> {
  const arg = encoded
    ? ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")]
    : ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", script];
  const ret = qgaExecRaw(
    vm,
    { execute: "guest-exec", arguments: { path: "powershell.exe", arg, "capture-output": true } },
    10000,
  ) as { pid: number };
  const deadline = Date.now() + timeoutSec * 1000;
  while (Date.now() < deadline) {
    const st = qgaExecRaw(vm, { execute: "guest-exec-status", arguments: { pid: ret.pid } }, 10000) as {
      exited?: boolean;
      exitcode?: number;
      "out-data"?: string;
      "err-data"?: string;
    };
    if (st.exited) {
      return [
        st.exitcode ?? 0,
        Buffer.from(st["out-data"] ?? "", "base64").toString("utf8"),
        Buffer.from(st["err-data"] ?? "", "base64").toString("utf8"),
      ];
    }
    await Bun.sleep(150);
  }
  throw new BackendError(`QGA command timed out on ${vm}`);
}

export function qgaUploadFile(vm: string, localPath: string, guestPath: string): void {
  const data = readFileSync(localPath);
  const h = qgaExecRaw(vm, {
    execute: "guest-file-open",
    arguments: { path: guestPath, mode: "wb" },
  }) as number;
  try {
    const chunk = 48 * 1024;
    for (let off = 0; off < data.length; off += chunk) {
      qgaExecRaw(vm, {
        execute: "guest-file-write",
        arguments: { handle: h, "buf-b64": data.subarray(off, off + chunk).toString("base64") },
      });
    }
  } finally {
    qgaExecRaw(vm, { execute: "guest-file-close", arguments: { handle: h } });
  }
}

// ---- Global host daemons ----
export function getHostDaemonsStatus(): Record<string, unknown> {
  const vkPids = pgrepPids("nt-vk-host", false);
  let vkGpu = "";
  if (vkPids.length > 0) {
    try {
      const cmd = readFileSync(`/proc/${vkPids[0]}/cmdline`, "utf8").replaceAll("\0", " ");
      vkGpu = /--gpu\s+(\S+)/.exec(cmd)?.[1] ?? "nvidia";
    } catch {
      vkGpu = "nvidia";
    }
  }
  const rm = runSync([LSW_BIN, "mount", "status", "--json"], { check: false, timeoutMs: 5000 });
  let ntfs3Installed = false;
  let mounts: unknown[] = [];
  if (rm.returncode === 0) {
    try {
      const jm = JSON.parse(rm.stdout) as { ntfs3_installed?: boolean; mounts?: unknown[] };
      ntfs3Installed = Boolean(jm.ntfs3_installed);
      mounts = jm.mounts ?? [];
    } catch {
      /* ignore */
    }
  }

  let helperOutdated = false;
  if (ntfs3Installed) {
    const pairs: Array<[string, string]> = [
      ["/usr/libexec/lsw-ntfs-mount", join(MOUNT_DIR, "lsw-ntfs-mount")],
      ["/etc/systemd/system/lsw-ntfs-mount@.service", join(MOUNT_DIR, "lsw-ntfs-mount@.service")],
      ["/etc/polkit-1/rules.d/50-lsw-ntfs-mount.rules", join(MOUNT_DIR, "50-lsw-ntfs-mount.rules")],
      ["/etc/udev/rules.d/90-lsw-nbd-hide.rules", join(MOUNT_DIR, "90-lsw-nbd-hide.rules")],
      ["/etc/libvirt/hooks/qemu.d/nt-ivshmem-perms", join(MOUNT_DIR, "nt-ivshmem-hook")],
    ];
    for (const [instP, repoP] of pairs) {
      if (!isFile(repoP)) continue;
      try {
        const st = statSync(instP);
        if (!st.isFile() || !readFileSync(instP).equals(readFileSync(repoP))) {
          helperOutdated = true;
          break;
        }
      } catch (e) {
        const code = (e as NodeJS.ErrnoException)?.code;
        if (code === "ENOENT") {
          helperOutdated = true;
          break;
        }
        /* EACCES / EPERM: root-only directory (e.g. /etc/polkit-1/rules.d), skip */
      }
    }
  }

  return {
    vk_host_running: vkPids.length > 0,
    vk_host_pids: vkPids,
    vk_gpu: vkGpu,
    ntfs3_installed: ntfs3Installed,
    helper_outdated: helperOutdated,
    tracked_mounts: mounts,
    rail_pids: pgrepPids("nt-rail-client", false),
    fs_host_pids: pgrepPids("nt-fs-host", false),
  };
}

function detectDefaultTerminal(): string | null {
  const envTerm = (process.env.TERMINAL || "").trim();
  if (envTerm && Bun.which(envTerm)) return envTerm;
  for (const krc of ["kreadconfig6", "kreadconfig5"]) {
    if (Bun.which(krc)) {
      const r = runSync(
        [krc, "--file", "kdeglobals", "--group", "General", "--key", "TerminalApplication"],
        { check: false, timeoutMs: 3000 },
      );
      const cand = r.stdout.trim();
      if (cand && Bun.which(cand)) return cand;
    }
  }
  for (const cand of [
    "x-terminal-emulator",
    "konsole",
    "gnome-terminal",
    "kitty",
    "alacritty",
    "xfce4-terminal",
    "mate-terminal",
    "lxterminal",
    "wezterm",
    "foot",
    "xterm",
  ]) {
    if (Bun.which(cand)) return cand;
  }
  return null;
}

function launchInTerminal(shellCmd: string): string {
  const term = detectDefaultTerminal();
  if (!term) {
    throw new BackendError(`找不到系統終端機，請手動執行：sudo ${MOUNT_INSTALL_SH}`);
  }
  const base = basename(term);
  const argv =
    base === "gnome-terminal"
      ? [term, "--", "bash", "-c", shellCmd]
      : base === "wezterm"
        ? [term, "start", "--", "bash", "-c", shellCmd]
        : [term, "-e", "bash", "-c", shellCmd];
  spawnDetached(argv, { env: envCopy({ DISPLAY: process.env.DISPLAY || ":0" }) });
  return base;
}

export function installMountHelper(log?: LogFn): Record<string, unknown> {
  if (!isFile(MOUNT_INSTALL_SH)) {
    throw new BackendError(`找不到安裝腳本: ${MOUNT_INSTALL_SH}`);
  }
  const pkexec = Bun.which("pkexec");
  if (pkexec) {
    log?.(`透過 pkexec 請求授權安裝/更新掛載 helper: ${MOUNT_INSTALL_SH}`);
    const r = runSync([pkexec, MOUNT_INSTALL_SH], {
      check: false,
      timeoutMs: 180000,
      env: envCopy({ DISPLAY: process.env.DISPLAY || ":0" }),
    });
    if (r.returncode === 0) {
      if (r.stdout.trim()) log?.(r.stdout.trim());
      return { ok: true, method: "pkexec", status: "installed" };
    }
    const err = (r.stderr || r.stdout || "").trim();
    if (r.returncode === 126 || err.toLowerCase().includes("dismissed")) {
      throw new BackendError("已取消授權");
    }
    log?.(`pkexec 無法完成授權 (${err || `rc=${r.returncode}`})，改開啟系統終端機執行 sudo ...`);
  }
  const quoted = "'" + MOUNT_INSTALL_SH.replaceAll("'", "'\\''") + "'";
  const cmd = `sudo ${quoted}; rc=$?; echo ''; if [ $rc -eq 0 ]; then echo '安裝完成！'; else echo "失敗 (rc=$rc)"; fi; read -rp '按 Enter 關閉視窗...' _`;
  const term = launchInTerminal(cmd);
  log?.(`已開啟終端機 (${term}) 執行 sudo ${MOUNT_INSTALL_SH}，完成後狀態會自動變綠`);
  return { ok: true, method: "terminal", terminal: term, status: "launched" };
}

export async function ensureVkHost(gpu = "nvidia", log?: LogFn): Promise<void> {
  if (!isFile(NT_VK_HOST)) return;
  const pids = pgrepPids("nt-vk-host", false);
  if (pids.length > 0) {
    try {
      const cmd = readFileSync(`/proc/${pids[0]}/cmdline`, "utf8").replaceAll("\0", " ");
      const cur = cmd.includes("--gpu intel") ? "intel" : "nvidia";
      if (cur === gpu) return;
      killPids(pids);
      await Bun.sleep(300);
    } catch {
      return;
    }
  }
  log?.(`啟動 Host Vulkan GPU 執行器: nt-vk-host --gpu ${gpu}`);
  spawnDetached([NT_VK_HOST, "--gpu", gpu], { logPath: "/tmp/nt-vk-host.log" });
  await Bun.sleep(200);
}

export function stopVkHost(): void {
  killPids(pgrepPids("nt-vk-host", false));
}

export function ensureBalloon(vm: string, log?: LogFn): void {
  if (!isFile(NT_BALLOON)) return;
  if (pgrepPids(`nt_balloon.py ${vm}`).length > 0) return;
  log?.(`啟動彈性記憶體 Auto-Balloon: nt_balloon.py ${vm}`);
  spawnDetached(["python3", NT_BALLOON, vm], { logPath: `/tmp/nt-balloon-${vm}.log` });
}

export function stopBalloon(vm: string): void {
  killPids(pgrepPids(`nt_balloon.py ${vm}`));
}

// ---- Bottle listing ----
function lswTrackedMounts(): Map<string, { image: string; mountpoint: string; backend?: string; active?: boolean }> {
  const out = new Map<string, { image: string; mountpoint: string; backend?: string; active?: boolean }>();
  const r = runSync([LSW_BIN, "mount", "status", "--json"], { check: false, timeoutMs: 5000 });
  if (r.returncode === 0) {
    try {
      const jm = JSON.parse(r.stdout) as { mounts?: Array<{ image: string; mountpoint: string; backend?: string; active?: boolean }> };
      for (const m of jm.mounts ?? []) {
        if (m.active && m.image) {
          try {
            out.set(realpathSync(m.image), m);
          } catch {
            out.set(resolve(m.image), m);
          }
        }
      }
    } catch {
      /* ignore */
    }
  }
  return out;
}

function quickQueueCounts(image: string): [number, number] {
  let conflicts = 0;
  const cdir = `${image}.nt-fs-conflicts`;
  if (isDir(cdir)) {
    try {
      for (const ent of readdirSync(cdir)) {
        const d = join(cdir, ent);
        if (isDir(d) && isFile(join(d, "info")) && !existsSync(join(d, "resolved"))) {
          conflicts++;
        }
      }
    } catch {
      /* ignore */
    }
  }
  let pending = 0;
  const qdir = `${image}.nt-fs-queue`;
  const br = join(qdir, "branch", "state");
  if (isFile(br)) {
    try {
      for (const ln of readFileSync(br, "utf8").split(/\r?\n/)) {
        if (ln.trim() && !ln.startsWith("V1 ")) pending++;
      }
    } catch {
      /* ignore */
    }
  }
  const ops = join(qdir, "ops");
  if (isFile(ops)) {
    try {
      for (const ln of readFileSync(ops, "utf8").split(/\r?\n/)) {
        if (ln.trim()) pending++;
      }
    } catch {
      /* ignore */
    }
  }
  return [pending, conflicts];
}

export function listBottles(opts: { includeMemstats?: boolean } = {}): BottleInfo[] {
  mkdirSync(LAYERS_DIR, { recursive: true });
  const trackedOffline = lswTrackedMounts();
  const imgPaths = readdirSync(LAYERS_DIR)
    .filter((f) => f.endsWith(".qcow2"))
    .sort()
    .map((f) => join(LAYERS_DIR, f));

  const infosByPath = new Map<string, Record<string, unknown>>();
  const childrenMap = new Map<string, string[]>();

  for (const p of imgPaths) {
    const real = realpathSync(p);
    const qi = qemuImgInfo(p);
    infosByPath.set(real, qi);
    const bk = typeof qi["backing-filename"] === "string" ? qi["backing-filename"] : "";
    if (bk) {
      let bkReal = bk;
      try {
        bkReal = realpathSync(bk);
      } catch {
        /* ignore */
      }
      const list = childrenMap.get(bkReal) ?? [];
      list.push(basename(p, ".qcow2"));
      childrenMap.set(bkReal, list);
    }
  }

  let baseReal = BASE_IMG;
  try {
    baseReal = realpathSync(BASE_IMG);
  } catch {
    /* ignore */
  }

  const results: BottleInfo[] = [];
  for (const p of imgPaths) {
    const name = basename(p, ".qcow2");
    const vm = `nt-${name}`;
    const real = realpathSync(p);
    const qi = infosByPath.get(real) ?? {};
    const bk = typeof qi["backing-filename"] === "string" ? qi["backing-filename"] : "";
    let bkName = bk ? basename(bk, ".qcow2") : "";
    if (bk) {
      try {
        if (realpathSync(bk) === baseReal) bkName = "win11-ltsc-base";
      } catch {
        /* ignore */
      }
    }

    const di = virshDominfo(vm);
    let msave = false;
    let state = "no-vm";
    if (di !== null) {
      const rawState = di.State ?? "shut off";
      msave = (di["Managed save"] ?? "no").toLowerCase() === "yes";
      state = rawState === "shut off" && msave ? "hibernated" : rawState;
    }

    const x = di !== null ? parseVmXml(vm) : {};
    const ip = state === "running" ? getVmIp(vm) : "";
    const memstats = opts.includeMemstats && state === "running" ? getVmMemstats(vm) : undefined;

    const mntDir = mountDirFor(name);
    let mntPath = "";
    let mntKind = "";
    let liveStatus = "";
    const tm = trackedOffline.get(real);
    if (tm) {
      mntPath = tm.mountpoint;
      mntKind = tm.backend || "ntfs3";
    } else if (isMountpoint(mntDir)) {
      const fst = mountFstype(mntDir);
      mntPath = mntDir;
      if (fst.includes("nt-fs-host") || fst.includes("fuse")) {
        mntKind = "live";
        if (isFile(NT_FS_HOST)) {
          const rs = runSync([NT_FS_HOST, "--status", mntDir], { check: false, timeoutMs: 3000 });
          liveStatus = (rs.stdout || rs.stderr).trim();
        }
      } else {
        mntKind = fst || "mounted";
      }
    }

    const [qPend, qConf] = quickQueueCounts(real);
    const m = loadOrInitManifest(name, { image: real, backing: bk });
    const wineAct = isWineRunning(m.wineprefix);
    const pendReg = regGetPendingSync(real);
    const pCnt = pendReg.has_pending ? Number(pendReg.stats.keys_modified ?? 0) : 0;

    let actualSize = 0;
    try {
      actualSize = Number(qi["actual-size"] ?? statSync(p).size);
    } catch {
      actualSize = 0;
    }

    results.push({
      name,
      vm_name: vm,
      image: real,
      backing: bk,
      backing_name: bkName,
      actual_size: actualSize,
      virtual_size: Number(qi["virtual-size"] ?? 0),
      state,
      managed_save: msave,
      protected: PROTECTED_BOTTLES.has(name),
      children: (childrenMap.get(real) ?? []).sort(),
      vcpus: x.vcpus ?? 0,
      max_ram_mb: x.max_ram_mb ?? 0,
      cur_ram_mb: x.cur_ram_mb ?? 0,
      shmem_name: x.shmem_name ?? "",
      shmem_mb: x.shmem_mb ?? 0,
      shmem_path: x.shmem_path ?? "",
      has_vsock: x.has_vsock ?? false,
      vsock_cid: x.vsock_cid ?? null,
      has_balloon: x.has_balloon ?? false,
      has_tpm: x.has_tpm ?? false,
      has_gatefs: x.has_gatefs ?? false,
      ip,
      mountpoint: mntPath,
      mount_kind: mntKind,
      live_fs_status: liveStatus,
      balloon_running: pgrepPids(`nt_balloon.py ${vm}`).length > 0,
      queue_pending: qPend,
      queue_conflicts: qConf,
      runner: m.runner,
      wine_active: wineAct,
      wineprefix: m.wineprefix,
      reg_pending: pendReg.has_pending,
      reg_pending_count: pCnt,
      shm_max_fps: Number(m.shm_max_fps || 0),
      ...(memstats ? { memstats } : {}),
    });
  }
  return results;
}

export function listParentCandidates(): Array<{ label: string; path: string }> {
  const cands: Array<{ label: string; path: string }> = [];
  const dev1 = join(LAYERS_DIR, "dev1.qcow2");
  if (isFile(dev1)) {
    cands.push({ label: "dev1 (推薦：已內建 IVSHMEM / TSF / Vulkan ICD / RAIL)", path: dev1 });
  }
  if (isFile(BASE_IMG)) {
    cands.push({ label: "win11-ltsc-base (乾淨 Win11 LTSC 基底)", path: BASE_IMG });
  }
  if (isDir(LAYERS_DIR)) {
    for (const f of readdirSync(LAYERS_DIR).filter((x) => x.endsWith(".qcow2")).sort()) {
      const stem = basename(f, ".qcow2");
      if (stem !== "dev1") {
        cands.push({ label: `${stem} (${f})`, path: join(LAYERS_DIR, f) });
      }
    }
  }
  return cands;
}

function ensureShmemFile(shmemPath: string, shmemMb: number, log?: LogFn): void {
  if (!shmemPath || shmemMb <= 0) return;
  if (!existsSync(shmemPath)) {
    log?.(`預先建立共享記憶體檔案 (${shmemMb} MB): ${shmemPath}`);
    const fd = openSync(shmemPath, "a+", 0o664);
    try {
      ftruncateSync(fd, shmemMb * 1024 * 1024);
    } finally {
      closeSync(fd);
    }
    chmodSync(shmemPath, 0o664);
    runSync(["setfacl", "-m", `u:${UID}:rw,u:libvirt-qemu:rw,g:kvm:rw`, shmemPath], { check: false });
  }
}

function buildDomainXml(opts: {
  vmName: string;
  imgPath: string;
  vcpus: number;
  maxRamMb: number;
  curRamMb: number;
  enableShmem: boolean;
  shmemMb: number;
  enableVsock: boolean;
  enableBalloon: boolean;
  enableNet: boolean;
  enableGatefs: boolean;
}): string {
  const maxKib = opts.maxRamMb * 1024;
  const curKib = opts.enableBalloon ? Math.min(opts.curRamMb, opts.maxRamMb) * 1024 : maxKib;
  const netXml = opts.enableNet
    ? `    <interface type='network'>\n      <source network='default'/>\n      <model type='virtio'/>\n    </interface>`
    : "";
  const gatefsXml = opts.enableGatefs
    ? `    <filesystem type='mount' accessmode='passthrough'>\n      <driver type='virtiofs'/>\n      <binary path='/usr/libexec/virtiofsd'>\n        <cache mode='none'/>\n      </binary>\n      <source dir='${join(VMS_BASE_DIR, "gatefs-mnt")}'/>\n      <target dir='nt_gatefs'/>\n    </filesystem>`
    : "";
  const balloonXml = opts.enableBalloon
    ? `    <memballoon model='virtio' autodeflate='on' freePageReporting='on'>\n      <stats period='2'/>\n    </memballoon>`
    : `    <memballoon model='none'/>`;
  const shmemXml = opts.enableShmem
    ? `    <shmem name='${opts.vmName}-ivshmem' role='master'>\n      <model type='ivshmem-plain'/>\n      <size unit='M'>${opts.shmemMb}</size>\n    </shmem>`
    : "";
  const vsockXml = opts.enableVsock
    ? `    <vsock model='virtio'>\n      <cid auto='yes'/>\n    </vsock>`
    : "";

  return `<domain type='kvm'>
  <name>${opts.vmName}</name>
  <memory unit='KiB'>${maxKib}</memory>
  <currentMemory unit='KiB'>${curKib}</currentMemory>
  <memoryBacking>
    <source type='memfd'/>
    <access mode='shared'/>
  </memoryBacking>
  <vcpu placement='static'>${opts.vcpus}</vcpu>
  <os firmware='efi'>
    <type arch='x86_64' machine='pc-q35-noble'>hvm</type>
    <firmware>
      <feature enabled='no' name='enrolled-keys'/>
      <feature enabled='no' name='secure-boot'/>
    </firmware>
    <loader readonly='yes' secure='no' type='pflash'>/usr/share/OVMF/OVMF_CODE_4M.fd</loader>
    <nvram template='/usr/share/OVMF/OVMF_VARS_4M.fd'/>
    <boot dev='hd'/>
  </os>
  <features>
    <acpi/>
    <apic/>
    <hyperv mode='custom'>
      <relaxed state='on'/>
      <vapic state='on'/>
      <spinlocks state='on' retries='8191'/>
      <vpindex state='on'/>
      <synic state='on'/>
      <stimer state='on'/>
    </hyperv>
    <vmport state='off'/>
  </features>
  <cpu mode='host-passthrough' check='none' migratable='on'/>
  <clock offset='localtime'>
    <timer name='rtc' tickpolicy='catchup'/>
    <timer name='pit' tickpolicy='delay'/>
    <timer name='hpet' present='no'/>
    <timer name='hypervclock' present='yes'/>
  </clock>
  <on_poweroff>destroy</on_poweroff>
  <on_reboot>restart</on_reboot>
  <on_crash>destroy</on_crash>
  <pm>
    <suspend-to-mem enabled='no'/>
    <suspend-to-disk enabled='no'/>
  </pm>
  <devices>
    <emulator>/usr/bin/qemu-system-x86_64</emulator>
    <disk type='file' device='disk'>
      <driver name='qemu' type='qcow2' discard='unmap'/>
      <source file='${opts.imgPath}'/>
      <target dev='sda' bus='scsi'/>
    </disk>
    <controller type='scsi' index='0' model='virtio-scsi'/>
    <controller type='usb' index='0' model='qemu-xhci' ports='15'/>
    <controller type='virtio-serial' index='0'/>
${gatefsXml}
${netXml}
    <serial type='pty'>
      <target type='isa-serial' port='0'/>
    </serial>
    <console type='pty'>
      <target type='serial' port='0'/>
    </console>
    <channel type='unix'>
      <target type='virtio' name='org.qemu.guest_agent.0'/>
    </channel>
    <channel type='spicevmc'>
      <target type='virtio' name='com.redhat.spice.0'/>
    </channel>
    <input type='tablet' bus='usb'/>
    <input type='mouse' bus='ps2'/>
    <input type='keyboard' bus='ps2'/>
    <tpm model='tpm-crb'>
      <backend type='emulator' version='2.0'/>
    </tpm>
    <graphics type='spice' autoport='yes' listen='127.0.0.1'>
      <listen type='address' address='127.0.0.1'/>
      <image compression='off'/>
      <gl enable='no'/>
    </graphics>
    <sound model='ich9'/>
    <audio id='1' type='spice'/>
    <video>
      <model type='virtio' heads='1' primary='yes'/>
    </video>
    <redirdev bus='usb' type='spicevmc'/>
    <redirdev bus='usb' type='spicevmc'/>
    <watchdog model='itco' action='reset'/>
${balloonXml}
${shmemXml}
${vsockXml}
  </devices>
</domain>
`;
}

export function createBottle(opts: {
  name: string;
  backing_path: string;
  vcpus?: number;
  max_ram_mb?: number;
  cur_ram_mb?: number;
  enable_shmem?: boolean;
  shmem_mb?: number;
  enable_vsock?: boolean;
  enable_balloon?: boolean;
  enable_net?: boolean;
  enable_gatefs?: boolean;
  log?: LogFn;
}): BottleInfo {
  const name = opts.name.trim();
  if (!NAME_RE.test(name)) {
    throw new BackendError("名稱只允許英數字、底線、連字號（1–32 字元，開頭為英數字）");
  }
  if (PROTECTED_BOTTLES.has(name)) {
    throw new BackendError(`'${name}' 是保留名稱`);
  }
  const vm = `nt-${name}`;
  const img = join(LAYERS_DIR, `${name}.qcow2`);
  if (!isFile(opts.backing_path)) throw new BackendError(`找不到父層映像檔: ${opts.backing_path}`);
  if (existsSync(img)) throw new BackendError(`映像檔已存在: ${img}`);
  if (virshDominfo(vm) !== null) throw new BackendError(`Libvirt VM 已存在: ${vm}`);

  if (resolve(dirname(opts.backing_path)) === resolve(LAYERS_DIR)) {
    const parentVm = `nt-${basename(opts.backing_path, ".qcow2")}`;
    const pdi = virshDominfo(parentVm);
    if (pdi && pdi.State !== "shut off") {
      throw new BackendError(`父層 VM '${parentVm}' 目前為 ${pdi.State}，請先關機再建立分支`);
    }
  }

  mkdirSync(LAYERS_DIR, { recursive: true });
  opts.log?.(`建立 4KB cluster CoW qcow2: ${basename(img)} (backing=${basename(opts.backing_path)})`);
  runSync(["qemu-img", "create", "-f", "qcow2", "-o", "cluster_size=4k", "-F", "qcow2", "-b", opts.backing_path, img]);
  chmodSync(img, 0o664);
  runSync(["setfacl", "-m", "u:libvirt-qemu:rw", img], { check: false });

  const enableShmem = opts.enable_shmem ?? true;
  const shmemMb = opts.shmem_mb ?? 128;
  const enableVsock = opts.enable_vsock ?? true;
  const enableBalloon = opts.enable_balloon ?? true;
  const xml = buildDomainXml({
    vmName: vm,
    imgPath: img,
    vcpus: opts.vcpus ?? 4,
    maxRamMb: opts.max_ram_mb ?? 8192,
    curRamMb: opts.cur_ram_mb ?? 2048,
    enableShmem,
    shmemMb,
    enableVsock,
    enableBalloon,
    enableNet: opts.enable_net ?? true,
    enableGatefs: opts.enable_gatefs ?? false,
  });

  mkdirSync(RUN_DIR, { recursive: true });
  const xmlFile = join(RUN_DIR, `${vm}.xml`);
  writeFileSync(xmlFile, xml, "utf8");
  try {
    if (enableShmem) ensureShmemFile(`/dev/shm/${vm}-ivshmem`, shmemMb, opts.log);
    opts.log?.(`定義 Libvirt Q35 VM: ${vm} (IVSHMEM=${enableShmem ? shmemMb + "M" : "OFF"}, VSOCK=${enableVsock}, Balloon=${enableBalloon})`);
    runSync([...VIRSH, "define", xmlFile]);
  } catch (err) {
    try {
      unlinkSync(img);
    } catch {
      /* ignore */
    }
    throw err;
  } finally {
    try {
      unlinkSync(xmlFile);
    } catch {
      /* ignore */
    }
  }
  const found = listBottles().find((b) => b.name === name);
  if (!found) throw new BackendError(`建立後找不到 Bottle: ${name}`);
  return found;
}

export function deleteBottle(name: string, log?: LogFn): void {
  if (PROTECTED_BOTTLES.has(name)) throw new BackendError(`'${name}' 受保護，不可刪除`);
  const b = listBottles().find((x) => x.name === name);
  if (!b) throw new BackendError(`找不到 Bottle: ${name}`);
  if (b.children.length > 0) throw new BackendError(`無法刪除 '${name}'：子層 ${b.children.join(", ")} 依賴它`);

  unmountAny(name, log);
  stopBalloon(b.vm_name);
  stopAudioHost(name);

  if (b.state === "running") {
    log?.(`強制停止執行中的 ${b.vm_name} ...`);
    runSync([...VIRSH, "destroy", b.vm_name], { check: false });
  }
  if (b.managed_save) {
    runSync([...VIRSH, "managedsave-remove", b.vm_name], { check: false });
  }
  if (virshDominfo(b.vm_name) !== null) {
    log?.(`移除 Libvirt VM 定義 (含 NVRAM / TPM): ${b.vm_name}`);
    runSync([...VIRSH, "undefine", b.vm_name, "--nvram", "--tpm"]);
  }

  for (const p of [
    b.image,
    `${b.image}.nt-fs-conflicts`,
    `${b.image}.nt-fs-queue`,
    `${b.image}.nt-fs-writes`,
    `${b.image}.nt-swap`,
    `${b.image}.nt-reg-sync`,
    b.wineprefix,
  ]) {
    if (p && existsSync(p)) {
      rmSync(p, { recursive: true, force: true });
    }
  }
  deleteManifest(name);
  if (b.shmem_path && existsSync(b.shmem_path)) {
    try {
      unlinkSync(b.shmem_path);
    } catch {
      /* ignore */
    }
  }
  const mnt = mountDirFor(name);
  if (isDir(dirname(mnt)) && !isMountpoint(mnt)) {
    rmSync(dirname(mnt), { recursive: true, force: true });
  }
  log?.(`已刪除 Bottle '${name}'`);
}

export function resetBottle(name: string, log?: LogFn): void {
  if (PROTECTED_BOTTLES.has(name)) throw new BackendError(`'${name}' 受保護，不可重置`);
  const b = listBottles().find((x) => x.name === name);
  if (!b) throw new BackendError(`找不到 Bottle: ${name}`);
  if (b.children.length > 0) throw new BackendError(`無法重置 '${name}'：子層 ${b.children.join(", ")} 依賴它`);
  if (b.state !== "shut off") throw new BackendError(`'${b.vm_name}' 目前為 ${b.state}，請先完全關機再重置`);
  if (!b.backing) throw new BackendError(`'${name}' 沒有父層 backing image，無法重置`);

  unmountAny(name, log);
  for (const p of [
    b.image,
    `${b.image}.nt-fs-conflicts`,
    `${b.image}.nt-fs-queue`,
    `${b.image}.nt-fs-writes`,
    `${b.image}.nt-swap`,
    `${b.image}.nt-reg-sync`,
    b.wineprefix,
  ]) {
    if (p && existsSync(p)) {
      rmSync(p, { recursive: true, force: true });
    }
  }
  deleteManifest(name);
  runSync(["qemu-img", "create", "-f", "qcow2", "-o", "cluster_size=4k", "-F", "qcow2", "-b", b.backing, b.image]);
  chmodSync(b.image, 0o664);
  runSync(["setfacl", "-m", "u:libvirt-qemu:rw", b.image], { check: false });
  log?.(`已重置 '${name}' 回到乾淨父層 ${b.backing_name}`);
}

// ---- Storage mounts ----
function syncPlaceBookmark(name: string, mnt: string, present: boolean): void {
  if (!PENGUIN_PROVIDER_BIN || !isFile(PENGUIN_PROVIDER_BIN)) return;
  const cmd = [PENGUIN_PROVIDER_BIN, "places", present ? "add" : "remove", "--id", `bottle-${name}`, "--path", mnt];
  if (present) cmd.push("--label", `${name} (Windows C:)`, "--icon", "drive-harddisk");
  runSync(cmd, { check: false, timeoutMs: 5000 });
}

export function mountOffline(
  name: string,
  opts: { backend?: string; readonly?: boolean; no_2c?: boolean; log?: LogFn } = {},
): Record<string, unknown> {
  const backend = opts.backend ?? "auto";
  const b = listBottles().find((x) => x.name === name);
  if (!b) throw new BackendError(`找不到 Bottle: ${name}`);
  if (["running", "hibernated", "paused"].includes(b.state)) {
    throw new BackendError(`'${b.vm_name}' 目前為 ${b.state}；離線掛載僅限完全關機狀態（執行中/休眠中請用 Live nt-fs 掛載）`);
  }
  if (b.mountpoint) throw new BackendError(`已掛載於 ${b.mountpoint} (${b.mount_kind})`);

  const mnt = mountDirFor(name);
  mkdirSync(mnt, { recursive: true });
  const cmd = [LSW_BIN, "mount", "up", "--backend", backend, "--json"];
  if (opts.readonly) cmd.push("--ro");
  if (opts.no_2c) cmd.push("--no-2c");
  cmd.push(b.image, mnt);
  opts.log?.(`離線掛載 (${backend}): ${b.image} -> ${mnt}`);
  const r = runSync(cmd, { check: false, timeoutMs: 30000 });
  let j: Record<string, unknown>;
  try {
    j = JSON.parse(r.stdout) as Record<string, unknown>;
  } catch {
    j = { ok: false, error: (r.stderr || r.stdout).trim() };
  }
  if (!j.ok) throw new BackendError(String(j.error || "lsw mount up 失敗"));
  syncPlaceBookmark(name, mnt, true);
  opts.log?.(`掛載成功 (${String(j.backend)}): ${mnt}`);
  return j;
}

export function unmountOffline(
  name: string,
  opts: { keep_place?: boolean; log?: LogFn } = {},
): Record<string, unknown> {
  const b = listBottles().find((x) => x.name === name);
  if (!b) throw new BackendError(`找不到 Bottle: ${name}`);
  const target = b.mountpoint || b.image;
  opts.log?.(`卸載離線掛載: ${target}`);
  const r = runSync([LSW_BIN, "mount", "down", "--json", target], { check: false, timeoutMs: 45000 });
  let j: Record<string, unknown>;
  try {
    j = JSON.parse(r.stdout) as Record<string, unknown>;
  } catch {
    j = { ok: false, error: (r.stderr || r.stdout).trim() };
  }
  if (!j.ok) throw new BackendError(String(j.error || "lsw mount down 失敗"));
  if (!opts.keep_place) syncPlaceBookmark(name, b.mountpoint || mountDirFor(name), false);
  const n2c = Array.isArray(j.recorded_2c) ? j.recorded_2c.length : 0;
  opts.log?.(`卸載完成${n2c ? `（2c 審核記錄了 ${n2c} 筆 C:\\Windows 變更）` : ""}`);
  return j;
}

export async function deployNtFsAgent(
  vm: string,
  vsockPort: number,
  accessMode = "user",
  log?: LogFn,
): Promise<void> {
  if (!isFile(NT_FS_AGENT)) throw new BackendError(`找不到 ${NT_FS_AGENT}，請先編譯 storage/nt-fs`);
  const localSz = statSync(NT_FS_AGENT).size;
  log?.(`檢查並啟動 Guest 端 nt-fs-agent.exe (-p ${vsockPort} -T ${accessMode}) ...`);
  const [, out] = await qgaPowershell(
    vm,
    `
Stop-Process -Name nt-fs-agent -Force -EA SilentlyContinue
New-Item -ItemType Directory -Force -Path C:\\nt-seamless | Out-Null
if (Test-Path C:\\nt-seamless\\nt-fs-agent.exe) { (Get-Item C:\\nt-seamless\\nt-fs-agent.exe).Length } else { 0 }
`,
  );
  const lines = out.trim().split(/\r?\n/);
  const remoteSz = lines.length ? Number(lines[lines.length - 1].trim()) || 0 : 0;
  if (remoteSz !== localSz) {
    log?.(`上傳最新版 nt-fs-agent.exe (${localSz} B) -> ${vm}:C:\\nt-seamless\\nt-fs-agent.exe`);
    qgaUploadFile(vm, NT_FS_AGENT, "C:\\nt-seamless\\nt-fs-agent.exe");
  }
  await qgaPowershell(
    vm,
    `Start-Process -FilePath 'C:\\nt-seamless\\nt-fs-agent.exe' -ArgumentList '-p','${vsockPort}','-T','${accessMode}' -WindowStyle Hidden`,
  );
}

export function unmountLive(name: string, opts: { keep_place?: boolean; log?: LogFn } = {}): void {
  const mnt = mountDirFor(name);
  if (!isMountpoint(mnt)) return;
  opts.log?.(`卸載 Live nt-fs-host: ${mnt}`);
  const r = runSync(["fusermount3", "-u", mnt], { check: false, timeoutMs: 10000 });
  if (r.returncode !== 0) {
    throw new BackendError(`卸載 ${mnt} 失敗（可能有程式仍在使用中）: ${r.stderr.trim()}`);
  }
  killPids(pgrepPids(`nt-fs-host.*${mnt}`));
  if (!opts.keep_place) syncPlaceBookmark(name, mnt, false);
}

export function unmountAny(name: string, log?: LogFn): void {
  const b = listBottles().find((x) => x.name === name);
  if (!b || !b.mountpoint) return;
  if (b.mount_kind === "ntfs3" || b.mount_kind === "disk") unmountOffline(name, { log });
  else unmountLive(name, { log });
}

export async function mountLive(name: string, accessMode = "user", log?: LogFn): Promise<string> {
  const b = listBottles().find((x) => x.name === name);
  if (!b) throw new BackendError(`找不到 Bottle: ${name}`);
  if (b.state !== "running") throw new BackendError(`'${b.vm_name}' 目前不是執行中 (${b.state})，無法進行 Live 掛載`);
  if (b.mount_kind === "ntfs3" || b.mount_kind === "disk") {
    throw new BackendError(`目前為離線掛載 (${b.mount_kind})，請先卸載`);
  }
  const cid = b.vsock_cid;
  if (!cid) throw new BackendError(`'${b.vm_name}' 沒有啟用 VirtIO-VSOCK CID`);

  const vport = vsockPortFor(name);
  const mnt = mountDirFor(name);
  mkdirSync(mnt, { recursive: true });

  if (isMountpoint(mnt)) {
    try {
      unmountLive(name, { log });
    } catch (e) {
      log?.(`提示：掛載點使用中，保留現有 nt-fs-host 僅重啟 Windows 端 agent（${e instanceof Error ? e.message : String(e)}）`);
    }
  }

  if (!isMountpoint(mnt)) {
    mkdirSync(RUN_DIR, { recursive: true });
    const logPath = join(RUN_DIR, `nt-fs-host-${name}.log`);
    log?.(`啟動 Live nt-fs-host (VSOCK cid=${cid}, port=${vport}) -> ${mnt}`);
    spawnDetached(
      [NT_FS_HOST, "-d", b.image, "-p", String(vport), "-c", String(cid), "-T", accessMode, mnt, "-f"],
      { logPath },
    );
    const deadline = Date.now() + 5000;
    while (!isMountpoint(mnt) && Date.now() < deadline) await Bun.sleep(100);
    if (!isMountpoint(mnt)) throw new BackendError(`nt-fs-host 未能掛載 ${mnt}，請檢查 ${logPath}`);
  }

  if (!(await qgaWait(b.vm_name, 20))) {
    throw new BackendError(`等待 ${b.vm_name} QEMU Guest Agent 逾時`);
  }
  await deployNtFsAgent(b.vm_name, vport, accessMode, log);

  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    const rs = runSync([NT_FS_HOST, "--status", mnt], { check: false, timeoutMs: 3000 });
    if (rs.stdout.includes("Windows serves")) {
      syncPlaceBookmark(name, mnt, true);
      log?.(`Live C:\\ 連線完成 (-T ${accessMode}): ${mnt}`);
      return mnt;
    }
    await Bun.sleep(300);
  }
  syncPlaceBookmark(name, mnt, true);
  log?.(`nt-fs-host 已掛載於 ${mnt}（等待 Windows 端連線中）`);
  return mnt;
}

// ---- Audio Host & RT ----
export function getAudioRtStatus(): Record<string, unknown> {
  const out: Record<string, unknown> = {
    ok: false,
    can_rt: false,
    tested_prio: 50,
    rlimit_rtprio: 0,
    memlock_unlimited: false,
  };
  if (isFile(NT_AUDIO_HOST)) {
    const r = runSync([NT_AUDIO_HOST, "--check-rt"], { check: false, timeoutMs: 3000 });
    if (r.returncode === 0) {
      try {
        const j = JSON.parse(r.stdout) as Record<string, unknown>;
        if (j.ok) Object.assign(out, j);
      } catch {
        /* ignore */
      }
    }
  }
  return out;
}

function hdaStatusFileFor(name: string): string {
  return join(RUN_DIR, `hda-${name}.json`);
}

function hdaPidsFor(name: string): number[] {
  return pgrepPids(`nt-hda-host.*--name nt-hda-${name}\\b`);
}

function findPciBridgeBus(vmName: string): string | null {
  const r = runSync([...VIRSH, "dumpxml", vmName], { check: false, timeoutMs: 10000 });
  if (r.returncode !== 0) return null;
  const m = r.stdout.match(/<controller\s+type=['"]pci['"][^>]*index=['"](\d+)['"][^>]*model=['"]pcie-to-pci-bridge['"]/);
  if (m) return `pci.${m[1]}`;
  const m2 = r.stdout.match(/<controller\s+type=['"]pci['"][^>]*model=['"]pcie-to-pci-bridge['"][^>]*index=['"](\d+)['"]/);
  return m2 ? `pci.${m2[1]}` : null;
}

function listAudioSinks(): { default_sink: string; sinks: Array<{ name: string; label: string; is_default: boolean }> } {
  const sinks: Array<{ name: string; label: string; is_default: boolean }> = [];
  let defaultSink = "";
  const dr = runSync(["pactl", "get-default-sink"], { check: false, timeoutMs: 2000 });
  if (dr.returncode === 0) defaultSink = dr.stdout.trim();

  const lr = runSync(["pactl", "list", "sinks"], { check: false, timeoutMs: 2500 });
  if (lr.returncode === 0) {
    let curName = "";
    let curDesc = "";
    const flush = () => {
      if (!curName) return;
      const isDef = curName === defaultSink;
      const nice = curDesc || curName;
      sinks.push({
        name: curName,
        label: isDef ? `${nice} (${curName}・目前預設)` : `${nice} (${curName})`,
        is_default: isDef,
      });
      curName = "";
      curDesc = "";
    };
    for (const ln of lr.stdout.split(/\r?\n/)) {
      if (/^Sink #\d+/.test(ln)) {
        flush();
      } else {
        const mn = ln.match(/^\s*Name:\s*(.+)$/);
        if (mn) curName = mn[1].trim();
        const md = ln.match(/^\s*Description:\s*(.+)$/);
        if (md) curDesc = md[1].trim();
      }
    }
    flush();
  }
  return { default_sink: defaultSink, sinks };
}

export function getAudioStatus(b: BottleInfo): Record<string, unknown> {
  const m = loadOrInitManifest(b.name, { image: b.image, backing: b.backing });
  const sinkInfo = listAudioSinks();
  const out: Record<string, unknown> = {
    ok: true,
    mode: m.audio_engine || "ivshmem",
    initialized: false,
    agent_alive: false,
    host_alive: false,
    rt_enabled: false,
    rt_prio: 0,
    can_rt: true,
    hda_available: isFile(NT_HDA_HOST),
    pref_engine: m.audio_engine || "ivshmem",
    pref_hda_slots: m.audio_hda_slots || 1,
    pref_hda_backend: m.audio_hda_backend || "pulse",
    pref_hda_target: m.audio_hda_target || "auto",
    default_sink: sinkInfo.default_sink,
    sinks: sinkInfo.sinks,
    pref_backend: m.audio_backend,
    pref_mic_mode: m.audio_mic_mode,
    pref_latency_ms: m.audio_latency_ms,
  };

  // Prefer live nt-hda-host telemetry if running
  const hdaPids = hdaPidsFor(b.name);
  if (hdaPids.length > 0) {
    out.mode = "hda";
    out.host_alive = true;
    const sf = hdaStatusFileFor(b.name);
    if (isFile(sf)) {
      try {
        const j = JSON.parse(readFileSync(sf, "utf8")) as Record<string, unknown>;
        if (j.ok) Object.assign(out, j, { mode: "hda", host_alive: true });
      } catch {
        /* ignore */
      }
    }
  } else if (b.shmem_path && existsSync(b.shmem_path) && isFile(NT_AUDIO_HOST)) {
    const r = runSync([NT_AUDIO_HOST, "--status", b.shmem_path], { check: false, timeoutMs: 3000 });
    if (r.returncode === 0) {
      try {
        const j = JSON.parse(r.stdout) as Record<string, unknown>;
        if (j.ok) Object.assign(out, j, { mode: "ivshmem" });
      } catch {
        /* ignore */
      }
    }
  }
  if (!out.rt_enabled) {
    const rt = getAudioRtStatus();
    if (rt.ok) {
      out.can_rt = Boolean(rt.can_rt);
      out.rlimit_rtprio = Number(rt.rlimit_rtprio ?? 0);
    }
  }
  return out;
}

function listNthdaIds(vmName: string): string[] {
  const r = runSync([...VIRSH, "qemu-monitor-command", "--hmp", vmName, "info pci"], {
    check: false,
    timeoutMs: 5000,
  });
  if (r.returncode !== 0) return [];
  const ids: string[] = [];
  for (const m of r.stdout.matchAll(/id "(nthda\d+)"/g)) {
    ids.push(m[1]);
  }
  return ids;
}

function pickFreeNthdaSlot(vmName: string): { id: string; addr: string } {
  const used = new Set(listNthdaIds(vmName));
  // Use SHPC slots 0x2..0x1f (never 0x0, which is non-SHPC, and 0x1 is shmem0)
  for (let i = 1; i <= 28; i++) {
    const id = `nthda${i}`;
    if (!used.has(id)) {
      return { id, addr: `0x${(i + 1).toString(16)}` };
    }
  }
  return { id: "nthda1", addr: "0x2" };
}

export async function stopAudioHost(name: string, log?: LogFn): Promise<void> {
  const pids = pgrepPids(`nt-audio-host.*--name ${name}\\b`);
  if (pids.length > 0) {
    log?.(`停止低延遲音訊服務 (IVSHMEM ${name}, pid=${pids.join(",")})`);
    killPids(pids);
    await Bun.sleep(150);
  }

  const hpids = hdaPidsFor(name);
  const vmName = `nt-${name}`;
  const pciIds = listNthdaIds(vmName);
  if (hpids.length > 0 || pciIds.length > 0) {
    log?.(`熱拔除虛擬 Intel HDA 音效卡 (${vmName}, pid=${hpids.join(",") || "pci"}, ids=${pciIds.join(",") || "nthda1"}) ...`);
    for (const id of pciIds) {
      runSync(
        [...VIRSH, "qemu-monitor-command", vmName, JSON.stringify({ execute: "device_del", arguments: { id } })],
        { check: false, timeoutMs: 8000 },
      );
    }
    const deadline = Date.now() + 6000;
    while (Date.now() < deadline && (hdaPidsFor(name).length > 0 || listNthdaIds(vmName).some((id) => id !== "nthda0"))) {
      await Bun.sleep(200);
    }
    const rem = hdaPidsFor(name);
    if (rem.length > 0) {
      killPids(rem);
      await Bun.sleep(200);
    }
    await Bun.sleep(800);
  }
  const sf = hdaStatusFileFor(name);
  if (existsSync(sf)) {
    try {
      unlinkSync(sf);
    } catch {
      /* ignore */
    }
  }
}

export async function ensureAudioHost(
  name: string,
  opts: {
    engine?: string;
    hda_slots?: number;
    hda_backend?: string;
    hda_target?: string;
    backend?: string;
    mic_mode?: string;
    latency_ms?: number;
    restart?: boolean;
    log?: LogFn;
  } = {},
): Promise<Record<string, unknown>> {
  const b = listBottles().find((x) => x.name === name);
  if (!b) throw new BackendError(`找不到 Bottle: ${name}`);

  const m = loadOrInitManifest(b.name, { image: b.image, backing: b.backing });
  if (opts.engine !== undefined && (opts.engine === "hda" || opts.engine === "ivshmem")) {
    m.audio_engine = opts.engine;
  }
  if (opts.hda_slots !== undefined) {
    const sl = Math.max(1, Math.min(15, Math.floor(Number(opts.hda_slots) || 1)));
    m.audio_hda_slots = sl;
  }
  if (opts.hda_backend !== undefined && (opts.hda_backend === "pulse" || opts.hda_backend === "jack")) {
    m.audio_hda_backend = opts.hda_backend;
  }
  if (opts.hda_target !== undefined && opts.hda_target.trim()) {
    m.audio_hda_target = opts.hda_target.trim();
  }
  if (opts.backend !== undefined) m.audio_backend = opts.backend;
  if (opts.mic_mode !== undefined) m.audio_mic_mode = opts.mic_mode;
  if (opts.latency_ms !== undefined) m.audio_latency_ms = Number(opts.latency_ms);
  saveManifest(m);

  // ---- Engine: nt-hda v2 (Out-of-process Word-Clock Intel HDA over QEMU x-pci-proxy-dev) ----
  if (m.audio_engine === "hda") {
    if (b.state !== "running") {
      throw new BackendError(`'${b.vm_name}' 尚未開機，請先開機後再熱插拔 nt-hda 虛擬音效卡`);
    }
    if (!isFile(NT_HDA_HOST)) {
      throw new BackendError(`找不到 ${NT_HDA_HOST}，請先執行 make nt-hda-host`);
    }
    const wantBk = m.audio_hda_backend || "pulse";
    const wantTarget = m.audio_hda_target || "auto";
    const existingHda = hdaPidsFor(name);
    if (existingHda.length > 0) {
      const curSt = getAudioStatus(b);
      const sameSlots = Number(curSt.slots ?? 0) === (m.audio_hda_slots || 1);
      const sameBk = String(curSt.hda_backend ?? "") === wantBk;
      const curTarget = String(curSt.target_sink ?? "");
      const sameTarget =
        wantTarget === "auto"
          ? (curTarget === String(curSt.default_sink ?? "") || curTarget === "auto" || curTarget === "default")
          : curTarget === wantTarget;
      if (Boolean(curSt.agent_alive) && sameSlots && sameBk && sameTarget) {
        opts.log?.(`nt-hda 虛擬音效卡已在線且設定一致 (${name}, ${wantBk}, target=${curTarget}, slots=${m.audio_hda_slots})，無需重複熱拔插`);
        return curSt;
      }
      if (!opts.restart) {
        opts.log?.(`nt-hda 虛擬音效卡運作中 (${name}, slots=${m.audio_hda_slots})`);
        return curSt;
      }
    }
    // Stop v1 IVSHMEM host and any previous nt-hda instance cleanly
    await stopAudioHost(name, opts.log);

    const bridgeBus = findPciBridgeBus(b.vm_name);
    if (!bridgeBus) {
      throw new BackendError(
        `${b.vm_name} 缺少 pcie-to-pci-bridge 匯流排，無法熱插拔 nt-hda（請確認已啟用 IVSHMEM 或加入 pcie-to-pci-bridge）`,
      );
    }
    mkdirSync(RUN_DIR, { recursive: true });
    const logPath = join(RUN_DIR, `hda-${name}.log`);
    const statusFile = hdaStatusFileFor(name);
    const slot = pickFreeNthdaSlot(b.vm_name);
    const pwJack = Bun.which("pw-jack");
    const cmd: string[] = [];
    if (wantBk === "jack" && pwJack) cmd.push(pwJack);
    cmd.push(
      NT_HDA_HOST,
      "--virsh", b.vm_name,
      "--bus", bridgeBus,
      "--addr", slot.addr,
      "--id", slot.id,
      "--slots", String(m.audio_hda_slots || 1),
      "--backend", wantBk,
      "--target", wantTarget,
      "--name", `nt-hda-${name}`,
      "--status-file", statusFile,
    );
    opts.log?.(`熱插拔 nt-hda v2 (${wantBk}, target=${wantTarget}, bus=${bridgeBus}@${slot.addr}, id=${slot.id}, slots=${m.audio_hda_slots}) ...`);
    spawnDetached(cmd, { logPath });

    // Wait up to 4s for nt-hda-host to lock PipeWire-JACK and Windows hdaudio.sys to enumerate
    const deadline = Date.now() + 4000;
    while (Date.now() < deadline) {
      await Bun.sleep(250);
      if (isFile(statusFile)) {
        try {
          const j = JSON.parse(readFileSync(statusFile, "utf8")) as Record<string, unknown>;
          if (j.agent_alive) break;
        } catch {
          /* keep waiting */
        }
      }
    }
    if (hdaPidsFor(name).length === 0) {
      let detail = "";
      try {
        detail = readFileSync(logPath, "utf8").trim().split("\n").slice(-4).join(" | ");
      } catch {
        /* ignore */
      }
      throw new BackendError(`nt-hda-host 啟動失敗${detail ? `: ${detail}` : ""}`);
    }
    return getAudioStatus(b);
  }

  // ---- Engine: nt-audio v1 (IVSHMEM WASAPI Ring Buffer) ----
  if (!isFile(NT_AUDIO_HOST)) throw new BackendError(`找不到 ${NT_AUDIO_HOST}，請先執行 make audio/nt-audio-host`);
  if (!b.shmem_path || !existsSync(b.shmem_path)) {
    throw new BackendError(`找不到 IVSHMEM 共享記憶體 (${b.shmem_path || "未啟用"})，請先開機`);
  }

  // If switching away from nt-hda, hot-unplug it first
  if (hdaPidsFor(name).length > 0) {
    await stopAudioHost(name, opts.log);
  }

  const pids = pgrepPids(`nt-audio-host.*--name ${name}\\b`);
  if (pids.length > 0 && !opts.restart) {
    runSync([NT_AUDIO_HOST, "--set-mic", m.audio_mic_mode, "--shm", b.shmem_path], { check: false, timeoutMs: 5000 });
    opts.log?.(`音訊服務執行中，已套用麥克風模式：${m.audio_mic_mode}`);
    return getAudioStatus(b);
  }
  if (pids.length > 0) await stopAudioHost(name, opts.log);
  if (!canRW(b.shmem_path)) {
    throw new BackendError(`${b.shmem_path} 權限不足，請點左下角「更新掛載 helper」修復 IVSHMEM 權限`);
  }

  mkdirSync(RUN_DIR, { recursive: true });
  const logPath = join(RUN_DIR, `audio-${name}.log`);
  const cmd = [
    NT_AUDIO_HOST,
    "--shm", b.shmem_path,
    "--name", name,
    "--backend", m.audio_backend,
    "--mic", m.audio_mic_mode,
  ];
  if (m.audio_latency_ms > 0) cmd.push("--latency-ms", String(m.audio_latency_ms));
  opts.log?.(`啟動低延遲 IVSHMEM 音訊橋: ${cmd.slice(1).join(" ")}`);
  spawnDetached(cmd, { logPath });
  await Bun.sleep(350);
  return getAudioStatus(b);
}

export async function authorizeAudioRt(name?: string, log?: LogFn): Promise<Record<string, unknown>> {
  if (!isFile(NT_AUDIO_INSTALL_RT)) throw new BackendError(`找不到 RT 授權腳本: ${NT_AUDIO_INSTALL_RT}`);
  const user = process.env.USER || "";
  const pkexec = Bun.which("pkexec");
  if (pkexec) {
    log?.(`透過 pkexec 請求授權啟用 SCHED_FIFO 即時音訊排程: ${NT_AUDIO_INSTALL_RT}`);
    const r = runSync([pkexec, NT_AUDIO_INSTALL_RT, user, NT_AUDIO_HOST], {
      check: false,
      timeoutMs: 180000,
      env: envCopy({ DISPLAY: process.env.DISPLAY || ":0" }),
    });
    if (r.returncode === 0) {
      if (r.stdout.trim()) log?.(r.stdout.trim());
      if (name && pgrepPids(`nt-audio-host.*--name ${name}\\b`).length > 0) {
        await ensureAudioHost(name, { restart: true, log });
      }
      return { ok: true, method: "pkexec", ...getAudioRtStatus() };
    }
    const err = (r.stderr || r.stdout || "").trim();
    if (r.returncode === 126 || err.toLowerCase().includes("dismissed")) {
      throw new BackendError("已取消 RT 授權");
    }
    log?.(`pkexec 無法完成授權 (${err || `rc=${r.returncode}`})，改開啟系統終端機執行 sudo ...`);
  }
  const qScript = "'" + NT_AUDIO_INSTALL_RT.replaceAll("'", "'\\''") + "'";
  const qUser = "'" + user.replaceAll("'", "'\\''") + "'";
  const qBin = "'" + NT_AUDIO_HOST.replaceAll("'", "'\\''") + "'";
  const cmd = `sudo ${qScript} ${qUser} ${qBin}; rc=$?; echo ''; if [ $rc -eq 0 ]; then echo 'RT 授權完成！'; else echo "失敗 (rc=$rc)"; fi; read -rp '按 Enter 關閉視窗...' _`;
  const term = launchInTerminal(cmd);
  log?.(`已開啟終端機 (${term}) 執行 RT 音訊授權腳本`);
  return { ok: true, method: "terminal", terminal: term };
}

// ---- VM Lifecycle ----
export async function startBottle(
  name: string,
  opts: {
    gpu?: string;
    access_mode?: string;
    auto_mount_live?: boolean;
    switchRunnerFn?: (name: string, target: string, o: Record<string, unknown>) => Promise<unknown>;
    log?: LogFn;
  } = {},
): Promise<void> {
  const gpu = opts.gpu ?? "nvidia";
  const accessMode = opts.access_mode ?? "user";
  const autoMountLive = opts.auto_mount_live ?? true;
  const b = listBottles().find((x) => x.name === name);
  if (!b) throw new BackendError(`找不到 Bottle: ${name}`);
  if (b.children.length > 0) throw new BackendError(`拒絕啟動 '${b.vm_name}'：子層 ${b.children.join(", ")} 依賴它！`);
  if (b.state === "running") {
    opts.log?.(`'${b.vm_name}' 已在執行中`);
    return;
  }

  if (b.runner === "wine" || b.wine_active) {
    if (opts.switchRunnerFn) {
      await opts.switchRunnerFn(name, "realnt", { sync_registry: true, keep_place: autoMountLive, log: opts.log });
    }
  } else if (b.mount_kind === "ntfs3" || b.mount_kind === "disk") {
    unmountOffline(name, { keep_place: autoMountLive, log: opts.log });
  }

  const wakingFromHibernate = b.managed_save;
  const mnt = mountDirFor(name);
  if (wakingFromHibernate && isMountpoint(mnt)) {
    opts.log?.("通知 nt-fs-host 釋放 qcow2 鎖定 (--release)，準備喚醒 Windows ...");
    const rr = runSync([NT_FS_HOST, "--release", mnt], { check: false, timeoutMs: 15000 });
    if (rr.returncode !== 0) {
      throw new BackendError(`nt-fs-host --release 失敗: ${(rr.stderr || rr.stdout).trim()}`);
    }
  }

  if (b.shmem_path && b.shmem_mb) ensureShmemFile(b.shmem_path, b.shmem_mb, opts.log);
  await ensureVkHost(gpu, opts.log);

  opts.log?.(`${wakingFromHibernate ? "喚醒休眠中的" : "開機"} ${b.vm_name} ...`);
  runSync([...VIRSH, "start", b.vm_name], { timeoutMs: 60000 });

  if (b.has_balloon) ensureBalloon(b.vm_name, opts.log);
  if (b.shmem_path && existsSync(b.shmem_path)) {
    try {
      await ensureAudioHost(name, { log: opts.log });
    } catch (e) {
      opts.log?.(`提示：自動啟動低延遲音訊失敗：${e instanceof Error ? e.message : String(e)}`);
    }
  }

  if (autoMountLive && b.has_vsock) {
    if (wakingFromHibernate && isMountpoint(mnt)) {
      opts.log?.("等待休眠喚醒後的 nt-fs-agent 自動重連與佇列重播 ...");
      const deadline = Date.now() + 15000;
      while (Date.now() < deadline) {
        const rs = runSync([NT_FS_HOST, "--status", mnt], { check: false, timeoutMs: 3000 });
        if (rs.stdout.includes("Windows serves")) {
          opts.log?.("休眠喚醒完成！nt-fs-agent 已重連並同步佇列。");
          return;
        }
        await Bun.sleep(400);
      }
      if (await qgaWait(b.vm_name, 10)) {
        await deployNtFsAgent(b.vm_name, vsockPortFor(name), accessMode, opts.log);
      }
    } else {
      opts.log?.("等待 Windows QEMU Guest Agent 就緒 ...");
      if (await qgaWait(b.vm_name, 60)) {
        try {
          const pend = regGetPendingSync(b.image);
          if (pend.has_pending) {
            opts.log?.(`偵測到 Wine 模式的登錄檔變更（${pend.stats.keys_modified ?? 0} 鍵），自動同步回 RealNT (${b.vm_name}) ...`);
            const res = regApplyPendingSync(b.image, b.vm_name);
            const m = loadOrInitManifest(name, { image: b.image });
            m.last_reg_sync_at = Math.floor(Date.now() / 1000);
            saveManifest(m);
            opts.log?.(`已套用 ${String(res.keys_imported ?? 0)} 個登錄檔機碼到 ${b.vm_name}`);
          }
        } catch (e) {
          opts.log?.(`提示：自動套用 Wine 登錄檔變更失敗：${e instanceof Error ? e.message : String(e)}`);
        }
        await mountLive(name, accessMode, opts.log);
      } else {
        opts.log?.("提示：QGA 尚未回應（可能還在開機），稍後可在「檔案」頁手動掛載 C:\\");
      }
    }
  }
}

export async function hibernateBottle(name: string, log?: LogFn): Promise<void> {
  const b = listBottles().find((x) => x.name === name);
  if (!b) throw new BackendError(`找不到 Bottle: ${name}`);
  if (b.state !== "running") throw new BackendError(`'${b.vm_name}' 目前不是執行中 (${b.state})，無法休眠`);

  const mnt = mountDirFor(name);
  if (isMountpoint(mnt) && b.mount_kind === "live") {
    log?.("執行 nt-fs-host --suspend（ETW inuse 快照 + 切換休眠佇列/時空分裂模式）...");
    const rs = runSync([NT_FS_HOST, "--suspend", mnt], { check: false, timeoutMs: 30000 });
    if (rs.returncode !== 0) {
      throw new BackendError(`nt-fs-host --suspend 失敗: ${(rs.stderr || rs.stdout).trim()}`);
    }
  }
  stopBalloon(b.vm_name);
  await stopAudioHost(name);
  log?.(`正在休眠 ${b.vm_name} (virsh managedsave，保存記憶體與裝置狀態) ...`);
  try {
    runSync([...VIRSH, "managedsave", b.vm_name], { timeoutMs: 120000 });
  } catch (err) {
    if (isMountpoint(mnt) && b.mount_kind === "live") {
      runSync([NT_FS_HOST, "--release", mnt], { check: false, timeoutMs: 10000 });
    }
    if (b.has_balloon) ensureBalloon(b.vm_name);
    throw err;
  }
  log?.(`'${b.vm_name}' 已進入休眠！RAM 已釋放，且 C:\\ 仍可透過休眠佇列/3D 時空分裂操作。`);
}

export async function shutdownBottle(
  name: string,
  opts: { force?: boolean; auto_mount_offline?: boolean; log?: LogFn } = {},
): Promise<void> {
  const force = opts.force ?? false;
  const autoMountOffline = opts.auto_mount_offline ?? true;
  const b = listBottles().find((x) => x.name === name);
  if (!b) throw new BackendError(`找不到 Bottle: ${name}`);

  stopBalloon(b.vm_name);
  await stopAudioHost(name);

  if (b.state === "hibernated") {
    if (!force) {
      throw new BackendError(`'${b.vm_name}' 目前在休眠中；請先「喚醒」再正常關機，或用「強制斷電」丟棄休眠狀態`);
    }
    opts.log?.(`丟棄 ${b.vm_name} 休眠狀態 (managedsave-remove) ...`);
    runSync([...VIRSH, "managedsave-remove", b.vm_name]);
    unmountAny(name, opts.log);
    return;
  }
  if (b.state !== "running") {
    opts.log?.(`'${b.vm_name}' 已經是 ${b.state}`);
    return;
  }
  if (force) {
    opts.log?.(`強制斷電 ${b.vm_name} (virsh destroy) ...`);
    runSync([...VIRSH, "destroy", b.vm_name], { timeoutMs: 30000 });
  } else {
    opts.log?.(`傳送正常關機訊號給 ${b.vm_name} ...`);
    runSync([...VIRSH, "shutdown", b.vm_name, "--mode", "acpi"], { check: false, timeoutMs: 10000 });
    if (qgaPing(b.vm_name)) {
      try {
        qgaExecRaw(
          b.vm_name,
          { execute: "guest-exec", arguments: { path: "shutdown.exe", arg: ["/s", "/t", "0"] } },
          5000,
        );
      } catch {
        /* ignore; ACPI signal already sent */
      }
    }
    const deadline = Date.now() + 60000;
    let off = false;
    while (Date.now() < deadline) {
      const di = virshDominfo(b.vm_name);
      if (di && di.State === "shut off") {
        off = true;
        break;
      }
      await Bun.sleep(1000);
    }
    if (!off) {
      opts.log?.("等待關機超過 60 秒，Windows 可能仍在關機中");
      return;
    }
  }

  const handoffOffline = !force && autoMountOffline;
  let unmountedOk = true;
  try {
    unmountLive(name, { keep_place: handoffOffline, log: opts.log });
  } catch (e) {
    unmountedOk = false;
    opts.log?.(`提示：${e instanceof Error ? e.message : String(e)}`);
  }
  if (handoffOffline && unmountedOk) {
    try {
      mountOffline(name, { backend: "auto", log: opts.log });
    } catch (e) {
      syncPlaceBookmark(name, mountDirFor(name), false);
      opts.log?.(`提示：關機後自動切換離線掛載略過（${e instanceof Error ? e.message : String(e)}）`);
    }
  }
  opts.log?.(`'${b.vm_name}' 已關機`);
}

// ---- RAIL / Unix control socket / Browser Wizard ----
function sendUnixCtl(sockPath: string, payload: string, timeoutMs = 1500): Promise<boolean> {
  return new Promise((res) => {
    if (!existsSync(sockPath)) {
      res(false);
      return;
    }
    let done = false;
    const finish = (ok: boolean) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try {
        sock.destroy();
      } catch {
        /* ignore */
      }
      res(ok);
    };
    const sock = createConnection(sockPath);
    const timer = setTimeout(() => finish(false), timeoutMs);
    sock.on("error", () => finish(false));
    sock.on("connect", () => {
      sock.write(payload);
    });
    sock.on("data", (buf) => {
      finish(buf.toString("utf8").trim() === "OK");
    });
    sock.on("end", () => finish(false));
  });
}

export async function sendRailCtl(name: string, line: string): Promise<boolean> {
  const b = listBottles().find((x) => x.name === name);
  if (!b || b.state !== "running") return false;
  const ip = b.ip || getVmIp(b.vm_name);
  const rdir = process.env.XDG_RUNTIME_DIR || "/tmp";
  const cands: string[] = [];
  if (b.vsock_cid && b.vsock_cid > 0) cands.push(join(rdir, `nt-rail-vsock-${b.vsock_cid}.sock`));
  if (ip) cands.push(join(rdir, `nt-rail-${ip}.sock`));
  const payload = line.replace(/\n$/, "") + "\n";
  for (const sockPath of cands) {
    if (await sendUnixCtl(sockPath, payload)) return true;
  }
  return false;
}

export async function launchRailApp(
  name: string,
  appExe: string,
  opts: {
    app_args?: string;
    gpu?: string;
    use_shm?: boolean;
    use_vsock_video?: boolean;
    cursor_park?: string;
    rdp_transport?: string;
    user?: string;
    password?: string;
    log?: LogFn;
  } = {},
): Promise<number> {
  const b = listBottles().find((x) => x.name === name);
  if (!b) throw new BackendError(`找不到 Bottle: ${name}`);
  if (b.state !== "running") throw new BackendError(`'${b.vm_name}' 尚未開機（目前為 ${b.state}）`);
  if (!isFile(NT_RAIL_CLIENT)) throw new BackendError(`找不到 ${NT_RAIL_CLIENT}`);

  const gpu = opts.gpu ?? "nvidia";
  const useShm = opts.use_shm ?? true;
  const useVsockVideo = opts.use_vsock_video ?? true;
  const cursorPark = opts.cursor_park ?? "monitor";
  const appArgs = (opts.app_args ?? "").trim();
  const user = opts.user ?? "dev";
  const password = opts.password ?? "dev";

  await ensureVkHost(gpu, opts.log);
  if (b.has_balloon) ensureBalloon(b.vm_name, opts.log);

  let mode = (opts.rdp_transport ?? "auto").trim().toLowerCase();
  if (!["auto", "vsock", "tcp"].includes(mode)) mode = "auto";
  const ip = b.ip || getVmIp(b.vm_name);
  const cid = b.vsock_cid ?? 0;

  if (appExe) {
    const rdir = process.env.XDG_RUNTIME_DIR || "/tmp";
    const cands: string[] = [];
    if ((mode === "auto" || mode === "vsock") && cid > 0) cands.push(join(rdir, `nt-rail-vsock-${cid}.sock`));
    if ((mode === "auto" || mode === "tcp") && ip) cands.push(join(rdir, `nt-rail-${ip}.sock`));
    for (const sockPath of cands) {
      if (await sendUnixCtl(sockPath, `EXEC\t${appExe}\t${appArgs}\n`)) {
        opts.log?.(`已透過現有 RAIL 連線秒開（零閃屏）: ${appExe} ${appArgs}`);
        return 0;
      }
    }
  }

  let useVsockRdp = false;
  if (mode === "vsock") {
    if (cid <= 0 || !probeVsockRdp(cid)) {
      throw new BackendError(
        `AF_VSOCK 本機轉發通道未就緒（cid=${cid}, port=3389）；請確認已部署 nt-vsock-rdp.exe 或改選「自動 / RDP 模式」`,
      );
    }
    useVsockRdp = true;
  } else if (mode === "tcp") {
    useVsockRdp = false;
  } else {
    useVsockRdp = cid > 0 && probeVsockRdp(cid);
  }

  let args: string[];
  let transportDesc: string;
  if (useVsockRdp) {
    args = [NT_RAIL_CLIENT, "--vsock-cid", String(cid), "--user", user, "--pass", password];
    transportDesc = `AF_VSOCK cid=${cid}`;
  } else {
    if (!ip) {
      throw new BackendError(`尚無法取得 ${b.vm_name} IP 且 AF_VSOCK 3389 未就緒（請等幾秒重試或部署 nt-vsock-rdp.exe）`);
    }
    args = [NT_RAIL_CLIENT, "--host", ip, "--user", user, "--pass", password];
    transportDesc = `TCP ${ip}`;
  }

  if (appExe) {
    args.push("--app", appExe);
    if (appArgs) args.push("--cmd", appArgs);
  } else {
    args.push("--attach", "--allow-all");
  }

  const shmPath = b.shmem_path;
  let shmDesc: string;
  if (useShm && shmPath && existsSync(shmPath)) {
    if (!canRW(shmPath)) {
      opts.log?.(`⚠ ${shmPath} 目前無寫入權限，嘗試授權修復以啟用 IVSHMEM 零拷貝 ...`);
      const pkexec = Bun.which("pkexec");
      if (pkexec) {
        runSync([pkexec, "chmod", "0660", shmPath], {
          check: false,
          timeoutMs: 60000,
          env: envCopy({ DISPLAY: process.env.DISPLAY || ":0" }),
        });
      }
    }
    if (canRW(shmPath)) {
      args.push("--shm", shmPath);
      shmDesc = `IVSHMEM=${shmPath}`;
    } else {
      args.push("--no-shm");
      shmDesc = "RDPGFX (IVSHMEM 權限不足)";
    }
  } else {
    args.push("--no-shm");
    shmDesc = "RDPGFX (無 IVSHMEM)";
  }

  if (!useVsockVideo) args.push("--no-vsock-video");
  if (["monitor", "window", "none"].includes(cursorPark)) args.push("--cursor-park", cursorPark);

  try {
    const ast = getAudioStatus(b);
    const micMode = String(ast.pref_mic_mode ?? "auto");
    if (micMode === "rdp-audin" || (micMode === "auto" && !ast.win_vcable_found)) {
      args.push("--mic-audin");
    }
  } catch {
    /* ignore */
  }

  mkdirSync(RUN_DIR, { recursive: true });
  const logPath = join(RUN_DIR, `rail-${name}.log`);
  opts.log?.(`無縫投射 RAIL: ${appExe} ${appArgs} @ ${transportDesc} (${shmDesc}, GPU=${gpu})`);

  const wrapper =
    'for a in 1 2; do "$@"; rc=$?; if [ "$rc" -eq 12 ] && [ "$a" -eq 1 ]; then sleep 1; continue; fi; exit "$rc"; done';
  return spawnDetached(["bash", "-c", wrapper, "_", ...args], {
    logPath,
    env: envCopy({ DISPLAY: process.env.DISPLAY || ":0" }),
  });
}

export async function reconnectRailTransport(
  name: string,
  opts: {
    gpu?: string;
    use_shm?: boolean;
    use_vsock_video?: boolean;
    cursor_park?: string;
    rdp_transport?: string;
    log?: LogFn;
  } = {},
): Promise<number> {
  const b = listBottles().find((x) => x.name === name);
  if (!b) throw new BackendError(`找不到 Bottle: ${name}`);
  if (b.state !== "running") throw new BackendError(`'${b.vm_name}' 尚未開機（目前為 ${b.state}）`);
  const pids = pgrepPids(`nt-rail-client.*(${b.shmem_path}|--vsock-cid ${b.vsock_cid ?? -1}|${b.ip || "NOIP"})`);
  if (pids.length > 0) {
    opts.log?.(`切換畫面傳輸通道 (${opts.rdp_transport ?? "auto"})，無縫重連中（保留已開啟的 Windows 視窗）...`);
    killPids(pids);
    await Bun.sleep(800);
  }
  return launchRailApp(name, "", { ...opts, app_args: "" });
}

export function openSpiceViewer(name: string, log?: LogFn): void {
  const vm = `nt-${name}`;
  const viewer = Bun.which("virt-viewer") || Bun.which("remote-viewer");
  if (!viewer) throw new BackendError("未安裝 virt-viewer，無法開啟 SPICE 視窗");
  log?.(`開啟 SPICE 視窗: ${viewer} -c qemu:///system ${vm}`);
  spawnDetached([viewer, "-c", "qemu:///system", vm], {
    env: envCopy({ DISPLAY: process.env.DISPLAY || ":0" }),
  });
}

export async function getDefaultBrowserStatus(name: string): Promise<Record<string, unknown>> {
  const b = listBottles().find((x) => x.name === name);
  if (!b) throw new BackendError(`找不到 Bottle: ${name}`);
  if (b.state !== "running") {
    return { vm_running: false, registered: false, exe_present: false, http_progid: "", https_progid: "", is_default: false };
  }
  try {
    const ret = qgaExecRaw(
      b.vm_name,
      { execute: "guest-exec", arguments: { path: "C:\\nt-seamless\\nt-url-open.exe", arg: ["--status"], "capture-output": true } },
      5000,
    ) as { pid: number };
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      const st = qgaExecRaw(b.vm_name, { execute: "guest-exec-status", arguments: { pid: ret.pid } }, 5000) as {
        exited?: boolean;
        exitcode?: number;
        "out-data"?: string;
      };
      if (st.exited) {
        const raw = Buffer.from(st["out-data"] ?? "", "base64").toString("utf8").trim();
        if (st.exitcode === 0 && raw.startsWith("{")) {
          const data = JSON.parse(raw.split(/\r?\n/).pop()!) as Record<string, unknown>;
          const httpId = String(data.http_progid ?? "");
          const httpsId = String(data.https_progid ?? "");
          const reg = Boolean(data.registered);
          const exeOk = Boolean(data.exe_present);
          return {
            vm_running: true,
            registered: reg,
            exe_present: exeOk,
            http_progid: httpId,
            https_progid: httpsId,
            is_default: reg && exeOk && httpId.toLowerCase() === "ntseamlessurl" && httpsId.toLowerCase() === "ntseamlessurl",
          };
        }
        break;
      }
      await Bun.sleep(40);
    }
  } catch {
    /* fallback to powershell */
  }
  const ps = `
$reg = $false
try {
    $v = (Get-ItemProperty -Path 'HKLM:\\SOFTWARE\\RegisteredApplications' -Name 'NTSeamlessBrowser' -ErrorAction Stop).NTSeamlessBrowser
    if ($v) { $reg = $true }
} catch {}
$exe = Test-Path 'C:\\nt-seamless\\nt-url-open.exe'
$httpId = ''
$httpsId = ''
$sids = Get-ChildItem Registry::HKEY_USERS -ErrorAction SilentlyContinue | Where-Object { $_.PSChildName -match '^S-1-5-21-[0-9-]+$' }
foreach ($s in $sids) {
    $sid = $s.PSChildName
    foreach ($scheme in @('http','https')) {
        $found = ''
        foreach ($sub in @('UserChoiceLatest\\ProgId','UserChoice')) {
            $p = "Registry::HKEY_USERS\\$sid\\Software\\Microsoft\\Windows\\Shell\\Associations\\UrlAssociations\\$scheme\\$sub"
            if (Test-Path $p) {
                $val = (Get-ItemProperty -Path $p -ErrorAction SilentlyContinue).ProgId
                if ($val) { $found = "$val"; break }
            }
        }
        if ($found) {
            if ($scheme -eq 'http') { $httpId = $found }
            if ($scheme -eq 'https') { $httpsId = $found }
        }
    }
}
@{ registered = $reg; exe_present = $exe; http_progid = $httpId; https_progid = $httpsId } | ConvertTo-Json -Compress
`;
  const [rc, out, err] = await qgaPowershell(b.vm_name, ps, 12, true);
  if (rc !== 0) throw new BackendError(`無法查詢預設瀏覽器狀態: ${(err || out).trim()}`);
  const data = JSON.parse(out.trim().split(/\r?\n/).pop()!) as Record<string, unknown>;
  const httpId = String(data.http_progid ?? "");
  const httpsId = String(data.https_progid ?? "");
  const reg = Boolean(data.registered);
  const exeOk = Boolean(data.exe_present);
  return {
    vm_running: true,
    registered: reg,
    exe_present: exeOk,
    http_progid: httpId,
    https_progid: httpsId,
    is_default: reg && exeOk && httpId.toLowerCase() === "ntseamlessurl" && httpsId.toLowerCase() === "ntseamlessurl",
  };
}

export async function ensureUrlOpenRegistered(
  name: string,
  opts: { import_dism_default?: boolean; log?: LogFn } = {},
): Promise<Record<string, unknown>> {
  const b = listBottles().find((x) => x.name === name);
  if (!b) throw new BackendError(`找不到 Bottle: ${name}`);
  if (b.state !== "running") throw new BackendError(`'${b.vm_name}' 尚未開機（目前為 ${b.state}）`);
  if (!isFile(NT_URL_OPEN_EXE)) throw new BackendError(`找不到 ${NT_URL_OPEN_EXE}，請先編譯 nt-url-open.exe`);
  opts.log?.(`部署並註冊 NTSeamlessBrowser 到 ${b.vm_name} ...`);
  const retMk = qgaExecRaw(
    b.vm_name,
    { execute: "guest-exec", arguments: { path: "cmd.exe", arg: ["/c", "if not exist C:\\nt-seamless mkdir C:\\nt-seamless"], "capture-output": true } },
    15000,
  ) as { pid: number };
  const dl = Date.now() + 15000;
  while (Date.now() < dl) {
    const st = qgaExecRaw(b.vm_name, { execute: "guest-exec-status", arguments: { pid: retMk.pid } }, 10000) as { exited?: boolean };
    if (st.exited) break;
    await Bun.sleep(100);
  }
  qgaUploadFile(b.vm_name, NT_URL_OPEN_EXE, "C:\\nt-seamless\\nt-url-open.exe");
  const dismFlag = (opts.import_dism_default ?? true) ? "$true" : "$false";
  const ps = `
$ErrorActionPreference = 'Stop'
icacls C:\\nt-seamless /grant "*S-1-15-2-1:(OI)(CI)(RX)" "*S-1-15-2-2:(OI)(CI)(RX)" /Q | Out-Null
New-Item -Path 'HKLM:\\SOFTWARE\\Classes\\NTSeamlessURL\\shell\\open\\command' -Force | Out-Null
Set-ItemProperty -Path 'HKLM:\\SOFTWARE\\Classes\\NTSeamlessURL' -Name '(default)' -Value 'NT-Seamless Linux Browser URL'
Set-ItemProperty -Path 'HKLM:\\SOFTWARE\\Classes\\NTSeamlessURL' -Name 'URL Protocol' -Value ''
Set-ItemProperty -Path 'HKLM:\\SOFTWARE\\Classes\\NTSeamlessURL\\shell\\open\\command' -Name '(default)' -Value '"C:\\nt-seamless\\nt-url-open.exe" "%1"'
$cap = 'HKLM:\\SOFTWARE\\Clients\\StartMenuInternet\\NTSeamlessBrowser\\Capabilities'
New-Item -Path "$cap\\URLAssociations" -Force | Out-Null
New-Item -Path 'HKLM:\\SOFTWARE\\Clients\\StartMenuInternet\\NTSeamlessBrowser\\shell\\open\\command' -Force | Out-Null
Set-ItemProperty -Path 'HKLM:\\SOFTWARE\\Clients\\StartMenuInternet\\NTSeamlessBrowser' -Name '(default)' -Value 'NT-Seamless Linux Browser'
Set-ItemProperty -Path 'HKLM:\\SOFTWARE\\Clients\\StartMenuInternet\\NTSeamlessBrowser\\shell\\open\\command' -Name '(default)' -Value '"C:\\nt-seamless\\nt-url-open.exe"'
Set-ItemProperty -Path $cap -Name 'ApplicationName' -Value 'NT-Seamless Linux Browser'
Set-ItemProperty -Path $cap -Name 'ApplicationDescription' -Value 'Open web links directly in the Linux host default browser via AF_VSOCK'
Set-ItemProperty -Path "$cap\\URLAssociations" -Name 'http' -Value 'NTSeamlessURL'
Set-ItemProperty -Path "$cap\\URLAssociations" -Name 'https' -Value 'NTSeamlessURL'
Set-ItemProperty -Path "$cap\\URLAssociations" -Name 'mailto' -Value 'NTSeamlessURL'
New-Item -Path 'HKLM:\\SOFTWARE\\RegisteredApplications' -Force | Out-Null
Set-ItemProperty -Path 'HKLM:\\SOFTWARE\\RegisteredApplications' -Name 'NTSeamlessBrowser' -Value 'Software\\Clients\\StartMenuInternet\\NTSeamlessBrowser\\Capabilities'
$dismOk = $false
if (${dismFlag}) {
    $baseXmlPath = 'C:\\Windows\\System32\\OEMDefaultAssociations.xml'
    $exportXmlPath = 'C:\\nt-seamless\\oem-base-export.xml'
    $mergedXmlPath = 'C:\\nt-seamless\\default-browser-assoc.xml'
    [xml]$doc = $null
    if (Test-Path $baseXmlPath) {
        try {
            [xml]$cand = Get-Content -Path $baseXmlPath -Raw -Encoding UTF8
            if ($cand.DefaultAssociations -and @($cand.DefaultAssociations.Association).Count -ge 10) { $doc = $cand }
        } catch {}
    }
    if ($null -eq $doc) {
        $pe = Start-Process -FilePath "$env:SystemRoot\\System32\\Dism.exe" -ArgumentList '/Online',"/Export-DefaultAppAssociations:$exportXmlPath" -Wait -PassThru -WindowStyle Hidden
        if ($pe.ExitCode -eq 0 -and (Test-Path $exportXmlPath)) {
            try { [xml]$doc = Get-Content -Path $exportXmlPath -Raw -Encoding UTF8 } catch {}
        }
    }
    if ($null -eq $doc -or -not $doc.DefaultAssociations) {
        $doc = New-Object System.Xml.XmlDocument
        $doc.AppendChild($doc.CreateXmlDeclaration('1.0', 'UTF-8', $null)) | Out-Null
        $doc.AppendChild($doc.CreateElement('DefaultAssociations')) | Out-Null
    }
    $root = $doc.DefaultAssociations
    foreach ($id in @('http','https','mailto')) {
        foreach ($old in @($root.SelectNodes("Association[@Identifier='$id']"))) { $root.RemoveChild($old) | Out-Null }
        $el = $doc.CreateElement('Association')
        $el.SetAttribute('Identifier', $id)
        $el.SetAttribute('ProgId', 'NTSeamlessURL')
        $el.SetAttribute('ApplicationName', 'NT-Seamless Linux Browser')
        $root.AppendChild($el) | Out-Null
    }
    $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
    $sw = New-Object System.IO.StreamWriter($mergedXmlPath, $false, $utf8NoBom)
    $doc.Save($sw)
    $sw.Close()
    $p = Start-Process -FilePath "$env:SystemRoot\\System32\\Dism.exe" -ArgumentList '/Online',"/Import-DefaultAppAssociations:$mergedXmlPath" -Wait -PassThru -WindowStyle Hidden
    $dismOk = ($p.ExitCode -eq 0)
}
Write-Output ("DISM_OK=" + $dismOk)
`;
  const [rc, out, err] = await qgaPowershell(b.vm_name, ps, 45, true);
  if (rc !== 0) throw new BackendError(`註冊 NTSeamlessBrowser 失敗: ${(err || out).trim()}`);
  const st = await getDefaultBrowserStatus(name);
  st.dism_imported = out.includes("DISM_OK=True");
  opts.log?.(`註冊完成（DISM 預設關聯=${st.dism_imported ? "成功" : "略過"}，目前 https=${String(st.https_progid || "未設")}）`);
  return st;
}

export async function openDefaultBrowserSettings(
  name: string,
  opts: {
    gpu?: string;
    use_shm?: boolean;
    use_vsock_video?: boolean;
    cursor_park?: string;
    rdp_transport?: string;
    log?: LogFn;
  } = {},
): Promise<Record<string, unknown>> {
  let st = await getDefaultBrowserStatus(name);
  if (!(st.registered && st.exe_present)) {
    st = await ensureUrlOpenRegistered(name, { import_dism_default: true, log: opts.log });
  }
  if (st.is_default) {
    opts.log?.("NTSeamlessBrowser 已是預設瀏覽器，無需開啟設定視窗。");
    return st;
  }
  opts.log?.("透過 RAIL 投影 Windows 預設應用程式頁面 (NTSeamlessBrowser) ...");
  await launchRailApp(name, "C:\\nt-seamless\\nt-url-open.exe", {
    app_args: "--open-default-settings",
    ...opts,
  });
  return st;
}

export async function closeDefaultBrowserSettings(name: string, log?: LogFn): Promise<void> {
  const b = listBottles().find((x) => x.name === name);
  if (!b || b.state !== "running") return;
  try {
    const ret = qgaExecRaw(
      b.vm_name,
      { execute: "guest-exec", arguments: { path: "C:\\Windows\\System32\\taskkill.exe", arg: ["/F", "/IM", "SystemSettings.exe"], "capture-output": true } },
      5000,
    ) as { pid?: number };
    if (ret.pid) {
      const dl = Date.now() + 4000;
      while (Date.now() < dl) {
        const st = qgaExecRaw(b.vm_name, { execute: "guest-exec-status", arguments: { pid: ret.pid } }, 5000) as { exited?: boolean };
        if (st.exited) break;
        await Bun.sleep(50);
      }
    }
    log?.("已自動關閉 Windows 預設應用程式設定視窗。");
  } catch {
    /* ignore */
  }
}

export async function testBrowserHandoff(
  name: string,
  opts: {
    url?: string;
    gpu?: string;
    use_shm?: boolean;
    use_vsock_video?: boolean;
    cursor_park?: string;
    rdp_transport?: string;
    log?: LogFn;
  } = {},
): Promise<number> {
  const url = opts.url ?? "https://github.com/PenguinTruck";
  if (!url.startsWith("http://") && !url.startsWith("https://")) {
    throw new BackendError("測試網址必須為 http:// 或 https://");
  }
  return launchRailApp(name, "C:\\Windows\\System32\\cmd.exe", {
    ...opts,
    app_args: `/c start "" "${url}"`,
  });
}

export function deployShmAndGpuAgents(
  name: string,
  opts: { deploy_shm?: boolean; deploy_gpu?: boolean; log?: LogFn } = {},
): string {
  const outs: string[] = [];
  if ((opts.deploy_shm ?? true) && isFile(DEPLOY_SHM_SH)) {
    opts.log?.(`部署 nt-shm-agent.exe + nt-tsf64/32.dll 到 nt-${name} ...`);
    const r = runSync([DEPLOY_SHM_SH, name], { timeoutMs: 120000 });
    if (r.stdout.trim()) outs.push(r.stdout.trim());
  }
  if ((opts.deploy_gpu ?? true) && isFile(DEPLOY_GPU_SH)) {
    opts.log?.(`部署 nt-vk-icd64.dll (Vulkan/DXVK/Zink) 到 nt-${name} ...`);
    const r = runSync([DEPLOY_GPU_SH, name], { timeoutMs: 120000 });
    if (r.stdout.trim()) outs.push(r.stdout.trim());
  }
  return outs.join("\n");
}

// ---- lsw queue & swap ----
export function queueCmd(image: string, subargs: string[]): Record<string, unknown> {
  const r = runSync([LSW_BIN, "queue", ...subargs, "-b", image, "--json"], { check: false, timeoutMs: 30000 });
  let j: Record<string, unknown>;
  try {
    j = JSON.parse(r.stdout) as Record<string, unknown>;
  } catch {
    j = { ok: r.returncode === 0, raw: (r.stdout || r.stderr).trim() };
  }
  j._rc = r.returncode;
  return j;
}

export function queueDiff(image: string, cid: number): string {
  const r = runSync([LSW_BIN, "queue", "diff", String(cid), "-b", image], { check: false, timeoutMs: 15000 });
  return (r.stdout || r.stderr).trim();
}

export function swapCmd(image: string, subargs: string[]): Record<string, unknown> {
  const cmd =
    subargs.length > 0 && subargs[0] === "start"
      ? [LSW_BIN, "swap", "start", image, ...subargs.slice(1), "--json"]
      : [LSW_BIN, "swap", ...subargs, "-b", image, "--json"];
  const r = runSync(cmd, { check: false, timeoutMs: 120000 });
  let j: Record<string, unknown>;
  try {
    j = JSON.parse(r.stdout) as Record<string, unknown>;
  } catch {
    j = { ok: r.returncode === 0, raw: (r.stdout || r.stderr).trim() };
  }
  j._rc = r.returncode;
  return j;
}

// ---- Registry wrappers ----
export function regQueryBottle(name: string, keyPath: string): Record<string, unknown> {
  const b = listBottles().find((x) => x.name === name);
  if (!b) throw new BackendError(`找不到 Bottle: ${name}`);
  if (b.state === "running") return regQuery("", keyPath, { onlineVm: b.vm_name });
  const src = (b.mount_kind === "ntfs3" || b.mount_kind === "disk") && b.mountpoint ? b.mountpoint : b.image;
  return regQuery(src, keyPath);
}

export function regExportBottle(name: string, keyPath: string, outPath: string, log?: LogFn): Record<string, unknown> {
  const b = listBottles().find((x) => x.name === name);
  if (!b) throw new BackendError(`找不到 Bottle: ${name}`);
  log?.(`匯出登錄檔 ${keyPath} -> ${outPath}`);
  if (b.state === "running") return regExport("", keyPath, outPath, { onlineVm: b.vm_name });
  const src = (b.mount_kind === "ntfs3" || b.mount_kind === "disk") && b.mountpoint ? b.mountpoint : b.image;
  return regExport(src, keyPath, outPath);
}

export function regSyncBottle(name: string, action: string, log?: LogFn): Record<string, unknown> {
  const b = listBottles().find((x) => x.name === name);
  if (!b) throw new BackendError(`找不到 Bottle: ${name}`);
  const wp = b.wineprefix || join(homedir(), ".local", "share", "nt-seamless", "wine-prefixes", b.name);
  if (action === "to_wine") {
    if (b.state === "running" || b.state === "hibernated") {
      throw new BackendError("請先關閉 Windows，再從磁碟 Hive 同步登錄檔到 Wine");
    }
    const src = (b.mount_kind === "ntfs3" || b.mount_kind === "disk") && b.mountpoint ? b.mountpoint : b.image;
    log?.(`從 ${src} 同步應用程式登錄檔 -> ${wp}`);
    return regSyncToWine(src, wp);
  }
  if (action === "from_wine") {
    log?.(`比對 Wine prefix (${wp}) 登錄檔變更並排入 RealNT 同步佇列 ...`);
    return regSyncFromWine(b.image, wp);
  }
  if (action === "apply_pending") {
    if (b.state !== "running") throw new BackendError("Windows 必須在執行中才能套用暫存的登錄檔變更");
    const pend = regGetPendingSync(b.image);
    if (!pend.has_pending) return { ok: true, applied: false };
    log?.(`套用 Wine 登錄檔變更到 ${b.vm_name} ...`);
    const res = regApplyPendingSync(b.image, b.vm_name);
    const m = loadOrInitManifest(b.name, { image: b.image });
    m.last_reg_sync_at = Math.floor(Date.now() / 1000);
    saveManifest(m);
    return res;
  }
  throw new BackendError(`未知的登錄檔同步動作: ${action}`);
}

// ---- Dynamic VM CPU Scheduling & Hybrid P-Core Pool Tuning ----
export interface HostCpuTopology {
  total_cpus: number;
  is_hybrid: boolean;
  p_cpus: number[];
  e_cpus: number[];
  p_cpuset: string;
  e_cpuset: string;
  all_cpuset: string;
  cgroup_v2: boolean;
  default_shares: number;
}

function formatCpuRanges(cpus: number[]): string {
  if (cpus.length === 0) return "";
  const sorted = [...cpus].sort((a, b) => a - b);
  const parts: string[] = [];
  let start = sorted[0];
  let prev = sorted[0];
  for (let i = 1; i < sorted.length; i++) {
    if (sorted[i] === prev + 1) {
      prev = sorted[i];
    } else {
      parts.push(start === prev ? `${start}` : `${start}-${prev}`);
      start = prev = sorted[i];
    }
  }
  parts.push(start === prev ? `${start}` : `${start}-${prev}`);
  return parts.join(",");
}

let cachedCpuTopo: HostCpuTopology | null = null;

export function getHostCpuTopology(): HostCpuTopology {
  if (cachedCpuTopo) return cachedCpuTopo;
  const sysCpuDir = "/sys/devices/system/cpu";
  const allCpus: number[] = [];
  const freqs: Map<number, number> = new Map();

  try {
    for (const ent of readdirSync(sysCpuDir)) {
      const m = /^cpu(\d+)$/.exec(ent);
      if (!m) continue;
      const cid = Number(m[1]);
      allCpus.push(cid);
      const fpath = join(sysCpuDir, ent, "cpufreq", "cpuinfo_max_freq");
      if (existsSync(fpath)) {
        const khz = Number(readFileSync(fpath, "utf8").trim());
        if (Number.isFinite(khz) && khz > 0) freqs.set(cid, khz);
      }
    }
  } catch {
    /* ignore */
  }
  allCpus.sort((a, b) => a - b);

  let isHybrid = false;
  let pCpus: number[] = [...allCpus];
  let eCpus: number[] = [];

  if (freqs.size >= 2) {
    const vals = Array.from(freqs.values());
    const maxF = Math.max(...vals);
    const minF = Math.min(...vals);
    /* Require >=15% max-frequency split so minor single-core turbo bins aren't misread as hybrid */
    if (minF > 0 && maxF >= minF * 1.15) {
      const mid = (maxF + minF) / 2;
      const p: number[] = [];
      const e: number[] = [];
      for (const cid of allCpus) {
        const f = freqs.get(cid) ?? maxF;
        if (f >= mid) p.push(cid);
        else e.push(cid);
      }
      if (p.length > 0 && e.length > 0) {
        isHybrid = true;
        pCpus = p;
        eCpus = e;
      }
    }
  }

  const cgroupV2 = existsSync("/sys/fs/cgroup/cgroup.controllers");
  cachedCpuTopo = {
    total_cpus: allCpus.length,
    is_hybrid: isHybrid,
    p_cpus: pCpus,
    e_cpus: eCpus,
    p_cpuset: formatCpuRanges(pCpus),
    e_cpuset: formatCpuRanges(eCpus),
    all_cpuset: formatCpuRanges(allCpus),
    cgroup_v2: cgroupV2,
    default_shares: cgroupV2 ? 100 : 1024,
  };
  return cachedCpuTopo;
}

function readCgroupWeight(slice: string): number | null {
  try {
    const p = `/sys/fs/cgroup/${slice}/cpu.weight`;
    if (!existsSync(p)) return null;
    const v = Number(readFileSync(p, "utf8").trim());
    return Number.isFinite(v) && v > 0 ? v : null;
  } catch {
    return null;
  }
}

function syncMachineSliceWeight(target: number, log?: LogFn): { ok: boolean; weight: number | null } {
  const cur = readCgroupWeight("machine.slice");
  if (cur !== null && cur === target) return { ok: true, weight: cur };
  const sysctl = Bun.which("systemctl");
  if (!sysctl) return { ok: false, weight: cur };
  const r = runSync([sysctl, "set-property", "--no-ask-password", "machine.slice", `CPUWeight=${target}`], {
    check: false,
    timeoutMs: 5000,
  });
  const after = readCgroupWeight("machine.slice");
  if (r.returncode === 0) {
    log?.(`同步系統 machine.slice CPUWeight -> ${after ?? target}（跨 user.slice 生效）`);
    return { ok: true, weight: after ?? target };
  }
  log?.(
    `注意：machine.slice 權重仍為 ${after ?? "?"}（需授權後才能高於 Linux user.slice，請按「授權系統權重」或執行 sudo systemctl set-property machine.slice CPUWeight=${target}）`,
  );
  return { ok: false, weight: after };
}

function probeCanTuneMachineSlice(): boolean {
  const cur = readCgroupWeight("machine.slice");
  if (cur === null) return false;
  const sysctl = Bun.which("systemctl");
  if (!sysctl) return false;
  const r = runSync(
    [sysctl, "set-property", "--no-ask-password", "--runtime", "machine.slice", `CPUWeight=${cur}`],
    { check: false, timeoutMs: 3000 },
  );
  return r.returncode === 0;
}

const KVM_HALT_POLL_PATH = "/sys/module/kvm/parameters/halt_poll_ns";

function readKvmHaltPollNs(): number | null {
  try {
    if (!existsSync(KVM_HALT_POLL_PATH)) return null;
    const v = Number(readFileSync(KVM_HALT_POLL_PATH, "utf8").trim());
    return Number.isFinite(v) && v >= 0 ? v : null;
  } catch {
    return null;
  }
}

function writeKvmHaltPollNs(ns: number, log?: LogFn): boolean {
  if (!existsSync(KVM_HALT_POLL_PATH)) return false;
  const val = Math.max(0, Math.min(500000, Math.round(ns)));
  const cur = readKvmHaltPollNs();
  if (cur === val) return true;
  try {
    writeFileSync(KVM_HALT_POLL_PATH, `${val}\n`);
    log?.(`即時設定 KVM halt_poll_ns -> ${val} ns (${val === 0 ? "關閉待機盲等空轉" : `${Math.round(val / 1000)} µs`})`);
    return true;
  } catch {
    return false;
  }
}

function detectHostPowerSaver(): boolean {
  try {
    const epp = "/sys/devices/system/cpu/cpu0/cpufreq/energy_performance_preference";
    if (existsSync(epp)) {
      const v = readFileSync(epp, "utf8").trim();
      if (v === "power") return true;
      return false;
    }
    const pp = "/sys/firmware/acpi/platform_profile";
    if (existsSync(pp)) {
      if (readFileSync(pp, "utf8").trim() === "low-power") return true;
    }
  } catch {
    /* ignore */
  }
  return false;
}

const lastAutoPowerState: Map<string, boolean> = new Map();

function applyCpuTuneRaw(
  b: BottleInfo,
  allBottles: BottleInfo[],
  topo: HostCpuTopology,
  opts: { cpu_shares?: number; pin_mode?: string; log?: LogFn },
): void {
  const isLive = b.state === "running";
  const scopeFlags = isLive ? ["--live", "--config"] : ["--config"];

  if (opts.cpu_shares !== undefined && Number.isFinite(opts.cpu_shares)) {
    const minS = topo.cgroup_v2 ? 10 : 128;
    const maxS = topo.cgroup_v2 ? 10000 : 262144;
    const val = Math.max(minS, Math.min(maxS, Math.round(opts.cpu_shares)));
    opts.log?.(`設定 ${b.vm_name} CPU 排程權重 -> ${val}${isLive ? " (即時生效)" : " (下次開機生效)"}`);
    runSync([...VIRSH, "schedinfo", b.vm_name, "--set", `cpu_shares=${val}`, ...scopeFlags], { timeoutMs: 8000 });
    if (topo.cgroup_v2) {
      let sliceTarget = val;
      for (const other of allBottles) {
        if (other.name === b.name || other.state !== "running") continue;
        const osr = runSync([...VIRSH, "schedinfo", other.vm_name], { check: false, timeoutMs: 3000 });
        const om = /cpu_shares\s*:\s*(\d+)/.exec(osr.stdout);
        if (om) sliceTarget = Math.max(sliceTarget, Number(om[1]));
      }
      syncMachineSliceWeight(Math.max(minS, Math.min(maxS, sliceTarget)), opts.log);
    }
  }

  if (opts.pin_mode !== undefined && topo.all_cpuset) {
    const wantP = opts.pin_mode === "pcores" && topo.is_hybrid && Boolean(topo.p_cpuset);
    const wantE = opts.pin_mode === "ecores" && topo.is_hybrid && Boolean(topo.e_cpuset);
    const targetSet = wantP ? topo.p_cpuset : wantE ? topo.e_cpuset : topo.all_cpuset;
    const label = wantP ? `僅限 P 核 (${targetSet})` : wantE ? `僅限 E 核 (${targetSet})` : `全部核心 (${targetSet})`;
    const vcnt = Math.max(1, b.vcpus || 4);
    opts.log?.(`設定 ${b.vm_name} (${vcnt} vCPU) 核心池 -> ${label}${isLive ? " (即時生效)" : " (下次開機生效)"}`);
    for (let v = 0; v < vcnt; v++) {
      runSync([...VIRSH, "vcpupin", b.vm_name, String(v), targetSet, ...scopeFlags], { timeoutMs: 8000 });
    }
  }
}

function readBottleLiveCpuTune(b: BottleInfo, topo: HostCpuTopology): { cpuShares: number; pinMode: string } {
  let cpuShares = topo.default_shares;
  const schedArgs = [...VIRSH, "schedinfo", b.vm_name];
  if (b.state !== "running") schedArgs.push("--config");
  const sr = runSync(schedArgs, { check: false, timeoutMs: 5000 });
  if (sr.returncode === 0) {
    const m = /cpu_shares\s*:\s*(\d+)/.exec(sr.stdout);
    if (m) cpuShares = Number(m[1]);
  }

  let pinMode = "auto";
  if (topo.is_hybrid && topo.p_cpuset) {
    const pinArgs = [...VIRSH, "vcpupin", b.vm_name];
    if (b.state !== "running") pinArgs.push("--config");
    const pr = runSync(pinArgs, { check: false, timeoutMs: 5000 });
    if (pr.returncode === 0) {
      const sets: string[] = [];
      for (const line of pr.stdout.split("\n")) {
        const pm = /^\s*\d+\s+(\S+)/.exec(line);
        if (pm) sets.push(pm[1].trim());
      }
      if (sets.length > 0 && sets.every((cs) => cs === topo.p_cpuset)) {
        pinMode = "pcores";
      } else if (topo.e_cpuset && sets.length > 0 && sets.every((cs) => cs === topo.e_cpuset)) {
        pinMode = "ecores";
      }
    }
  }
  return { cpuShares, pinMode };
}

export function getBottleCpuTune(b: BottleInfo): Record<string, unknown> {
  const topo = getHostCpuTopology();
  const m = loadOrInitManifest(b.name, { image: b.image, backing: b.backing });
  const hostPowerSaver = detectHostPowerSaver();
  const autoPowerSaver = Boolean(m.auto_power_saver);

  /* Auto-follow host power-saver transitions live when enabled */
  if (autoPowerSaver && b.state === "running") {
    const prev = lastAutoPowerState.get(b.name);
    if (prev !== hostPowerSaver) {
      lastAutoPowerState.set(b.name, hostPowerSaver);
      const allBottles = listBottles();
      const cur = readBottleLiveCpuTune(b, topo);
      if (hostPowerSaver) {
        if (!m.ac_cpu_shares) m.ac_cpu_shares = cur.cpuShares;
        if (!m.ac_pin_mode) m.ac_pin_mode = cur.pinMode === "ecores" ? "auto" : cur.pinMode;
        saveManifest(m);
        const lowS = Math.max(10, Math.round(topo.default_shares / 2));
        applyCpuTuneRaw(b, allBottles, topo, {
          cpu_shares: lowS,
          pin_mode: topo.is_hybrid ? "ecores" : "auto",
        });
        writeKvmHaltPollNs(0);
      } else if (prev === true) {
        applyCpuTuneRaw(b, allBottles, topo, {
          cpu_shares: m.ac_cpu_shares || topo.default_shares,
          pin_mode: m.ac_pin_mode || "auto",
        });
        writeKvmHaltPollNs(200000);
      }
    }
  }

  const { cpuShares, pinMode } = readBottleLiveCpuTune(b, topo);
  const sliceWeight = topo.cgroup_v2 ? readCgroupWeight("machine.slice") : null;
  const userSliceWeight = topo.cgroup_v2 ? readCgroupWeight("user.slice") : null;
  const canTuneSlice = topo.cgroup_v2 ? probeCanTuneMachineSlice() : true;
  const kvmHaltPollNs = readKvmHaltPollNs();
  const canTuneHaltPoll = existsSync(KVM_HALT_POLL_PATH) ? canRW(KVM_HALT_POLL_PATH) : true;
  const sliceSynced =
    !topo.cgroup_v2 ||
    sliceWeight === null ||
    (cpuShares >= topo.default_shares ? sliceWeight >= cpuShares : sliceWeight <= cpuShares);

  return {
    ok: true,
    cpu_shares: cpuShares,
    default_shares: topo.default_shares,
    cgroup_v2: topo.cgroup_v2,
    slice_weight: sliceWeight,
    user_slice_weight: userSliceWeight,
    can_tune_slice: canTuneSlice,
    can_tune_halt_poll: canTuneHaltPoll,
    kvm_halt_poll_ns: kvmHaltPollNs,
    slice_synced: sliceSynced,
    pin_mode: pinMode,
    auto_power_saver: autoPowerSaver,
    host_power_saver: hostPowerSaver,
    ac_cpu_shares: m.ac_cpu_shares || topo.default_shares,
    ac_pin_mode: m.ac_pin_mode || "auto",
    is_hybrid: topo.is_hybrid,
    total_cpus: topo.total_cpus,
    p_count: topo.p_cpus.length,
    e_count: topo.e_cpus.length,
    p_cpuset: topo.p_cpuset,
    e_cpuset: topo.e_cpuset,
    all_cpuset: topo.all_cpuset,
  };
}

export function setBottleCpuTune(
  name: string,
  opts: { cpu_shares?: number; pin_mode?: string; auto_power_saver?: boolean; log?: LogFn } = {},
): Record<string, unknown> {
  const allBottles = listBottles();
  const b = allBottles.find((x) => x.name === name);
  if (!b) throw new BackendError(`找不到 Bottle: ${name}`);
  const topo = getHostCpuTopology();
  const m = loadOrInitManifest(b.name, { image: b.image, backing: b.backing });
  const hostPowerSaver = detectHostPowerSaver();

  if (opts.auto_power_saver !== undefined) {
    const wantAuto = Boolean(opts.auto_power_saver);
    const wasAuto = Boolean(m.auto_power_saver);
    m.auto_power_saver = wantAuto;
    if (wantAuto && !wasAuto) {
      const cur = readBottleLiveCpuTune(b, topo);
      if (!m.ac_cpu_shares) m.ac_cpu_shares = cur.cpuShares;
      if (!m.ac_pin_mode) m.ac_pin_mode = cur.pinMode === "ecores" ? "auto" : cur.pinMode;
      saveManifest(m);
      lastAutoPowerState.set(b.name, hostPowerSaver);
      opts.log?.(`已啟用自動跟隨系統省電模式（目前主機：${hostPowerSaver ? "power-saver" : "一般模式"}）`);
      if (hostPowerSaver) {
        const lowS = Math.max(10, Math.round(topo.default_shares / 2));
        applyCpuTuneRaw(b, allBottles, topo, {
          cpu_shares: lowS,
          pin_mode: topo.is_hybrid ? "ecores" : "auto",
          log: opts.log,
        });
        writeKvmHaltPollNs(0, opts.log);
        return getBottleCpuTune(b);
      }
    } else if (!wantAuto && wasAuto) {
      saveManifest(m);
      lastAutoPowerState.delete(b.name);
      opts.log?.("已關閉自動跟隨系統省電模式");
      writeKvmHaltPollNs(200000, opts.log);
      if (hostPowerSaver && (m.ac_cpu_shares || m.ac_pin_mode)) {
        applyCpuTuneRaw(b, allBottles, topo, {
          cpu_shares: m.ac_cpu_shares || topo.default_shares,
          pin_mode: m.ac_pin_mode || "auto",
          log: opts.log,
        });
        return getBottleCpuTune(b);
      }
    } else {
      saveManifest(m);
    }
  }

  if (opts.cpu_shares !== undefined || opts.pin_mode !== undefined) {
    applyCpuTuneRaw(b, allBottles, topo, opts);
    /* Remember explicit user choice as their normal AC preference when not auto-overridden */
    if (!m.auto_power_saver || !hostPowerSaver) {
      if (opts.cpu_shares !== undefined && Number.isFinite(opts.cpu_shares)) {
        m.ac_cpu_shares = Math.round(opts.cpu_shares);
      }
      if (opts.pin_mode !== undefined) {
        m.ac_pin_mode = opts.pin_mode;
      }
      saveManifest(m);
    }
  }

  return getBottleCpuTune(b);
}

export async function authorizeVmCpuSlice(name?: string, log?: LogFn): Promise<Record<string, unknown>> {
  if (!isFile(NT_VM_CPU_POLKIT_SH)) throw new BackendError(`找不到 VM CPU 排程授權腳本: ${NT_VM_CPU_POLKIT_SH}`);
  const b = name ? listBottles().find((x) => x.name === name) : undefined;
  const initWeight = b ? String((getBottleCpuTune(b).cpu_shares as number) || 100) : "100";
  const m = b ? loadOrInitManifest(b.name, { image: b.image, backing: b.backing }) : null;
  const wantZeroHp = Boolean(m?.auto_power_saver && detectHostPowerSaver());
  const initHp = wantZeroHp ? "0" : "";
  const pkexec = Bun.which("pkexec");
  if (pkexec) {
    log?.(`透過 pkexec 請求授權調整 machine.slice 與 KVM halt_poll_ns: ${NT_VM_CPU_POLKIT_SH}`);
    const args = initHp ? [pkexec, NT_VM_CPU_POLKIT_SH, initWeight, initHp] : [pkexec, NT_VM_CPU_POLKIT_SH, initWeight];
    const r = runSync(args, {
      check: false,
      timeoutMs: 180000,
      env: envCopy({ DISPLAY: process.env.DISPLAY || ":0" }),
    });
    if (r.returncode === 0) {
      if (r.stdout.trim()) log?.(r.stdout.trim());
      return b ? getBottleCpuTune(b) : { ok: true, method: "pkexec", slice_weight: readCgroupWeight("machine.slice") };
    }
    const err = (r.stderr || r.stdout || "").trim();
    if (r.returncode === 126 || err.toLowerCase().includes("dismissed")) {
      throw new BackendError("已取消系統排程權重授權");
    }
    log?.(`pkexec 無法完成授權 (${err || `rc=${r.returncode}`})，改開啟系統終端機執行 sudo ...`);
  }
  const qScript = "'" + NT_VM_CPU_POLKIT_SH.replaceAll("'", "'\\''") + "'";
  const cmd = `sudo ${qScript} ${initWeight}; rc=$?; echo ''; if [ $rc -eq 0 ]; then echo 'VM 排程權重授權完成！'; else echo "失敗 (rc=$rc)"; fi; read -rp '按 Enter 關閉視窗...' _`;
  const term = launchInTerminal(cmd);
  log?.(`已開啟終端機 (${term}) 執行 VM 排程權重授權腳本`);
  return { ok: true, method: "terminal", terminal: term };
}

/* NtShmHeader.max_fps lives at byte offset 28 (7 * sizeof(uint32_t)) */
const SHM_MAX_FPS_OFFSET = 28;

export function writeShmMaxFps(shmemPath: string, maxFps: number): boolean {
  if (!shmemPath || !existsSync(shmemPath)) return false;
  let fd = -1;
  try {
    fd = openSync(shmemPath, "r+");
    const buf = Buffer.alloc(4);
    buf.writeUInt32LE(Math.max(0, Math.min(240, Math.round(maxFps))), 0);
    writeSync(fd, buf, 0, 4, SHM_MAX_FPS_OFFSET);
    return true;
  } catch {
    return false;
  } finally {
    if (fd >= 0) {
      try {
        closeSync(fd);
      } catch {
        /* ignore */
      }
    }
  }
}

export function setBottleMaxFps(
  name: string,
  maxFps: number,
  log?: LogFn,
): Record<string, unknown> {
  const b = listBottles().find((x) => x.name === name);
  if (!b) throw new BackendError(`找不到 Bottle: ${name}`);
  const val = Number.isFinite(maxFps) ? Math.max(0, Math.min(240, Math.round(maxFps))) : 0;
  const m = loadOrInitManifest(b.name, { image: b.image, backing: b.backing });
  m.shm_max_fps = val;
  saveManifest(m);
  const applied = b.shmem_path ? writeShmMaxFps(b.shmem_path, val) : false;
  log?.(
    `設定 ${b.vm_name} 活躍畫面幀率上限 -> ${val === 0 ? "不限（原生）" : `${val} FPS`}${applied ? "（共享記憶體即時生效）" : "（下次啟動套用）"}`,
  );
  return { ok: true, shm_max_fps: val, live_applied: applied };
}
