# NT-Seamless

Seamless Linux + Windows dual-engine Bottle orchestrator and desktop UI under the [PenguinTruck](https://github.com/PenguinTruck) organization.

Run Windows applications directly on a Linux desktop with native window management, zero-copy IVSHMEM WGC capture, paravirtualized Vulkan 1.3 GPU acceleration, sub-5 ms IVSHMEM audio, transparent online/offline `C:\` filesystem access, and zero-conversion switching between a full **RealNT KVM** engine and **Wine over kernel `ntfs3`**.

## Architecture & Repository Map

NT-Seamless is decoupled into **9 focused repositories** under `PenguinTruck`:

| Repository | License | Role |
|---|---|---|
| [**nt-seamless**](https://github.com/PenguinTruck/nt-seamless) *(this repo)* | **GPL-3.0** *(temp)* | Top-level Bottle Orchestrator (`orchestrator/`), PyQt5 desktop UI (`ui/`, `lsw-ui`), dual-engine `RealNT ↔ Wine` switcher, and `ROADMAP.md`. |
| [**penguin-vgpu**](https://github.com/PenguinTruck/penguin-vgpu) | MIT | Paravirtualized Vulkan 1.3 GPU remoting stack (`nt-vk-host` + guest ICD `nt-vk-icd64.dll` + codegen RPC protocol), structured for future multi-guest & vGPU resource partitioning. |
| [**nt-rail**](https://github.com/PenguinTruck/nt-rail) | MIT | Seamless Linux X11 compositor + FreeRDP 3 RAIL client (`nt-rail-client`), IVSHMEM WGC frame blitter, Porter-Duff layered overlay compositing, clipboard/file transfer + XDND, Z-order sync, cursor parking, and `nt_balloon.py`. |
| [**nt-shm-agent**](https://github.com/PenguinTruck/nt-shm-agent) | MIT | Windows guest session agent (`nt-shm-agent.exe` + `nt-tsf64/32.dll`): per-window WGC capture, high-frequency input/Z-order/cursor-park, WASAPI `IAudioClient3` loopback + mic, and TSF IME bridge. |
| [**nt-audio**](https://github.com/PenguinTruck/nt-audio) | MIT | Ultra-low-latency Linux IVSHMEM audio host (`nt-audio-host`) with JACK / PipeWire / PulseAudio / ALSA backends, adaptive drift-compensating resampler, and hot-switchable mic modes. |
| [**nt-fs**](https://github.com/PenguinTruck/nt-fs) | MIT | Transparent online/offline Windows `C:\` FUSE3 bridge (`nt-fs-host`, `nt-fs-agent.exe`), 3D Branch-on-Lock, suspend/conflict queue & base swapper (`lsw`), and polkit/systemd kernel `ntfs3` mounter. |
| [**nt-fs-disk**](https://github.com/PenguinTruck/nt-fs-disk) | **GPL-2.0-or-later** | Optional rootless offline NTFS-on-qcow2 server (links `libntfs-3g`, kept in a dedicated GPL-2.0-or-later repository). |
| [**nt-registry**](https://github.com/PenguinTruck/nt-registry) | MIT | Pure-Python Windows Registry (`regf`) binary hive reader, Windows `.reg` / Wine codec, and RealNT ↔ Wine registry synchronization engine. |
| [**nt-gatefs**](https://github.com/PenguinTruck/nt-gatefs) | MIT | Permission-gated Linux → Windows reverse FUSE filesystem proxy (`nt-gatefs`) for exposing Linux host files as `Z:\` with interactive host confirmation. |

## Quick Start (Multi-Repo Workspace Layout)

Clone the repositories side-by-side under a common directory (e.g. `~/Code/PenguinTruck/`). `ui/backend.py` and `orchestrator/engine.py` automatically resolve sibling repositories as well as binaries installed on `PATH` or configured via environment variables (`NT_RAIL_CLIENT`, `NT_VK_HOST`, `NT_AUDIO_HOST`, `NT_FS_HOST`, `LSW_BIN`, `NT_REGISTRY_DIR`, `NT_SEAMLESS_VMS_DIR`).

```sh
mkdir -p ~/Code/PenguinTruck && cd ~/Code/PenguinTruck
for r in nt-seamless penguin-vgpu nt-rail nt-shm-agent nt-audio nt-fs nt-registry nt-gatefs; do
  git clone "https://github.com/PenguinTruck/$r.git"
done

# Build native & guest components
make -C penguin-vgpu
make -C nt-rail
make -C nt-shm-agent
make -C nt-audio
make -C nt-fs
make -C nt-gatefs

# Launch the PyQt5 Bottle Manager UI (requires python3-pyqt5)
./nt-seamless/lsw-ui

# Or use the Bottle Orchestrator CLI directly
./nt-seamless/nt-bottle list --json
```

## Test

```sh
make test
```

## License

Temporarily licensed under **GPL-3.0** — see [LICENSE](LICENSE) — because the current scaffold desktop UI (`ui/lsw_ui.py`) uses `PyQt5` (GPL-3.0). Planned to switch back to MIT once the scaffold UI is replaced with a non-GPL frontend (e.g., `PySide6` LGPL-3.0 or a dedicated frontend).

All 7 underlying core component repositories (`penguin-vgpu`, `nt-rail`, `nt-shm-agent`, `nt-audio`, `nt-fs`, `nt-registry`, `nt-gatefs`) are **MIT** with zero GPL dependencies. The optional offline `nt-fs-disk` backend lives in its own GPL-2.0-or-later repository ([PenguinTruck/nt-fs-disk](https://github.com/PenguinTruck/nt-fs-disk)).
