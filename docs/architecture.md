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
        T1["Leader Tab\nrealtime.js (WS + Bell + Sound)"]
        T2["Follower Tabs\nrealtime.js (WS + UI sync)"]
        T1 <-- "BroadcastChannel + localStorage" --> T2
    end

    RP["Reverse Proxy\nnginx or Apache (HTTPS + WSS)"]

    subgraph GLPI["GLPI (PHP plugin)"]
        Hooks["Hooks and API\nEvents, InboxRecorder, RightsWatch, ConcurrencyGuard"]
        Ajax["AJAX Endpoints\ninbox.php, grant(s).php, session.php"]
    end

    DB[("MySQL / MariaDB\nGLPI data and rights")]
    VK[("Valkey\nrt:s:* | rt:g:* | rt:d:* | rt:ic:*\nPub/Sub rt:events and rt:notify")]
    RS["Rust server glpi-realtime\n/ws | /readyz | /metrics"]

    T1 -- "HTTPS (pages and AJAX)" --> RP
    T1 -- "WSS /ws" --> RP
    T2 -- "WSS /ws" --> RP
    RP -- "PHP-FPM / mod_php" --> GLPI
    RP -- "WebSocket proxy (unix socket)" --> RS
    GLPI <--> DB
    Hooks -- "Writes tokens/grants, invalidates cache,\npublishes events" --> VK
    Ajax -- "Reads/writes bell cache (rt:ic:*)\nand grants" --> VK
    RS -- "Reads tokens/grants/drafts,\nsubscribes to Pub/Sub" --> VK
```

---

## 2. Authentication, grants, and live revocation

Browser JavaScript never reads its authentication token. The PHP plugin sets an
`HttpOnly`, `Secure`, `SameSite=Strict` cookie scoped to `Path=/ws` and stores only its
**SHA-256** digest in Valkey (`rt:s:{hash}`).

When a user opens an item, GLPI checks permissions and writes a grant (`rt:g:{hash}:{room}`)
containing the exact visibility flags (`read`, `update`, `private`, `see_validation`). If
an administrator changes a profile, group, or entity—or deactivates the user—`RightsWatch`
immediately deletes the affected grants/sessions and notifies the Rust server.

```mermaid
sequenceDiagram
    participant B as Browser (realtime.js)
    participant P as GLPI PHP Plugin
    participant V as Valkey
    participant R as Rust Server (/ws)

    B->>P: GET /front/ticket.form.php?id=42 (GLPI session cookie)
    P->>P: Check can(42, READ / UPDATE / private)
    P->>V: HSET rt:s:{sha256(token)} (uid, name, avatar, groups)
    P->>V: HSET rt:g:{sha256(token)}:Ticket:42 (read, update, private)
    P-->>B: HTML (data-glpi-realtime-room="Ticket:42") + Cookie glpi_rt (HttpOnly)

    B->>R: WSS /ws handshake (Origin + Cookie glpi_rt)
    R->>V: HGETALL rt:s:{sha256(cookie)}
    R-->>B: hello (conn, user, ping_interval, lock_ttl)
    B->>R: sub ("Ticket:42")
    R->>V: HGETALL rt:g:{sha256(cookie)}:Ticket:42
    R-->>B: subscribed + presence + lock + draft_info

    Note over P,R: When rights change or a user is deactivated
    P->>V: RightsWatch deletes rt:g:* / rt:s:* and invalidates rt:ic:{uid}
    P->>V: PUBLISH regrant / keyspace expiry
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
  by magic bytes) are auto-saved in Valkey and `localStorage`, can be followed live in a
  sandboxed iframe, and support explicit handoff or takeover.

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

- **Push wake-up**: the WebSocket delivers lightweight `event` and `notification` signals
  without sensitive ticket content.
- **Cross-tab leader election (`TabCoordinator`)**: across all open GLPI tabs in the same
  browser profile, `BroadcastChannel` + `localStorage` elect a single **leader tab** (the
  most recently opened or focused tab, with instant failover on close):
  - Only the leader calls `ajax/inbox.php` and broadcasts the JSON response to follower
    tabs (cutting PHP/SQL load by *N* when *N* tabs are open).
  - Only one tab plays the chime (with a cross-tab cooldown and audio-unlock fallback to a
    sibling tab) and triggers desktop notifications.
  - Only the leader displays the favicon unread dot, and the `(N) ` title prefix is added
    only while the leader tab is hidden (`document.visibilityState !== "visible"`) so
    copying the URL from the address bar never includes the counter.
- **Valkey bell cache (`InboxCache`) + SQL batching**: `InboxStore::list()` caches per-user
  responses in Valkey (scoped by session context, 60 s TTL, invalidated immediately on
  writes, read-state changes, preference updates, and `RightsWatch`) and batches existence
  and user-name SQL lookups on cache misses.

```mermaid
sequenceDiagram
    participant P as GLPI PHP (Hooks + InboxRecorder)
    participant V as Valkey (Pub/Sub + InboxCache)
    participant R as Rust Server
    participant L as Leader Tab (Browser)
    participant F as Follower Tabs (x4)

    P->>P: Ticket updated / Followup added -> MySQL
    P->>V: Invalidate rt:ic:{uid} + PUBLISH rt:events and rt:notify
    V->>R: Real-time fanout
    R-->>L: event (live timeline) + notification (wake-up signal)
    R-->>F: event (live timeline) + notification (wake-up signal)

    Note over L,F: Cross-tab coordination (BroadcastChannel)
    L->>P: GET ajax/inbox.php (1 request instead of 5)
    P->>V: Read/fill InboxCache (rt:ic:{uid}, TTL 60s)
    P-->>L: READ-checked inbox list
    L-->>F: BroadcastChannel: share inbox JSON
    L->>L: 1 chime + 1 desktop alert + (N) title when hidden
    F->>F: Update bell badge and list rows (silent, clean title)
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
