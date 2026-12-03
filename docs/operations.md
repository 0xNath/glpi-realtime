# Operations

## Health

```bash
glpi-realtime --healthcheck                                          # exit code 0: healthy
curl --unix-socket /run/glpi-realtime/rt.sock http://localhost/health
```

The checks of GLPI (**Setup > Plugins > Realtime**, or `php bin/console
plugins:realtime:check --format=json`) cover the whole chain, server included: exit code 0
everything works, 1 warnings, 2 errors.

When Valkey restarts, even without persistence, the server reconnects and subscribes
again; open tabs get a new session from GLPI and their grants again, without reloading.

## Metrics

Prometheus, at `/metrics` next to `/health`. When `[listen]` uses a unix socket, setting
`[metrics] listen` (for example `127.0.0.1:9090`) starts a secondary HTTP listener serving
only `/metrics` and `/health` (not `/ws`), so scrapers do not need unix-socket access.
`deploy/examples/` has a Grafana dashboard
([`grafana-dashboard.json`](../deploy/examples/grafana-dashboard.json)) and alerts
([`prometheus-rules.yml`](../deploy/examples/prometheus-rules.yml)).

| Metric | Labels | Counts |
|---|---|---|
| `rt_connections` | | open WebSocket connections (gauge) |
| `rt_handshakes_total` | `result`: `ok`, `unauthorized`, `origin`, `user_full`, `instance_full`, `unavailable` | connection attempts |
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
| `rt_drafts_total` | `op`: `write`, `take`, `locked` | shared draft writes and takeovers |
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

## Debugging in a browser

```js
localStorage.setItem('glpi-realtime-debug', '1')   // then reload
```

The console's debug level ("Verbose" in Chromium) then shows why the client could not
connect, reconnects, refused requests (`error` frames) and failed handlers.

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

It uses Valkey db 6 with the `rt:` prefix (sessions `rt:s:5eed…`) and removes its keys at
the end: point it to a test Valkey, not production's.

