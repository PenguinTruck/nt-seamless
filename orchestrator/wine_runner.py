"""Zero-conversion Wine Runner directly over a Bottle's kernel ntfs3 C:\\ mount.

Architecture (Surgical Drive_C Symlink Layout):
  - `<WINEPREFIX>/drive_c/windows/` belongs exclusively to Wine (Wine's own builtin
    DLLs/system32/syswow64), so RealNT's `C:\\Windows` is 100% protected and Wine
    never collides with Windows 11 native system DLLs.
  - Every app/program/data directory on the Bottle's kernel `ntfs3` mount (`Program Files`,
    `Program Files (x86)`, `ProgramData`, `Games`, `nt-seamless`, etc.) is symlinked
    directly into `<WINEPREFIX>/drive_c/` — ZERO copy, ZERO conversion, native MAP_SHARED!
  - `<WINEPREFIX>/drive_c/users/` maps `Public`, `<windows_user>` (e.g. `dev`), AND
    `<linux_user>` directly to `<ntfs3_mnt>/Users/<windows_user>`, so `%USERPROFILE%`,
    `%APPDATA%`, `%LOCALAPPDATA%`, and game saves are shared live between RealNT and Wine.
"""
from __future__ import annotations

import getpass
import os
import shutil
import subprocess
import time
from pathlib import Path
from typing import Callable, Optional


class WineRunnerError(RuntimeError):
    pass


# Top-level RealNT C:\ entries that MUST NOT be symlinked into Wine's drive_c
PROTECTED_NT_TOP_ENTRIES = {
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
    "users",  # handled surgically so both <windows_user> and <linux_user> share C:\Users\<windows_user>
}


def find_wine_binary(preferred: str = "") -> str:
    if preferred and os.path.isfile(preferred) and os.access(preferred, os.X_OK):
        return preferred
    for cand in ("wine", "wine64"):
        p = shutil.which(cand)
        if p:
            return p
    raise WineRunnerError("找不到系統 Wine 執行檔（請安裝 wine 或在 manifest 指定 wine_binary）")


def find_wineserver_binary(wine_bin: str = "") -> str:
    if wine_bin:
        cand = str(Path(wine_bin).parent / "wineserver")
        if os.path.isfile(cand) and os.access(cand, os.X_OK):
            return cand
    p = shutil.which("wineserver")
    if p:
        return p
    raise WineRunnerError("找不到 wineserver")


def is_wine_running(wineprefix: str | Path) -> bool:
    """Detect whether any process is actively running inside this exact WINEPREFIX."""
    wp_real = os.path.realpath(str(wineprefix))
    if not os.path.isdir(wp_real):
        return False
    my_pid = os.getpid()
    try:
        for ent in os.scandir("/proc"):
            if not ent.name.isdigit():
                continue
            pid = int(ent.name)
            if pid == my_pid:
                continue
            try:
                env_bytes = Path(f"/proc/{pid}/environ").read_bytes()
            except OSError:
                continue
            for item in env_bytes.split(b"\x00"):
                if item.startswith(b"WINEPREFIX="):
                    val = item[11:].decode("utf-8", errors="ignore")
                    if val and os.path.realpath(val) == wp_real:
                        try:
                            comm = Path(f"/proc/{pid}/comm").read_text(errors="ignore").strip()
                        except OSError:
                            comm = ""
                        if comm and ("wine" in comm.lower() or comm.endswith(".exe")):
                            return True
                    break
    except OSError:
        pass
    return False


def _replace_with_symlink(link_path: Path, target: Path) -> None:
    if link_path.is_symlink():
        if os.path.realpath(str(link_path)) == os.path.realpath(str(target)):
            return
        link_path.unlink()
    elif link_path.is_dir():
        shutil.rmtree(link_path)
    elif link_path.exists():
        link_path.unlink()
    link_path.symlink_to(target)


def _find_ci_child(parent: Path, name: str) -> Optional[Path]:
    direct = parent / name
    if direct.exists():
        return direct
    lo = name.lower()
    try:
        for ent in parent.iterdir():
            if ent.name.lower() == lo:
                return ent
    except OSError:
        pass
    return None


def _wine_env(wineprefix: Path, wine_arch: str, gpu: str) -> dict[str, str]:
    env = os.environ.copy()
    env["WINEPREFIX"] = str(wineprefix)
    env["WINEARCH"] = wine_arch
    env.setdefault("WINEDEBUG", "-all")
    env.setdefault("WINEDLLOVERRIDES", "mscoree,mshtml=")
    env.setdefault("DISPLAY", ":0")
    if gpu == "nvidia":
        env.setdefault("__NV_PRIME_RENDER_OFFLOAD", "1")
        env.setdefault("__GLX_VENDOR_LIBRARY_NAME", "nvidia")
    return env


def _ensure_wine_bootstrapped(
    wp: Path,
    *,
    wine_binary: str = "",
    wine_arch: str = "win64",
    log: Optional[Callable[[str], None]] = None,
) -> None:
    """Initialize Wine's own drive_c/windows & base registry once (without touching RealNT C:)."""
    marker = wp / ".nt-wine-bootstrapped"
    if marker.is_file() and (wp / "drive_c" / "windows" / "system32").is_dir() and (wp / "system.reg").is_file():
        return
    wp.mkdir(parents=True, exist_ok=True)
    wine_bin = find_wine_binary(wine_binary)
    ws_bin = find_wineserver_binary(wine_bin)
    env = _wine_env(wp, wine_arch, gpu="intel")
    env["WINEDLLOVERRIDES"] = "mscoree,mshtml="
    if log:
        log(f"首次初始化 Wine 系統層 (drive_c/windows): {wp} ...")
    subprocess.run(
        [wine_bin, "wineboot", "--init"],
        env=env,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        timeout=60,
        check=False,
    )
    subprocess.run([ws_bin, "-w"], env=env, capture_output=True, timeout=30, check=False)
    if not (wp / "drive_c" / "windows").is_dir():
        raise WineRunnerError(f"wineboot 初始化失敗，找不到 {wp / 'drive_c' / 'windows'}")
    marker.write_text("v1\n", encoding="utf-8")


def prepare_wine_prefix(
    wineprefix: str | Path,
    mountpoint: str | Path,
    *,
    wine_binary: str = "",
    wine_arch: str = "win64",
    windows_user: str = "dev",
    log: Optional[Callable[[str], None]] = None,
) -> Path:
    """Prepare a zero-conversion Wine prefix over a Bottle's mounted NTFS C:\\ directory.

    Keeps Wine's own `drive_c/windows` isolated (protecting RealNT's `C:\\Windows`),
    while symlinking all RealNT Program Files, ProgramData, custom C:\\ folders, and
    user profiles (`C:\\Users\\dev` <-> `%USERPROFILE%`) directly to the `ntfs3` mount.
    """
    wp = Path(wineprefix)
    mnt = Path(os.path.realpath(str(mountpoint)))
    if not mnt.is_dir():
        raise WineRunnerError(f"Bottle 掛載目錄不存在: {mnt}")

    _ensure_wine_bootstrapped(wp, wine_binary=wine_binary, wine_arch=wine_arch, log=log)

    drive_c = wp / "drive_c"
    dos = wp / "dosdevices"
    dos.mkdir(parents=True, exist_ok=True)
    # Standard Wine c: -> ../drive_c (contains Wine's windows/ + symlinks to ntfs3)
    c_link = dos / "c:"
    if c_link.is_symlink():
        if os.readlink(c_link) != "../drive_c":
            c_link.unlink()
            c_link.symlink_to("../drive_c")
    elif not c_link.exists():
        c_link.symlink_to("../drive_c")

    # 1. Symlink every RealNT top-level app/data entry (Program Files, ProgramData, Games, etc.)
    linked: list[str] = []
    for ent in sorted(mnt.iterdir(), key=lambda p: p.name.lower()):
        if ent.name.lower() in PROTECTED_NT_TOP_ENTRIES:
            continue
        if not ent.is_dir():
            continue
        # Match existing Wine casing if a folder with same case-insensitive name exists in drive_c
        existing = _find_ci_child(drive_c, ent.name)
        dest = existing if existing is not None else (drive_c / ent.name)
        _replace_with_symlink(dest, ent)
        linked.append(ent.name)

    # 2. Wire drive_c/users/ -> RealNT C:\Users\... (Public + windows_user + linux_user alias)
    nt_users = _find_ci_child(mnt, "Users")
    wine_users = _find_ci_child(drive_c, "users") or (drive_c / "users")
    if wine_users.is_symlink():
        wine_users.unlink()
    wine_users.mkdir(parents=True, exist_ok=True)
    if nt_users and nt_users.is_dir():
        linux_user = getpass.getuser()
        nt_win_prof = _find_ci_child(nt_users, windows_user)
        for uent in sorted(nt_users.iterdir(), key=lambda p: p.name.lower()):
            if not uent.is_dir():
                continue
            if uent.name.lower() in ("default", "default user", "all users"):
                continue
            dest_u = _find_ci_child(wine_users, uent.name) or (wine_users / uent.name)
            _replace_with_symlink(dest_u, uent)
        # Map Linux username -> RealNT user profile so Wine's %USERPROFILE% / %APPDATA% hits C:\Users\dev!
        if nt_win_prof and nt_win_prof.is_dir():
            if linux_user.lower() != nt_win_prof.name.lower():
                dest_lu = _find_ci_child(wine_users, linux_user) or (wine_users / linux_user)
                _replace_with_symlink(dest_lu, nt_win_prof)
            # Linux kernel ntfs3 maps Windows Explorer's desktop.ini FILE_ATTRIBUTE_READONLY flag
            # on shell folders (Documents/Desktop/Downloads) to 0555; ensure owner-write so Wine apps
            # can save game configs & documents directly onto the Bottle's NTFS volume.
            for sub_nm in ("Documents", "Desktop", "Downloads", "Saved Games", "AppData"):
                sub_p = _find_ci_child(nt_win_prof, sub_nm)
                if sub_p and sub_p.is_dir():
                    try:
                        mode = sub_p.stat().st_mode
                        if not (mode & 0o200):
                            os.chmod(sub_p, (mode & 0o777) | 0o200)
                    except OSError:
                        pass

    if log:
        log(f"已就緒 0-轉換 Wine prefix: {wp} (已直連 {len(linked)} 個 C:\\ 目錄 + Users/{windows_user} -> {mnt})")
    return wp


def stop_wine(
    wineprefix: str | Path,
    *,
    wine_binary: str = "",
    timeout: float = 15.0,
    log: Optional[Callable[[str], None]] = None,
) -> bool:
    """Gracefully terminate wineserver for this prefix and wait until all file locks release."""
    wp = Path(wineprefix)
    if not wp.is_dir():
        return False
    ws = find_wineserver_binary(wine_binary)
    env = os.environ.copy()
    env["WINEPREFIX"] = str(wp)
    if log:
        log(f"停止 Wine prefix 行程並等待檔案釋放: {wp}")
    subprocess.run([ws, "-k"], env=env, capture_output=True, timeout=timeout)
    t0 = time.monotonic()
    while is_wine_running(wp) and time.monotonic() - t0 < timeout:
        time.sleep(0.15)
    return not is_wine_running(wp)


def exec_wine_app(
    wineprefix: str | Path,
    exe_path: str,
    args: list[str] | str = "",
    *,
    wine_binary: str = "",
    wine_arch: str = "win64",
    gpu: str = "nvidia",
    wait: bool = False,
    log_path: Optional[Path] = None,
    log: Optional[Callable[[str], None]] = None,
) -> dict[str, object]:
    """Launch a Windows executable inside the Bottle's zero-conversion Wine prefix."""
    wine_bin = find_wine_binary(wine_binary)
    wp = Path(wineprefix)
    if not (wp / "drive_c" / "windows").is_dir():
        raise WineRunnerError(f"Wine prefix 尚未初始化: {wp}")

    arg_list = [a for a in args.split()] if isinstance(args, str) else list(args)
    cmd = [wine_bin, exe_path, *arg_list]
    env = _wine_env(wp, wine_arch, gpu)

    if log:
        log(f"以 Wine (0-轉換 ntfs3) 執行: {' '.join(cmd)}")

    if wait:
        r = subprocess.run(cmd, env=env, capture_output=True, text=True)
        return {
            "ok": r.returncode == 0,
            "runner": "wine",
            "returncode": r.returncode,
            "stdout": r.stdout,
            "stderr": r.stderr,
        }

    lf = open(log_path, "ab") if log_path else subprocess.DEVNULL
    try:
        p = subprocess.Popen(
            cmd,
            env=env,
            stdin=subprocess.DEVNULL,
            stdout=lf,
            stderr=subprocess.STDOUT if log_path else subprocess.DEVNULL,
            start_new_session=True,
        )
    finally:
        if log_path and lf is not subprocess.DEVNULL:
            lf.close()
    return {"ok": True, "runner": "wine", "pid": p.pid, "cmd": cmd}
