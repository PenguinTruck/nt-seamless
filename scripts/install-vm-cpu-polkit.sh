#!/usr/bin/env bash
# Allow active local libvirt/kvm/admin users to tune:
#   1. systemd machine.slice CPUWeight (cgroup v2 cross-slice priority)
#   2. /sys/module/kvm/parameters/halt_poll_ns (KVM idle busy-spin control for power-saver)
# Usage: sudo/pkexec ./install-vm-cpu-polkit.sh [INITIAL_CPU_WEIGHT] [INITIAL_HALT_POLL_NS]
set -euo pipefail

if [ "$(id -u)" -ne 0 ]; then
    echo "Please run as root (via pkexec or sudo)." >&2
    exit 1
fi

INIT_WEIGHT="${1:-}"
INIT_HALT_POLL="${2:-}"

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

# Grant kvm group write access to /sys/module/kvm/parameters/halt_poll_ns (immediate + persistent)
KVM_HP="/sys/module/kvm/parameters/halt_poll_ns"
if getent group kvm >/dev/null 2>&1; then
    if [ -w "$KVM_HP" ] || [ -e "$KVM_HP" ]; then
        chgrp kvm "$KVM_HP" 2>/dev/null || true
        chmod 0664 "$KVM_HP" 2>/dev/null || true
        echo "[nt-vm-cpu] Granted group kvm write access to $KVM_HP"
    fi
    if [ -d /etc/udev/rules.d ]; then
        UDEV_RULE="/etc/udev/rules.d/60-nt-seamless-kvm-power.rules"
        cat > "$UDEV_RULE" <<'EOF'
# Installed by nt-seamless install-vm-cpu-polkit.sh
# Allow kvm group to tune KVM halt_poll_ns live for battery power-saving.
ACTION=="add", SUBSYSTEM=="module", KERNEL=="kvm", RUN+="/bin/chgrp kvm /sys/module/kvm/parameters/halt_poll_ns", RUN+="/bin/chmod 0664 /sys/module/kvm/parameters/halt_poll_ns"
EOF
        chmod 0644 "$UDEV_RULE"
        udevadm control --reload-rules 2>/dev/null || true
        echo "[nt-vm-cpu] Installed $UDEV_RULE"
    fi
    if [ -d /etc/tmpfiles.d ]; then
        TMPF="/etc/tmpfiles.d/nt-seamless-kvm-power.conf"
        echo "z /sys/module/kvm/parameters/halt_poll_ns 0664 root kvm -" > "$TMPF"
        chmod 0644 "$TMPF"
        echo "[nt-vm-cpu] Installed $TMPF"
    fi
fi

if [ -n "$INIT_WEIGHT" ] && [[ "$INIT_WEIGHT" =~ ^[0-9]+$ ]] && command -v systemctl >/dev/null 2>&1; then
    systemctl set-property machine.slice "CPUWeight=${INIT_WEIGHT}"
    echo "[nt-vm-cpu] Applied machine.slice CPUWeight=${INIT_WEIGHT}"
fi

if [ -n "$INIT_HALT_POLL" ] && [[ "$INIT_HALT_POLL" =~ ^[0-9]+$ ]] && [ -e "$KVM_HP" ]; then
    echo "$INIT_HALT_POLL" > "$KVM_HP"
    echo "[nt-vm-cpu] Applied kvm halt_poll_ns=${INIT_HALT_POLL}"
fi

echo "[nt-vm-cpu] VM CPU slice & KVM power authorization complete."
