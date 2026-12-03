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

Prometheus, at `/metrics` next to `/health`. `deploy/examples/` has a Grafana dashboard
([`grafana-dashboard.json`](../deploy/examples/grafana-dashboard.json)) and alerts
([`prometheus-rules.yml`](../deploy/examples/prometheus-rules.yml)).

| Metric | Labels | Counts |
|---|---|---|
| `rt_connections` | | open WebSocket connections (gauge) |
| `rt_handshakes_total` | `result`: `ok`, `unauthorized`, `origin`, `user_full`, `instance_full`, `unavailable` | connection attempts |
| `rt_disconnects_total` | `reason` | connections closed |
| `rt_revocations_total` | | connections closed because GLPI revoked their session (logout, rights) |
| `rt_messages_in_total`, `rt_messages_out_total` | | frames from and to browsers |
| `rt_errors_total` | `code` | errors sent to browsers (protocol `error` frames) |
| `rt_events_total` | | item events received from GLPI |
| `rt_events_rejected_total` | | event batches from Valkey refused as malformed |
| `rt_notifications_total` | `alert`: `yes`, `no` | notifications pushed to tabs |
| `rt_locks_total` | `scope`: `fields`, `solution`; `result` | single-editor requests (`taken`, `renewed`, `busy`) |
| `rt_drafts_total` | `op`: `write`, `take`, `locked` | shared draft writes and takeovers |
| `rt_watch_total` | | list pages watched (presence on the lists) |
| `rt_pubsub_lagged_total` | `listener`: `events`, `presence`, `locks`, `drafts`, `keyspace` | pub/sub messages lost because the server fell behind (clients resync; raise `valkey.pubsub_buffer` if it recurs) |
| `rt_pubsub_reconnects_total` | `listener` | pub/sub subscribers reconnected to Valkey (what was published meanwhile is lost: clients resync) |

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

