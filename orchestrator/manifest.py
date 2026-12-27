"""Authoritative Bottle manifest persistence & crash-safe flock locking."""
from __future__ import annotations

import contextlib
import fcntl
import json
import os
import shutil
import time
from dataclasses import asdict, dataclass, field
from pathlib import Path
from typing import Any, Iterator, Optional


class LockBusyError(RuntimeError):
    pass


def config_dir() -> Path:
    base = os.environ.get("NT_SEAMLESS_CONFIG_DIR")
    if base:
        return Path(base)
    xdg = os.environ.get("XDG_CONFIG_HOME") or os.path.expanduser("~/.config")
    return Path(xdg) / "nt-seamless"


def data_dir() -> Path:
    base = os.environ.get("NT_SEAMLESS_DATA_DIR")
    if base:
        return Path(base)
    xdg = os.environ.get("XDG_DATA_HOME") or os.path.expanduser("~/.local/share")
    return Path(xdg) / "nt-seamless"


def lock_dir() -> Path:
    base = os.environ.get("NT_SEAMLESS_LOCK_DIR")
    if base:
        return Path(base)
    rdir = os.environ.get("XDG_RUNTIME_DIR") or f"/run/user/{os.getuid()}"
    return Path(rdir) / "nt-seamless-locks"


def manifest_path(name: str) -> Path:
    return config_dir() / "bottles" / f"{name}.json"


def wineprefix_for(name: str) -> Path:
    return data_dir() / "wine-prefixes" / name


@dataclass
class BottleManifest:
    name: str
    vm_name: str
    image: str
    backing: str = ""
    runner: str = "realnt"  # "realnt" | "wine"
    gpu: str = "nvidia"     # "nvidia" | "intel"
    access_mode: str = "user"
    wine_binary: str = ""
    wineprefix: str = ""
    wine_arch: str = "win64"
    windows_user: str = "dev"
    audio_backend: str = "auto"      # "auto" | "jack" | "pipewire" | "pulse" | "alsa"
    audio_mic_mode: str = "auto"     # "auto" | "shm-vcable" | "rdp-audin" | "off"
    audio_latency_ms: int = 0        # 0 = minimum automatic
    created_at: int = field(default_factory=lambda: int(time.time()))
    last_runner_switch_at: int = 0
    last_reg_sync_at: int = 0

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)

    @classmethod
    def from_dict(cls, d: dict[str, Any]) -> "BottleManifest":
        known = {f for f in cls.__dataclass_fields__}
        filtered = {k: v for k, v in d.items() if k in known}
        return cls(**filtered)


def load_or_init_manifest(
    name: str,
    *,
    image: str = "",
    backing: str = "",
    persist_new: bool = False,
) -> BottleManifest:
    p = manifest_path(name)
    if p.is_file():
        try:
            d = json.loads(p.read_text(encoding="utf-8"))
            m = BottleManifest.from_dict(d)
            if image and not m.image:
                m.image = image
            if backing and not m.backing:
                m.backing = backing
            if not m.wineprefix:
                m.wineprefix = str(wineprefix_for(name))
            if not m.wine_binary:
                m.wine_binary = shutil.which("wine") or "/usr/bin/wine"
            return m
        except (OSError, ValueError, TypeError):
            pass

    m = BottleManifest(
        name=name,
        vm_name=f"nt-{name}",
        image=image,
        backing=backing,
        runner="realnt",
        wine_binary=shutil.which("wine") or "/usr/bin/wine",
        wineprefix=str(wineprefix_for(name)),
    )
    if persist_new:
        save_manifest(m)
    return m


def save_manifest(m: BottleManifest) -> Path:
    p = manifest_path(m.name)
    p.parent.mkdir(parents=True, exist_ok=True)
    tmp = p.with_suffix(f".json.tmp.{os.getpid()}")
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(m.to_dict(), f, ensure_ascii=False, indent=2)
        f.flush()
        os.fsync(f.fileno())
    os.replace(tmp, p)
    return p


def delete_manifest(name: str) -> None:
    p = manifest_path(name)
    if p.is_file():
        p.unlink(missing_ok=True)


@contextlib.contextmanager
def bottle_lock(name: str, *, nonblocking: bool = True, timeout: float = 0.0) -> Iterator[None]:
    """Kernel-managed flock per Bottle (automatically released by Linux on process crash)."""
    ld = lock_dir()
    ld.mkdir(parents=True, exist_ok=True)
    lp = ld / f"{name}.lock"
    fd = os.open(str(lp), os.O_CREAT | os.O_RDWR, 0o600)
    try:
        deadline = time.monotonic() + max(0.0, timeout)
        while True:
            try:
                fcntl.flock(fd, fcntl.LOCK_EX | (fcntl.LOCK_NB if nonblocking else 0))
                break
            except BlockingIOError:
                if time.monotonic() >= deadline:
                    raise LockBusyError(f"Bottle '{name}' 正在執行另一個操作，請稍候再試")
                time.sleep(0.05)
        os.ftruncate(fd, 0)
        os.lseek(fd, 0, os.SEEK_SET)
        os.write(fd, f"{os.getpid()}\n".encode("ascii"))
        yield
    finally:
        try:
            fcntl.flock(fd, fcntl.LOCK_UN)
        finally:
            os.close(fd)
