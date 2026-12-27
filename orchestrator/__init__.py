"""NT-Seamless Bottle Orchestrator — unified state machine, dual-runner (RealNT KVM <-> Wine ntfs3), and CLI."""
from .manifest import (
    BottleManifest,
    LockBusyError,
    bottle_lock,
    delete_manifest,
    load_or_init_manifest,
    manifest_path,
    save_manifest,
    wineprefix_for,
)
from .state import BottleState, compute_state
from .engine import (
    OrchestratorError,
    apply_pending_registry_on_boot,
    exec_app,
    get_bottle_status,
    list_bottles_status,
    stop_wine_runner,
    switch_runner,
)

__all__ = [
    "BottleManifest",
    "BottleState",
    "LockBusyError",
    "OrchestratorError",
    "bottle_lock",
    "compute_state",
    "delete_manifest",
    "load_or_init_manifest",
    "manifest_path",
    "save_manifest",
    "wineprefix_for",
    "apply_pending_registry_on_boot",
    "exec_app",
    "get_bottle_status",
    "list_bottles_status",
    "stop_wine_runner",
    "switch_runner",
]
