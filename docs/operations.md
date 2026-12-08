# Operations

## Health

```bash
sudo -u glpi-realtime glpi-realtime --healthcheck                    # exit code 0: healthy
sudo curl --unix-socket /run/glpi-realtime/rt.sock http://localhost/health
sudo curl --unix-socket /run/glpi-realtime/rt.sock http://localhost/readyz
```

- `/health` checks that the process is up and can reach Valkey (`200` when healthy, `503`
  when Valkey is unreachable).
- `/readyz` is the readiness probe for reverse proxies, load balancers and Kubernetes: it
  returns `200` (`{"ready":true,...}`) when Valkey is reachable and the server is accepting
  traffic, and `503 Service Unavailable` (`{"ready":false,"status":"draining",...}`) as
  soon as shutdown begins (or when Valkey is unreachable). During the `shutdown.grace_secs`
  drain window, new `/ws` upgrades are also rejected with `503` while active connections
  receive `bye{shutdown}` and a WebSocket close frame (`1012`) before the listeners stop.

The checks of GLPI (**Setup > Plugins > Realtime**, or `php bin/console
plugins:realtime:check --format=json`) cover the whole chain, server included: exit code 0
everything works, 1 warnings, 2 errors.

When Valkey restarts, even without persistence, the server reconnects and subscribes
again; open tabs get a new session from GLPI and their grants again, without reloading.

## Metrics

Prometheus, at `/metrics` next to `/health` and `/readyz`. When `[listen]` uses a unix
socket, setting `[metrics] listen` (for example `127.0.0.1:9090`) starts a secondary HTTP
listener serving only `/metrics`, `/health` and `/readyz` (not `/ws`), so scrapers and
readiness probes do not need unix-socket access.
`deploy/examples/` has a Grafana dashboard
([`grafana-dashboard.json`](../deploy/examples/grafana-dashboard.json)) and alerts
([`prometheus-rules.yml`](../deploy/examples/prometheus-rules.yml)).

| Metric | Labels | Counts |
|---|---|---|
| `rt_connections` | | open WebSocket connections (gauge) |
| `rt_draining` | | `1` while the instance is draining for shutdown, `0` otherwise (gauge) |
| `rt_handshakes_total` | `result`: `ok`, `unauthorized`, `origin`, `user_full`, `instance_full`, `draining`, `unavailable` | connection attempts |
| `rt_handshake_duration_seconds` | | WebSocket handshake and authentication duration, in seconds (histogram) |
| `rt_disconnects_total` | `reason` | connections closed |
| `rt_revocations_total` | | connections closed because GLPI revoked their session (logout, rights) |
| `rt_messages_in_total`, `rt_messages_out_total` | | frames from and to browsers |
| `rt_errors_total` | `code` | errors sent to browsers (protocol `error` frames) |
| `rt_events_total` | | item events received from GLPI |
| `rt_events_rejected_total` | | event batches from Valkey refused as malformed |
| `rt_event_fanout_duration_seconds` | | event batch fan-out duration, in seconds (histogram) |
| `rt_notifications_total` | `alert`: `yes`, `no` | notifications pushed to tabs |
| `rt_locks_total` | `scope`: `fields`, `solution`; `result` | single-editor requests (`taken`, `renewed`, `busy`) |
| `rt_drafts_total` | `op`: `write`, `patch`, `take`, `handoff`, `locked` | shared draft writes, patches, handoffs and takeovers |
| `rt_watch_total` | | list pages watched (presence on the lists) |
| `rt_pubsub_lagged_total` | `listener`: `events`, `presence`, `locks`, `drafts`, `keyspace` | pub/sub messages lost because the server fell behind (clients resync; raise `valkey.pubsub_buffer` if it recurs) |
| `rt_pubsub_reconnects_total` | `listener` | pub/sub subscribers reconnected to Valkey (what was published meanwhile is lost: clients resync) |
| `rt_valkey_duration_seconds` | `op`: `session`, `grant`, `presence`, `lock`, `draft`, `status`, `publish`, `ping` | Valkey command duration, in seconds (histogram) |

### Dynatrace

Dynatrace ingests `/metrics` natively through its Prometheus scraper (OneAgent or
ActiveGate) — no exporter or code change is needed:

- **Host / systemd** (when `[listen]` is a unix socket): set `[metrics] listen = "127.0.0.1:9090"`
  in `/etc/glpi-realtime/config.toml` and point the local OneAgent Prometheus extension or
  ActiveGate scrape job at `http://127.0.0.1:9090/metrics`. `/ws` is not exposed on that
  listener.
- **Containers / Kubernetes**: enable `[metrics] listen = "0.0.0.0:9090"` (or scrape the
  main TCP port) and add pod annotations so Dynatrace discovers the endpoint automatically:
  `metrics.dynatrace.com/scrape: "true"`, `metrics.dynatrace.com/port: "9090"`, and
  `metrics.dynatrace.com/path: "/metrics"`.

## Multi-instance and high availability

### Multiple server instances

You can run several `glpi-realtime` instances behind a load balancer (for example an nginx
`upstream` with multiple `server` entries, or a TCP load balancer with
`[listen] type = "tcp"` on each instance) sharing one Valkey (`[valkey] url`, `db`,
`key_prefix`, and matching `[security] cookie_name` and `allowed_origins`).

- **No sticky sessions are required.** Each browser profile keeps one upstream WebSocket
  shared across its tabs via `SharedWorker` (`realtime-worker.js`, falling back to one
  WebSocket per tab if `SharedWorker` is unavailable) on whichever instance handled the
  upgrade; sessions, grants, presence, single-editor locks, shared drafts, item events,
  notifications and logout revocations synchronize through Valkey.
- **Health checks see every instance.** Each server publishes its status under
  `rt:srv:<id>` in Valkey, so **Setup > Plugins > Realtime** and
  `plugins:realtime:check` report all running instances and verify their settings agree.
- **Restarts and crashes.** Point load-balancer readiness checks at `/readyz`: when an
  instance receives `SIGTERM`/`SIGINT`, it flips to draining immediately (`/readyz` and new
  `/ws` upgrades return `503`, `rt_draining` becomes `1`), notifies active clients with
  `bye{shutdown}` and close code `1012`, and waits up to `shutdown.grace_secs` (5 s) for
  connections to close before exiting. Browsers reconnect through the load balancer to a
  remaining instance and show "Live updates were interrupted" so changes missed while
  disconnected are not lost silently. Presence entries from a crashed instance expire after
  `presence.ttl_secs` (45 s by default).

The following stay **per-instance**:

- **Connection limits:** `[limits] max_connections` and `max_connections_per_user` are
  enforced in memory on each instance (total capacity scales with the instance count, and
  a user may hold up to `max_connections_per_user` tabs per instance).
- **Rate limits:** `messages_per_second`, `burst`, `user_messages_per_second`,
  `user_burst` and `max_violations` are tracked per instance.
- **Metrics and health:** `/metrics` and `/health` reflect that instance only; scrape each
  instance separately in Prometheus and aggregate across them (e.g. `sum(rt_connections)`).

### Valkey topologies

- **Single Valkey:** the default setup. Valkey holds only ephemeral real-time state, never
  GLPI's database. If Valkey restarts (even without persistence), GLPI keeps working
  (fail-open, 50 ms timeout), every server instance reconnects automatically (exponential
  backoff up to 5 s) and re-subscribes, and open tabs obtain a new session token and
  grants from GLPI without reloading.
- **Primary / replica with Sentinel failover:** neither the server (`[valkey] url` takes a
  single `unix://` or `redis://` endpoint) nor the PHP plugin (`valkey_socket`) speaks the
  Sentinel protocol directly. Put a proxy or virtual IP in front of the current primary
  (for example HAProxy checking `ROLE`, or a VIP moved by Sentinel's
  `client-reconfig-script`) and point both `[valkey] url` and `valkey_socket` to it.
  Configure `notify-keyspace-events Kgx` on replicas too so instant logout keeps working
  after promotion. On failover, the server reconnects to `[valkey] url`, re-subscribes
  (`rt_pubsub_reconnects_total`), and tells browsers to resync so missed pub/sub messages
  are flagged; the plugin reconnects on the next GLPI request.
- **Valkey / Redis Cluster is not supported:** both sides select a numbered database
  (`valkey.db`, default `6`; Cluster allows only database `0`), keys carry no hash tags
  (`rt:s:*`, `rt:g:*`, `rt:p:*`, `rt:l:*`, `rt:d:*`) while the plugin issues multi-key
  `DEL`, `MULTI`/`EXEC` pipelines and `SCAN` across `rt:srv:*` (and the server uses Lua
  scripts and keyspace subscriptions without hash-tagged slots), and keyspace
  notifications (`__keyspace@<db>__:rt:s:*`) are local to each shard.

## Debugging in a browser

```js
localStorage.setItem('glpi-realtime-debug', '1')   // then reload
window.__glpiRealtimeDiagnostics?.snapshot()       // live read-only status (zero secrets)
```

- Setting `glpi-realtime-debug` enables verbose console logs explaining why the client
  could not connect, reconnects, refused requests (`error` frames) and failed handlers.
- `window.__glpiRealtimeDiagnostics.snapshot()` returns a frozen, zero-secret snapshot of
  the tab's live state: `state`, `transport` (`"shared-worker"` or `"direct"`), `tabRole`
  (`"leader"`, `"follower"`, or `"single"`), `connectAttempts`, `reconnectCount`,
  `messagesIn`, `messagesOut`, `inboxBroadcasts`, `timelineBroadcasts`, `inboxCacheHits`,
  `inboxCacheMisses`, `lastErrorCode`, `activeRooms`, `lastPingRttMs`, `avgRttMs`, and
  `features`.
- On `ajax/inbox.php`, the `X-GLPI-Realtime-Cache` response header reports whether the
  Valkey bell cache served the request (`hit`, `miss` on cache miss including post-mutation
  reads, or `bypass` when Valkey is unavailable or skipped).

## Performance

Measured with the load test tool on one machine (16 threads, server as its own process,
Valkey 9.0 on a unix socket, version 0.9.1, 2026-12-03):

| | 20 000 connections on 2 000 items |
|---|---|
| Connecting all of them | 1.3 s, no failure; handshake + subscription p99 88 ms |
| One event in every item, published at once | all delivered, p99 153 ms |
| One newcomer in every item (22 000 connections) | every member told, p99 339 ms |
| Server memory, peak | 559 MiB (≈ 26 KiB per connection) |
| Server CPU for the whole run | 9.9 s |

```bash
cd server && cargo run --release --example loadtest -- --valkey unix:///path/to/valkey.sock \
    --connections 20000 --rooms 2000 [--addr 127.0.0.1:8090 --server-pid PID]   # without --addr: starts its own server
```

Chaos / restart resilience options (combinable with `--check --max-p99-ms N` to gate 100%
recovery and post-recovery p99 latency):

- `--restart-server`: stops and restarts the embedded server on the same address while all
  clients are connected, then reconnects, re-subscribes and verifies every client receives
  a post-restart event (cannot be used with `--addr`).
- `--flush-valkey`: runs `FLUSHDB` on db 6 to simulate a Valkey restart without
  persistence, verifies every client is revoked (`bye`/`4001`), re-seeds sessions and
  grants with bounded per-client jitter (`--recovery-jitter-ms`, default `200`),
  reconnects, re-subscribes and verifies every client receives a post-recovery event.

It uses Valkey db 6 with the `rt:` prefix (sessions `rt:s:5eed…`) and removes its keys at
the end (`--flush-valkey` clears all of db 6): point it to a test Valkey, not
production's.

