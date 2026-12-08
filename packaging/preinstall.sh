#!/bin/sh
# Before the files land: the server's system user (the configuration is created for its
# group). An existing user, made by hand or by an earlier installation, is kept.
set -e
if ! getent passwd glpi-realtime >/dev/null 2>&1; then
    if command -v systemd-sysusers >/dev/null 2>&1 &&
        systemd-sysusers --inline 'u glpi-realtime - "glpi-realtime WebSocket server" - -' 2>/dev/null &&
        getent passwd glpi-realtime >/dev/null 2>&1; then
        :
    elif getent group glpi-realtime >/dev/null 2>&1; then
        useradd --system -g glpi-realtime --no-create-home --home-dir / --shell /usr/sbin/nologin \
            --comment "glpi-realtime WebSocket server" glpi-realtime
    else
        useradd --system --user-group --no-create-home --home-dir / --shell /usr/sbin/nologin \
            --comment "glpi-realtime WebSocket server" glpi-realtime
    fi
fi
