#!/bin/sh
# Before the files go, on removal only (deb: "remove", rpm: 0); an upgrade keeps it running.
set -e
case "${1:-}" in
    remove | 0)
        if [ -d /run/systemd/system ]; then
            systemctl disable --now glpi-realtime.service >/dev/null 2>&1 || true
        fi
        ;;
esac
