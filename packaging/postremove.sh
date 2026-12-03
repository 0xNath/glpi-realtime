#!/bin/sh
# After removal: systemd forgets the unit. The configuration and the system user are kept
# (they may be an administrator's): /etc/glpi-realtime and the user glpi-realtime.
set -e
if [ -d /run/systemd/system ]; then
    systemctl daemon-reload >/dev/null 2>&1 || true
fi
