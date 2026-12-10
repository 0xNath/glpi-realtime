# Installing glpi-realtime

Requirements: GLPI 11 or 12 with the PHP `redis` extension (phpredis), Valkey ≥ 9.0 (or
Redis ≥ 7.4), systemd, nginx or Apache httpd ≥ 2.4.47, HTTPS. Linux on x86_64 or aarch64
(the server is a static binary).

The project never writes configuration: the files of steps 3 to 5 are yours, set up once
from `deploy/examples/`, and upgrades never touch them.

## Quick start (try it first)

To test glpi-realtime in a few minutes without touching an existing host, use the
[container stack](#with-containers) (`deploy/examples/compose.yaml`, which runs GLPI 12,
glpi-realtime, Valkey 9.1, MariaDB and Caddy):

```bash
mkdir -p plugins && tar xjf glpi-plugin-realtime-<version>.tar.bz2 -C plugins
cp deploy/examples/compose.yaml . && cp deploy/examples/Caddyfile.example Caddyfile
# Set GLPI_HOST and GLPI_DB_PASSWORD in .env (or your environment), then:
docker compose up -d
```

Once GLPI is up, install and activate the plugin inside the `glpi` container (see the
header of [`deploy/examples/compose.yaml`](../deploy/examples/compose.yaml)) and check
everything in **Setup > Plugins > Realtime**. For a host installation on Debian, Ubuntu or
RHEL, the [`.deb` and `.rpm` packages](#with-packages-deb-rpm) replace step 3 below.

## From the GLPI Marketplace

Installing **Realtime** from GLPI's in-app Marketplace downloads
`glpi-plugin-realtime-<version>.tar.bz2` into `<GLPI>/marketplace/realtime/`, which
provides the PHP plugin and the browser client. Because the plugin fails open, GLPI keeps
working unchanged right away; open **Setup > Plugins > Realtime** for the live checklist
of what remains to set up:

1. **Server** (same version as the plugin): install `glpi-realtime` using a
   [`.deb` or `.rpm` package](#with-packages-deb-rpm), the container image
   `ghcr.io/0xnath/glpi-realtime:<version>` ([With containers](#with-containers)), or the
   binary from `glpi-realtime-<version>-linux-<arch>.tar.gz`
   ([step 3](#3-server-user-configuration-service-once)).
2. **Valkey**: configure Valkey ≥ 9.0 (or Redis ≥ 7.4) with the two ACL users
   ([step 4](#4-valkey-once)).
3. **Web server**: proxy `/ws` to the server over HTTPS ([step 5](#5-web-server-once)).
4. **Verify**: check **Setup > Plugins > Realtime** or run
   `php bin/console plugins:realtime:check` ([step 6](#6-check)).

Do **not** run `deploy/install.sh` alongside a Marketplace-managed plugin: it copies a
second plugin tree into `<GLPI>/plugins/realtime/`. When you update the plugin through
the GLPI Marketplace, update the server package, container image, or binary to the same
version (and reload PHP if opcache does not revalidate files automatically).

## 1. Download a release

From [Releases](https://github.com/0xNath/glpi-realtime/releases):

```bash
VERSION=1.3.0 ARCH=$(uname -m)                 # x86_64 or aarch64
BASE=https://github.com/0xNath/glpi-realtime/releases/download/v$VERSION
curl -LO "$BASE/glpi-realtime-$VERSION-linux-$ARCH.tar.gz" -LO "$BASE/SHA256SUMS"
sha256sum --check --ignore-missing SHA256SUMS
tar xzf "glpi-realtime-$VERSION-linux-$ARCH.tar.gz" && cd "glpi-realtime-$VERSION"
```

Archives are built by the CI, with a provenance attestation you can verify with GitHub's
CLI: `gh attestation verify glpi-realtime-$VERSION-linux-$ARCH.tar.gz --repo 0xNath/glpi-realtime`.

It holds the server (`bin/`), the GLPI plugin (`plugin/`), `deploy/` and the docs.
`glpi-plugin-realtime-<version>.tar.bz2` is the plugin alone, for `<GLPI>/plugins/`.

## 2. Install the files (also for every upgrade)

```bash
sudo GLPI_DIR=/var/www/glpi PHP=php8.4 RELOAD_PHP="systemctl reload php8.4-fpm" deploy/install.sh
```

It installs the binary in `/usr/local/bin`, copies the plugin into
`$GLPI_DIR/plugins/realtime`, installs or upgrades it in GLPI (tables, cron task; settings
are kept) and activates it, restarts the `glpi-realtime` service if there is one, and ends
with the checks of step 6 (errors are expected on a first install, before steps 3 to 5).

| Setting | Default | |
|---|---|---|
| `GLPI_DIR` | `/var/www/glpi` | GLPI's directory (holds `bin/console`) |
| `PHP` | `php` | PHP command line, e.g. `php8.4` |
| `RELOAD_PHP` | — | reloads GLPI's PHP after the copy, e.g. `systemctl reload php8.4-fpm` or `systemctl reload apache2` (mod_php); without it the script waits 65 s for PHP's opcache to see the new files |
| `OPCACHE_WAIT` | `65` | seconds waited without `RELOAD_PHP` (`opcache.revalidate_freq` + 5; `0` when opcache revalidates on every request) |
| `PREFIX` | `/usr/local` | the binary goes to `$PREFIX/bin` |
| `CONFIG` | `/etc/glpi-realtime/config.toml` | only read: the new binary must accept it before it replaces the old one |
| `GLPI_USER` | owner of `$GLPI_DIR/files` | user running GLPI's console |
| `GLPI_ADMIN` | `glpi` | GLPI super-admin account for `plugin:install` |
| `SERVICE` | `glpi-realtime` | systemd unit restarted (`""`: none) |
| `SKIP_PLUGIN_UPGRADE` | `0` | `1`: copy the plugin files only, without GLPI's plugin install/upgrade (and without the checks) |
| `SERVER` | `auto` | the server binary: installed unless a distribution package provides it ([packages](#with-packages-deb-rpm)); `1` always, `0` never |
| `CHECK` | `1` | `0`: skip the final checks |

## 3. Server: user, configuration, service (once)

```bash
sudo useradd --system --no-create-home --shell /usr/sbin/nologin glpi-realtime
sudo install -d -m 750 -o root -g glpi-realtime /etc/glpi-realtime
sudo install -m 640 -o root -g glpi-realtime deploy/examples/config.toml.example /etc/glpi-realtime/config.toml
sudoedit /etc/glpi-realtime/config.toml      # allowed_origins, listen.group, valkey.url
sudo -u glpi-realtime glpi-realtime --config /etc/glpi-realtime/config.toml --check

sudo cp deploy/examples/glpi-realtime.service /etc/systemd/system/
sudoedit /etc/systemd/system/glpi-realtime.service   # SupplementaryGroups
sudo systemctl daemon-reload && sudo systemctl enable --now glpi-realtime
```

- `allowed_origins`: GLPI's address, e.g. `["https://glpi.example.org"]`.
- The item types come from GLPI (the plugin's settings): nothing to keep in sync here.
- `listen.group` and the unit's `SupplementaryGroups`: the web server's group
  (Debian/Ubuntu: `www-data`, RHEL/Fedora: `nginx` or `apache`), so that only it can open
  the socket (`0660`); add Valkey's socket group to `SupplementaryGroups`.
- The unit is sandboxed (no capabilities, read-only system, syscall filter, own `/tmp`,
  IPC and `/proc`) and allows 20 000 connections. With Valkey and the web server on the
  same host, its commented `IPAddressDeny`/`IPAddressAllow` lines limit the network to
  the loopback.

## 4. Valkey (once)

Presence relies on hash field expiry (`HEXPIRE`), which requires **Valkey ≥ 9.0** or
**Redis ≥ 7.4**. Stable distribution repositories often ship older versions (for instance
Redis 7.0 on Debian 12 / Ubuntu 24.04, or Redis 6.2 on RHEL 9): if yours does, either
install from upstream Valkey/Redis packages or run a dedicated `valkey:9.1` container
bound to a local unix socket with
[`deploy/examples/valkey-compose.yaml`](../deploy/examples/valkey-compose.yaml) (read-only
root, no capabilities, `network_mode: none`, using `valkey.conf.example` as-is):

```bash
sudo groupadd --system valkey
sudo install -d -m 750 -o 999 -g valkey /run/valkey
echo 'd /run/valkey 0750 999 valkey -' | sudo tee /etc/tmpfiles.d/valkey-glpi.conf
sudo install -d -m 755 -o root -g root /etc/valkey
sudo install -m 600 -o 999 -g root deploy/examples/valkey.conf.example /etc/valkey/valkey.conf
sudoedit /etc/valkey/valkey.conf                 # replace the two ACL passwords
VALKEY_GID=$(getent group valkey | cut -d: -f3) docker compose -f deploy/examples/valkey-compose.yaml up -d
```

With the container or a native package, start from
[`deploy/examples/valkey.conf.example`](../deploy/examples/valkey.conf.example):

- a unix socket readable by its group: add the `glpi-realtime` user and the user running
  PHP to that group;
- `notify-keyspace-events Kgx`, for instant revocation at logout (without it, set
  `revocation.keyspace_events = false` in `config.toml`: sessions are checked every 15 s);
- two ACL users, `rt-glpi` and `rt-server`, each allowed only the commands it sends, on
  the `rt:*` keys and channels (`rt-server` has read-only access `%R~rt:s:* %R~rt:g:*` on
  sessions and grants); clients without a user name are refused: whoever can write to
  Valkey can forge sessions. Keep `valkey.conf` mode `0600` (owned by `valkey:root`) so
  services in the socket group cannot read each other's ACL passwords.

Replace the two passwords, then give `rt-server`'s to the server (`config.toml`: `[valkey]
username`, `password`) and `rt-glpi`'s to GLPI: **Setup > Plugins > Realtime**,
"Settings" (stored encrypted with GLPI's key). The plugin's other settings (Valkey socket or host, database, key prefix, cookie
name) default to the values of `config.toml.example`: change both sides together.

## 5. Web server (once)

The browser opens `wss://<glpi-host>/ws`: the GLPI vhost proxies that path to the
server's unix socket, with WebSocket upgrade and timeouts longer than the server's pings. Full examples:
[`deploy/examples/nginx-glpi.conf`](../deploy/examples/nginx-glpi.conf) and
[`deploy/examples/apache-glpi.conf`](../deploy/examples/apache-glpi.conf).

nginx, inside the GLPI `server` block (plus the `upstream` and `limit_req_zone` at http
level, see the example):

```nginx
location = /ws {
    limit_req zone=glpi_ws burst=20 nodelay;
    limit_req_status 429;
    limit_except GET { deny all; }
    proxy_pass http://glpi_realtime;              # upstream: unix:/run/glpi-realtime/rt.sock
    proxy_http_version 1.1;
    proxy_set_header Upgrade    $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_set_header Host       $host;
    proxy_connect_timeout 5s;
    proxy_read_timeout 5m;                        # > ping_interval_secs, idle_timeout_secs
    proxy_send_timeout 5m;
    proxy_buffering off;
}
```

Apache httpd ≥ 2.4.47 (`proxy`, `proxy_http`), inside the GLPI `VirtualHost`:

```apache
ProxyPreserveHost On
<LocationMatch "^/ws$">
    <LimitExcept GET>
        Require all denied
    </LimitExcept>
    ProxyPassMatch "unix:/run/glpi-realtime/rt.sock|http://localhost" upgrade=websocket timeout=300 connectiontimeout=5
</LocationMatch>
```

Only `/ws` goes to the server: its `/health`, `/readyz` and `/metrics` (same socket) are
for local use (`curl --unix-socket /run/glpi-realtime/rt.sock http://localhost/metrics`).

If your web server sets a strict `Content-Security-Policy` header, include
`worker-src 'self'` so browsers can load `realtime-worker.js` and multiplex all open GLPI
tabs over a single upstream WebSocket (without it, the client transparently falls back to
one direct WebSocket per tab).

For 20 000 WebSockets, raise the web server's limits (nginx: `worker_rlimit_nofile`,
`worker_connections`; Apache event MPM: `MaxRequestWorkers` and related), as noted in the
examples.

## 6. Check

**Setup > Plugins > Realtime** (the plugin's configuration page, for users who may
change GLPI's configuration) checks everything the real-time layer needs and says how to
fix what is missing: PHP's redis extension, HTTPS, the plugin's tables and cron task, the
client bundle; Valkey (connection, ACL login, version, permissions); the server instances
(each publishes its status in Valkey: version, cookie name, allowed origins and item
types, keyspace notifications), compared with GLPI's settings; and, from the browser, the
web server's `/ws` location and a real WebSocket.

The same checks from the command line, for scripts and monitoring (run as the user
running GLPI; `deploy/install.sh` runs it at the end, `CHECK=0` to skip):

```bash
php bin/console plugins:realtime:check            # [--format=json] [--no-web]
```

The web server is checked through GLPI's URL (as browsers reach it): `/ws` must reach the
server, and a WebSocket upgrade must get through with GLPI's origin. Exit code, as
monitoring tools expect it: 0 everything works, 1 warnings, 2 errors.

Something wrong? [docs/troubleshooting.md](troubleshooting.md) explains the usual
causes.

## With containers

The server is also published as an image, `ghcr.io/0xnath/glpi-realtime:<version>` (amd64
and arm64, a static binary as an unprivileged user, configured with
`GLPI_RT_<SECTION>__<KEY>` variables, `--healthcheck` for the health check, signed with a
build provenance attestation). [`deploy/examples/compose.yaml`](../deploy/examples/compose.yaml)
runs GLPI's official image with it, Valkey, MariaDB and Caddy (HTTPS, `/ws` to the server,
[`Caddyfile.example`](../deploy/examples/Caddyfile.example)); its header lists the steps.
Caddy, the server and Valkey run there with a read-only root file system, no
capabilities (but Caddy's to bind 80 and 443) and `no-new-privileges`, with health checks.

## With packages (.deb, .rpm)

Each release also publishes the server as packages for Debian, Ubuntu, RHEL and their
derivatives (x86_64 and aarch64): `glpi-realtime_<version>_amd64.deb`,
`glpi-realtime-<version>-1.x86_64.rpm` and their `arm64` / `aarch64` versions, in
`SHA256SUMS` and with a provenance attestation like the archives. They replace step 3; the
plugin, Valkey and the web server (steps 2, 4 to 6) stay the same.

```bash
sudo apt install ./glpi-realtime_<version>_amd64.deb        # or: sudo dnf install ./glpi-realtime-<version>-1.x86_64.rpm
```

The package installs `/usr/bin/glpi-realtime`, its unit
(`/usr/lib/systemd/system/glpi-realtime.service`), its system user (`sysusers.d`), the
examples and docs under `/usr/share/doc/glpi-realtime/`, and creates
`/etc/glpi-realtime/config.toml` from the example **only when there is none**. It never
starts the server on installation (the configuration must be adapted first) and restarts
it on upgrade if it runs. Then:

1. Adapt `/etc/glpi-realtime/config.toml` (`allowed_origins`, `listen.group`, `[valkey]`)
   and check it: `sudo -u glpi-realtime glpi-realtime --config /etc/glpi-realtime/config.toml --check`.
2. Give the server its groups without editing the package's unit, with a drop-in
   (`sudo systemctl edit glpi-realtime`):

   ```ini
   [Service]
   SupplementaryGroups=www-data valkey
   ```

   The web server's group (`listen.group`) and Valkey's socket group, as in step 3.
3. `sudo systemctl enable --now glpi-realtime`.

The plugin: step 2 as usual. `deploy/install.sh` sees that a package provides the server
(`SERVER=auto`) and installs the plugin only.

Over a manual installation, the package changes nothing you set up: your configuration
stays, and so does a unit in `/etc/systemd/system/` (it overrides the package's, and may
still start `/usr/local/bin/glpi-realtime`); the installation says so. To switch to the
package's: remove `/etc/systemd/system/glpi-realtime.service` and
`/usr/local/bin/glpi-realtime`, then `systemctl daemon-reload` and restart the service.
Removing the package keeps `/etc/glpi-realtime` and the user.

## Upgrading

Download the new release (step 1) and run step 2 again (with packages: install the new
package too). Configuration is never changed
by an upgrade; [CHANGELOG.md](../CHANGELOG.md) says when you have to edit it (`install.sh`
prints those notes).

Upgrades start from 0.9.1: from an older version, install 0.9.1 first (its upgrade
brings the older ones up to date), then this one. `install.sh` refuses otherwise.
