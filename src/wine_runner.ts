import {
  accessSync,
  chmodSync,
  closeSync,
  constants,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { userInfo } from "node:os";
import { dirname, join } from "node:path";

export type LogFn = (msg: string) => void;

export class WineRunnerError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WineRunnerError";
  }
}

export const PROTECTED_NT_TOP_ENTRIES = new Set([
  "windows",
  "$recycle.bin",
  "$winreagent",
  "system volume information",
  "recovery",
  "perflogs",
  "documents and settings",
  "boot",
  "efi",
  "pagefile.sys",
  "hiberfil.sys",
  "swapfile.sys",
  "dumpstack.log",
  "dumpstack.log.tmp",
  "bootmgr",
  "bootnxt",
  "users",
]);

function isExecutableFile(p: string): boolean {
  try {
    if (!statSync(p).isFile()) return false;
    accessSync(p, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function findWineBinary(preferred = ""): string {
  if (preferred && isExecutableFile(preferred)) return preferred;
  for (const cand of ["wine", "wine64"]) {
    const p = Bun.which(cand);
    if (p) return p;
  }
  throw new WineRunnerError("找不到系統 Wine 執行檔（請安裝 wine 或在 manifest 指定 wine_binary）");
}

export function findWineserverBinary(wineBin = ""): string {
  if (wineBin) {
    const cand = join(dirname(wineBin), "wineserver");
    if (isExecutableFile(cand)) return cand;
  }
  const p = Bun.which("wineserver");
  if (p) return p;
  throw new WineRunnerError("找不到 wineserver");
}

export function isWineRunning(wineprefix: string): boolean {
  if (!wineprefix) return false;
  let wpReal: string;
  try {
    if (!statSync(wineprefix).isDirectory()) return false;
    wpReal = realpathSync(wineprefix);
  } catch {
    return false;
  }
  const myPid = process.pid;
  try {
    for (const name of readdirSync("/proc")) {
      if (!/^\d+$/.test(name)) continue;
      const pid = Number(name);
      if (pid === myPid) continue;
      let envBuf: Buffer;
      try {
        envBuf = readFileSync(`/proc/${pid}/environ`);
      } catch {
        continue;
      }
      const envStr = envBuf.toString("utf8");
      const items = envStr.split("\0");
      for (const item of items) {
        if (!item.startsWith("WINEPREFIX=")) continue;
        const val = item.slice(11);
        if (!val) break;
        let valReal = val;
        try {
          valReal = realpathSync(val);
        } catch {
          /* keep raw */
        }
        if (valReal === wpReal) {
          try {
            const comm = readFileSync(`/proc/${pid}/comm`, "utf8").trim().toLowerCase();
            if (comm && (comm.includes("wine") || comm.endsWith(".exe"))) return true;
          } catch {
            /* ignore */
          }
        }
        break;
      }
    }
  } catch {
    /* ignore */
  }
  return false;
}

function replaceWithSymlink(linkPath: string, target: string): void {
  try {
    const st = lstatSync(linkPath);
    if (st.isSymbolicLink()) {
      try {
        if (realpathSync(linkPath) === realpathSync(target)) return;
      } catch {
        /* broken link -> replace */
      }
      unlinkSync(linkPath);
    } else if (st.isDirectory()) {
      rmSync(linkPath, { recursive: true, force: true });
    } else {
      unlinkSync(linkPath);
    }
  } catch {
    /* does not exist */
  }
  symlinkSync(target, linkPath);
}

function findCiChild(parent: string, name: string): string | null {
  const direct = join(parent, name);
  if (existsSync(direct)) return direct;
  const lo = name.toLowerCase();
  try {
    for (const ent of readdirSync(parent)) {
      if (ent.toLowerCase() === lo) return join(parent, ent);
    }
  } catch {
    /* ignore */
  }
  return null;
}

function wineEnv(wineprefix: string, wineArch: string, gpu: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined) env[k] = v;
  }
  env.WINEPREFIX = wineprefix;
  env.WINEARCH = wineArch;
  if (!env.WINEDEBUG) env.WINEDEBUG = "-all";
  if (!env.WINEDLLOVERRIDES) env.WINEDLLOVERRIDES = "mscoree,mshtml=";
  if (!env.DISPLAY) env.DISPLAY = ":0";
  if (gpu === "nvidia") {
    if (!env.__NV_PRIME_RENDER_OFFLOAD) env.__NV_PRIME_RENDER_OFFLOAD = "1";
    if (!env.__GLX_VENDOR_LIBRARY_NAME) env.__GLX_VENDOR_LIBRARY_NAME = "nvidia";
  }
  return env;
}

function ensureWineBootstrapped(
  wp: string,
  opts: { wineBinary?: string; wineArch?: string; log?: LogFn },
): void {
  const marker = join(wp, ".nt-wine-bootstrapped");
  const sys32 = join(wp, "drive_c", "windows", "system32");
  if (
    existsSync(marker) &&
    existsSync(sys32) &&
    statSync(sys32).isDirectory() &&
    existsSync(join(wp, "system.reg"))
  ) {
    return;
  }
  mkdirSync(wp, { recursive: true });
  const wineBin = findWineBinary(opts.wineBinary ?? "");
  const wsBin = findWineserverBinary(wineBin);
  const env = wineEnv(wp, opts.wineArch ?? "win64", "intel");
  env.WINEDLLOVERRIDES = "mscoree,mshtml=";
  opts.log?.(`首次初始化 Wine 系統層 (drive_c/windows): ${wp} ...`);
  Bun.spawnSync([wineBin, "wineboot", "--init"], {
    env,
    stdout: "ignore",
    stderr: "ignore",
    timeout: 60000,
  });
  Bun.spawnSync([wsBin, "-w"], {
    env,
    stdout: "ignore",
    stderr: "ignore",
    timeout: 30000,
  });
  if (!existsSync(join(wp, "drive_c", "windows"))) {
    throw new WineRunnerError(`wineboot 初始化失敗，找不到 ${join(wp, "drive_c", "windows")}`);
  }
  writeFileSync(marker, "v1\n", "utf8");
}

export function prepareWinePrefix(
  wineprefix: string,
  mountpoint: string,
  opts: {
    wineBinary?: string;
    wineArch?: string;
    windowsUser?: string;
    log?: LogFn;
  } = {},
): string {
  const mnt = realpathSync(mountpoint);
  if (!statSync(mnt).isDirectory()) {
    throw new WineRunnerError(`Bottle 掛載目錄不存在: ${mnt}`);
  }
  ensureWineBootstrapped(wineprefix, opts);

  const driveC = join(wineprefix, "drive_c");
  const dos = join(wineprefix, "dosdevices");
  mkdirSync(dos, { recursive: true });
  const cLink = join(dos, "c:");
  try {
    const st = lstatSync(cLink);
    if (st.isSymbolicLink() && readlinkSync(cLink) !== "../drive_c") {
      unlinkSync(cLink);
      symlinkSync("../drive_c", cLink);
    }
  } catch {
    symlinkSync("../drive_c", cLink);
  }

  const linked: string[] = [];
  for (const name of readdirSync(mnt).sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase()))) {
    if (PROTECTED_NT_TOP_ENTRIES.has(name.toLowerCase())) continue;
    const full = join(mnt, name);
    try {
      if (!statSync(full).isDirectory()) continue;
    } catch {
      continue;
    }
    const existing = findCiChild(driveC, name);
    const dest = existing ?? join(driveC, name);
    replaceWithSymlink(dest, full);
    linked.push(name);
  }

  const ntUsers = findCiChild(mnt, "Users");
  const wineUsers = findCiChild(driveC, "users") ?? join(driveC, "users");
  try {
    if (lstatSync(wineUsers).isSymbolicLink()) unlinkSync(wineUsers);
  } catch {
    /* ignore */
  }
  mkdirSync(wineUsers, { recursive: true });

  const windowsUser = opts.windowsUser ?? "dev";
  if (ntUsers && existsSync(ntUsers) && statSync(ntUsers).isDirectory()) {
    const linuxUser = userInfo().username;
    const ntWinProf = findCiChild(ntUsers, windowsUser);
    for (const uName of readdirSync(ntUsers).sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase()))) {
      const uPath = join(ntUsers, uName);
      try {
        if (!statSync(uPath).isDirectory()) continue;
      } catch {
        continue;
      }
      if (["default", "default user", "all users"].includes(uName.toLowerCase())) continue;
      const destU = findCiChild(wineUsers, uName) ?? join(wineUsers, uName);
      replaceWithSymlink(destU, uPath);
    }
    if (ntWinProf && existsSync(ntWinProf) && statSync(ntWinProf).isDirectory()) {
      const winName = ntWinProf.split("/").pop() || windowsUser;
      if (linuxUser.toLowerCase() !== winName.toLowerCase()) {
        const destLu = findCiChild(wineUsers, linuxUser) ?? join(wineUsers, linuxUser);
        replaceWithSymlink(destLu, ntWinProf);
      }
      for (const subNm of ["Documents", "Desktop", "Downloads", "Saved Games", "AppData"]) {
        const subP = findCiChild(ntWinProf, subNm);
        if (subP) {
          try {
            const st = statSync(subP);
            if (st.isDirectory() && (st.mode & 0o200) === 0) {
              chmodSync(subP, (st.mode & 0o777) | 0o200);
            }
          } catch {
            /* ignore */
          }
        }
      }
    }
  }

  opts.log?.(`已就緒 0-轉換 Wine prefix: ${wineprefix} (已直連 ${linked.length} 個 C:\\ 目錄 + Users/${windowsUser} -> ${mnt})`);
  return wineprefix;
}

export async function stopWine(
  wineprefix: string,
  opts: { wineBinary?: string; timeoutMs?: number; log?: LogFn } = {},
): Promise<boolean> {
  if (!existsSync(wineprefix) || !statSync(wineprefix).isDirectory()) return false;
  const ws = findWineserverBinary(opts.wineBinary ?? "");
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined) env[k] = v;
  }
  env.WINEPREFIX = wineprefix;
  opts.log?.(`停止 Wine prefix 行程並等待檔案釋放: ${wineprefix}`);
  const timeoutMs = opts.timeoutMs ?? 15000;
  Bun.spawnSync([ws, "-k"], { env, stdout: "ignore", stderr: "ignore", timeout: timeoutMs });
  const deadline = Date.now() + timeoutMs;
  while (isWineRunning(wineprefix) && Date.now() < deadline) {
    await Bun.sleep(150);
  }
  return !isWineRunning(wineprefix);
}

export function execWineApp(
  wineprefix: string,
  exePath: string,
  args: string[] | string = "",
  opts: {
    wineBinary?: string;
    wineArch?: string;
    gpu?: string;
    wait?: boolean;
    logPath?: string;
    log?: LogFn;
  } = {},
): Record<string, unknown> {
  const wineBin = findWineBinary(opts.wineBinary ?? "");
  if (!existsSync(join(wineprefix, "drive_c", "windows"))) {
    throw new WineRunnerError(`Wine prefix 尚未初始化: ${wineprefix}`);
  }
  const argList = Array.isArray(args) ? args : args.trim() ? args.trim().split(/\s+/) : [];
  const cmd = [wineBin, exePath, ...argList];
  const env = wineEnv(wineprefix, opts.wineArch ?? "win64", opts.gpu ?? "nvidia");
  opts.log?.(`以 Wine (0-轉換 ntfs3) 執行: ${cmd.join(" ")}`);

  if (opts.wait) {
    const r = Bun.spawnSync(cmd, { env, stdout: "pipe", stderr: "pipe" });
    return {
      ok: r.exitCode === 0,
      runner: "wine",
      returncode: r.exitCode,
      stdout: r.stdout.toString(),
      stderr: r.stderr.toString(),
    };
  }

  let logFd: number | null = null;
  try {
    const outOpt = opts.logPath ? (logFd = openSync(opts.logPath, "a")) : "ignore";
    const proc = Bun.spawn(cmd, {
      env,
      stdin: "ignore",
      stdout: outOpt,
      stderr: outOpt,
      detached: true,
    });
    proc.unref();
    return { ok: true, runner: "wine", pid: proc.pid, cmd };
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
