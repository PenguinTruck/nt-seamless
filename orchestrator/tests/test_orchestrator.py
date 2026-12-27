#!/usr/bin/env python3
"""Automated test suite for the Bottle Orchestrator (manifest, locks, state machine, zero-conversion Wine+ntfs3)."""
from __future__ import annotations

import json
import os
import subprocess
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))
for _reg_dir in (
    os.environ.get("NT_REGISTRY_DIR"),
    str(ROOT.parent / "nt-registry"),
    str(ROOT / "storage"),
):
    if _reg_dir and Path(_reg_dir).is_dir() and _reg_dir not in sys.path:
        sys.path.insert(0, _reg_dir)

from orchestrator.manifest import (  # noqa: E402
    LockBusyError,
    bottle_lock,
    delete_manifest,
    load_or_init_manifest,
    save_manifest,
)
from orchestrator.state import BottleState, can_transition, compute_state  # noqa: E402
from orchestrator.wine_runner import exec_wine_app, prepare_wine_prefix, stop_wine  # noqa: E402
from registry.nt_reg import get_pending_sync, sync_from_wine, sync_to_wine  # noqa: E402
from registry.regfile import parse_win_reg  # noqa: E402

LSW = os.environ.get("LSW_BIN") or str(ROOT.parent / "nt-fs" / "swap" / "lsw")
NT_BOTTLE_CLI = [sys.executable, "-m", "orchestrator.cli"]
BASE_QCOW2 = Path(os.environ.get("NT_BASE_QCOW2", "")) if os.environ.get("NT_BASE_QCOW2") else Path("/nonexistent-optional-base.qcow2")


def test_manifest_and_flock():
    with tempfile.TemporaryDirectory(prefix="nt-orch-cfg-") as td:
        os.environ["NT_SEAMLESS_CONFIG_DIR"] = td
        os.environ["NT_SEAMLESS_DATA_DIR"] = td
        os.environ["NT_SEAMLESS_LOCK_DIR"] = td
        try:
            m = load_or_init_manifest("testbox", image="/tmp/testbox.qcow2", persist_new=True)
            assert m.runner == "realnt"
            m.runner = "wine"
            m.gpu = "intel"
            save_manifest(m)

            m2 = load_or_init_manifest("testbox")
            assert m2.runner == "wine" and m2.gpu == "intel" and m2.image == "/tmp/testbox.qcow2"

            # Verify non-blocking flock rejects concurrent holder
            with bottle_lock("testbox", nonblocking=True):
                busy = False
                try:
                    with bottle_lock("testbox", nonblocking=True):
                        pass
                except LockBusyError:
                    busy = True
                assert busy, "Expected LockBusyError for concurrent flock"

            # Lock released after exit -> re-acquiring must succeed
            with bottle_lock("testbox", nonblocking=True):
                pass

            delete_manifest("testbox")
            assert not (Path(td) / "bottles" / "testbox.json").exists()
        finally:
            os.environ.pop("NT_SEAMLESS_CONFIG_DIR", None)
            os.environ.pop("NT_SEAMLESS_DATA_DIR", None)
            os.environ.pop("NT_SEAMLESS_LOCK_DIR", None)
    print("[PASS] test_manifest_and_flock")


def test_state_machine():
    assert compute_state(vm_state="running", mount_kind="live", wine_active=False) == BottleState.REALNT_RUNNING
    assert compute_state(vm_state="hibernated", mount_kind="live", wine_active=False) == BottleState.HIBERNATED
    assert compute_state(vm_state="shut off", mount_kind="ntfs3", wine_active=False) == BottleState.OFFLINE_MOUNTED
    assert compute_state(vm_state="shut off", mount_kind="ntfs3", wine_active=True) == BottleState.WINE_RUNNING
    assert compute_state(vm_state="shut off", mount_kind="", wine_active=False) == BottleState.OFF
    assert compute_state(vm_state="no-vm", mount_kind="", wine_active=False) == BottleState.NO_VM

    assert can_transition(BottleState.OFF, BottleState.OFFLINE_MOUNTED)
    assert can_transition(BottleState.OFFLINE_MOUNTED, BottleState.WINE_RUNNING)
    assert can_transition(BottleState.WINE_RUNNING, BottleState.OFFLINE_MOUNTED)
    assert can_transition(BottleState.OFF, BottleState.REALNT_RUNNING)
    assert can_transition(BottleState.REALNT_RUNNING, BottleState.HIBERNATED)
    assert not can_transition(BottleState.REALNT_RUNNING, BottleState.WINE_RUNNING)
    assert not can_transition(BottleState.HIBERNATED, BottleState.OFFLINE_MOUNTED)
    print("[PASS] test_state_machine")


def test_zero_conversion_wine_over_ntfs3():
    """Real E2E test on a disposable CoW overlay of win11-ltsc-base.qcow2:
    mount via kernel ntfs3 -> symlink Wine dosdevices/c: -> sync RealNT hives ->
    run /usr/bin/wine cmd /c writing directly to C:\\Users\\Public -> diff Wine reg -> unmount.
    """
    if not BASE_QCOW2.is_file():
        print("[SKIP] test_zero_conversion_wine_over_ntfs3 (base qcow2 not found)")
        return
    ms = subprocess.run([LSW, "mount", "status", "--json"], capture_output=True, text=True)
    if ms.returncode != 0 or not json.loads(ms.stdout).get("ntfs3_installed"):
        print("[SKIP] test_zero_conversion_wine_over_ntfs3 (ntfs3 helper not installed)")
        return

    with tempfile.TemporaryDirectory(prefix="nt-orch-e2e-") as td:
        td_p = Path(td)
        img = td_p / "ephemeral.qcow2"
        mnt = td_p / "C"
        wp = td_p / "wineprefix"
        mnt.mkdir()

        subprocess.run(
            ["qemu-img", "create", "-f", "qcow2", "-o", "cluster_size=4k", "-F", "qcow2", "-b", str(BASE_QCOW2), str(img)],
            check=True,
            capture_output=True,
        )
        os.chmod(img, 0o664)

        mounted = False
        try:
            r_up = subprocess.run(
                [LSW, "mount", "up", "--backend", "ntfs3", "--no-2c", "--json", str(img), str(mnt)],
                capture_output=True,
                text=True,
                check=True,
            )
            j_up = json.loads(r_up.stdout)
            assert j_up["ok"] and j_up["backend"] == "ntfs3"
            mounted = True

            # 1. Prepare 0-conversion Wine prefix (surgical drive_c symlinks -> ntfs3 mountpoint, isolated drive_c/windows)
            prepare_wine_prefix(wp, mnt)
            assert (wp / "drive_c" / "windows").is_dir() and not (wp / "drive_c" / "windows").is_symlink()
            pf = wp / "drive_c" / "Program Files"
            assert pf.is_symlink() and os.path.realpath(str(pf)) == os.path.realpath(str(mnt / "Program Files"))
            pub = wp / "drive_c" / "users" / "Public"
            assert pub.is_symlink() and os.path.realpath(str(pub)) == os.path.realpath(str(mnt / "Users" / "Public"))

            # 2. Pull RealNT app registry subtrees directly from mounted NTFS hives
            s_to = sync_to_wine(mnt, wp)
            assert s_to["ok"]

            # 3. Run real Wine writing directly onto the Bottle's Windows NTFS C:\Users\dev\Documents via %USERPROFILE%!
            env_backup = os.environ.get("WINEDLLOVERRIDES")
            os.environ["WINEDLLOVERRIDES"] = "mscoree,mshtml="
            try:
                res = exec_wine_app(
                    wp,
                    "cmd.exe",
                    ["/c", r"echo NT_SEAMLESS_WINE_OK> %USERPROFILE%\Documents\wine-zero-conv.txt"],
                    wait=True,
                )
            finally:
                if env_backup is None:
                    os.environ.pop("WINEDLLOVERRIDES", None)
                else:
                    os.environ["WINEDLLOVERRIDES"] = env_backup
            assert res["ok"], f"Wine cmd failed: {res}"
            marker = mnt / "Users" / "dev" / "Documents" / "wine-zero-conv.txt"
            assert marker.is_file() and "NT_SEAMLESS_WINE_OK" in marker.read_text(errors="replace"), (
                f"marker missing! res={res} doc_files={[p.name for p in (mnt / 'Users' / 'dev' / 'Documents').iterdir()]}"
            )

            # 4. Simulate Wine app saving a setting in HKCU\Software & stop Wine cleanly
            stop_wine(wp)
            with (wp / "user.reg").open("a", encoding="utf-8") as f:
                f.write('\n[Software\\\\OrchTestApp] 1700000099\n"Mode"="wine-ntfs3"\n"Count"=dword:00000007\n')

            s_from = sync_from_wine(img, wp)
            assert s_from["ok"] and s_from["changed"]
            pend = get_pending_sync(img)
            assert pend["has_pending"]
            ptree, _ = parse_win_reg(Path(pend["path"]).read_bytes())
            assert ptree[r"HKEY_CURRENT_USER\Software\OrchTestApp"]["Mode"].value == "wine-ntfs3"
            assert ptree[r"HKEY_CURRENT_USER\Software\OrchTestApp"]["Count"].value == 7
        finally:
            stop_wine(wp)
            if mounted:
                subprocess.run([LSW, "mount", "down", "--json", str(mnt)], check=True, capture_output=True)
    print("[PASS] test_zero_conversion_wine_over_ntfs3 (real kernel ntfs3 + /usr/bin/wine + reg sync!)")


def test_cli_lsw_bottle():
    r = subprocess.run(NT_BOTTLE_CLI + ["list", "--json"], capture_output=True, text=True, check=True)
    d = json.loads(r.stdout)
    assert d["ok"] and isinstance(d["bottles"], list)
    names = [b["name"] for b in d["bottles"]]
    if "dev1" in names:
        r2 = subprocess.run(NT_BOTTLE_CLI + ["status", "dev1", "--json"], capture_output=True, text=True, check=True)
        d2 = json.loads(r2.stdout)
        assert d2["ok"] and d2["name"] == "dev1" and d2["runner"] in ("realnt", "wine")
    print(f"[PASS] test_cli_lsw_bottle (found bottles: {names})")


def main() -> int:
    test_manifest_and_flock()
    test_state_machine()
    test_zero_conversion_wine_over_ntfs3()
    test_cli_lsw_bottle()
    print("\nALL ORCHESTRATOR TESTS PASSED.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
