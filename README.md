# NT-Seamless

Pure-Python Bottle Orchestrator and dual-engine (`RealNT KVM` ↔ `Wine over kernel ntfs3`) runtime coordinator under the [PenguinTruck](https://github.com/PenguinTruck) organization.

Run Windows applications seamlessly on a Linux desktop with native window management, zero-copy IVSHMEM WGC capture, paravirtualized Vulkan 1.3 GPU acceleration, sub-5 ms IVSHMEM audio, transparent online/offline `C:\` filesystem access, and zero-conversion switching between **RealNT KVM** and **Wine over kernel `ntfs3`**.

## Architecture & Repository Map

NT-Seamless is decoupled into **10 focused repositories** under `PenguinTruck` (8 MIT core repos + 2 cleanly isolated GPL repos):

| Repository | License | Role |
|---|---|---|
| [**nt-seamless**](https://github.com/PenguinTruck/nt-seamless) *(this repo)* | **MIT** | Headless Bottle Orchestrator (`orchestrator/`, `nt-bottle` CLI, pure Python stdlib backend, `RealNT ↔ Wine` engine switcher). |
| [**penguin-vgpu**](https://github.com/PenguinTruck/penguin-vgpu) | **MIT** | Paravirtualized Vulkan 1.3 GPU remoting stack (`nt-vk-host` + guest ICD `nt-vk-icd64.dll` + codegen RPC protocol). |
| [**nt-rail**](https://github.com/PenguinTruck/nt-rail) | **MIT** | Seamless Linux X11 compositor + FreeRDP 3 RAIL client (`nt-rail-client`), IVSHMEM WGC blitter, Porter-Duff layered alpha compositing, clipboard/XDND, Z-order sync, cursor parking, and `nt_balloon.py`. |
| [**nt-shm-agent**](https://github.com/PenguinTruck/nt-shm-agent) | **MIT** | Windows guest session agent (`nt-shm-agent.exe` + `nt-tsf64/32.dll`): per-window WGC capture, high-frequency input/cursor-park, WASAPI `IAudioClient3` loopback + mic, and TSF IME bridge. |
| [**nt-audio**](https://github.com/PenguinTruck/nt-audio) | **MIT** | Ultra-low-latency Linux IVSHMEM audio host (`nt-audio-host`) with JACK / PipeWire / PulseAudio / ALSA backends, adaptive drift-compensating resampler, and hot-switchable mic modes. |
| [**nt-fs**](https://github.com/PenguinTruck/nt-fs) | **MIT** | Transparent online/offline Windows `C:\` FUSE3 bridge (`nt-fs-host`, `nt-fs-agent.exe`), 3D Branch-on-Lock, suspend/conflict queue & base swapper (`lsw`), and polkit/systemd kernel `ntfs3` mounter. |
| [**nt-registry**](https://github.com/PenguinTruck/nt-registry) | **MIT** | Pure-Python Windows Registry (`regf`) binary hive reader, Windows `.reg` / Wine codec, and `RealNT ↔ Wine` registry synchronization engine. |
| [**nt-gatefs**](https://github.com/PenguinTruck/nt-gatefs) | **MIT** | Permission-gated Linux → Windows reverse FUSE filesystem proxy (`nt-gatefs`) for exposing Linux host files as `Z:\`. |
| [**nt-seamless-ui**](https://github.com/PenguinTruck/nt-seamless-ui) | **GPL-3.0** | Optional PyQt5 desktop scaffold UI (`lsw-ui`), isolated due to `PyQt5`'s GPL-3.0 license. |
| [**nt-fs-disk**](https://github.com/PenguinTruck/nt-fs-disk) | **GPL-2.0** | Optional rootless offline NTFS-on-qcow2 server (links `libntfs-3g`, isolated in its own GPL-2.0-or-later repository). |

## Quick Start (Multi-Repo Workspace Layout)

Clone the repositories side-by-side under a common directory (e.g. `~/Code/PenguinTruck/`). `orchestrator/backend.py` and `orchestrator/engine.py` automatically resolve sibling repositories as well as binaries on `PATH` or configured via environment variables (`NT_RAIL_CLIENT`, `NT_VK_HOST`, `NT_AUDIO_HOST`, `NT_FS_HOST`, `LSW_BIN`, `NT_REGISTRY_DIR`, `NT_SEAMLESS_VMS_DIR`).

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

# Use the Bottle Orchestrator CLI directly
./nt-seamless/nt-bottle list --json
```

For a desktop GUI, optionally clone [PenguinTruck/nt-seamless-ui](https://github.com/PenguinTruck/nt-seamless-ui) alongside `nt-seamless` and run `./nt-seamless-ui/lsw-ui`.

## Test

```sh
make test
```

## License

MIT — see [LICENSE](LICENSE).
