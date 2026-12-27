"""Bottle runtime state machine and transition validation."""
from __future__ import annotations

from enum import Enum


class BottleState(str, Enum):
    OFF = "off"
    OFFLINE_MOUNTED = "offline_mounted"
    WINE_RUNNING = "wine_running"
    REALNT_RUNNING = "realnt_running"
    HIBERNATED = "hibernated"
    NO_VM = "no_vm"


ALLOWED_TRANSITIONS: dict[BottleState, set[BottleState]] = {
    BottleState.OFF: {
        BottleState.OFFLINE_MOUNTED,
        BottleState.REALNT_RUNNING,
    },
    BottleState.NO_VM: {
        BottleState.OFFLINE_MOUNTED,
    },
    BottleState.OFFLINE_MOUNTED: {
        BottleState.OFF,
        BottleState.NO_VM,
        BottleState.WINE_RUNNING,
    },
    BottleState.WINE_RUNNING: {
        BottleState.OFFLINE_MOUNTED,
    },
    BottleState.REALNT_RUNNING: {
        BottleState.OFF,
        BottleState.HIBERNATED,
    },
    BottleState.HIBERNATED: {
        BottleState.REALNT_RUNNING,
        BottleState.OFF,
    },
}


def compute_state(
    *,
    vm_state: str,
    mount_kind: str,
    wine_active: bool,
) -> BottleState:
    """Derive canonical BottleState from live VM, mount, and Wine signals."""
    if vm_state == "running":
        return BottleState.REALNT_RUNNING
    if vm_state == "hibernated":
        return BottleState.HIBERNATED
    if mount_kind in ("ntfs3", "disk"):
        return BottleState.WINE_RUNNING if wine_active else BottleState.OFFLINE_MOUNTED
    if vm_state == "no-vm":
        return BottleState.NO_VM
    return BottleState.OFF


def can_transition(cur: BottleState, nxt: BottleState) -> bool:
    return cur == nxt or nxt in ALLOWED_TRANSITIONS.get(cur, set())
