#!/bin/sh
# After the files landed, on installation and upgrade (deb: "configure [old version]",
# rpm: 1 install, 2 upgrade). Never changes what an administrator set up: an existing
# configuration, a unit of their own, a service they did not enable.
set -e
upgrade=0
case "${1:-}" in
    configure) [ -z "${2:-}" ] || upgrade=1 ;;
    ""|*[!0-9]*) ;;
    *) if [ "$1" -ge 2 ]; then upgrade=1; fi ;;
esac

CONF=/etc/glpi-realtime/config.toml
created=0
if [ ! -e "$CONF" ]; then
    [ -d /etc/glpi-realtime ] || install -d -m 750 -o root -g glpi-realtime /etc/glpi-realtime
    install -m 640 -o root -g glpi-realtime /usr/share/glpi-realtime/config.toml.example "$CONF"
    created=1
fi

if [ -d /run/systemd/system ]; then
    systemctl daemon-reload >/dev/null 2>&1 || true
    # An upgrade restarts the server if it runs; an installation never starts it: its
    # configuration must be adapted first.
    if [ "$upgrade" = 1 ]; then
        if ! systemctl try-restart glpi-realtime.service; then
            echo "glpi-realtime: warning: failed to restart glpi-realtime.service; run 'glpi-realtime --config $CONF --check' and 'journalctl -u glpi-realtime'." >&2
        fi
    fi
fi

# A manual installation (docs/install.md) left its own files: they win, said here.
if [ -e /etc/systemd/system/glpi-realtime.service ]; then
    echo "glpi-realtime: /etc/systemd/system/glpi-realtime.service (a manual installation) overrides the package's unit; remove it to use the package's (/usr/lib/systemd/system), which runs /usr/bin/glpi-realtime."
fi
if [ -e /usr/local/bin/glpi-realtime ]; then
    echo "glpi-realtime: /usr/local/bin/glpi-realtime (a manual installation) is not the package's binary (/usr/bin/glpi-realtime); remove it once nothing starts it."
fi

if [ "$created" = 1 ]; then
    cat <<'EOF'
glpi-realtime is installed, not started. Next (docs/install.md):
  1. Adapt /etc/glpi-realtime/config.toml: allowed_origins, listen.group (the web server's
     group), [valkey] url, username and password; then
     glpi-realtime --config /etc/glpi-realtime/config.toml --check
  2. The groups the server needs (Valkey's socket group, the web server's), without editing
     the package's unit: systemctl edit glpi-realtime
       [Service]
       SupplementaryGroups=www-data valkey
  3. systemctl enable --now glpi-realtime
  4. The GLPI plugin, Valkey and the web server's /ws location: docs/install.md.
EOF
fi
