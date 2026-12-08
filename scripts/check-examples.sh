#!/usr/bin/env bash
# Runs the examples of deploy/ through the software they are written for, so that the
# documentation stays true: the server's configurations, Valkey's, nginx's and Apache's
# vhosts, the Caddyfile, the compose file, the Prometheus rules (and their tests), the
# systemd unit and sysusers file; and the metrics the
# docs, the dashboard and the rules name are the server's. Needs Docker or Podman (CONTAINER=...) and
# cargo (server). Exit code 1 on the first broken example.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
EX="$ROOT/deploy/examples"
if [[ -z "${CONTAINER:-}" ]]; then
    if command -v docker >/dev/null; then CONTAINER=docker; else CONTAINER=podman; fi
fi
if [[ -z "${COMPOSE:-}" ]]; then
    if docker compose version >/dev/null 2>&1; then COMPOSE="docker compose"; else COMPOSE=podman-compose; fi
fi
# The images, from scripts/examples-images/Dockerfile (which Dependabot keeps current).
image() { awk -v n="$1" '$1 == "FROM" && $3 == "AS" && $4 == n { print $2 }' "$ROOT/scripts/examples-images/Dockerfile"; }
NGINX=$(image nginx) HTTPD=$(image httpd) CADDY=$(image caddy) VALKEY=$(image valkey) PROMETHEUS=$(image prometheus)
for i in "$NGINX" "$HTTPD" "$CADDY" "$VALKEY" "$PROMETHEUS"; do [[ -n "$i" ]] || { echo "an image is missing from scripts/examples-images/Dockerfile" >&2; exit 1; }; done
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
# check <label> <command...>: the command must succeed (its output shown only if not).
check() {
    local label=$1 out
    shift
    if out=$("$@" 2>&1); then
        echo "ok   $label"
    else
        echo "FAIL $label" >&2
        echo "$out" | tail -20 >&2
        exit 1
    fi
}
run() { "$CONTAINER" run --rm --network none "$@"; }

# A throw-away certificate where the vhosts expect one.
mkdir -p "$TMP/ssl"
openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=glpi.example.org \
    -keyout "$TMP/ssl/privkey.pem" -out "$TMP/ssl/fullchain.pem" 2>/dev/null
chmod 644 "$TMP/ssl/"*.pem

echo "== Server"
cargo build --locked -q --manifest-path "$ROOT/server/Cargo.toml"
BIN="$ROOT/server/target/debug/glpi-realtime"
check "config.toml.example" "$BIN" --config "$EX/config.toml.example" --check
check "deploy/container/config.toml (with the variable the image needs)" \
    env GLPI_RT_SECURITY__ALLOWED_ORIGINS='["https://glpi.example.org"]' "$BIN" --config "$ROOT/deploy/container/config.toml" --check

echo "== systemd"
if command -v systemd-analyze >/dev/null; then
    # The unit as written, its binary the one just built: any warning (an unknown key, a
    # wrong value) fails, though systemd-analyze itself only exits 1 on errors.
    sed "s#/usr/local/bin/glpi-realtime#$BIN#g" "$EX/glpi-realtime.service" > "$TMP/glpi-realtime.service"
    check "glpi-realtime.service" sh -c 'out=$(systemd-analyze verify "$1" 2>&1); [ -z "$out" ] || { echo "$out"; exit 1; }' _ "$TMP/glpi-realtime.service"
    mkdir -p "$TMP/root/etc"
    check "sysusers.conf" sh -c 'systemd-sysusers --root="$1" "$2" && grep -q "^glpi-realtime:" "$1/etc/passwd"' _ "$TMP/root" "$EX/sysusers.conf"
else
    echo "skip glpi-realtime.service, sysusers.conf (no systemd here)"
fi

echo "== Valkey"
# The example as is, but its socket and data in a scratch directory; it must start.
check "valkey.conf.example" run -v "$EX/valkey.conf.example:/conf/valkey.conf:ro" "$VALKEY" \
    sh -c 'valkey-server /conf/valkey.conf --unixsocket /tmp/v.sock --dir /tmp --daemonize yes --pidfile /tmp/v.pid \
           && sleep 1 && test -s /tmp/v.pid'
# Its ACL users: GLPI's may send every command the plugin sends (plugin/src, phpredis), and
# nothing beyond the project's keys and channels. The server's user is tested by running
# the server as that user (server/tests/acl.rs).
cat > "$TMP/acl.sh" <<'EOF2'
valkey-server /conf/valkey.conf --unixsocket /tmp/v.sock --dir /tmp --daemonize yes --pidfile /tmp/v.pid \
    --user admin on nopass '~*' '&*' +@all
for _ in $(seq 50); do [ -S /tmp/v.sock ] && break; sleep 0.1; done
dry() { valkey-cli -s /tmp/v.sock --user admin --pass x --no-auth-warning ACL DRYRUN rt-glpi "$@"; }
allow() { out=$(dry "$@"); [ "$out" = OK ] || { echo "rt-glpi refused: $* ($out)"; exit 1; }; }
deny() { out=$(dry "$@"); [ "$out" != OK ] || { echo "rt-glpi allowed: $*"; exit 1; }; }
allow PING; allow SELECT 6; allow INFO server; allow AUTH rt-glpi x
allow MULTI; allow EXEC; allow DISCARD
allow HSET rt:s:h uid 1; allow HMSET rt:g:h:Ticket:1 read 1; allow HGETALL rt:s:h; allow HDEL rt:dl:Ticket:1 followup:abc
allow EXPIRE rt:s:h 60; allow TTL rt:s:h; allow EXISTS rt:s:h; allow GET rt:srv:x; allow DEL rt:g:h:Ticket:1
allow SADD rt:gs:h rt:g:h:Ticket:1; allow SREM rt:gs:h x; allow SMEMBERS rt:gs:h
allow SCAN 0 MATCH 'rt:srv:*' COUNT 100; allow PUBLISH rt:ev '{}'
deny GET glpi:other; deny PUBLISH other '{}'; deny FLUSHALL; deny KEYS '*'; deny CONFIG SET dir /tmp
deny EVAL 'return 1' 0; deny SUBSCRIBE rt:ev; deny DEBUG SLEEP 0; deny ACL LIST
valkey-cli -s /tmp/v.sock ping 2>&1 | grep -q NOAUTH || { echo "the default user is not off"; exit 1; }
EOF2
check "valkey.conf.example: ACL user of GLPI" run -v "$EX/valkey.conf.example:/conf/valkey.conf:ro" \
    -v "$TMP/acl.sh:/conf/acl.sh:ro" "$VALKEY" sh /conf/acl.sh

echo "== nginx"
cat > "$TMP/nginx.conf" <<'EOF'
events {}
http {
    include /etc/nginx/mime.types;
    include /conf/nginx-glpi.conf;
}
EOF
# As /etc/nginx/nginx.conf: the example's relative includes (fastcgi_params) resolve there.
check "nginx-glpi.conf" run --entrypoint nginx -v "$TMP/nginx.conf:/etc/nginx/nginx.conf:ro" \
    -v "$EX/nginx-glpi.conf:/conf/nginx-glpi.conf:ro" -v "$TMP/ssl:/etc/ssl/glpi:ro" "$NGINX" -q -t

echo "== Apache httpd"
cat > "$TMP/httpd.conf" <<'EOF'
Include conf/httpd.conf
LoadModule ssl_module modules/mod_ssl.so
LoadModule socache_shmcb_module modules/mod_socache_shmcb.so
LoadModule proxy_module modules/mod_proxy.so
LoadModule proxy_http_module modules/mod_proxy_http.so
LoadModule rewrite_module modules/mod_rewrite.so
Listen 443
Include /conf/apache-glpi.conf
EOF
check "apache-glpi.conf" run -v "$TMP/httpd.conf:/conf/httpd.conf:ro" -v "$EX/apache-glpi.conf:/conf/apache-glpi.conf:ro" \
    -v "$TMP/ssl:/etc/ssl/glpi:ro" "$HTTPD" sh -c 'mkdir -p /var/www/glpi/public && httpd -t -f /conf/httpd.conf'
sed -E 's/<VirtualHost \*:443>/<VirtualHost *:18443>/; /^\s*SSL/d' "$EX/apache-glpi.conf" > "$TMP/apache-routing.conf"
cat > "$TMP/httpd-routing.conf" <<'EOF'
Include conf/httpd.conf
LoadModule proxy_module modules/mod_proxy.so
LoadModule proxy_http_module modules/mod_proxy_http.so
LoadModule rewrite_module modules/mod_rewrite.so
Listen 18443
ServerName glpi.example.org
ErrorLog /tmp/err.log
LogLevel proxy:debug
Include /conf/apache-routing.conf
EOF
cat > "$TMP/apache-routing.sh" <<'EOF2'
set -eu
mkdir -p /var/www/glpi/public
printf 'ok\n' > /var/www/glpi/public/index.php
httpd -f /conf/httpd-routing.conf
for _ in $(seq 50); do (exec 3<>/dev/tcp/127.0.0.1/18443) 2>/dev/null && break; sleep 0.1; done
req() {
    exec 3<>/dev/tcp/127.0.0.1/18443
    printf '%s %s HTTP/1.1\r\nHost: glpi.example.org\r\nConnection: close\r\n\r\n' "$1" "$2" >&3
    read -r status <&3
    exec 3>&-
    printf '%s' "$status" | tr -d '\r'
}
expect() {
    got=$(req "$1" "$2")
    case "$got" in
        *" $3 "*) ;;
        *) echo "apache routing: $1 $2 -> '$got' (want $3)"; cat /tmp/err.log; exit 1 ;;
    esac
}
expect GET /ws 503
expect POST /ws 403
expect GET /ws/health 200
expect GET /wsx 200
grep -q 'connecting /ws to /run/glpi-realtime/rt.sock:0' /tmp/err.log || {
    echo "apache routing: /ws was not forwarded verbatim to /ws on /run/glpi-realtime/rt.sock"
    cat /tmp/err.log
    exit 1
}
EOF2
check "apache-glpi.conf: exact /ws routing" run -v "$TMP/httpd-routing.conf:/conf/httpd-routing.conf:ro" \
    -v "$TMP/apache-routing.conf:/conf/apache-routing.conf:ro" -v "$TMP/apache-routing.sh:/conf/apache-routing.sh:ro" \
    "$HTTPD" bash /conf/apache-routing.sh

echo "== Caddy"
check "Caddyfile.example" run -e GLPI_HOST=glpi.example.org -v "$EX/Caddyfile.example:/etc/caddy/Caddyfile:ro" "$CADDY" \
    caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile

echo "== Compose"
# shellcheck disable=SC2086
check "compose.yaml" env GLPI_HOST=glpi.example.org GLPI_DB_PASSWORD=example $COMPOSE -f "$EX/compose.yaml" config
# shellcheck disable=SC2086
check "valkey-compose.yaml" env VALKEY_GID=999 $COMPOSE -f "$EX/valkey-compose.yaml" config

echo "== Prometheus"
check "prometheus-rules.yml" run --entrypoint promtool -v "$EX/prometheus-rules.yml:/conf/prometheus-rules.yml:ro" "$PROMETHEUS" \
    check rules /conf/prometheus-rules.yml
# Each alert fires when it should, and only then (scripts/prometheus-rules.test.yml).
check "prometheus-rules.yml: alert tests" run --entrypoint promtool -v "$EX/prometheus-rules.yml:/conf/prometheus-rules.yml:ro" \
    -v "$ROOT/scripts/prometheus-rules.test.yml:/conf/test.yml:ro" "$PROMETHEUS" test rules /conf/test.yml

echo "== Metrics"
# The server's metrics (from its sources) against those docs/operations.md lists (all of them)
# and those the dashboard and the alerts use (no other).
names() { grep -ohE "$1" "${@:2}" | grep -oE 'rt_[a-z_]+' | sort -u; }
names 'metrics::(counter|gauge|histogram)!\("rt_[a-z_]+"' -r "$ROOT/server/src" > "$TMP/server"
names '`rt_[a-z_]+`' "$ROOT/docs/operations.md" > "$TMP/readme"
names 'rt_[a-z_]+' "$EX/grafana-dashboard.json" "$EX/prometheus-rules.yml" | sed -E 's/_(bucket|sum|count)$//' | sort -u > "$TMP/used"
check "docs/operations.md lists every metric of the server" diff "$TMP/server" "$TMP/readme"
check "dashboard and alerts use the server's metrics only" sh -c "comm -13 '$TMP/server' '$TMP/used' | (! grep .)"

echo "All examples are valid."
