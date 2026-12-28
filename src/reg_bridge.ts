import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

const HERE = dirname(new URL(import.meta.url).pathname);

export interface PendingSyncInfo {
  ok: boolean;
  has_pending: boolean;
  path?: string;
  created_at?: number;
  stats: Record<string, number>;
  keys: string[];
  deleted_keys?: string[];
}

function findNtRegBin(): string | null {
  const cands = [
    process.env.NT_REG_BIN || "",
    process.env.NT_REGISTRY_DIR ? join(process.env.NT_REGISTRY_DIR, "nt-reg") : "",
    resolve(HERE, "../../nt-registry/nt-reg"),
    resolve(HERE, "../../storage/registry/nt-reg"),
    resolve(HERE, "../storage/registry/nt-reg"),
    resolve(HERE, "../../PenguinTruck/nt-registry/nt-reg"),
    Bun.which("nt-reg") || "",
  ];
  for (const c of cands) {
    if (c && existsSync(c)) return c;
  }
  return null;
}

function runNtReg(args: string[]): Record<string, unknown> {
  const bin = findNtRegBin();
  if (!bin) {
    throw new Error("找不到 nt-reg 執行檔（請設定 NT_REGISTRY_DIR 或將 nt-reg 加入 PATH）");
  }
  const r = Bun.spawnSync([bin, ...args, "--json"], { stdout: "pipe", stderr: "pipe", timeout: 60000 });
  const raw = r.stdout.toString().trim();
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    throw new Error(r.stderr.toString().trim() || raw || `nt-reg exit ${r.exitCode}`);
  }
  if (r.exitCode !== 0 || parsed.ok === false) {
    throw new Error(String(parsed.error || r.stderr.toString().trim() || `nt-reg exit ${r.exitCode}`));
  }
  return parsed;
}

export function regGetPendingSync(bottleImg: string): PendingSyncInfo {
  try {
    const r = runNtReg(["pending", bottleImg]);
    return {
      ok: true,
      has_pending: Boolean(r.has_pending),
      path: r.path ? String(r.path) : undefined,
      created_at: typeof r.created_at === "number" ? r.created_at : undefined,
      stats: (r.stats as Record<string, number>) ?? {},
      keys: (r.keys as string[]) ?? [],
      deleted_keys: (r.deleted_keys as string[]) ?? [],
    };
  } catch {
    return { ok: false, has_pending: false, stats: {}, keys: [] };
  }
}

export function regApplyPendingSync(bottleImg: string, vm: string): Record<string, unknown> {
  return runNtReg(["pending", bottleImg, "--apply", "--vm", vm]);
}

export function regQuery(
  target: string,
  keyPath: string,
  opts: { onlineVm?: string; valueName?: string; depth?: number; user?: string } = {},
): Record<string, unknown> {
  const args = ["query"];
  if (opts.onlineVm) args.push("--vm", opts.onlineVm, keyPath);
  else args.push(target, keyPath);
  if (opts.valueName) args.push("--value", opts.valueName);
  if (opts.depth && opts.depth > 1) args.push("--depth", String(opts.depth));
  if (opts.user) args.push("--user", opts.user);
  return runNtReg(args);
}

export function regExport(
  target: string,
  keyPath: string,
  outPath: string,
  opts: { onlineVm?: string; user?: string } = {},
): Record<string, unknown> {
  const args = ["export"];
  if (opts.onlineVm) args.push("--vm", opts.onlineVm, keyPath, outPath);
  else args.push(target, keyPath, outPath);
  if (opts.user) args.push("--user", opts.user);
  return runNtReg(args);
}

export function regSyncToWine(source: string, wineprefix: string, user?: string): Record<string, unknown> {
  const args = ["sync-to-wine", source, wineprefix];
  if (user) args.push("--user", user);
  return runNtReg(args);
}

export function regSyncFromWine(bottleImg: string, wineprefix: string): Record<string, unknown> {
  return runNtReg(["sync-from-wine", bottleImg, wineprefix]);
}
