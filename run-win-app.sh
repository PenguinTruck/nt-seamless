#!/usr/bin/env bash
set -euo pipefail
LAYER="${1:-dev1}"
shift || true
APP="${*:-C:\\Windows\\System32\\notepad.exe}"
"${NT_LAYER_SH:-$HOME/vms/nt-base/nt-layer.sh}" exec "$LAYER" "
schtasks /Create /TN \"NTRunOnce\" /TR \"$APP\" /SC ONLOGON /RU dev /RP dev /IT /RL HIGHEST /F | Out-Null
schtasks /Run /TN \"NTRunOnce\" | Out-Null
Start-Sleep -Milliseconds 300
schtasks /Delete /TN \"NTRunOnce\" /F | Out-Null
"
echo "Launched in nt-${LAYER} interactive desktop: ${APP}"
