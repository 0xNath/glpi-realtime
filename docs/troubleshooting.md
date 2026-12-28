# Troubleshooting

Start with the checks: **Setup > Plugins > Realtime** in GLPI, or, as the user running
GLPI, in GLPI's directory:

```bash
php bin/console plugins:realtime:check
```

Each failing check says what is wrong and how to fix it; this page explains the usual
causes in more detail. The server's log: `journalctl -u glpi-realtime`. In a browser:
`localStorage.setItem('glpi-realtime-debug', '1')`, reload, and read the console.

GLPI keeps working whatever fails here: the real-time layer only adds to it.

## The checks, one by one

Each check of the configuration page and of `plugins:realtime:check`, by the name it
shows (French in parentheses), with what to do when it fails. The page says the same,
with the values of your installation.

| Check | When it fails | Fix |
|---|---|---|
| **PHP redis extension** (Extension PHP redis) | The PHP running GLPI has no phpredis | Install it for that PHP (Debian/Ubuntu `php-redis`, Arch `php-redis` or `php-legacy-redis`, RHEL `php-pecl-redis`), then restart PHP. |
| **HTTPS** (HTTPS) | GLPI is served over plain HTTP | Serve it over HTTPS: the session cookie is `Secure`. |
| **GLPI's URL** (URL de GLPI) | GLPI's URL setting differs from the address people use | Set the address shown in Setup > General > General setup, "URL of the application". |
| **Plugin tables** (Tables du plugin) | The plugin's tables are missing | Run the upgrade: `deploy/install.sh` (or `bin/console plugin:install --force realtime`, then `plugin:activate`). |
| **Notification purge task** (Tâche de purge des notifications) | Not registered, disabled, or not run for 3 days | Run the upgrade; enable `inboxpurge`; see [GLPI's automatic actions](#glpis-automatic-actions). |
| **Time-to-resolve alerts task** (Tâche des alertes d'échéance de résolution) | Not registered, or not run for 30 minutes (information: disabled, or in mode GLPI) | Run the upgrade; enable `slaalert`; see [GLPI's automatic actions](#glpis-automatic-actions). |
| **GLPI's pages** (Pages de GLPI) | Browsers did not find in GLPI's pages what a feature needs | See [GLPI's pages](#glpis-pages). |
| **Browser client** (Client navigateur) | `public/realtime.js`, `public/realtime-worker.js`, `public/realtime.css`, `public/realtime-world.js` or `public/realtime-world.css` is missing | Install a release archive, or build it (`cd client && npm ci && npm run build`) and run `deploy/install.sh`. |
| **PHP opcache and upgrades** (Opcache PHP et mises à jour) | opcache never revalidates files | Reload PHP after each upgrade: `deploy/install.sh` with `RELOAD_PHP`. |
| **Your WebSocket session** (Votre session WebSocket) | No token for your GLPI session, or Valkey lost it | No token: log out and in again once the Valkey checks pass. Lost: reload the page; if it recurs, check `valkey_db` and `key_prefix`. |
| **Valkey connection** (Connexion à Valkey) | No socket, refused, wrong password, or permission denied | See "Valkey" below: the socket path (`valkey_socket`), the socket's group, the ACL user and password. |
| **Valkey version** (Version de Valkey) | Older than Valkey 9.0 (or Redis 7.4) | Upgrade it: presence needs hash field expiry (`HEXPIRE`). |
| **Valkey permissions** (Droits sur Valkey) | The ACL refuses one of the plugin's commands | Allow the keys and channels of `key_prefix` (`deploy/examples/valkey.conf.example`). |
| **glpi-realtime server** (Serveur glpi-realtime) | No server reports to this Valkey database | Start it (`journalctl -u glpi-realtime` says why it stops); its `config.toml` must use GLPI's Valkey: same `url`, `db`, `key_prefix`. |
| **Server version** (Version du serveur) | Plugin and server versions differ | Install both from the same release (`deploy/install.sh`, or update the server package, container, or binary after a GLPI Marketplace plugin update). |
| **Session cookie name** (Nom du cookie de session) | The plugin and the server use different names | The same `cookie_name` in `config.toml` (`[security]`) and in the plugin's settings. |
| **Allowed origin** (Origine autorisée) | The server refuses the address people use | Add it to `[security] allowed_origins` in `config.toml`, restart the server. |
| **Item types** (Types d'éléments) | The server refuses item types enabled in GLPI | Remove `[security] allowed_itemtypes` (the server then follows GLPI), or add them. |
| **Instant logout** (Déconnexion immédiate) | Logouts close WebSockets only after up to 15 s | See [Instant logout](#instant-logout). |
| **Web server forwards /ws** (Le serveur web transmet /ws) | GLPI's URL is not set or not reachable from GLPI's machine, or `/ws` does not reach the server | Set GLPI's URL (Setup > General); see [HTTP errors on /ws](#http-errors-on-ws). |
| **WebSocket upgrade** (Upgrade WebSocket) | The proxy drops the upgrade headers, or refuses the origin | nginx `proxy_http_version 1.1` and the `Upgrade`/`Connection` headers; `allowed_origins`. |
| **WebSocket from this browser** (WebSocket depuis ce navigateur) | Configuration page only: the browser's WebSocket is refused or closed at once | If the checks above pass: [HTTP errors on /ws](#http-errors-on-ws); `journalctl -u glpi-realtime` says why. |

## Nothing real-time happens in the browser

| Symptom | Cause | Fix |
|---|---|---|
| No bell, no presence bar | The plugin is not active, or PHP serves an old copy of it | Setup > Plugins: activate it. After an upgrade: [below](#the-plugin-was-deactivated-after-an-upgrade). |
| The same, for some users only | Their active profile lacks the right to use the plugin, or they are not in `allowed_groups` | Administration > Profiles > their profile > Realtime: "Use", and check "Allowed groups" in Setup > Plugins > Realtime ([configuration](configuration.md#who-has-the-plugin)). |
| Works over HTTPS only | By design: the session cookie is `Secure` | Serve GLPI over HTTPS. |
| Every tab opens its own WebSocket (`transport: "direct"`) | `SharedWorker` (`realtime-worker.js`) is blocked by CSP or unsupported | Allow `worker-src 'self'` in your Content-Security-Policy ([install](install.md#5-web-server-once)); check `window.__glpiRealtimeDiagnostics.snapshot().transport`. |

### HTTP errors on /ws

The checks show them ("Web server forwards /ws", "WebSocket upgrade"), and so does the
browser's network tab on the `/ws` request.

| Status | Cause | Fix |
|---|---|---|
| 404 | The vhost has no `/ws` location: GLPI answers | Add it ([install](install.md#5-web-server-once)), reload the web server. |
| 400 | The proxy does not pass the upgrade | nginx: `proxy_http_version 1.1` and the `Upgrade`/`Connection` headers; Apache: `upgrade=websocket` on the `ProxyPassMatch` (or `ProxyPass`). |
| 401 | No session token for this GLPI session | See [HTTP 401](#http-401). |
| 403 | The browser's origin is not allowed | See [HTTP 403](#http-403). |
| 429 | The web server's rate limit (nginx `limit_req` on `/ws` or `login.php`) | Raise its `burst`: browsers normally share one WebSocket per profile via `SharedWorker` (or one per tab in direct fallback) and reconnect after a server restart. |
| 429, server log `user_full` | The user has `[limits] max_connections_per_user` tabs (10) | Close tabs, or raise the limit. |
| 502, 504 | The web server cannot reach the server's socket | See [HTTP 502](#http-502-504). |
| 503 | The web server cannot reach the socket, or the server refuses (log: `unavailable`, `instance_full`, `draining`) | No Valkey: see [Valkey](#valkey); full: raise `[limits] max_connections` (25 000) or add an instance; `draining`: server shutting down (clients reconnect automatically). |

#### HTTP 401

The WebSocket's cookie holds no live session token. Log out and in again: the token is
issued at login. If it keeps happening, GLPI and the server do not look at the same place:

- the plugin's `cookie_name` and the server's `[security] cookie_name` differ;
- or they use different Valkey databases or prefixes (`valkey_db`, `key_prefix`).

#### HTTP 403

`[security] allowed_origins` in `config.toml` must hold GLPI's address exactly as browsers
use it (`https://glpi.example.org`, with the port if not 443); restart the server after a
change. Behind another proxy, that proxy must pass `Host` (and `X-Forwarded-Proto`).

#### HTTP 502, 504

`systemctl status glpi-realtime`: is it running? The socket is `0660`: the web server's
user must be in `[listen] group` (Debian: `www-data`, RHEL: `nginx` or `apache`).

## Valkey

| Symptom | Cause | Fix |
|---|---|---|
| "Permission denied" on the socket | The user running PHP, or `glpi-realtime`, is not in the socket's group | Add both users to Valkey's socket group (`unixsocketperm 660`), restart PHP and the server. |
| `NOAUTH` or `WRONGPASS` | ACL user or password differs between Valkey, `config.toml` and GLPI | Same user and password in the three places ([install](install.md#4-valkey-once)). |
| "does not expire hash fields" | Valkey < 9.0 or Redis < 7.4 (no `HEXPIRE`) | Upgrade Valkey (or Redis). |
| Logouts take up to 15 s to close WebSockets | Keyspace notifications are off | See [Instant logout](#instant-logout). |

### Instant logout

A logout closes the user's WebSockets at once when the server hears of it from Valkey's
keyspace notifications. Otherwise the server finds out within
`[revocation] sweep_interval_secs` (15 s). For instant logout:

- `notify-keyspace-events Kgx` in `valkey.conf` (`K`, `g` and `x` all needed);
- `[revocation] keyspace_events = true` in `config.toml` (the example sets it; the
  server's default is off);
- the server's ACL user, if it is limited to some channels, allows the exact pattern the
  server subscribes to: `&__keyspace@6__:rt:s:*` (with your `db` and `key_prefix`). Valkey
  compares subscribed patterns literally: a wider rule such as `&__keyspace@*__:rt:*`
  does not allow it.

The check cannot verify Valkey's setting when Valkey refuses `CONFIG GET` to the server.

## The plugin was deactivated after an upgrade

GLPI deactivates a plugin whose version changed until it is upgraded, and PHP's opcache
may serve old plugin files next to new ones for `opcache.revalidate_freq` seconds.
`deploy/install.sh` handles both: run it with `RELOAD_PHP` (e.g. `systemctl reload
php8.4-fpm`), or let it wait for opcache. If you copied the files yourself:

```bash
php bin/console plugin:install --force --username=<admin> realtime
php bin/console plugin:activate realtime
```

## Notifications

| Symptom | Cause | Fix |
|---|---|---|
| "Notification purge task" or "Time-to-resolve alerts task": never run, or late | GLPI's automatic actions do not run, or not often enough | See [GLPI's automatic actions](#glpis-automatic-actions). |
| A technician gets nothing | Their preferences (bell > settings) or GLPI rights: notifications follow what the user may see | Check the bell's preferences and the user's profile. |

### GLPI's automatic actions

The plugin's tasks (`inboxpurge`, `slaalert`, `draftpurge`) are GLPI automatic actions.
Without a system cron job, GLPI runs them only when someone loads a page: time-to-resolve
alerts come late or never, changes made by the mail collector are notified late, and
expired shared drafts rely solely on Valkey TTL. Run GLPI's cron every minute, as the user
running GLPI:

```
* * * * * php /var/www/glpi/front/cron.php
```

and set the tasks to mode CLI (Setup > Automatic actions).

## Presence

| Symptom | Cause | Fix |
|---|---|---|
| Nobody shown on a computer, project or other item (tickets work) | Its type is not enabled | Enable it in the plugin's settings; if the "Item types" check warns, remove `[security] allowed_itemtypes` from `config.toml`. |
| "Live updates were interrupted" on an item or a list | Changes may have been lost | See [below](#live-updates-were-interrupted). |
| Someone stays shown after closing their tab | The browser did not close the connection (sleep, network loss) | They disappear after `limits.idle_timeout_secs` (90 s by default). |
| A self-service user sees support agents' names | The entity does not anonymize them | GLPI's entity setting "Anonymize support agents": the real-time layer applies it too. |

### Live updates were interrupted

"Live updates were interrupted: this ticket may have changed" (or the same on a list): the
server's link to Valkey was cut (Valkey restarted, network), or the server fell behind a
burst of changes. What was published meanwhile is lost, so the page says it may be out of
date and offers to refresh. Nothing to do if it is rare. If it recurs, the server's log
says which:

- "pub/sub listener lagged behind" (metric `rt_pubsub_lagged_total`): raise
  `[valkey] pubsub_buffer` in `config.toml`;
- "subscriber reconnected" (`rt_pubsub_reconnects_total`): check Valkey's stability, its
  `timeout` and `client-output-buffer-limit pubsub`.

## GLPI's pages

The client decorates GLPI's pages: the timeline, the header, the title bar, the search
results. When browsers do not find what a feature needs (GLPI changed its pages, usually
in a version newer than the plugin supports), that feature stays off on those pages (an
item shows a "Refresh" banner instead of the live timeline) and the rest works. The check
lists what is missing, on which page and GLPI version.

Install a plugin version that supports this GLPI version; if there is none, report it on
the issue tracker with what the check says. Reports are forgotten a week after the last
one, and on upgrade.

## Still stuck

Open an issue with the output of `plugins:realtime:check --format=json` (it holds no
password) and the server's log around the problem.
