"""Bottle Orchestrator Engine — coordinates Manifest, State Machine, Storage, Registry, RealNT & Wine."""
from __future__ import annotations

import os
import sys
import time
from pathlib import Path
from typing import Any, Callable, Optional

REPO_ROOT = Path(__file__).resolve().parent.parent
for _reg_dir in (
    os.environ.get("NT_REGISTRY_DIR"),
    str(REPO_ROOT.parent / "nt-registry"),
    str(REPO_ROOT / "storage"),
):
    if _reg_dir and Path(_reg_dir).is_dir() and _reg_dir not in sys.path:
        sys.path.insert(0, _reg_dir)

from . import backend as bk  # noqa: E402
from registry import nt_reg  # noqa: E402

from .manifest import (  # noqa: E402
    BottleManifest,
    bottle_lock,
    load_or_init_manifest,
    save_manifest,
)
from .state import BottleState, compute_state  # noqa: E402
from .wine_runner import (  # noqa: E402
    WineRunnerError,
    exec_wine_app,
    is_wine_running,
    prepare_wine_prefix,
    stop_wine,
)


class OrchestratorError(RuntimeError):
    pass


def _find_bottle(name: str) -> bk.BottleInfo:
    for b in bk.list_bottles():
        if b.name == name:
            return b
    raise OrchestratorError(f"找不到 Bottle: {name}")


def _enrich_bottle(b: bk.BottleInfo) -> dict[str, Any]:
    m = load_or_init_manifest(b.name, image=b.image, backing=b.backing)
    wine_active = is_wine_running(m.wineprefix)
    st = compute_state(vm_state=b.state, mount_kind=b.mount_kind, wine_active=wine_active)
    pend_reg = nt_reg.get_pending_sync(b.image)
    return {
        "name": b.name,
        "vm_name": b.vm_name,
        "image": b.image,
        "backing_name": b.backing_name,
        "runner": m.runner,
        "orchestrator_state": st.value,
        "vm_state": b.state,
        "mountpoint": b.mountpoint,
        "mount_kind": b.mount_kind,
        "wine_active": wine_active,
        "wineprefix": m.wineprefix,
        "gpu": m.gpu,
        "ip": b.ip,
        "actual_size": b.actual_size,
        "protected": b.protected,
        "queue_pending": b.queue_pending,
        "queue_conflicts": b.queue_conflicts,
        "reg_pending": bool(pend_reg.get("has_pending")),
        "reg_pending_stats": pend_reg.get("stats", {}),
        "last_runner_switch_at": m.last_runner_switch_at,
        "last_reg_sync_at": m.last_reg_sync_at,
    }


def list_bottles_status() -> list[dict[str, Any]]:
    return [_enrich_bottle(b) for b in bk.list_bottles()]


def get_bottle_status(name: str) -> dict[str, Any]:
    return _enrich_bottle(_find_bottle(name))


def apply_pending_registry_on_boot(
    name: str,
    vm_name: str,
    image: str,
    *,
    log: Optional[Callable[[str], None]] = None,
) -> Optional[dict[str, Any]]:
    """Replay any staged Wine -> RealNT `.reg` changes automatically when RealNT boots."""
    pend = nt_reg.get_pending_sync(image)
    if not pend.get("has_pending"):
        return None
    if log:
        st = pend.get("stats", {})
        log(f"偵測到 Wine 模式的登錄檔變更（{st.get('keys_modified', 0)} 鍵），自動同步回 RealNT ({vm_name}) ...")
    res = nt_reg.apply_pending_sync(image, vm_name)
    m = load_or_init_manifest(name, image=image)
    m.last_reg_sync_at = int(time.time())
    save_manifest(m)
    if log:
        log(f"已套用 {res.get('keys_imported', 0)} 個登錄檔機碼到 {vm_name}")
    return res


def switch_runner(
    name: str,
    target_runner: str,
    *,
    sync_registry: bool = True,
    backend: str = "auto",
    keep_place: bool = False,
    log: Optional[Callable[[str], None]] = None,
) -> dict[str, Any]:
    """Zero-conversion Bottle runner switch between `realnt` (KVM/RAIL) and `wine` (native ntfs3).

    RealNT -> Wine:
      1. Verify RealNT VM is shut off (never corrupt a live/hibernated NTFS volume).
      2. Mount Bottle offline via `lsw mount up --backend <auto|ntfs3|disk>` (0-FUSE kernel ntfs3).
      3. Prepare `<wineprefix>/dosdevices/c:` -> mountpoint symlink (0 copy).
      4. Export RealNT app registry subtrees (`HKCU\\Software`, `HKLM\\SOFTWARE`) -> Wine `user.reg`/`system.reg`.
      5. Persist `runner = "wine"` in manifest.

    Wine -> RealNT:
      1. Stop running Wine processes (`wineserver -k`) so all NTFS file handles close cleanly.
      2. Diff Wine `user.reg`/`system.reg` vs baseline -> stage Windows `.reg` patch in `<bottle>.nt-reg-sync/pending.reg`.
      3. Unmount offline `ntfs3`/`disk` cleanly so QEMU can claim the qcow2 lock.
      4. Persist `runner = "realnt"` in manifest (staged `.reg` replays automatically on next RealNT boot).
    """
    target = target_runner.strip().lower()
    if target not in ("realnt", "wine"):
        raise OrchestratorError(f"不支援的執行引擎 '{target_runner}'（請選 realnt 或 wine）")

    with bottle_lock(name):
        b = _find_bottle(name)
        m = load_or_init_manifest(b.name, image=b.image, backing=b.backing)
        wine_active = is_wine_running(m.wineprefix)
        st = compute_state(vm_state=b.state, mount_kind=b.mount_kind, wine_active=wine_active)

        reg_result: dict[str, Any] = {}

        if target == "wine":
            if st in (BottleState.REALNT_RUNNING, BottleState.HIBERNATED):
                raise OrchestratorError(
                    f"'{b.vm_name}' 目前為 {b.state}；切換到 Wine (ntfs3) 模式前請先正常關機（休眠狀態不可離線掛載）"
                )
            # Ensure offline mount is up
            mnt = b.mountpoint
            if b.mount_kind not in ("ntfs3", "disk"):
                if log:
                    log(f"正在為 Wine 模式離線掛載 {b.name} ({backend}) ...")
                mres = bk.mount_offline(b.name, backend=backend, log=log)
                mnt = mres["mountpoint"]
            wp = prepare_wine_prefix(
                m.wineprefix,
                mnt,
                wine_binary=m.wine_binary,
                wine_arch=m.wine_arch,
                windows_user=m.windows_user,
                log=log,
            )
            if sync_registry:
                if log:
                    log("同步 RealNT 應用程式登錄檔 (NTUSER.DAT / SOFTWARE) -> Wine prefix ...")
                reg_result = nt_reg.sync_to_wine(mnt, wp, user=m.windows_user)
                m.last_reg_sync_at = int(time.time())
                if log:
                    log(
                        f"登錄檔同步完成：HKCU {reg_result.get('hkcu_keys_synced', 0)} 鍵，"
                        f"HKLM {reg_result.get('hklm_keys_synced', 0)} 鍵"
                    )
            m.runner = "wine"
            m.last_runner_switch_at = int(time.time())
            save_manifest(m)
            return {
                "ok": True,
                "name": b.name,
                "runner": "wine",
                "mountpoint": mnt,
                "wineprefix": str(wp),
                "registry_sync": reg_result,
            }

        # target == "realnt"
        if wine_active:
            if not stop_wine(m.wineprefix, wine_binary=m.wine_binary, log=log):
                raise OrchestratorError(f"無法完全結束 {m.wineprefix} 的 Wine 行程，請先關閉視窗後重試")
        if sync_registry and Path(m.wineprefix).is_dir():
            if log:
                log("比對 Wine 期間的登錄檔變更並排入 RealNT 開機自動重播 ...")
            reg_result = nt_reg.sync_from_wine(b.image, m.wineprefix)
            if reg_result.get("changed"):
                m.last_reg_sync_at = int(time.time())
                if log:
                    log(f"已暫存 Wine 登錄檔變更 ({reg_result.get('stats')})，下次 RealNT 開機自動套用")
        if b.mount_kind in ("ntfs3", "disk"):
            bk.unmount_offline(b.name, keep_place=keep_place, log=log)
        m.runner = "realnt"
        m.last_runner_switch_at = int(time.time())
        save_manifest(m)
        return {
            "ok": True,
            "name": b.name,
            "runner": "realnt",
            "registry_sync": reg_result,
        }


def stop_wine_runner(name: str, *, log: Optional[Callable[[str], None]] = None) -> dict[str, Any]:
    with bottle_lock(name):
        b = _find_bottle(name)
        m = load_or_init_manifest(b.name, image=b.image, backing=b.backing)
        stopped = stop_wine(m.wineprefix, wine_binary=m.wine_binary, log=log)
        return {"ok": stopped, "name": name, "wineprefix": m.wineprefix}


def exec_app(
    name: str,
    app_exe: str,
    app_args: str = "",
    *,
    runner: Optional[str] = None,
    gpu: Optional[str] = None,
    use_shm: bool = True,
    use_vsock_video: bool = True,
    cursor_park: str = "monitor",
    rdp_transport: str = "auto",
    wait: bool = False,
    log: Optional[Callable[[str], None]] = None,
) -> dict[str, Any]:
    """Launch a Windows application using the Bottle's active runner (RealNT RAIL or Wine ntfs3)."""
    b = _find_bottle(name)
    m = load_or_init_manifest(b.name, image=b.image, backing=b.backing)
    active_runner = (runner or m.runner or "realnt").lower()
    active_gpu = gpu or m.gpu or "nvidia"

    if active_runner == "wine":
        with bottle_lock(name):
            b = _find_bottle(name)
            if b.state in ("running", "hibernated"):
                raise OrchestratorError(f"'{b.vm_name}' 正在 {b.state}，無法同時以 Wine 執行（請先關機或切換回 RealNT）")
            mnt = b.mountpoint
            if b.mount_kind not in ("ntfs3", "disk"):
                mres = bk.mount_offline(b.name, backend="auto", log=log)
                mnt = mres["mountpoint"]
            wp = prepare_wine_prefix(
                m.wineprefix,
                mnt,
                wine_binary=m.wine_binary,
                wine_arch=m.wine_arch,
                windows_user=m.windows_user,
                log=log,
            )
        bk.RUN_DIR.mkdir(parents=True, exist_ok=True)
        try:
            return exec_wine_app(
                wp,
                app_exe,
                app_args,
                wine_binary=m.wine_binary,
                wine_arch=m.wine_arch,
                gpu=active_gpu,
                wait=wait,
                log_path=bk.RUN_DIR / f"wine-{name}.log",
                log=log,
            )
        except WineRunnerError as e:
            raise OrchestratorError(str(e)) from e

    # RealNT RAIL runner
    pid = bk.launch_rail_app(
        name,
        app_exe,
        app_args=app_args,
        gpu=active_gpu,
        use_shm=use_shm,
        use_vsock_video=use_vsock_video,
        cursor_park=cursor_park,
        rdp_transport=rdp_transport,
        log=log,
    )
    return {"ok": True, "runner": "realnt", "pid": pid, "exe": app_exe, "args": app_args}
