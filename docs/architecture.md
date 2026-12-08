# Architecture & Functional Overview

This document explains how **glpi-realtime** works from both a **technical** (components,
trust boundaries, protocols, caching) and **functional** (collaboration, live updates,
notifications, modular features) perspective.

For wire-level frame specifications, see [protocol.md](protocol.md). For threat analysis
and ACL details, see [security.md](security.md). For the full list of user-facing
features, see [features.md](features.md).

---

## 1. Technical overview and trust boundaries

The architecture is built around a strict separation of responsibilities:

- **GLPI (PHP plugin)** is the sole authority for MySQL/MariaDB data and permissions
  (`can(READ)` / `can(UPDATE)`).
- **Valkey** acts as the shared memory bridge: hashed session tokens, per-item grants,
  shared drafts, short-lived notification bell cache, and real-time Pub/Sub channels.
- **The Rust WebSocket server (`glpi-realtime`)** never talks to GLPI's database. It reads
  session tokens and grants from Valkey, maintains in-memory room presence and locks, and
  fans out live events over WebSocket.
- **Fail-open design**: if Valkey or the Rust server is unreachable, GLPI continues to
  operate normally without errors.

```mermaid
flowchart LR
    subgraph Browser["Browser (one profile)"]
        T1["Leader Tab\nrealtime.js (Bell + Sound + Timeline)"]
        T2["Follower Tabs\nrealtime.js (UI sync)"]
        SW["SharedWorker\nrealtime-worker.js (1 WS/profile)"]
        T1 <-- "BroadcastChannel (user-scoped)\n+ localStorage" --> T2
        T1 <-- "MessagePort" --> SW
        T2 <-- "MessagePort" --> SW
    end

    RP["Reverse Proxy\nnginx or Apache (HTTPS + WSS)"]

    subgraph GLPI["GLPI (PHP plugin)"]
        Hooks["Hooks and API\nEvents, InboxRecorder, RightsWatch, ConcurrencyGuard"]
        Ajax["AJAX Endpoints\ninbox.php, grant(s).php, session.php"]
    end

    DB[("MySQL / MariaDB\nGLPI data and rights")]
    VK[("Valkey\nrt:s:* | rt:g:* | rt:d:* | rt:ic:*\nPub/Sub rt:ev, rt:pc, rt:lc, rt:dc")]
    RS["Rust server glpi-realtime\n/ws | /health | /readyz | /metrics"]

    T1 -- "HTTPS (pages and AJAX)" --> RP
    SW -- "WSS /ws (or direct WS fallback)" --> RP
    RP -- "PHP-FPM / mod_php" --> GLPI
    RP -- "WebSocket proxy (unix socket)" --> RS
    GLPI <--> DB
    Hooks -- "Writes tokens/grants, invalidates cache,\npublishes events" --> VK
    Ajax -- "Reads/writes bell cache (rt:ic:*)\nand batched grants" --> VK
    RS -- "Reads tokens/grants/drafts,\nsubscribes to Pub/Sub" --> VK
```

---

## 2. Authentication, grants, and live revocation

Browser JavaScript never reads its authentication token. The PHP plugin sets an
`HttpOnly`, `Secure`, `SameSite=Strict` cookie scoped to `Path=/ws` and stores only its
**SHA-256** digest in Valkey (`rt:s:{hash}`). Access requires both the active profile's
`plugin_realtime` right and, when configured, membership in `allowed_groups`.

When a user opens an item (or a search list via batched `ajax/grants.php`), GLPI checks
permissions and writes a grant (`rt:g:{hash}:{room}`) containing the exact visibility
flags (`read`, `update`, `solve`, `add_followup`, `see_public_followup`,
`see_private_followup`, `see_private_followup_groups`, `add_task`, `see_public_task`,
`see_private_task`, `see_private_task_groups`, `see_private_document`, `see_validation`). If an administrator
changes a profile, group, or entity—or deactivates the user—`RightsWatch` immediately
deletes the affected grants/sessions, invalidates `rt:ic:*`, and notifies the Rust server
(which also refreshes `rt:s:{hash}` on `sub` / resubscribe after `regrant`, `watch`, and
`resync` so group membership and helpdesk anonymization stay in sync).

```mermaid
sequenceDiagram
    participant B as Browser (realtime.js / SharedWorker)
    participant P as GLPI PHP Plugin
    participant V as Valkey
    participant R as Rust Server (/ws)

    B->>P: GET /front/ticket.form.php?id=42 (GLPI session cookie)
    P->>P: Check Access + can(42, READ / UPDATE / visibility flags)
    P->>V: HSET rt:s:{sha256(token)} (uid, name, avatar, groups, anon_view)
    P->>V: HSET rt:g:{sha256(token)}:Ticket:42 (read, update, solve, see_*)
    P-->>B: HTML (data-glpi-realtime-room="Ticket:42", meta glpi-realtime-user) + Cookie glpi_rt (HttpOnly)

    B->>R: WSS /ws handshake (Origin + Cookie glpi_rt)
    R->>V: HGETALL rt:s:{sha256(cookie)}
    R-->>B: hello (conn, user, ping_interval, lock_ttl)
    B->>R: sub ("Ticket:42")
    R->>V: HGETALL rt:g:{sha256(cookie)}:Ticket:42
    R-->>B: subscribed + presence + lock + draft_info

    Note over P,R: When rights change or a user is deactivated
    P->>V: RightsWatch deletes rt:g:* / rt:s:* and invalidates rt:ic:{uid}
    P->>V: PUBLISH rt:ev (regrant) / keyspace expiry
    R-->>B: regrant (or closes WebSocket on session revocation)
```

---

## 3. Functional flow: live collaboration on a ticket

Presence, exclusive field/solution locks, and shared drafts run **100% over WebSocket and
Valkey** (zero MySQL queries while typing):

- **Presence**: shows GLPI avatars, active/idle state, and live composing indicators.
- **Single editor**: exclusive locks prevent two technicians from editing fields or writing
  a solution at the same time; on save, `ConcurrencyGuard` verifies the item's canonical DB
  fingerprint server-side so stale forms cannot overwrite newer changes.
- **Shared drafts**: followup, task, and solution drafts (including pasted images validated
  by magic bytes and incremental UTF-8 `draft_patch` deltas) are auto-saved in Valkey and
  user-scoped `localStorage`, can be followed live in a sandboxed iframe, and support
  explicit handoff or takeover. Draft HTML is passed through a strict allowlist sanitizer
  before insertion into TinyMCE.

```mermaid
sequenceDiagram
    participant A as Technician A
    participant R as Rust Server + Valkey
    participant B as Technician B
    participant P as GLPI PHP (ConcurrencyGuard)

    A->>R: lock (Ticket:42, scope: fields)
    R-->>A: lock (holder: A)
    R-->>B: lock (holder: A) - fields disabled

    A->>R: draft (Ticket:42, followup, html, private)
    R-->>B: draft_info (A is writing a followup)
    B->>R: draft_watch (on: true)
    R-->>B: draft (live preview in sandboxed iframe)

    B->>R: draft_request (request hand)
    R-->>A: draft_request (from B)
    A->>R: draft_handoff (to: B)
    R-->>B: draft (B becomes active writer)

    A->>P: POST ticket form save (initial fingerprint)
    P->>P: ConcurrencyGuard compares canonical DB fingerprint
    P-->>A: Save accepted (or conflict error if modified meanwhile)
```

---

## 4. Functional flow: live timeline, notification bell, and cross-tab coordination

To minimize database load while preserving GLPI's per-item `READ` checks:

- **SharedWorker WebSocket multiplexing (`realtime-worker.js`)**: when supported by the
  browser, all tabs in the same profile share a single upstream WebSocket managed by a
  `SharedWorker` (with virtual per-tab connection IDs, sleep-safe port heartbeats, and
  `bfcache` reconnect handling), falling back transparently to direct per-tab WebSockets
  if `SharedWorker` is unavailable or blocked by CSP.
- **Push wake-up**: the WebSocket delivers lightweight `event` and `notification` signals
  without sensitive ticket content.
- **Cross-tab leader election (`TabCoordinator`) and timeline sharing**: across all open
  GLPI tabs of the same user (scoped by `<meta name="glpi-realtime-user">`),
  `BroadcastChannel` + `localStorage` elect a single **leader tab** (the most recently
  opened or focused tab, excluding `front/notifications.php`, with instant failover on
  close):
  - Only the leader calls `ajax/inbox.php` and broadcasts the JSON response to follower
    tabs (cutting PHP/SQL load by *N* when *N* tabs are open).
  - Tabs viewing the same ticket share freshly fetched timeline HTML over
    `BroadcastChannel`, avoiding duplicate ticket-tab AJAX reloads across open copies of the
    same item.
  - Only one tab plays the chime (with a cross-tab cooldown and audio-unlock fallback to a
    sibling tab) and triggers desktop notifications.
  - Only the leader displays the favicon unread dot, and the `(N) ` title prefix is added
    only while the leader tab is hidden (`document.visibilityState !== "visible"`) so
    copying the URL from the address bar never includes the counter.
- **Valkey bell cache (`InboxCache`) + SQL batching**: `InboxStore::list()` caches per-user
  responses in Valkey (`rt:ic:{uid}`, scoped by session context and stamped with both a
  global `rt:ic:gen` and per-user `_g` generation token, 60 s TTL, invalidated immediately
  on writes, read-state changes, shared-read propagation/mode changes, entity transfers,
  `ajax/assign.php`, preference updates, and `RightsWatch`, reported via the
  `X-GLPI-Realtime-Cache` response header) and batches existence, user-name, and cron
  `notifiedBatch()` SQL lookups on cache misses, while multi-recipient notification fan-out
  batches user preferences via `InboxPreferences::getMany()`.

```mermaid
sequenceDiagram
    participant P as GLPI PHP (Hooks + InboxRecorder)
    participant V as Valkey (Pub/Sub + InboxCache)
    participant R as Rust Server
    participant L as Leader Tab (Browser)
    participant F as Follower Tabs (x4)

    P->>P: Ticket updated / Followup added -> MySQL
    P->>V: Invalidate rt:ic:{uid} / rt:ic:gen + PUBLISH rt:ev
    V->>R: Real-time fanout (rt:ev)
    R-->>L: event (live timeline) + notification (wake-up signal)
    R-->>F: event (live timeline) + notification (wake-up signal)

    Note over L,F: Cross-tab coordination (SharedWorker + BroadcastChannel)
    L->>P: GET ajax/inbox.php (1 request instead of 5)
    P->>V: Read/fill InboxCache (rt:ic:{uid} + rt:ic:gen, TTL 60s)
    P-->>L: READ-checked inbox list (X-GLPI-Realtime-Cache: hit|miss)
    L-->>F: BroadcastChannel: share inbox JSON + timeline HTML
    L->>L: 1 chime + 1 desktop alert + (N) title when hidden
    F->>F: Update bell badge, timeline and list rows (silent, clean title)
```

---

## 5. Modular feature map

Each feature module can be enabled or disabled independently in plugin settings
(`glpi-realtime-features`) without affecting the others:

```mermaid
flowchart TD
    Core["Core Stack\nSHA-256 Cookie Auth + Valkey + WebSocket + Diagnostics"]

    Core --> M1["presence\nAvatars on forms and search lists\nActive/idle rings and live RTT"]
    Core --> M2["locks\nExclusive fields and solution lock\nServer-side ConcurrencyGuard"]
    Core --> M3["timeline\nLive followups, tasks, solutions\nUnread markers and jump pills"]
    Core --> M4["drafts\nAuto-saved drafts and pasted images\nLive viewer and handoff"]
    Core --> M5["bell\nNotification bell, queues, @mentions, SLA\nCross-tab leader and history page"]
    Core --> API["Public PHP API\nGlpiPlugin\\Realtime\\Api::notify()\nFor third-party GLPI plugins"]
```
