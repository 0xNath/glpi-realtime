# Operations


- Health: `glpi-realtime --healthcheck` (exit code), or
  `curl --unix-socket /run/glpi-realtime/rt.sock http://localhost/health`
- Valkey restarted, even without persistence: the server reconnects and subscribes again;
  open tabs get a new session from GLPI and their grants again, without reloading.
- Metrics (Prometheus): `.../metrics`, next to `/health`. A dashboard
  ([`grafana-dashboard.json`](../deploy/examples/grafana-dashboard.json)) and alerts
  ([`prometheus-rules.yml`](../deploy/examples/prometheus-rules.yml)) are in
  `deploy/examples/`.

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
- Browser debug: `localStorage.setItem('glpi-realtime-debug', '1')`, then reload.

## Performance

Measured with the load test tool on one machine (16 threads, server as its own process,
Valkey on a unix socket, version 0.4.0):

| | 20 000 connections on 2 000 items |
|---|---|
| Connecting all of them | 1.6 s, no failure; handshake + subscription p99 122 ms |
| One event in every item, published at once | all delivered, p99 149 ms |
| One newcomer in every item | every member told, p99 389 ms |
| Server memory | 541 MiB (≈ 25 KiB per connection) |
| Server CPU for the whole run | 10 s |

```bash
cd server && cargo run --release --example loadtest -- --valkey unix:///path/to/valkey.sock \
    --connections 20000 --rooms 2000 [--addr 127.0.0.1:8090]   # without --addr: starts its own server
```

It uses Valkey db 6 with the `rt:` prefix (sessions `rt:s:5eed…`) and removes its keys at
the end: point it to a test Valkey, not production's.

