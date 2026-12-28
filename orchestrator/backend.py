#!/usr/bin/env python3
"""NT-Seamless Scaffold Orchestration Backend.

Zero GUI dependencies (pure Python stdlib). Connects every implemented subsystem:
  - Libvirt Q35 UEFI + TPM 2.0 + IVSHMEM-plain (128 MB shared memory) + memfd shared
    + VirtIO-Balloon + VirtIO-VSOCK + VirtIO-SCSI + QGA + SPICE
  - VM lifecycle: Create / Clone / Reset / Delete / Start / Wake / Hibernate (managedsave
    integrated with nt-fs-host --suspend/--release) / Shutdown / Force-Off
  - Seamless RAIL projection (nt-rail-client --shm /dev/shm/<vm>-ivshmem)
  - Host GPU Vulkan Executor (nt-vk-host --gpu nvidia|intel)
  - Elastic Auto-Balloon Daemon (nt_balloon.py)
  - Live C:\\ bridge (nt-fs-host + nt-fs-agent.exe over AF_VSOCK with -T user|admin|system)
  - Fast offline kernel ntfs3 / rootless nt-fs-disk mount (lsw mount)
  - Queue / 3D Branch-on-Lock / 2c C:\\Windows review (lsw queue)
  - Base Windows image migration (lsw swap)
"""
from __future__ import annotations

import base64
import hashlib
import json
import os
import re
import shutil
import signal
import socket
import subprocess
import sys
import time
import xml.etree.ElementTree as ET
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable, Optional

REPO_ROOT = Path(__file__).resolve().parent.parent
SIBLING_ROOT = REPO_ROOT.parent


def _resolve_tool(env_var: str, sibling_rel: str, mono_rel: str, cmd_name: str = "") -> str:
    env_val = os.environ.get(env_var)
    if env_val:
        return env_val
    for cand in (SIBLING_ROOT / sibling_rel, REPO_ROOT / mono_rel):
        if cand.exists():
            return str(cand)
    if cmd_name:
        found = shutil.which(cmd_name)
        if found:
            return found
    return str(SIBLING_ROOT / sibling_rel)


VMS_BASE_DIR = Path(os.environ.get("NT_SEAMLESS_VMS_DIR") or (Path.home() / "vms" / "nt-base"))
BASE_IMG = VMS_BASE_DIR / "win11-ltsc-base.qcow2"
LAYERS_DIR = VMS_BASE_DIR / "layers"
MOUNT_ROOT = Path(os.environ.get("NT_SEAMLESS_MOUNT_ROOT") or (Path.home() / "nt-bottles"))
RUN_DIR = Path(os.environ.get("XDG_RUNTIME_DIR") or f"/run/user/{os.getuid()}") / "nt-seamless-ui"

VIRSH = ["virsh", "-c", "qemu:///system"]
LSW_BIN = _resolve_tool("LSW_BIN", "nt-fs/swap/lsw", "storage/swap/lsw", "lsw")
NT_FS_HOST = _resolve_tool("NT_FS_HOST", "nt-fs/nt-fs/nt-fs-host", "storage/nt-fs/nt-fs-host", "nt-fs-host")
NT_FS_AGENT = _resolve_tool("NT_FS_AGENT", "nt-fs/nt-fs/nt-fs-agent.exe", "storage/nt-fs/nt-fs-agent.exe")
NT_RAIL_CLIENT = _resolve_tool("NT_RAIL_CLIENT", "nt-rail/nt-rail-client", "linux-client/nt-rail-client", "nt-rail-client")
NT_AUDIO_HOST = _resolve_tool("NT_AUDIO_HOST", "nt-audio/nt-audio-host", "audio/nt-audio-host", "nt-audio-host")
NT_AUDIO_INSTALL_RT = _resolve_tool("NT_AUDIO_INSTALL_RT", "nt-audio/scripts/install-rt.sh", "audio/install-rt.sh")
NT_VK_HOST = _resolve_tool("NT_VK_HOST", "penguin-vgpu/host/nt-vk-host", "gpu/nt-vk-host", "nt-vk-host")
NT_BALLOON = _resolve_tool("NT_BALLOON", "nt-rail/src/nt_balloon.py", "linux-client/nt_balloon.py")
NT_URL_OPEN_EXE = _resolve_tool("NT_URL_OPEN_EXE", "nt-shm-agent/nt-url-open.exe", "win-agent/nt-url-open.exe")
DEPLOY_SHM_SH = _resolve_tool("DEPLOY_SHM_SH", "nt-shm-agent/scripts/deploy-shm-agent.sh", "deploy-shm-agent.sh")
DEPLOY_GPU_SH = _resolve_tool("DEPLOY_GPU_SH", "penguin-vgpu/guests/windows/deploy-gpu-icd.sh", "deploy-gpu-icd.sh")
MOUNT_INSTALL_SH = _resolve_tool("MOUNT_INSTALL_SH", "nt-fs/mount/install.sh", "storage/mount/install.sh")
MOUNT_DIR = Path(MOUNT_INSTALL_SH).parent
PENGUIN_PROVIDER_BIN = _resolve_tool(
    "PENGUIN_PROVIDER_BIN",
    "penguin-providers/penguin-provider",
    "penguin-providers/penguin-provider",
    "penguin-provider",
)

PROTECTED_BOTTLES = {"dev1", "base"}
NAME_RE = re.compile(r"^[a-zA-Z0-9][a-zA-Z0-9_-]{0,31}$")


class BackendError(RuntimeError):
    pass


def _run(
    cmd: list[str],
    check: bool = True,
    timeout: Optional[float] = 60,
    env: Optional[dict[str, str]] = None,
) -> subprocess.CompletedProcess[str]:
    r = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout, env=env)
    if check and r.returncode != 0:
        msg = (r.stderr or r.stdout or f"exit code {r.returncode}").strip()
        raise BackendError(f"{' '.join(cmd[:4])}: {msg}")
    return r


def _vsock_port_for(name: str) -> int:
    """Deterministic per-bottle AF_VSOCK port for nt-fs-host / nt-fs-agent (5600..5899)."""
    h = int(hashlib.sha256(name.encode("utf-8")).hexdigest()[:8], 16)
    return 5600 + (h % 300)


def _mount_dir_for(name: str) -> Path:
    return MOUNT_ROOT / name / "C"


def _human_size(nbytes: int) -> str:
    val = float(max(0, nbytes))
    for unit in ("B", "KiB", "MiB", "GiB", "TiB"):
        if val < 1024.0 or unit == "TiB":
            return f"{val:.1f} {unit}" if unit != "B" else f"{int(val)} B"
        val /= 1024.0
    return f"{val:.1f} TiB"


def _qemu_img_info(path: Path) -> dict[str, Any]:
    r = _run(["qemu-img", "info", "-U", "--output=json", str(path)], check=False, timeout=10)
    if r.returncode != 0:
        return {}
    try:
        return json.loads(r.stdout)
    except ValueError:
        return {}


def _is_mountpoint(p: Path) -> bool:
    """Check /proc/mounts directly — NEVER call os.path.ismount()/stat() on a FUSE mountpoint
    because FUSE getattr('/') blocks while waiting for nt-fs-agent to connect!
    """
    return bool(_mount_fstype(p))


def _mount_fstype(p: Path) -> str:
    target = os.path.normpath(os.path.abspath(str(p)))
    try:
        with open("/proc/mounts", "r", encoding="utf-8") as f:
            for ln in f:
                parts = ln.split()
                if len(parts) >= 3:
                    mp = parts[1].replace("\\040", " ")
                    if os.path.normpath(mp) == target:
                        return parts[2]
    except OSError:
        pass
    return ""


def _pgrep_pids(pattern: str, full: bool = True) -> list[int]:
    cmd = ["pgrep", "-f" if full else "-x", pattern]
    r = _run(cmd, check=False, timeout=5)
    if r.returncode != 0:
        return []
    out = []
    for ln in r.stdout.splitlines():
        ln = ln.strip()
        if ln.isdigit():
            pid = int(ln)
            if pid != os.getpid():
                out.append(pid)
    return out


def _kill_pids(pids: list[int], sig: int = signal.SIGTERM) -> None:
    for pid in pids:
        try:
            os.kill(pid, sig)
        except OSError:
            pass


# ---- Data structures ----
@dataclass
class BottleInfo:
    name: str
    vm_name: str
    image: str
    backing: str = ""
    backing_name: str = ""
    actual_size: int = 0
    virtual_size: int = 0
    state: str = "no-vm"  # running, hibernated, shut off, paused, no-vm
    managed_save: bool = False
    protected: bool = False
    children: list[str] = field(default_factory=list)
    vcpus: int = 0
    max_ram_mb: int = 0
    cur_ram_mb: int = 0
    shmem_name: str = ""
    shmem_mb: int = 0
    shmem_path: str = ""
    has_vsock: bool = False
    vsock_cid: Optional[int] = None
    has_balloon: bool = False
    has_tpm: bool = False
    has_gatefs: bool = False
    ip: str = ""
    mountpoint: str = ""
    mount_kind: str = ""  # "", "live", "ntfs3", "disk"
    live_fs_status: str = ""
    balloon_running: bool = False
    queue_pending: int = 0
    queue_conflicts: int = 0
    runner: str = "realnt"  # "realnt" | "wine"
    wine_active: bool = False
    wineprefix: str = ""
    reg_pending: bool = False
    reg_pending_count: int = 0


# ---- Libvirt inspection ----
def _virsh_dominfo(vm: str) -> Optional[dict[str, str]]:
    r = _run(VIRSH + ["dominfo", vm], check=False, timeout=15)
    if r.returncode != 0:
        return None
    info: dict[str, str] = {}
    for ln in r.stdout.splitlines():
        if ":" in ln:
            k, v = ln.split(":", 1)
            info[k.strip()] = v.strip()
    return info


def _parse_vm_xml(vm: str) -> dict[str, Any]:
    r = _run(VIRSH + ["dumpxml", vm], check=False, timeout=15)
    if r.returncode != 0 or not r.stdout.strip():
        return {}
    out: dict[str, Any] = {}
    try:
        root = ET.fromstring(r.stdout)
    except ET.ParseError:
        return {}
    mem = root.find("memory")
    if mem is not None and mem.text and mem.text.isdigit():
        unit = mem.attrib.get("unit", "KiB")
        val = int(mem.text)
        out["max_ram_mb"] = val // 1024 if unit.startswith("K") else val
    cmem = root.find("currentMemory")
    if cmem is not None and cmem.text and cmem.text.isdigit():
        unit = cmem.attrib.get("unit", "KiB")
        val = int(cmem.text)
        out["cur_ram_mb"] = val // 1024 if unit.startswith("K") else val
    vcpu = root.find("vcpu")
    if vcpu is not None and vcpu.text and vcpu.text.isdigit():
        out["vcpus"] = int(vcpu.text)
    devs = root.find("devices")
    if devs is not None:
        sh = devs.find("shmem")
        if sh is not None:
            sname = sh.attrib.get("name", "")
            out["shmem_name"] = sname
            out["shmem_path"] = f"/dev/shm/{sname}" if sname else ""
            sz = sh.find("size")
            if sz is not None and sz.text and sz.text.isdigit():
                out["shmem_mb"] = int(sz.text)
        vs = devs.find("vsock")
        if vs is not None:
            out["has_vsock"] = True
            cid_el = vs.find("cid")
            if cid_el is not None and cid_el.attrib.get("address", "").isdigit():
                out["vsock_cid"] = int(cid_el.attrib["address"])
        if devs.find("memballoon") is not None:
            out["has_balloon"] = True
        if devs.find("tpm") is not None:
            out["has_tpm"] = True
        for fs in devs.findall("filesystem"):
            tgt = fs.find("target")
            if tgt is not None and tgt.attrib.get("dir") == "nt_gatefs":
                out["has_gatefs"] = True
    return out


def get_vm_ip(vm: str) -> str:
    for extra in (["--source", "agent"], []):
        r = _run(VIRSH + ["domifaddr", vm] + extra, check=False, timeout=5)
        if r.returncode != 0:
            continue
        for ln in r.stdout.splitlines():
            m = re.search(r"(\d+\.\d+\.\d+\.\d+)/\d+", ln)
            if m:
                ip = m.group(1)
                if not ip.startswith("127.") and not ip.startswith("169.254."):
                    return ip
    return ""


def get_vm_memstats(vm: str) -> dict[str, int]:
    r = _run(VIRSH + ["dommemstat", vm], check=False, timeout=5)
    if r.returncode != 0:
        return {}
    st: dict[str, int] = {}
    for ln in r.stdout.splitlines():
        parts = ln.split()
        if len(parts) == 2 and parts[1].isdigit():
            st[parts[0]] = int(parts[1])
    return st


# ---- QGA helpers ----
def qga_exec_raw(vm: str, payload: dict[str, Any], timeout: float = 10) -> Any:
    r = _run(VIRSH + ["qemu-agent-command", vm, json.dumps(payload)], timeout=timeout)
    return json.loads(r.stdout).get("return")


def qga_ping(vm: str) -> bool:
    r = _run(VIRSH + ["qemu-agent-command", vm, '{"execute":"guest-ping"}'], check=False, timeout=3)
    return r.returncode == 0


def qga_wait(vm: str, timeout_sec: float = 60.0) -> bool:
    t0 = time.monotonic()
    while time.monotonic() - t0 < timeout_sec:
        if qga_ping(vm):
            return True
        time.sleep(1.0)
    return False


def qga_powershell(vm: str, script: str, timeout: float = 30.0) -> tuple[int, str, str]:
    ret = qga_exec_raw(
        vm,
        {
            "execute": "guest-exec",
            "arguments": {
                "path": "powershell.exe",
                "arg": ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", script],
                "capture-output": True,
            },
        },
        timeout=10,
    )
    pid = ret["pid"]
    t0 = time.monotonic()
    while time.monotonic() - t0 < timeout:
        st = qga_exec_raw(vm, {"execute": "guest-exec-status", "arguments": {"pid": pid}}, timeout=10)
        if st.get("exited"):
            out = base64.b64decode(st.get("out-data", "")).decode("utf-8", "replace")
            err = base64.b64decode(st.get("err-data", "")).decode("utf-8", "replace")
            return int(st.get("exitcode", 0)), out, err
        time.sleep(0.25)
    raise BackendError(f"QGA command timed out on {vm}")


def qga_upload_file(vm: str, local_path: str, guest_path: str) -> None:
    data = Path(local_path).read_bytes()
    h = qga_exec_raw(vm, {"execute": "guest-file-open", "arguments": {"path": guest_path, "mode": "wb"}})
    try:
        chunk = 48 * 1024
        for off in range(0, len(data), chunk):
            qga_exec_raw(
                vm,
                {
                    "execute": "guest-file-write",
                    "arguments": {"handle": h, "buf-b64": base64.b64encode(data[off : off + chunk]).decode("ascii")},
                },
            )
    finally:
        qga_exec_raw(vm, {"execute": "guest-file-close", "arguments": {"handle": h}})


# ---- Global host daemon helpers ----
def get_host_daemons_status() -> dict[str, Any]:
    vk_pids = _pgrep_pids("nt-vk-host", full=False)
    vk_gpu = ""
    if vk_pids:
        try:
            cmd = Path(f"/proc/{vk_pids[0]}/cmdline").read_text(errors="ignore").replace("\x00", " ")
            m = re.search(r"--gpu\s+(\S+)", cmd)
            vk_gpu = m.group(1) if m else "nvidia"
        except OSError:
            vk_gpu = "nvidia"
    r_m = _run([LSW_BIN, "mount", "status", "--json"], check=False, timeout=5)
    ntfs3_installed = False
    mounts: list[dict[str, Any]] = []
    if r_m.returncode == 0:
        try:
            jm = json.loads(r_m.stdout)
            ntfs3_installed = bool(jm.get("ntfs3_installed"))
            mounts = jm.get("mounts", [])
        except ValueError:
            pass
    # Check if installed mount helper files differ from repo
    helper_outdated = False
    if ntfs3_installed:
        pairs = (
            (Path("/usr/libexec/lsw-ntfs-mount"), MOUNT_DIR / "lsw-ntfs-mount"),
            (Path("/etc/systemd/system/lsw-ntfs-mount@.service"), MOUNT_DIR / "lsw-ntfs-mount@.service"),
            (Path("/etc/polkit-1/rules.d/50-lsw-ntfs-mount.rules"), MOUNT_DIR / "50-lsw-ntfs-mount.rules"),
            (Path("/etc/libvirt/hooks/qemu.d/nt-ivshmem-perms"), MOUNT_DIR / "nt-ivshmem-hook"),
        )
        for inst_p, repo_p in pairs:
            if repo_p.is_file():
                try:
                    if not inst_p.is_file() or inst_p.read_bytes() != repo_p.read_bytes():
                        helper_outdated = True
                        break
                except OSError:
                    # /etc/polkit-1/rules.d may be root-only readable on some distros; skip unreadable
                    pass
    return {
        "vk_host_running": bool(vk_pids),
        "vk_host_pids": vk_pids,
        "vk_gpu": vk_gpu,
        "ntfs3_installed": ntfs3_installed,
        "helper_outdated": helper_outdated,
        "tracked_mounts": mounts,
        "rail_pids": _pgrep_pids("nt-rail-client", full=False),
        "fs_host_pids": _pgrep_pids("nt-fs-host", full=False),
    }


def _detect_default_terminal() -> Optional[str]:
    """Find the system/desktop default terminal emulator."""
    env_term = os.environ.get("TERMINAL", "").strip()
    if env_term and shutil.which(env_term):
        return env_term
    # KDE Plasma default terminal setting
    for krc in ("kreadconfig6", "kreadconfig5"):
        if shutil.which(krc):
            r = _run([krc, "--file", "kdeglobals", "--group", "General", "--key", "TerminalApplication"], check=False, timeout=3)
            cand = r.stdout.strip()
            if cand and shutil.which(cand):
                return cand
    for cand in (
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
    ):
        if shutil.which(cand):
            return cand
    return None


def _launch_in_terminal(shell_cmd: str) -> str:
    term = _detect_default_terminal()
    if not term:
        raise BackendError(f"找不到系統終端機，請手動執行：sudo {MOUNT_INSTALL_SH}")
    base = os.path.basename(term)
    if base == "gnome-terminal":
        argv = [term, "--", "bash", "-c", shell_cmd]
    elif base == "wezterm":
        argv = [term, "start", "--", "bash", "-c", shell_cmd]
    else:
        argv = [term, "-e", "bash", "-c", shell_cmd]
    env = os.environ.copy()
    env.setdefault("DISPLAY", ":0")
    subprocess.Popen(
        argv,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        env=env,
        start_new_session=True,
    )
    return base


def install_mount_helper(log: Optional[Callable[[str], None]] = None) -> dict[str, Any]:
    """Install/update lsw-ntfs-mount systemd unit + polkit rule.
    Uses pkexec when available (native desktop auth dialog), falling back to opening
    the system default terminal with `sudo install.sh`.
    """
    if not os.path.isfile(MOUNT_INSTALL_SH):
        raise BackendError(f"找不到安裝腳本: {MOUNT_INSTALL_SH}")

    pkexec = shutil.which("pkexec")
    if pkexec:
        if log:
            log(f"透過 pkexec 請求授權安裝/更新掛載 helper: {MOUNT_INSTALL_SH}")
        env = os.environ.copy()
        env.setdefault("DISPLAY", ":0")
        r = _run([pkexec, MOUNT_INSTALL_SH], check=False, timeout=180, env=env)
        if r.returncode == 0:
            if log and r.stdout.strip():
                log(r.stdout.strip())
            return {"ok": True, "method": "pkexec", "status": "installed"}
        err = (r.stderr or r.stdout or "").strip()
        if r.returncode == 126 or "dismissed" in err.lower():
            raise BackendError("已取消授權")
        # No polkit agent / pkexec unavailable -> fall back to terminal
        if log:
            log(f"pkexec 無法完成授權 ({err or f'rc={r.returncode}'})，改開啟系統終端機執行 sudo ...")

    quoted = "'" + MOUNT_INSTALL_SH.replace("'", "'\\''") + "'"
    cmd = f"sudo {quoted}; rc=$?; echo ''; if [ $rc -eq 0 ]; then echo '安裝完成！'; else echo \"失敗 (rc=$rc)\"; fi; read -rp '按 Enter 關閉視窗...' _"
    term = _launch_in_terminal(cmd)
    if log:
        log(f"已開啟終端機 ({term}) 執行 sudo {MOUNT_INSTALL_SH}，完成後狀態會自動變綠")
    return {"ok": True, "method": "terminal", "terminal": term, "status": "launched"}


def ensure_vk_host(gpu: str = "nvidia", log: Optional[Callable[[str], None]] = None) -> None:
    if not os.path.isfile(NT_VK_HOST):
        return
    pids = _pgrep_pids("nt-vk-host", full=False)
    if pids:
        # Check if user switched GPU preference
        try:
            cmd = Path(f"/proc/{pids[0]}/cmdline").read_text(errors="ignore").replace("\x00", " ")
            cur = "intel" if "--gpu intel" in cmd else "nvidia"
            if cur == gpu:
                return
            _kill_pids(pids)
            time.sleep(0.3)
        except OSError:
            return
    if log:
        log(f"啟動 Host Vulkan GPU 執行器: nt-vk-host --gpu {gpu}")
    with open("/tmp/nt-vk-host.log", "ab") as lf:
        subprocess.Popen(
            [NT_VK_HOST, "--gpu", gpu],
            stdin=subprocess.DEVNULL,
            stdout=lf,
            stderr=subprocess.STDOUT,
            start_new_session=True,
        )
    time.sleep(0.2)


def stop_vk_host() -> None:
    _kill_pids(_pgrep_pids("nt-vk-host", full=False))


def ensure_balloon(vm: str, log: Optional[Callable[[str], None]] = None) -> None:
    if not os.path.isfile(NT_BALLOON):
        return
    if _pgrep_pids(f"nt_balloon.py {vm}"):
        return
    if log:
        log(f"啟動彈性記憶體 Auto-Balloon: nt_balloon.py {vm}")
    with open(f"/tmp/nt-balloon-{vm}.log", "ab") as lf:
        subprocess.Popen(
            ["python3", NT_BALLOON, vm],
            stdin=subprocess.DEVNULL,
            stdout=lf,
            stderr=subprocess.STDOUT,
            start_new_session=True,
        )


def stop_balloon(vm: str) -> None:
    _kill_pids(_pgrep_pids(f"nt_balloon.py {vm}"))


# ---- Bottle listing ----
def _lsw_tracked_mounts() -> dict[str, dict[str, Any]]:
    r = _run([LSW_BIN, "mount", "status", "--json"], check=False, timeout=5)
    out: dict[str, dict[str, Any]] = {}
    if r.returncode == 0:
        try:
            for m in json.loads(r.stdout).get("mounts", []):
                if m.get("active"):
                    out[os.path.realpath(m["image"])] = m
        except ValueError:
            pass
    return out


def _quick_queue_counts(image: str) -> tuple[int, int]:
    cdir = Path(image + ".nt-fs-conflicts")
    conflicts = 0
    if cdir.is_dir():
        for d in cdir.iterdir():
            if d.is_dir() and (d / "info").is_file() and not (d / "resolved").exists():
                conflicts += 1
    qdir = Path(image + ".nt-fs-queue")
    pending = 0
    if qdir.is_dir():
        br = qdir / "branch" / "state"
        if br.is_file():
            try:
                pending += sum(
                    1 for ln in br.read_text(errors="ignore").splitlines()
                    if ln.strip() and not ln.startswith("V1 ")
                )
            except OSError:
                pass
        ops = qdir / "ops"
        if ops.is_file():
            try:
                pending += sum(1 for ln in ops.read_text(errors="ignore").splitlines() if ln.strip())
            except OSError:
                pass
    return pending, conflicts


def _orchestrator_meta(name: str, image: str, backing: str) -> tuple[str, bool, str, bool, int]:
    """Read manifest runner, live Wine activity, and pending registry sync count."""
    try:
        if str(REPO_ROOT) not in sys.path:
            sys.path.insert(0, str(REPO_ROOT))
        for _reg_dir in (os.environ.get("NT_REGISTRY_DIR"), str(SIBLING_ROOT / "nt-registry"), str(REPO_ROOT / "storage")):
            if _reg_dir and Path(_reg_dir).is_dir() and _reg_dir not in sys.path:
                sys.path.insert(0, _reg_dir)
        from orchestrator.manifest import load_or_init_manifest  # type: ignore
        from orchestrator.wine_runner import is_wine_running  # type: ignore
        from registry.nt_reg import get_pending_sync  # type: ignore

        m = load_or_init_manifest(name, image=image, backing=backing)
        w_act = is_wine_running(m.wineprefix)
        pend = get_pending_sync(image)
        p_cnt = int(pend.get("stats", {}).get("keys_modified", 0)) if pend.get("has_pending") else 0
        return m.runner, w_act, m.wineprefix, bool(pend.get("has_pending")), p_cnt
    except Exception:
        return "realnt", False, "", False, 0


def list_bottles() -> list[BottleInfo]:
    LAYERS_DIR.mkdir(parents=True, exist_ok=True)
    tracked_offline = _lsw_tracked_mounts()

    # Discover all qcow2 overlays in LAYERS_DIR
    img_paths = sorted(LAYERS_DIR.glob("*.qcow2"))
    infos_by_path: dict[str, dict[str, Any]] = {}
    children_map: dict[str, list[str]] = {}

    for p in img_paths:
        real = os.path.realpath(str(p))
        qi = _qemu_img_info(p)
        infos_by_path[real] = qi
        bk = qi.get("backing-filename", "")
        if bk:
            bk_real = os.path.realpath(bk)
            children_map.setdefault(bk_real, []).append(p.stem)

    results: list[BottleInfo] = []
    for p in img_paths:
        name = p.stem
        vm = f"nt-{name}"
        real = os.path.realpath(str(p))
        qi = infos_by_path.get(real, {})
        bk = qi.get("backing-filename", "")
        bk_name = Path(bk).stem if bk else ""
        if bk and os.path.realpath(bk) == os.path.realpath(str(BASE_IMG)):
            bk_name = "win11-ltsc-base"

        di = _virsh_dominfo(vm)
        msave = False
        if di is None:
            state = "no-vm"
        else:
            raw_state = di.get("State", "shut off")
            msave = di.get("Managed save", "no").lower() == "yes"
            if raw_state == "shut off" and msave:
                state = "hibernated"
            else:
                state = raw_state

        x = _parse_vm_xml(vm) if di is not None else {}
        ip = get_vm_ip(vm) if state == "running" else ""

        # Check mount status (offline lsw mount OR live nt-fs-host)
        mnt_dir = _mount_dir_for(name)
        mnt_path = ""
        mnt_kind = ""
        live_status = ""
        if real in tracked_offline:
            tm = tracked_offline[real]
            mnt_path = tm["mountpoint"]
            mnt_kind = tm.get("backend", "ntfs3")
        elif _is_mountpoint(mnt_dir):
            fst = _mount_fstype(mnt_dir)
            mnt_path = str(mnt_dir)
            if "nt-fs-host" in fst or "fuse" in fst:
                mnt_kind = "live"
                if os.path.isfile(NT_FS_HOST):
                    rs = _run([NT_FS_HOST, "--status", str(mnt_dir)], check=False, timeout=3)
                    live_status = (rs.stdout or rs.stderr).strip()
            else:
                mnt_kind = fst or "mounted"

        q_pend, q_conf = _quick_queue_counts(real)
        runner, wine_act, wineprefix, reg_pend, reg_cnt = _orchestrator_meta(name, real, bk)
        results.append(
            BottleInfo(
                name=name,
                vm_name=vm,
                image=real,
                backing=bk,
                backing_name=bk_name,
                actual_size=int(qi.get("actual-size", p.stat().st_size if p.exists() else 0)),
                virtual_size=int(qi.get("virtual-size", 0)),
                state=state,
                managed_save=msave,
                protected=(name in PROTECTED_BOTTLES),
                children=sorted(children_map.get(real, [])),
                vcpus=int(x.get("vcpus", 0)),
                max_ram_mb=int(x.get("max_ram_mb", 0)),
                cur_ram_mb=int(x.get("cur_ram_mb", 0)),
                shmem_name=str(x.get("shmem_name", "")),
                shmem_mb=int(x.get("shmem_mb", 0)),
                shmem_path=str(x.get("shmem_path", "")),
                has_vsock=bool(x.get("has_vsock", False)),
                vsock_cid=x.get("vsock_cid"),
                has_balloon=bool(x.get("has_balloon", False)),
                has_tpm=bool(x.get("has_tpm", False)),
                has_gatefs=bool(x.get("has_gatefs", False)),
                ip=ip,
                mountpoint=mnt_path,
                mount_kind=mnt_kind,
                live_fs_status=live_status,
                balloon_running=bool(_pgrep_pids(f"nt_balloon.py {vm}")),
                queue_pending=q_pend,
                queue_conflicts=q_conf,
                runner=runner,
                wine_active=wine_act,
                wineprefix=wineprefix,
                reg_pending=reg_pend,
                reg_pending_count=reg_cnt,
            )
        )
    return results


def list_parent_candidates() -> list[tuple[str, str]]:
    """Return list of (label, image_path) usable as backing images when creating a new Bottle."""
    cands: list[tuple[str, str]] = []
    dev1 = LAYERS_DIR / "dev1.qcow2"
    if dev1.is_file():
        cands.append(("dev1 (推薦：已內建 IVSHMEM / TSF / Vulkan ICD / RAIL)", str(dev1)))
    if BASE_IMG.is_file():
        cands.append(("win11-ltsc-base (乾淨 Win11 LTSC 基底)", str(BASE_IMG)))
    for p in sorted(LAYERS_DIR.glob("*.qcow2")):
        if p.stem != "dev1":
            cands.append((f"{p.stem} ({p.name})", str(p)))
    return cands


# ---- Create / Reset / Delete Bottle ----
def _build_domain_xml(
    vm_name: str,
    img_path: str,
    vcpus: int,
    max_ram_mb: int,
    cur_ram_mb: int,
    enable_shmem: bool,
    shmem_mb: int,
    enable_vsock: bool,
    enable_balloon: bool,
    enable_net: bool,
    enable_gatefs: bool,
) -> str:
    max_kib = max_ram_mb * 1024
    cur_kib = min(cur_ram_mb, max_ram_mb) * 1024 if enable_balloon else max_kib

    mem_backing = """  <memoryBacking>
    <source type='memfd'/>
    <access mode='shared'/>
  </memoryBacking>"""

    net_xml = (
        """    <interface type='network'>
      <source network='default'/>
      <model type='virtio'/>
    </interface>"""
        if enable_net
        else ""
    )

    gatefs_xml = (
        f"""    <filesystem type='mount' accessmode='passthrough'>
      <driver type='virtiofs'/>
      <binary path='/usr/libexec/virtiofsd'>
        <cache mode='none'/>
      </binary>
      <source dir='{VMS_BASE_DIR / "gatefs-mnt"}'/>
      <target dir='nt_gatefs'/>
    </filesystem>"""
        if enable_gatefs
        else ""
    )

    balloon_xml = (
        """    <memballoon model='virtio' autodeflate='on' freePageReporting='on'>
      <stats period='2'/>
    </memballoon>"""
        if enable_balloon
        else """    <memballoon model='none'/>"""
    )

    shmem_xml = (
        f"""    <shmem name='{vm_name}-ivshmem' role='master'>
      <model type='ivshmem-plain'/>
      <size unit='M'>{shmem_mb}</size>
    </shmem>"""
        if enable_shmem
        else ""
    )

    vsock_xml = (
        """    <vsock model='virtio'>
      <cid auto='yes'/>
    </vsock>"""
        if enable_vsock
        else ""
    )

    return f"""<domain type='kvm'>
  <name>{vm_name}</name>
  <memory unit='KiB'>{max_kib}</memory>
  <currentMemory unit='KiB'>{cur_kib}</currentMemory>
{mem_backing}
  <vcpu placement='static'>{vcpus}</vcpu>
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
      <source file='{img_path}'/>
      <target dev='sda' bus='scsi'/>
    </disk>
    <controller type='scsi' index='0' model='virtio-scsi'/>
    <controller type='usb' index='0' model='qemu-xhci' ports='15'/>
    <controller type='virtio-serial' index='0'/>
{gatefs_xml}
{net_xml}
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
{balloon_xml}
{shmem_xml}
{vsock_xml}
  </devices>
</domain>
"""


def create_bottle(
    name: str,
    backing_path: str,
    vcpus: int = 4,
    max_ram_mb: int = 8192,
    cur_ram_mb: int = 2048,
    enable_shmem: bool = True,
    shmem_mb: int = 128,
    enable_vsock: bool = True,
    enable_balloon: bool = True,
    enable_net: bool = True,
    enable_gatefs: bool = False,
    log: Optional[Callable[[str], None]] = None,
) -> BottleInfo:
    name = name.strip()
    if not NAME_RE.match(name):
        raise BackendError("名稱只允許英數字、底線、連字號（1–32 字元，開頭為英數字）")
    if name in PROTECTED_BOTTLES:
        raise BackendError(f"'{name}' 是保留名稱")

    vm = f"nt-{name}"
    img = LAYERS_DIR / f"{name}.qcow2"
    backing = Path(backing_path)
    if not backing.is_file():
        raise BackendError(f"找不到父層映像檔: {backing}")
    if img.exists():
        raise BackendError(f"映像檔已存在: {img}")
    if _virsh_dominfo(vm) is not None:
        raise BackendError(f"Libvirt VM 已存在: {vm}")

    # Ensure parent VM is shut off before branching (never mutate parent file!)
    if backing.parent.resolve() == LAYERS_DIR.resolve():
        parent_vm = f"nt-{backing.stem}"
        pdi = _virsh_dominfo(parent_vm)
        if pdi and pdi.get("State") != "shut off":
            raise BackendError(f"父層 VM '{parent_vm}' 目前為 {pdi.get('State')}，請先關機再建立分支")

    LAYERS_DIR.mkdir(parents=True, exist_ok=True)
    if log:
        log(f"建立 4KB cluster CoW qcow2: {img.name} (backing={backing.name})")
    _run(
        [
            "qemu-img",
            "create",
            "-f",
            "qcow2",
            "-o",
            "cluster_size=4k",
            "-F",
            "qcow2",
            "-b",
            str(backing),
            str(img),
        ]
    )
    os.chmod(img, 0o664)
    _run(["setfacl", "-m", "u:libvirt-qemu:rw", str(img)], check=False)

    xml = _build_domain_xml(
        vm_name=vm,
        img_path=str(img),
        vcpus=vcpus,
        max_ram_mb=max_ram_mb,
        cur_ram_mb=cur_ram_mb,
        enable_shmem=enable_shmem,
        shmem_mb=shmem_mb,
        enable_vsock=enable_vsock,
        enable_balloon=enable_balloon,
        enable_net=enable_net,
        enable_gatefs=enable_gatefs,
    )
    RUN_DIR.mkdir(parents=True, exist_ok=True)
    xml_file = RUN_DIR / f"{vm}.xml"
    xml_file.write_text(xml, encoding="utf-8")
    try:
        if enable_shmem:
            _ensure_shmem_file(f"/dev/shm/{vm}-ivshmem", shmem_mb, log=log)
        if log:
            log(f"定義 Libvirt Q35 VM: {vm} (IVSHMEM={'128M' if enable_shmem else 'OFF'}, VSOCK={enable_vsock}, Balloon={enable_balloon})")
        _run(VIRSH + ["define", str(xml_file)])
    except Exception:
        img.unlink(missing_ok=True)
        raise
    finally:
        xml_file.unlink(missing_ok=True)

    return next(b for b in list_bottles() if b.name == name)


def delete_bottle(name: str, log: Optional[Callable[[str], None]] = None) -> None:
    if name in PROTECTED_BOTTLES:
        raise BackendError(f"'{name}' 受保護，不可刪除")
    bottles = {b.name: b for b in list_bottles()}
    b = bottles.get(name)
    if not b:
        raise BackendError(f"找不到 Bottle: {name}")
    if b.children:
        raise BackendError(f"無法刪除 '{name}'：子層 {', '.join(b.children)} 依賴它")

    # Clean mounts & daemons
    unmount_any(name, log=log)
    stop_balloon(b.vm_name)
    stop_audio_host(name)

    if b.state == "running":
        if log:
            log(f"強制停止執行中的 {b.vm_name} ...")
        _run(VIRSH + ["destroy", b.vm_name], check=False)
    if b.managed_save:
        _run(VIRSH + ["managedsave-remove", b.vm_name], check=False)
    if _virsh_dominfo(b.vm_name) is not None:
        if log:
            log(f"移除 Libvirt VM 定義 (含 NVRAM / TPM): {b.vm_name}")
        _run(VIRSH + ["undefine", b.vm_name, "--nvram", "--tpm"])

    for p in (
        Path(b.image),
        Path(b.image + ".nt-fs-conflicts"),
        Path(b.image + ".nt-fs-queue"),
        Path(b.image + ".nt-fs-writes"),
        Path(b.image + ".nt-swap"),
        Path(b.image + ".nt-reg-sync"),
    ):
        if p.is_dir():
            shutil.rmtree(p, ignore_errors=True)
        elif p.exists():
            p.unlink(missing_ok=True)
    if b.wineprefix and Path(b.wineprefix).is_dir():
        shutil.rmtree(b.wineprefix, ignore_errors=True)
    try:
        if str(REPO_ROOT) not in sys.path:
            sys.path.insert(0, str(REPO_ROOT))
        from orchestrator.manifest import delete_manifest  # type: ignore
        delete_manifest(name)
    except Exception:
        pass
    # Remove leftover /dev/shm ivshmem file if owned by us
    if b.shmem_path and os.path.exists(b.shmem_path):
        try:
            os.unlink(b.shmem_path)
        except OSError:
            pass
    mnt = _mount_dir_for(name)
    if mnt.parent.is_dir() and not _is_mountpoint(mnt):
        shutil.rmtree(mnt.parent, ignore_errors=True)
    if log:
        log(f"已刪除 Bottle '{name}'")


def reset_bottle(name: str, log: Optional[Callable[[str], None]] = None) -> None:
    if name in PROTECTED_BOTTLES:
        raise BackendError(f"'{name}' 受保護，不可重置")
    bottles = {b.name: b for b in list_bottles()}
    b = bottles.get(name)
    if not b:
        raise BackendError(f"找不到 Bottle: {name}")
    if b.children:
        raise BackendError(f"無法重置 '{name}'：子層 {', '.join(b.children)} 依賴它")
    if b.state != "shut off":
        raise BackendError(f"'{b.vm_name}' 目前為 {b.state}，請先完全關機再重置")
    if not b.backing:
        raise BackendError(f"'{name}' 沒有父層 backing image，無法重置")

    unmount_any(name, log=log)
    for p in (
        Path(b.image),
        Path(b.image + ".nt-fs-conflicts"),
        Path(b.image + ".nt-fs-queue"),
        Path(b.image + ".nt-fs-writes"),
        Path(b.image + ".nt-swap"),
        Path(b.image + ".nt-reg-sync"),
    ):
        if p.is_dir():
            shutil.rmtree(p, ignore_errors=True)
        elif p.exists():
            p.unlink(missing_ok=True)
    if b.wineprefix and Path(b.wineprefix).is_dir():
        shutil.rmtree(b.wineprefix, ignore_errors=True)
    try:
        if str(REPO_ROOT) not in sys.path:
            sys.path.insert(0, str(REPO_ROOT))
        from orchestrator.manifest import delete_manifest  # type: ignore
        delete_manifest(name)
    except Exception:
        pass

    _run(
        [
            "qemu-img",
            "create",
            "-f",
            "qcow2",
            "-o",
            "cluster_size=4k",
            "-F",
            "qcow2",
            "-b",
            b.backing,
            b.image,
        ]
    )
    os.chmod(b.image, 0o664)
    _run(["setfacl", "-m", "u:libvirt-qemu:rw", b.image], check=False)
    if log:
        log(f"已重置 '{name}' 回到乾淨父層 {b.backing_name}")


# ---- Storage mount helpers (Live nt-fs-host + Offline lsw mount) ----
def mount_offline(
    name: str,
    backend: str = "auto",
    readonly: bool = False,
    no_2c: bool = False,
    log: Optional[Callable[[str], None]] = None,
) -> dict[str, Any]:
    bottles = {b.name: b for b in list_bottles()}
    b = bottles.get(name)
    if not b:
        raise BackendError(f"找不到 Bottle: {name}")
    if b.state in ("running", "hibernated", "paused"):
        raise BackendError(
            f"'{b.vm_name}' 目前為 {b.state}；離線掛載僅限完全關機狀態（執行中/休眠中請用 Live nt-fs 掛載）"
        )
    if b.mountpoint:
        raise BackendError(f"已掛載於 {b.mountpoint} ({b.mount_kind})")

    mnt = _mount_dir_for(name)
    mnt.mkdir(parents=True, exist_ok=True)
    cmd = [LSW_BIN, "mount", "up", "--backend", backend, "--json"]
    if readonly:
        cmd.append("--ro")
    if no_2c:
        cmd.append("--no-2c")
    cmd += [b.image, str(mnt)]
    if log:
        log(f"離線掛載 ({backend}): {b.image} -> {mnt}")
    r = _run(cmd, check=False, timeout=30)
    try:
        j = json.loads(r.stdout)
    except ValueError:
        j = {"ok": False, "error": (r.stderr or r.stdout).strip()}
    if not j.get("ok"):
        raise BackendError(j.get("error") or "lsw mount up 失敗")
    _sync_place_bookmark(name, mnt, present=True)
    if log:
        log(f"掛載成功 ({j.get('backend')}): {mnt}")
    return j


def _sync_place_bookmark(name: str, mnt: Path | str, present: bool) -> None:
    """Optionally register/remove the Bottle C:\\ mount in Linux file-manager sidebars via penguin-providers."""
    if not PENGUIN_PROVIDER_BIN or not os.path.isfile(PENGUIN_PROVIDER_BIN):
        return
    entry_id = f"bottle-{name}"
    cmd = [PENGUIN_PROVIDER_BIN, "places", "add" if present else "remove", "--id", entry_id, "--path", str(mnt)]
    if present:
        cmd += ["--label", f"{name} (Windows C:)", "--icon", "drive-harddisk"]
    _run(cmd, check=False, timeout=5)


def unmount_offline(
    name: str,
    keep_place: bool = False,
    log: Optional[Callable[[str], None]] = None,
) -> dict[str, Any]:
    bottles = {b.name: b for b in list_bottles()}
    b = bottles.get(name)
    if not b:
        raise BackendError(f"找不到 Bottle: {name}")
    target = b.mountpoint or b.image
    if log:
        log(f"卸載離線掛載: {target}")
    r = _run([LSW_BIN, "mount", "down", "--json", target], check=False, timeout=45)
    try:
        j = json.loads(r.stdout)
    except ValueError:
        j = {"ok": False, "error": (r.stderr or r.stdout).strip()}
    if not j.get("ok"):
        raise BackendError(j.get("error") or "lsw mount down 失敗")
    if not keep_place:
        _sync_place_bookmark(name, b.mountpoint or _mount_dir_for(name), present=False)
    if log:
        n2c = len(j.get("recorded_2c", []))
        log(f"卸載完成{f'（2c 審核記錄了 {n2c} 筆 C:\\Windows 變更）' if n2c else ''}")
    return j


def deploy_nt_fs_agent(
    vm: str,
    vsock_port: int,
    access_mode: str = "user",
    log: Optional[Callable[[str], None]] = None,
) -> None:
    if not os.path.isfile(NT_FS_AGENT):
        raise BackendError(f"找不到 {NT_FS_AGENT}，請先編譯 storage/nt-fs")
    local_sz = os.path.getsize(NT_FS_AGENT)
    if log:
        log(f"檢查並啟動 Guest 端 nt-fs-agent.exe (-p {vsock_port} -T {access_mode}) ...")
    _, out, _ = qga_powershell(
        vm,
        """
Stop-Process -Name nt-fs-agent -Force -EA SilentlyContinue
New-Item -ItemType Directory -Force -Path C:\\nt-seamless | Out-Null
if (Test-Path C:\\nt-seamless\\nt-fs-agent.exe) { (Get-Item C:\\nt-seamless\\nt-fs-agent.exe).Length } else { 0 }
""",
    )
    remote_sz = int(out.strip().splitlines()[-1]) if out.strip() else 0
    if remote_sz != local_sz:
        if log:
            log(f"上傳最新版 nt-fs-agent.exe ({local_sz} B) -> {vm}:C:\\nt-seamless\\nt-fs-agent.exe")
        qga_upload_file(vm, NT_FS_AGENT, r"C:\nt-seamless\nt-fs-agent.exe")

    # Launch detached inside Windows (runs as SYSTEM via QGA -> impersonates user/admin via -T)
    qga_powershell(
        vm,
        f"Start-Process -FilePath 'C:\\nt-seamless\\nt-fs-agent.exe' "
        f"-ArgumentList '-p','{vsock_port}','-T','{access_mode}' -WindowStyle Hidden",
    )


def mount_live(
    name: str,
    access_mode: str = "user",
    log: Optional[Callable[[str], None]] = None,
) -> str:
    bottles = {b.name: b for b in list_bottles()}
    b = bottles.get(name)
    if not b:
        raise BackendError(f"找不到 Bottle: {name}")
    if b.state != "running":
        raise BackendError(f"'{b.vm_name}' 目前不是執行中 ({b.state})，無法進行 Live 掛載")
    if b.mount_kind in ("ntfs3", "disk"):
        raise BackendError(f"目前為離線掛載 ({b.mount_kind})，請先卸載")

    x = _parse_vm_xml(b.vm_name)
    cid = x.get("vsock_cid")
    if not cid:
        raise BackendError(f"'{b.vm_name}' 沒有啟用 VirtIO-VSOCK CID")

    vport = _vsock_port_for(name)
    mnt = _mount_dir_for(name)
    mnt.mkdir(parents=True, exist_ok=True)

    # If already mounted and user explicitly clicked "重新掛載", try restarting nt-fs-host too
    if _is_mountpoint(mnt):
        try:
            unmount_live(name, log=log)
        except BackendError as e:
            if log:
                log(f"提示：掛載點使用中，保留現有 nt-fs-host 僅重啟 Windows 端 agent（{e}）")

    # Start nt-fs-host if not already mounted
    if not _is_mountpoint(mnt):
        RUN_DIR.mkdir(parents=True, exist_ok=True)
        log_path = RUN_DIR / f"nt-fs-host-{name}.log"
        if log:
            log(f"啟動 Live nt-fs-host (VSOCK cid={cid}, port={vport}) -> {mnt}")
        with open(log_path, "ab") as lf:
            subprocess.Popen(
                [NT_FS_HOST, "-d", b.image, "-p", str(vport), "-c", str(cid), "-T", access_mode, str(mnt), "-f"],
                stdin=subprocess.DEVNULL,
                stdout=lf,
                stderr=subprocess.STDOUT,
                start_new_session=True,
            )
        t0 = time.monotonic()
        while not _is_mountpoint(mnt) and time.monotonic() - t0 < 5.0:
            time.sleep(0.1)
        if not _is_mountpoint(mnt):
            raise BackendError(f"nt-fs-host 未能掛載 {mnt}，請檢查 {log_path}")

    if not qga_wait(b.vm_name, timeout_sec=20.0):
        raise BackendError(f"等待 {b.vm_name} QEMU Guest Agent 逾時")

    deploy_nt_fs_agent(b.vm_name, vport, access_mode=access_mode, log=log)

    # Wait briefly for agent handshake
    t0 = time.monotonic()
    while time.monotonic() - t0 < 10.0:
        rs = _run([NT_FS_HOST, "--status", str(mnt)], check=False, timeout=3)
        if "Windows serves" in rs.stdout:
            _sync_place_bookmark(name, mnt, present=True)
            if log:
                log(f"Live C:\\ 連線完成 (-T {access_mode}): {mnt}")
            return str(mnt)
        time.sleep(0.3)
    _sync_place_bookmark(name, mnt, present=True)
    if log:
        log(f"nt-fs-host 已掛載於 {mnt}（等待 Windows 端連線中）")
    return str(mnt)


def unmount_live(
    name: str,
    keep_place: bool = False,
    log: Optional[Callable[[str], None]] = None,
) -> None:
    mnt = _mount_dir_for(name)
    if not _is_mountpoint(mnt):
        return
    if log:
        log(f"卸載 Live nt-fs-host: {mnt}")
    r = _run(["fusermount3", "-u", str(mnt)], check=False, timeout=10)
    if r.returncode != 0:
        raise BackendError(f"卸載 {mnt} 失敗（可能有程式仍在使用中）: {r.stderr.strip()}")
    # Clean up host process if still lingering
    _kill_pids(_pgrep_pids(f"nt-fs-host.*{mnt}"))
    if not keep_place:
        _sync_place_bookmark(name, mnt, present=False)


def unmount_any(name: str, log: Optional[Callable[[str], None]] = None) -> None:
    bottles = {b.name: b for b in list_bottles()}
    b = bottles.get(name)
    if not b or not b.mountpoint:
        return
    if b.mount_kind in ("ntfs3", "disk"):
        unmount_offline(name, log=log)
    else:
        unmount_live(name, log=log)


def _ensure_shmem_file(shmem_path: str, shmem_mb: int, log: Optional[Callable[[str], None]] = None) -> None:
    """Pre-create /dev/shm/<vm>-ivshmem with group-kvm/user RW ACL before virsh start so
    both libvirt-qemu and non-root nt-rail-client can mmap(PROT_READ|PROT_WRITE) it.
    """
    if not shmem_path or shmem_mb <= 0:
        return
    size_bytes = shmem_mb * 1024 * 1024
    if not os.path.exists(shmem_path):
        if log:
            log(f"預先建立共享記憶體檔案 ({shmem_mb} MB): {shmem_path}")
        fd = os.open(shmem_path, os.O_CREAT | os.O_RDWR, 0o664)
        try:
            os.ftruncate(fd, size_bytes)
        finally:
            os.close(fd)
        os.chmod(shmem_path, 0o664)
        _run(["setfacl", "-m", f"u:{os.getuid()}:rw,u:libvirt-qemu:rw,g:kvm:rw", shmem_path], check=False)


# ---- VM Lifecycle (Start / Wake / Hibernate / Shutdown / Force-Off) ----
def start_bottle(
    name: str,
    gpu: str = "nvidia",
    access_mode: str = "user",
    auto_mount_live: bool = True,
    log: Optional[Callable[[str], None]] = None,
) -> None:
    bottles = {b.name: b for b in list_bottles()}
    b = bottles.get(name)
    if not b:
        raise BackendError(f"找不到 Bottle: {name}")
    if b.children:
        raise BackendError(f"拒絕啟動 '{b.vm_name}'：子層 {', '.join(b.children)} 依賴它！")
    if b.state == "running":
        if log:
            log(f"'{b.vm_name}' 已在執行中")
        return

    # 1. If in Wine mode or offline-mounted, sync Wine registry & unmount cleanly before QEMU starts
    if b.runner == "wine" or b.wine_active:
        switch_runner(name, "realnt", sync_registry=True, keep_place=auto_mount_live, log=log)
    elif b.mount_kind in ("ntfs3", "disk"):
        unmount_offline(name, keep_place=auto_mount_live, log=log)

    # 2. If waking from Hibernate while nt-fs-host is mounted in suspended mode, release nt-fs-disk first!
    waking_from_hibernate = b.managed_save
    mnt = _mount_dir_for(name)
    if waking_from_hibernate and _is_mountpoint(mnt):
        if log:
            log("通知 nt-fs-host 釋放 qcow2 鎖定 (--release)，準備喚醒 Windows ...")
        rr = _run([NT_FS_HOST, "--release", str(mnt)], check=False, timeout=15)
        if rr.returncode != 0:
            raise BackendError(f"nt-fs-host --release 失敗: {(rr.stderr or rr.stdout).strip()}")

    # 3. Pre-create IVSHMEM file with shared RW ACL & start host GPU executor
    if b.shmem_path and b.shmem_mb:
        _ensure_shmem_file(b.shmem_path, b.shmem_mb, log=log)
    ensure_vk_host(gpu=gpu, log=log)

    # 4. Boot or resume VM
    if log:
        log(f"{'喚醒休眠中的' if waking_from_hibernate else '開機'} {b.vm_name} ...")
    _run(VIRSH + ["start", b.vm_name], timeout=60)

    # 5. Start elastic auto-balloon & low-latency IVSHMEM audio host if enabled
    if b.has_balloon:
        ensure_balloon(b.vm_name, log=log)
    if b.shmem_path and os.path.exists(b.shmem_path):
        try:
            ensure_audio_host(name, log=log)
        except Exception as e:
            if log:
                log(f"提示：自動啟動低延遲音訊失敗：{e}")

    # 6. Wait for QGA & ensure Live C:\ mount
    if auto_mount_live and b.has_vsock:
        if waking_from_hibernate and _is_mountpoint(mnt):
            if log:
                log("等待休眠喚醒後的 nt-fs-agent 自動重連與佇列重播 ...")
            t0 = time.monotonic()
            while time.monotonic() - t0 < 15.0:
                rs = _run([NT_FS_HOST, "--status", str(mnt)], check=False, timeout=3)
                if "Windows serves" in rs.stdout:
                    if log:
                        log("休眠喚醒完成！nt-fs-agent 已重連並同步佇列。")
                    return
                time.sleep(0.4)
            # Fallback: if agent wasn't running before hibernate, launch it now
            if qga_wait(b.vm_name, timeout_sec=10.0):
                deploy_nt_fs_agent(b.vm_name, _vsock_port_for(name), access_mode=access_mode, log=log)
        else:
            if log:
                log("等待 Windows QEMU Guest Agent 就緒 ...")
            if qga_wait(b.vm_name, timeout_sec=60.0):
                try:
                    if str(REPO_ROOT) not in sys.path:
                        sys.path.insert(0, str(REPO_ROOT))
                    from orchestrator.engine import apply_pending_registry_on_boot  # type: ignore
                    apply_pending_registry_on_boot(name, b.vm_name, b.image, log=log)
                except Exception as e:
                    if log:
                        log(f"提示：自動套用 Wine 登錄檔變更失敗（可稍後在登錄檔頁手動套用）：{e}")
                mount_live(name, access_mode=access_mode, log=log)
            elif log:
                log("提示：QGA 尚未回應（可能還在開機），稍後可在「儲存」頁手動掛載 Live C:\\")


def hibernate_bottle(name: str, log: Optional[Callable[[str], None]] = None) -> None:
    """True instant VM hibernate:
    1) nt-fs-host --suspend (ETW inuse() snapshot + transition to suspended queue/3D branch mode)
    2) virsh managedsave (saves full RAM + IVSHMEM + device state to disk; VM uses 0 RAM)
    3) Stop nt_balloon.py while sleeping
    Linux can keep browsing/editing C:\\ through nt-fs-host while Windows sleeps!
    """
    bottles = {b.name: b for b in list_bottles()}
    b = bottles.get(name)
    if not b:
        raise BackendError(f"找不到 Bottle: {name}")
    if b.state != "running":
        raise BackendError(f"'{b.vm_name}' 目前不是執行中 ({b.state})，無法休眠")

    mnt = _mount_dir_for(name)
    if _is_mountpoint(mnt) and b.mount_kind == "live":
        if log:
            log("執行 nt-fs-host --suspend（ETW inuse 快照 + 切換休眠佇列/時空分裂模式）...")
        rs = _run([NT_FS_HOST, "--suspend", str(mnt)], check=False, timeout=30)
        if rs.returncode != 0:
            raise BackendError(f"nt-fs-host --suspend 失敗: {(rs.stderr or rs.stdout).strip()}")

    stop_balloon(b.vm_name)
    stop_audio_host(name)
    if log:
        log(f"正在休眠 {b.vm_name} (virsh managedsave，保存記憶體與裝置狀態) ...")
    try:
        _run(VIRSH + ["managedsave", b.vm_name], timeout=120)
    except BackendError as e:
        # Roll back suspended nt-fs-host state if managedsave failed
        if _is_mountpoint(mnt) and b.mount_kind == "live":
            _run([NT_FS_HOST, "--release", str(mnt)], check=False, timeout=10)
        if b.has_balloon:
            ensure_balloon(b.vm_name)
        if "peer mode" in str(e):
            raise BackendError(
                f"{b.vm_name} 的舊版 IVSHMEM 設定為 peer mode（不支援 managedsave）。"
                f"新建的 Bottle 已預設使用 role='master' 完整支援休眠！原始錯誤: {e}"
            )
        raise
    if log:
        log(f"'{b.vm_name}' 已進入休眠！RAM 已釋放，且 C:\\ 仍可透過休眠佇列/3D 時空分裂操作。")


def shutdown_bottle(
    name: str,
    force: bool = False,
    auto_mount_offline: bool = True,
    log: Optional[Callable[[str], None]] = None,
) -> None:
    bottles = {b.name: b for b in list_bottles()}
    b = bottles.get(name)
    if not b:
        raise BackendError(f"找不到 Bottle: {name}")

    stop_balloon(b.vm_name)
    stop_audio_host(name)
    if b.state == "hibernated":
        if not force:
            raise BackendError(f"'{b.vm_name}' 目前在休眠中；請先「喚醒」再正常關機，或用「強制斷電」丟棄休眠狀態")
        if log:
            log(f"丟棄 {b.vm_name} 休眠狀態 (managedsave-remove) ...")
        _run(VIRSH + ["managedsave-remove", b.vm_name])
        unmount_any(name, log=log)
        return

    if b.state != "running":
        if log:
            log(f"'{b.vm_name}' 已經是 {b.state}")
        return

    if force:
        if log:
            log(f"強制斷電 {b.vm_name} (virsh destroy) ...")
        _run(VIRSH + ["destroy", b.vm_name], timeout=30)
    else:
        if log:
            log(f"傳送正常關機訊號給 {b.vm_name} ...")
        _run(VIRSH + ["shutdown", b.vm_name], timeout=30)
        t0 = time.monotonic()
        while time.monotonic() - t0 < 45.0:
            di = _virsh_dominfo(b.vm_name)
            if di and di.get("State") == "shut off":
                break
            time.sleep(1.0)
        else:
            if log:
                log("等待關機超過 45 秒，Windows 可能仍在關機中")
            return

    # Unmount live nt-fs-host cleanly once VM is off.
    # On clean shutdown, hand off seamlessly to offline mount so the sidebar entry
    # stays in the exact same spot and remains browsable while Windows is off.
    handoff_offline = (not force) and auto_mount_offline
    unmounted_ok = True
    try:
        unmount_live(name, keep_place=handoff_offline, log=log)
    except BackendError as e:
        unmounted_ok = False
        if log:
            log(f"提示：{e}")

    if handoff_offline and unmounted_ok:
        try:
            mount_offline(name, backend="auto", log=log)
        except BackendError as e:
            _sync_place_bookmark(name, _mount_dir_for(name), present=False)
            if log:
                log(f"提示：關機後自動切換離線掛載略過（{e}）")
    if log:
        log(f"'{b.vm_name}' 已關機")


def _probe_vsock_rdp(cid: int, port: int = 3389, timeout: float = 0.35) -> bool:
    if cid <= 0 or not hasattr(socket, "AF_VSOCK"):
        return False
    sk = None
    try:
        sk = socket.socket(socket.AF_VSOCK, socket.SOCK_STREAM)
        sk.settimeout(timeout)
        sk.connect((cid, port))
        return True
    except OSError:
        return False
    finally:
        if sk is not None:
            try:
                sk.close()
            except OSError:
                pass


# ---- Seamless RAIL + IVSHMEM + GPU App Launching & Guest Agent Deployment ----
def launch_rail_app(
    name: str,
    app_exe: str,
    app_args: str = "",
    gpu: str = "nvidia",
    use_shm: bool = True,
    use_vsock_video: bool = True,
    cursor_park: str = "monitor",
    rdp_transport: str = "auto",
    user: str = "dev",
    password: str = "dev",
    log: Optional[Callable[[str], None]] = None,
) -> int:
    bottles = {b.name: b for b in list_bottles()}
    b = bottles.get(name)
    if not b:
        raise BackendError(f"找不到 Bottle: {name}")
    if b.state != "running":
        raise BackendError(f"'{b.vm_name}' 尚未開機（目前為 {b.state}）")
    if not os.path.isfile(NT_RAIL_CLIENT):
        raise BackendError(f"找不到 {NT_RAIL_CLIENT}")

    ensure_vk_host(gpu=gpu, log=log)
    if b.has_balloon:
        ensure_balloon(b.vm_name, log=log)

    mode = (rdp_transport or "auto").strip().lower()
    if mode not in ("auto", "vsock", "tcp"):
        mode = "auto"

    ip = b.ip or get_vm_ip(b.vm_name)

    # Fast path: if an active nt-rail-client matching the selected transport is already connected,
    # launch via its live RAIL channel (zero RDP disconnect, zero screen flash, zero Vulkan tear-down!)
    rdir = os.environ.get("XDG_RUNTIME_DIR") or "/tmp"
    ctl_candidates = []
    if mode in ("auto", "vsock") and b.vsock_cid > 0:
        ctl_candidates.append(os.path.join(rdir, f"nt-rail-vsock-{b.vsock_cid}.sock"))
    if mode in ("auto", "tcp") and ip:
        ctl_candidates.append(os.path.join(rdir, f"nt-rail-{ip}.sock"))
    if app_exe:
        for ctl_sock in ctl_candidates:
            if not os.path.exists(ctl_sock):
                continue
            try:
                sk = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
                sk.settimeout(1.5)
                sk.connect(ctl_sock)
                payload = f"EXEC\t{app_exe}\t{app_args.strip()}\n".encode("utf-8")
                sk.sendall(payload)
                resp = sk.recv(64).decode("utf-8", "ignore").strip()
                sk.close()
                if resp == "OK":
                    if log:
                        log(f"已透過現有 RAIL 連線秒開（零閃屏）: {app_exe} {app_args}")
                    return 0
            except OSError:
                pass

    if mode == "vsock":
        if b.vsock_cid <= 0 or not _probe_vsock_rdp(b.vsock_cid):
            raise BackendError(
                f"AF_VSOCK 本機轉發通道未就緒（cid={b.vsock_cid}, port=3389）；"
                "請確認已部署 nt-vsock-rdp.exe 或改選「自動 / RDP 模式」"
            )
        use_vsock_rdp = True
    elif mode == "tcp":
        use_vsock_rdp = False
    else:
        use_vsock_rdp = (b.vsock_cid > 0 and _probe_vsock_rdp(b.vsock_cid))

    if use_vsock_rdp:
        args = [NT_RAIL_CLIENT, "--vsock-cid", str(b.vsock_cid), "--user", user, "--pass", password]
        transport_desc = f"AF_VSOCK cid={b.vsock_cid}"
    else:
        if not ip:
            raise BackendError(f"尚無法取得 {b.vm_name} IP 且 AF_VSOCK 3389 未就緒（請等幾秒重試或部署 nt-vsock-rdp.exe）")
        args = [NT_RAIL_CLIENT, "--host", ip, "--user", user, "--pass", password]
        transport_desc = f"TCP {ip}"
    if app_exe:
        args += ["--app", app_exe]
        if app_args.strip():
            args += ["--cmd", app_args.strip()]
    else:
        args += ["--attach", "--allow-all"]

    shm_path = b.shmem_path
    if use_shm and shm_path and os.path.exists(shm_path):
        if not os.access(shm_path, os.R_OK | os.W_OK):
            if log:
                log(f"⚠ {shm_path} 目前無寫入權限（libvirt 設為 0644），嘗試授權修復以啟用 IVSHMEM 零拷貝 ...")
            pkexec = shutil.which("pkexec")
            if pkexec:
                env_pk = os.environ.copy()
                env_pk.setdefault("DISPLAY", ":0")
                _run([pkexec, "chmod", "0660", shm_path], check=False, timeout=60, env=env_pk)
        if os.access(shm_path, os.R_OK | os.W_OK):
            args += ["--shm", shm_path]
            shm_desc = f"IVSHMEM={shm_path}"
        else:
            args.append("--no-shm")
            shm_desc = "RDPGFX (IVSHMEM 權限不足，請點左下角「更新掛載 helper」)"
            if log:
                log(f"⚠ {shm_path} 仍無法讀寫，暫退回 RDPGFX；點左下角「更新掛載 helper」即可永久修復！")
    else:
        args.append("--no-shm")
        shm_desc = "RDPGFX (無 IVSHMEM)"
        if use_shm and shm_path and not os.path.exists(shm_path) and log:
            log(f"提示：找不到 {shm_path}，自動退回 RDPGFX")

    if not use_vsock_video:
        args.append("--no-vsock-video")

    if cursor_park in ("monitor", "window", "none"):
        args += ["--cursor-park", cursor_park]

    # Selectable driverless FreeRDP AUDIN mic (anti-cheat safe downgrade or auto fallback when no virtual cable)
    try:
        ast = get_audio_status(b)
        mic_mode = ast.get("pref_mic_mode", "auto")
        if mic_mode == "rdp-audin" or (mic_mode == "auto" and not ast.get("win_vcable_found")):
            args.append("--mic-audin")
    except Exception:
        pass

    RUN_DIR.mkdir(parents=True, exist_ok=True)
    log_path = RUN_DIR / f"rail-{name}.log"
    if log:
        log(f"無縫投射 RAIL: {app_exe} {app_args} @ {transport_desc} ({shm_desc}, GPU={gpu})")

    # Wrap with retry-on-12 (stale rdpinit session) just like rail.sh
    wrapper = (
        "for a in 1 2; do "
        '"$@"; rc=$?; '
        'if [ "$rc" -eq 12 ] && [ "$a" -eq 1 ]; then sleep 1; continue; fi; '
        'exit "$rc"; done'
    )
    env = os.environ.copy()
    env.setdefault("DISPLAY", ":0")
    with open(log_path, "ab") as lf:
        p = subprocess.Popen(
            ["bash", "-c", wrapper, "_"] + args,
            stdin=subprocess.DEVNULL,
            stdout=lf,
            stderr=subprocess.STDOUT,
            env=env,
            start_new_session=True,
        )
    return p.pid


def open_spice_viewer(name: str, log: Optional[Callable[[str], None]] = None) -> None:
    vm = f"nt-{name}"
    viewer = shutil.which("virt-viewer") or shutil.which("remote-viewer")
    if not viewer:
        raise BackendError("未安裝 virt-viewer，無法開啟 SPICE 視窗")
    if log:
        log(f"開啟 SPICE 視窗: {viewer} -c qemu:///system {vm}")
    env = os.environ.copy()
    env.setdefault("DISPLAY", ":0")
    subprocess.Popen(
        [viewer, "-c", "qemu:///system", vm],
        stdin=subprocess.DEVNULL,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        env=env,
        start_new_session=True,
    )


def _qga_cmd(vm_name: str, payload: dict[str, Any], timeout: float = 10.0) -> dict[str, Any]:
    r = _run(VIRSH + ["qemu-agent-command", vm_name, json.dumps(payload)], timeout=int(timeout))
    return json.loads(r.stdout).get("return", {})


def _qga_upload_file(vm_name: str, local_path: str, guest_path: str) -> None:
    data = Path(local_path).read_bytes()
    h = _qga_cmd(vm_name, {"execute": "guest-file-open", "arguments": {"path": guest_path, "mode": "wb"}})
    try:
        for i in range(0, len(data), 48 * 1024):
            chunk = base64.b64encode(data[i : i + 48 * 1024]).decode("ascii")
            _qga_cmd(vm_name, {"execute": "guest-file-write", "arguments": {"handle": h, "buf-b64": chunk}})
    finally:
        _qga_cmd(vm_name, {"execute": "guest-file-close", "arguments": {"handle": h}})


def _qga_exec_ps(vm_name: str, script: str, timeout: float = 20.0) -> tuple[int, str, str]:
    enc = base64.b64encode(script.encode("utf-16le")).decode("ascii")
    ret = _qga_cmd(
        vm_name,
        {
            "execute": "guest-exec",
            "arguments": {
                "path": "powershell.exe",
                "arg": ["-NoProfile", "-NonInteractive", "-EncodedCommand", enc],
                "capture-output": True,
            },
        },
        timeout=timeout,
    )
    pid = ret["pid"]
    t0 = time.monotonic()
    while time.monotonic() - t0 < timeout:
        st = _qga_cmd(vm_name, {"execute": "guest-exec-status", "arguments": {"pid": pid}}, timeout=10.0)
        if st.get("exited"):
            out = base64.b64decode(st.get("out-data", "")).decode("utf-8", "replace")
            err = base64.b64decode(st.get("err-data", "")).decode("utf-8", "replace")
            return int(st.get("exitcode", -1)), out, err
        time.sleep(0.12)
    raise BackendError(f"QGA PowerShell 執行逾時 ({timeout}s)")


_DEFAULT_ASSOC_XML = """<?xml version="1.0" encoding="UTF-8"?>
<DefaultAssociations>
  <Association Identifier="http" ProgId="NTSeamlessURL" ApplicationName="NT-Seamless Linux Browser" />
  <Association Identifier="https" ProgId="NTSeamlessURL" ApplicationName="NT-Seamless Linux Browser" />
  <Association Identifier="mailto" ProgId="NTSeamlessURL" ApplicationName="NT-Seamless Linux Browser" />
</DefaultAssociations>
"""


def get_default_browser_status(name: str) -> dict[str, Any]:
    """Query Windows guest for NTSeamlessBrowser registration and active http/https default ProgId."""
    bottles = {b.name: b for b in list_bottles()}
    b = bottles.get(name)
    if not b:
        raise BackendError(f"找不到 Bottle: {name}")
    if b.state != "running":
        return {
            "vm_running": False,
            "registered": False,
            "exe_present": False,
            "http_progid": "",
            "https_progid": "",
            "is_default": False,
        }
    # Fast native C path (~50 ms, zero PowerShell startup overhead!) when nt-url-open.exe is already deployed
    try:
        ret = _qga_cmd(
            b.vm_name,
            {
                "execute": "guest-exec",
                "arguments": {
                    "path": r"C:\nt-seamless\nt-url-open.exe",
                    "arg": ["--status"],
                    "capture-output": True,
                },
            },
            timeout=5.0,
        )
        pid = ret["pid"]
        t0 = time.monotonic()
        while time.monotonic() - t0 < 5.0:
            st = _qga_cmd(b.vm_name, {"execute": "guest-exec-status", "arguments": {"pid": pid}}, timeout=5.0)
            if st.get("exited"):
                raw = base64.b64decode(st.get("out-data", "")).decode("utf-8", "replace").strip()
                if st.get("exitcode") == 0 and raw.startswith("{"):
                    data = json.loads(raw.splitlines()[-1])
                    http_id = str(data.get("http_progid") or "")
                    https_id = str(data.get("https_progid") or "")
                    reg = bool(data.get("registered"))
                    exe_ok = bool(data.get("exe_present"))
                    return {
                        "vm_running": True,
                        "registered": reg,
                        "exe_present": exe_ok,
                        "http_progid": http_id,
                        "https_progid": https_id,
                        "is_default": reg and exe_ok and http_id.lower() == "ntseamlessurl" and https_id.lower() == "ntseamlessurl",
                    }
                break
            time.sleep(0.04)
    except Exception:
        pass
    ps = r"""
$reg = $false
try {
    $v = (Get-ItemProperty -Path 'HKLM:\SOFTWARE\RegisteredApplications' -Name 'NTSeamlessBrowser' -ErrorAction Stop).NTSeamlessBrowser
    if ($v) { $reg = $true }
} catch {}
$exe = Test-Path 'C:\nt-seamless\nt-url-open.exe'
$httpId = ''
$httpsId = ''
$sids = Get-ChildItem Registry::HKEY_USERS -ErrorAction SilentlyContinue | Where-Object { $_.PSChildName -match '^S-1-5-21-[0-9-]+$' }
foreach ($s in $sids) {
    $sid = $s.PSChildName
    foreach ($scheme in @('http','https')) {
        $found = ''
        foreach ($sub in @('UserChoiceLatest\ProgId','UserChoice')) {
            $p = "Registry::HKEY_USERS\$sid\Software\Microsoft\Windows\Shell\Associations\UrlAssociations\$scheme\$sub"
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
@{
    registered = $reg
    exe_present = $exe
    http_progid = $httpId
    https_progid = $httpsId
} | ConvertTo-Json -Compress
"""
    rc, out, err = _qga_exec_ps(b.vm_name, ps, timeout=12.0)
    if rc != 0:
        raise BackendError(f"無法查詢預設瀏覽器狀態: {(err or out).strip()}")
    data = json.loads(out.strip().splitlines()[-1])
    http_id = str(data.get("http_progid") or "")
    https_id = str(data.get("https_progid") or "")
    reg = bool(data.get("registered"))
    exe_ok = bool(data.get("exe_present"))
    return {
        "vm_running": True,
        "registered": reg,
        "exe_present": exe_ok,
        "http_progid": http_id,
        "https_progid": https_id,
        "is_default": reg and exe_ok and http_id.lower() == "ntseamlessurl" and https_id.lower() == "ntseamlessurl",
    }


def ensure_url_open_registered(
    name: str,
    import_dism_default: bool = True,
    log: Optional[Callable[[str], None]] = None,
) -> dict[str, Any]:
    """Upload nt-url-open.exe and register NTSeamlessBrowser (+ optional DISM DefaultAppAssociations)."""
    bottles = {b.name: b for b in list_bottles()}
    b = bottles.get(name)
    if not b:
        raise BackendError(f"找不到 Bottle: {name}")
    if b.state != "running":
        raise BackendError(f"'{b.vm_name}' 尚未開機（目前為 {b.state}）")
    if not os.path.isfile(NT_URL_OPEN_EXE):
        raise BackendError(f"找不到 {NT_URL_OPEN_EXE}，請先編譯 nt-url-open.exe")

    if log:
        log(f"部署並註冊 NTSeamlessBrowser 到 {b.vm_name} ...")
    ret_mk = _qga_cmd(
        b.vm_name,
        {"execute": "guest-exec", "arguments": {"path": "cmd.exe", "arg": ["/c", r"if not exist C:\nt-seamless mkdir C:\nt-seamless"], "capture-output": True}},
        timeout=15.0,
    )
    t_mk = time.monotonic()
    while time.monotonic() - t_mk < 15.0:
        if _qga_cmd(b.vm_name, {"execute": "guest-exec-status", "arguments": {"pid": ret_mk["pid"]}}, timeout=10.0).get("exited"):
            break
        time.sleep(0.1)
    _qga_upload_file(b.vm_name, NT_URL_OPEN_EXE, r"C:\nt-seamless\nt-url-open.exe")

    dism_flag = "$true" if import_dism_default else "$false"
    ps = f"""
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
if ({dism_flag}) {{
    $baseXmlPath = 'C:\\Windows\\System32\\OEMDefaultAssociations.xml'
    $exportXmlPath = 'C:\\nt-seamless\\oem-base-export.xml'
    $mergedXmlPath = 'C:\\nt-seamless\\default-browser-assoc.xml'
    [xml]$doc = $null
    if (Test-Path $baseXmlPath) {{
        try {{
            [xml]$cand = Get-Content -Path $baseXmlPath -Raw -Encoding UTF8
            if ($cand.DefaultAssociations -and @($cand.DefaultAssociations.Association).Count -ge 10) {{
                $doc = $cand
            }}
        }} catch {{}}
    }}
    if ($null -eq $doc) {{
        $pe = Start-Process -FilePath "$env:SystemRoot\\System32\\Dism.exe" -ArgumentList '/Online',"/Export-DefaultAppAssociations:$exportXmlPath" -Wait -PassThru -WindowStyle Hidden
        if ($pe.ExitCode -eq 0 -and (Test-Path $exportXmlPath)) {{
            try {{ [xml]$doc = Get-Content -Path $exportXmlPath -Raw -Encoding UTF8 }} catch {{}}
        }}
    }}
    if ($null -eq $doc -or -not $doc.DefaultAssociations) {{
        $doc = New-Object System.Xml.XmlDocument
        $decl = $doc.CreateXmlDeclaration('1.0', 'UTF-8', $null)
        $doc.AppendChild($decl) | Out-Null
        $doc.AppendChild($doc.CreateElement('DefaultAssociations')) | Out-Null
    }}
    $root = $doc.DefaultAssociations
    foreach ($id in @('http','https','mailto')) {{
        foreach ($old in @($root.SelectNodes("Association[@Identifier='$id']"))) {{
            $root.RemoveChild($old) | Out-Null
        }}
        $el = $doc.CreateElement('Association')
        $el.SetAttribute('Identifier', $id)
        $el.SetAttribute('ProgId', 'NTSeamlessURL')
        $el.SetAttribute('ApplicationName', 'NT-Seamless Linux Browser')
        $root.AppendChild($el) | Out-Null
    }}
    $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
    $sw = New-Object System.IO.StreamWriter($mergedXmlPath, $false, $utf8NoBom)
    $doc.Save($sw)
    $sw.Close()
    $p = Start-Process -FilePath "$env:SystemRoot\\System32\\Dism.exe" -ArgumentList '/Online',"/Import-DefaultAppAssociations:$mergedXmlPath" -Wait -PassThru -WindowStyle Hidden
    $dismOk = ($p.ExitCode -eq 0)
}}
Write-Output ("DISM_OK=" + $dismOk)
"""
    rc, out, err = _qga_exec_ps(b.vm_name, ps, timeout=45.0)
    if rc != 0:
        raise BackendError(f"註冊 NTSeamlessBrowser 失敗: {(err or out).strip()}")
    st = get_default_browser_status(name)
    st["dism_imported"] = "DISM_OK=True" in out
    if log:
        log(f"註冊完成（DISM 預設關聯={'成功' if st['dism_imported'] else '略過'}，目前 https={st['https_progid'] or '未設'}）")
    return st


def send_rail_ctl(name: str, line: str) -> bool:
    """Send a control command (EMBED / EMBED_RESIZE / UNEMBED / EXEC) to an active nt-rail-client."""
    bottles = {b.name: b for b in list_bottles()}
    b = bottles.get(name)
    if not b or b.state != "running":
        return False
    ip = b.ip or get_vm_ip(b.vm_name)
    rdir = os.environ.get("XDG_RUNTIME_DIR") or "/tmp"
    cands: list[str] = []
    if b.vsock_cid > 0:
        cands.append(os.path.join(rdir, f"nt-rail-vsock-{b.vsock_cid}.sock"))
    if ip:
        cands.append(os.path.join(rdir, f"nt-rail-{ip}.sock"))
    payload = (line.rstrip("\n") + "\n").encode("utf-8")
    for ctl_sock in cands:
        if not os.path.exists(ctl_sock):
            continue
        try:
            sk = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            sk.settimeout(1.5)
            sk.connect(ctl_sock)
            sk.sendall(payload)
            resp = sk.recv(64).decode("utf-8", "ignore").strip()
            sk.close()
            if resp == "OK":
                return True
        except OSError:
            pass
    return False


def reconnect_rail_transport(
    name: str,
    gpu: str = "nvidia",
    use_shm: bool = True,
    use_vsock_video: bool = True,
    cursor_park: str = "monitor",
    rdp_transport: str = "auto",
    log: Optional[Callable[[str], None]] = None,
) -> int:
    """Seamlessly restart nt-rail-client with the chosen transport/display settings using --attach."""
    bottles = {b.name: b for b in list_bottles()}
    b = bottles.get(name)
    if not b:
        raise BackendError(f"找不到 Bottle: {name}")
    if b.state != "running":
        raise BackendError(f"'{b.vm_name}' 尚未開機（目前為 {b.state}）")
    pids = _pgrep_pids(f"nt-rail-client.*({b.shmem_path}|--vsock-cid {b.vsock_cid}|{b.ip or 'NOIP'})")
    if pids:
        if log:
            log(f"切換畫面傳輸通道 ({rdp_transport})，無縫重連中（保留已開啟的 Windows 視窗）...")
        _kill_pids(pids)
        time.sleep(0.8)
    return launch_rail_app(
        name,
        app_exe="",
        app_args="",
        gpu=gpu,
        use_shm=use_shm,
        use_vsock_video=use_vsock_video,
        cursor_park=cursor_park,
        rdp_transport=rdp_transport,
        log=log,
    )


def open_default_browser_settings(
    name: str,
    gpu: str = "nvidia",
    use_shm: bool = True,
    use_vsock_video: bool = True,
    cursor_park: str = "monitor",
    rdp_transport: str = "auto",
    log: Optional[Callable[[str], None]] = None,
) -> dict[str, Any]:
    """Para-Automated wizard step: fast-check status (only register+DISM if missing), then deep-link to NTSeamlessBrowser via RAIL."""
    st = get_default_browser_status(name)
    if not (st.get("registered") and st.get("exe_present")):
        st = ensure_url_open_registered(name, import_dism_default=True, log=log)
    if st.get("is_default"):
        if log:
            log("NTSeamlessBrowser 已是預設瀏覽器，無需開啟設定視窗。")
        return st
    if log:
        log("透過 RAIL 投影 Windows 預設應用程式頁面 (NTSeamlessBrowser) ...")
    launch_rail_app(
        name,
        r"C:\nt-seamless\nt-url-open.exe",
        "--open-default-settings",
        gpu=gpu,
        use_shm=use_shm,
        use_vsock_video=use_vsock_video,
        cursor_park=cursor_park,
        rdp_transport=rdp_transport,
        log=log,
    )
    return st


def close_default_browser_settings(name: str, log: Optional[Callable[[str], None]] = None) -> None:
    """Close Windows Settings cleanly via native taskkill.exe (~50 ms, zero PowerShell timeout)."""
    bottles = {b.name: b for b in list_bottles()}
    b = bottles.get(name)
    if not b or b.state != "running":
        return
    try:
        ret = _qga_cmd(
            b.vm_name,
            {
                "execute": "guest-exec",
                "arguments": {
                    "path": r"C:\Windows\System32\taskkill.exe",
                    "arg": ["/F", "/IM", "SystemSettings.exe"],
                    "capture-output": True,
                },
            },
            timeout=5.0,
        )
        pid = ret.get("pid")
        if pid:
            t0 = time.monotonic()
            while time.monotonic() - t0 < 4.0:
                if _qga_cmd(b.vm_name, {"execute": "guest-exec-status", "arguments": {"pid": pid}}, timeout=5.0).get("exited"):
                    break
                time.sleep(0.05)
        if log:
            log("已自動關閉 Windows 預設應用程式設定視窗。")
    except Exception:
        pass


def test_browser_handoff(
    name: str,
    url: str = "https://github.com/PenguinTruck",
    gpu: str = "nvidia",
    use_shm: bool = True,
    use_vsock_video: bool = True,
    cursor_park: str = "monitor",
    rdp_transport: str = "auto",
    log: Optional[Callable[[str], None]] = None,
) -> int:
    """Launch a URL via Windows Shell (`cmd /c start "" <url>`) over RAIL to verify real default-browser handoff."""
    if not (url.startswith("http://") or url.startswith("https://")):
        raise BackendError("測試網址必須為 http:// 或 https://")
    return launch_rail_app(
        name,
        r"C:\Windows\System32\cmd.exe",
        f'/c start "" "{url}"',
        gpu=gpu,
        use_shm=use_shm,
        use_vsock_video=use_vsock_video,
        cursor_park=cursor_park,
        rdp_transport=rdp_transport,
        log=log,
    )


def deploy_shm_and_gpu_agents(
    name: str,
    deploy_shm: bool = True,
    deploy_gpu: bool = True,
    log: Optional[Callable[[str], None]] = None,
) -> str:
    outs: list[str] = []
    if deploy_shm and os.path.isfile(DEPLOY_SHM_SH):
        if log:
            log(f"部署 nt-shm-agent.exe + nt-tsf64/32.dll 到 nt-{name} ...")
        r = _run([DEPLOY_SHM_SH, name], timeout=120)
        outs.append(r.stdout.strip())
    if deploy_gpu and os.path.isfile(DEPLOY_GPU_SH):
        if log:
            log(f"部署 nt-vk-icd64.dll (Vulkan/DXVK/Zink) 到 nt-{name} ...")
        r = _run([DEPLOY_GPU_SH, name], timeout=120)
        outs.append(r.stdout.strip())
    return "\n".join(x for x in outs if x)


# ---- lsw queue & lsw swap JSON wrappers ----
def queue_cmd(image: str, subargs: list[str]) -> dict[str, Any]:
    r = _run([LSW_BIN, "queue", *subargs, "-b", image, "--json"], check=False, timeout=30)
    try:
        j = json.loads(r.stdout)
    except ValueError:
        j = {"ok": r.returncode == 0, "raw": (r.stdout or r.stderr).strip()}
    j["_rc"] = r.returncode
    return j


def queue_diff(image: str, cid: int) -> str:
    r = _run([LSW_BIN, "queue", "diff", str(cid), "-b", image], check=False, timeout=15)
    return (r.stdout or r.stderr).strip()


def swap_cmd(image: str, subargs: list[str]) -> dict[str, Any]:
    if subargs and subargs[0] == "start":
        cmd = [LSW_BIN, "swap", "start", image, *subargs[1:], "--json"]
    else:
        cmd = [LSW_BIN, "swap", *subargs, "-b", image, "--json"]
    r = _run(cmd, check=False, timeout=120)
    try:
        j = json.loads(r.stdout)
    except ValueError:
        j = {"ok": r.returncode == 0, "raw": (r.stdout or r.stderr).strip()}
    j["_rc"] = r.returncode
    return j


# ---- Orchestrator & Windows Registry integration ----
def _import_orch() -> tuple[Any, Any]:
    if str(REPO_ROOT) not in sys.path:
        sys.path.insert(0, str(REPO_ROOT))
    for _reg_dir in (os.environ.get("NT_REGISTRY_DIR"), str(SIBLING_ROOT / "nt-registry"), str(REPO_ROOT / "storage")):
        if _reg_dir and Path(_reg_dir).is_dir() and _reg_dir not in sys.path:
            sys.path.insert(0, _reg_dir)
    from orchestrator import engine as orch_engine  # type: ignore
    from registry import nt_reg  # type: ignore
    return orch_engine, nt_reg


def switch_runner(
    name: str,
    target_runner: str,
    sync_registry: bool = True,
    backend: str = "auto",
    keep_place: bool = False,
    log: Optional[Callable[[str], None]] = None,
) -> dict[str, Any]:
    orch, _ = _import_orch()
    return orch.switch_runner(
        name,
        target_runner,
        sync_registry=sync_registry,
        backend=backend,
        keep_place=keep_place,
        log=log,
    )


def stop_wine(name: str, log: Optional[Callable[[str], None]] = None) -> dict[str, Any]:
    orch, _ = _import_orch()
    return orch.stop_wine_runner(name, log=log)


def launch_bottle_app(
    name: str,
    app_exe: str,
    app_args: str = "",
    gpu: str = "nvidia",
    use_shm: bool = True,
    use_vsock_video: bool = True,
    cursor_park: str = "monitor",
    rdp_transport: str = "auto",
    log: Optional[Callable[[str], None]] = None,
) -> dict[str, Any]:
    orch, _ = _import_orch()
    return orch.exec_app(
        name,
        app_exe,
        app_args=app_args,
        gpu=gpu,
        use_shm=use_shm,
        use_vsock_video=use_vsock_video,
        cursor_park=cursor_park,
        rdp_transport=rdp_transport,
        log=log,
    )


def reg_query(b: BottleInfo, key_path: str) -> dict[str, Any]:
    _, nt_reg = _import_orch()
    if b.state == "running":
        return nt_reg.query_registry("", key_path, online_vm=b.vm_name)
    src = b.mountpoint if b.mount_kind in ("ntfs3", "disk") and b.mountpoint else b.image
    return nt_reg.query_registry(src, key_path)


def reg_export(b: BottleInfo, key_path: str, out_path: str, log: Optional[Callable[[str], None]] = None) -> dict[str, Any]:
    _, nt_reg = _import_orch()
    if log:
        log(f"匯出登錄檔 {key_path} -> {out_path}")
    if b.state == "running":
        nt_reg.export_registry("", key_path, out_path, online_vm=b.vm_name)
    else:
        src = b.mountpoint if b.mount_kind in ("ntfs3", "disk") and b.mountpoint else b.image
        nt_reg.export_registry(src, key_path, out_path)
    return {"ok": True, "out": out_path}


def reg_sync(b: BottleInfo, action: str, log: Optional[Callable[[str], None]] = None) -> dict[str, Any]:
    orch, nt_reg = _import_orch()
    wp = b.wineprefix or str(Path.home() / ".local" / "share" / "nt-seamless" / "wine-prefixes" / b.name)
    if action == "to_wine":
        if b.state in ("running", "hibernated"):
            raise BackendError("請先關閉 Windows，再從磁碟 Hive 同步登錄檔到 Wine")
        src = b.mountpoint if b.mount_kind in ("ntfs3", "disk") and b.mountpoint else b.image
        if log:
            log(f"從 {src} 同步應用程式登錄檔 -> {wp}")
        return nt_reg.sync_to_wine(src, wp)
    if action == "from_wine":
        if log:
            log(f"比對 Wine prefix ({wp}) 登錄檔變更並排入 RealNT 同步佇列 ...")
        return nt_reg.sync_from_wine(b.image, wp)
    if action == "apply_pending":
        if b.state != "running":
            raise BackendError("Windows 必須在執行中才能套用暫存的登錄檔變更")
        res = orch.apply_pending_registry_on_boot(b.name, b.vm_name, b.image, log=log)
        return res or {"ok": True, "applied": False}
    raise BackendError(f"未知的登錄檔同步動作: {action}")


# ---- Low-latency IVSHMEM Audio Host management ----
def get_audio_rt_status() -> dict[str, Any]:
    out: dict[str, Any] = {"ok": False, "can_rt": False, "tested_prio": 50, "rlimit_rtprio": 0, "memlock_unlimited": False}
    if os.path.isfile(NT_AUDIO_HOST):
        r = _run([NT_AUDIO_HOST, "--check-rt"], check=False, timeout=3)
        if r.returncode == 0:
            try:
                j = json.loads(r.stdout)
                if j.get("ok"):
                    out.update(j)
            except ValueError:
                pass
    return out


def authorize_audio_rt(name: Optional[str] = None, log: Optional[Callable[[str], None]] = None) -> dict[str, Any]:
    """Explicitly request user authorization (pkexec / sudo) to enable SCHED_FIFO RT audio."""
    if not os.path.isfile(NT_AUDIO_INSTALL_RT):
        raise BackendError(f"找不到 RT 授權腳本: {NT_AUDIO_INSTALL_RT}")

    user = os.environ.get("USER") or ""
    pkexec = shutil.which("pkexec")
    if pkexec:
        if log:
            log(f"透過 pkexec 請求授權啟用 SCHED_FIFO 即時音訊排程: {NT_AUDIO_INSTALL_RT}")
        env = os.environ.copy()
        env.setdefault("DISPLAY", ":0")
        r = _run([pkexec, NT_AUDIO_INSTALL_RT, user, NT_AUDIO_HOST], check=False, timeout=180, env=env)
        if r.returncode == 0:
            if log and r.stdout.strip():
                log(r.stdout.strip())
            if name and _pgrep_pids(f"nt-audio-host.*--name {name}\\b"):
                ensure_audio_host(name, restart=True, log=log)
            st = get_audio_rt_status()
            return {"ok": True, "method": "pkexec", **st}
        err = (r.stderr or r.stdout or "").strip()
        if r.returncode == 126 or "dismissed" in err.lower():
            raise BackendError("已取消 RT 授權")
        if log:
            log(f"pkexec 無法完成授權 ({err or f'rc={r.returncode}'})，改開啟系統終端機執行 sudo ...")

    q_script = "'" + NT_AUDIO_INSTALL_RT.replace("'", "'\\''") + "'"
    q_user = "'" + user.replace("'", "'\\''") + "'"
    q_bin = "'" + NT_AUDIO_HOST.replace("'", "'\\''") + "'"
    cmd = f"sudo {q_script} {q_user} {q_bin}; rc=$?; echo ''; if [ $rc -eq 0 ]; then echo 'RT 授權完成！'; else echo \"失敗 (rc=$rc)\"; fi; read -rp '按 Enter 關閉視窗...' _"
    term = _launch_in_terminal(cmd)
    if log:
        log(f"已開啟終端機 ({term}) 執行 RT 音訊授權腳本")
    return {"ok": True, "method": "terminal", "terminal": term}


def get_audio_status(b: BottleInfo) -> dict[str, Any]:
    if str(REPO_ROOT) not in sys.path:
        sys.path.insert(0, str(REPO_ROOT))
    from orchestrator.manifest import load_or_init_manifest  # type: ignore

    m = load_or_init_manifest(b.name, image=b.image, backing=b.backing)
    out: dict[str, Any] = {
        "ok": True,
        "initialized": False,
        "agent_alive": False,
        "host_alive": False,
        "rt_enabled": False,
        "rt_prio": 0,
        "can_rt": True,
        "pref_backend": m.audio_backend,
        "pref_mic_mode": m.audio_mic_mode,
        "pref_latency_ms": m.audio_latency_ms,
    }
    if b.shmem_path and os.path.exists(b.shmem_path) and os.path.isfile(NT_AUDIO_HOST):
        r = _run([NT_AUDIO_HOST, "--status", b.shmem_path], check=False, timeout=3)
        if r.returncode == 0:
            try:
                j = json.loads(r.stdout)
                if j.get("ok"):
                    out.update(j)
            except ValueError:
                pass
    if not out.get("rt_enabled"):
        rt = get_audio_rt_status()
        if rt.get("ok"):
            out["can_rt"] = bool(rt.get("can_rt"))
            out["rlimit_rtprio"] = int(rt.get("rlimit_rtprio", 0))
    return out


def stop_audio_host(name: str, log: Optional[Callable[[str], None]] = None) -> None:
    pids = _pgrep_pids(f"nt-audio-host.*--name {name}\\b")
    if pids:
        if log:
            log(f"停止低延遲音訊服務 ({name}, pid={pids})")
        _kill_pids(pids)
        time.sleep(0.15)


def ensure_audio_host(
    name: str,
    backend: Optional[str] = None,
    mic_mode: Optional[str] = None,
    latency_ms: Optional[int] = None,
    restart: bool = False,
    log: Optional[Callable[[str], None]] = None,
) -> dict[str, Any]:
    if str(REPO_ROOT) not in sys.path:
        sys.path.insert(0, str(REPO_ROOT))
    from orchestrator.manifest import load_or_init_manifest, save_manifest  # type: ignore

    bottles = {b.name: b for b in list_bottles()}
    b = bottles.get(name)
    if not b:
        raise BackendError(f"找不到 Bottle: {name}")
    if not os.path.isfile(NT_AUDIO_HOST):
        raise BackendError(f"找不到 {NT_AUDIO_HOST}，請先執行 make audio/nt-audio-host")
    if not b.shmem_path or not os.path.exists(b.shmem_path):
        raise BackendError(f"找不到 IVSHMEM 共享記憶體 ({b.shmem_path or '未啟用'})，請先開機")

    m = load_or_init_manifest(b.name, image=b.image, backing=b.backing)
    if backend is not None:
        m.audio_backend = backend
    if mic_mode is not None:
        m.audio_mic_mode = mic_mode
    if latency_ms is not None:
        m.audio_latency_ms = int(latency_ms)
    save_manifest(m)

    pids = _pgrep_pids(f"nt-audio-host.*--name {name}\\b")
    if pids and not restart:
        # Just hot-update mic mode without dropping audio!
        _run([NT_AUDIO_HOST, "--set-mic", m.audio_mic_mode, "--shm", b.shmem_path], check=False, timeout=5)
        if log:
            log(f"音訊服務執行中，已套用麥克風模式：{m.audio_mic_mode}")
        return get_audio_status(b)

    if pids:
        stop_audio_host(name, log=log)

    if not os.access(b.shmem_path, os.R_OK | os.W_OK):
        raise BackendError(f"{b.shmem_path} 權限不足，請點左下角「更新掛載 helper」修復 IVSHMEM 權限")

    RUN_DIR.mkdir(parents=True, exist_ok=True)
    log_path = RUN_DIR / f"audio-{name}.log"
    cmd = [
        NT_AUDIO_HOST,
        "--shm", b.shmem_path,
        "--name", name,
        "--backend", m.audio_backend,
        "--mic", m.audio_mic_mode,
    ]
    if m.audio_latency_ms > 0:
        cmd += ["--latency-ms", str(m.audio_latency_ms)]
    if log:
        log(f"啟動低延遲 IVSHMEM 音訊橋: {' '.join(cmd[1:])}")
    with open(log_path, "ab") as lf:
        subprocess.Popen(
            cmd,
            stdin=subprocess.DEVNULL,
            stdout=lf,
            stderr=subprocess.STDOUT,
            start_new_session=True,
        )
    time.sleep(0.35)
    return get_audio_status(b)
