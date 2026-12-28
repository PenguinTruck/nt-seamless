export const BottleState = {
  OFF: "off",
  OFFLINE_MOUNTED: "offline_mounted",
  WINE_RUNNING: "wine_running",
  REALNT_RUNNING: "realnt_running",
  HIBERNATED: "hibernated",
  NO_VM: "no_vm",
} as const;

export type BottleStateValue = (typeof BottleState)[keyof typeof BottleState];

export const ALLOWED_TRANSITIONS: Record<BottleStateValue, ReadonlySet<BottleStateValue>> = {
  [BottleState.OFF]: new Set([BottleState.OFFLINE_MOUNTED, BottleState.REALNT_RUNNING]),
  [BottleState.NO_VM]: new Set([BottleState.OFFLINE_MOUNTED]),
  [BottleState.OFFLINE_MOUNTED]: new Set([BottleState.OFF, BottleState.NO_VM, BottleState.WINE_RUNNING]),
  [BottleState.WINE_RUNNING]: new Set([BottleState.OFFLINE_MOUNTED]),
  [BottleState.REALNT_RUNNING]: new Set([BottleState.OFF, BottleState.HIBERNATED]),
  [BottleState.HIBERNATED]: new Set([BottleState.REALNT_RUNNING, BottleState.OFF]),
};

export function computeState(opts: {
  vmState: string;
  mountKind: string;
  wineActive: boolean;
}): BottleStateValue {
  if (opts.vmState === "running") return BottleState.REALNT_RUNNING;
  if (opts.vmState === "hibernated") return BottleState.HIBERNATED;
  if (opts.mountKind === "ntfs3" || opts.mountKind === "disk") {
    return opts.wineActive ? BottleState.WINE_RUNNING : BottleState.OFFLINE_MOUNTED;
  }
  if (opts.vmState === "no-vm") return BottleState.NO_VM;
  return BottleState.OFF;
}

export function canTransition(cur: BottleStateValue, nxt: BottleStateValue): boolean {
  return cur === nxt || (ALLOWED_TRANSITIONS[cur]?.has(nxt) ?? false);
}
