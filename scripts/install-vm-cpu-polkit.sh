#!/usr/bin/env bash
# Allow active local libvirt/admin users to adjust systemd machine.slice CPUWeight
# so VM cpu_shares competes accurately against Linux user.slice workloads on cgroup v2.
# Usage: sudo/pkexec ./install-vm-cpu-polkit.sh [INITIAL_CPU_WEIGHT]
set -euo pipefail

if [ "$(id -u)" -ne 0 ]; then
    echo "Please run as root (via pkexec or sudo)." >&2
    exit 1
fi

INIT_WEIGHT="${1:-}"

if [ -d /etc/polkit-1/rules.d ]; then
    POLKIT_RULE="/etc/polkit-1/rules.d/50-nt-seamless-vm-cpu.rules"
    cat > "$POLKIT_RULE" <<'EOF'
// Installed by nt-seamless install-vm-cpu-polkit.sh
// Allows active local libvirt/admin users to adjust machine.slice CPUWeight live.
polkit.addRule(function(action, subject) {
    if (action.id === "org.freedesktop.systemd1.manage-units" &&
        action.lookup("unit") === "machine.slice" &&
        action.lookup("verb") === "set-property" &&
        subject.active &&
        (subject.isInGroup("libvirt") || subject.isInGroup("sudo") || subject.isInGroup("wheel"))) {
        return polkit.Result.YES;
    }
});
EOF
    chmod 0644 "$POLKIT_RULE"
    echo "[nt-vm-cpu] Installed $POLKIT_RULE"
else
    echo "[nt-vm-cpu] Warning: /etc/polkit-1/rules.d not found" >&2
fi

if [ -n "$INIT_WEIGHT" ] && [[ "$INIT_WEIGHT" =~ ^[0-9]+$ ]] && command -v systemctl >/dev/null 2>&1; then
    systemctl set-property machine.slice "CPUWeight=${INIT_WEIGHT}"
    echo "[nt-vm-cpu] Applied machine.slice CPUWeight=${INIT_WEIGHT}"
fi

echo "[nt-vm-cpu] VM CPU slice scheduling authorization complete."
