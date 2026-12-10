# Features

Complete inventory of what **glpi-realtime** adds to GLPI 11 and 12. Each of the five
client/server modules (`presence`, `locks`, `timeline`, `drafts`, `bell`) can be enabled
or disabled independently in **Setup > Plugins > Realtime** (see
[docs/configuration.md](configuration.md#feature-matrix) for the breakdown by role and
item type).

## 1. Real-time presence

- **Item presence bar**: displays who is currently viewing an enabled item (tickets,
  changes, problems, projects, project tasks, and assets) using GLPI's avatars and user
  cards.
- **List row presence**: shows compact avatars directly on each row of GLPI search
  results.
- **Active vs. inactive indicator**: green ring when the colleague's tab is active
  (including focus inside TinyMCE iframes), grey ring when idle or in the background.
- **Activity mini-badges**: pencil badge when a colleague is composing an answer, lock
  badge when they are editing item fields (with hover tooltips and accessible labels).
- **Connection status & live RTT**: status dot in the presence bar showing live
  connection with rounded RTT (`ms`) in the tooltip, connecting state, or offline/retrying
  state with a 1-click *Refresh* button.
- **Agent anonymization**: respects GLPI's anonymization setting for self-service users.

## 2. Single editor & conflict prevention

- **Exclusive fields lock**: while one user edits an item's fields, other users see who
  holds the lock and their fields stay read-only until released (or taken over once the
  holder becomes inactive).
- **Lock owner bar**: shows a discreet bar with a *Release* button while no edits are
  unsaved, and a save/refresh reminder once fields are dirty.
- **Server-side save guard (`ConcurrencyGuard`)**: GLPI refuses to overwrite an item
  modified since the form was loaded, using a SHA-256 fingerprint of non-noise fields and
  ITIL actors so timeline-only actions (such as checking a task) never cause false
  conflicts. Stale notices name the specific changed fields.
- **Single-solution guard (`SolutionGuard`)**: prevents two technicians from writing or
  submitting competing solutions on the same item at the same time (enforced both live in
  the UI and server-side).

## 3. Shared & persisted answer drafts

- **Automatic draft persistence**: followup, task, and solution drafts — including HTML
  content, private flag, and form metadata (category, request type, action time, etc.) —
  are automatically saved both on the server (Valkey, configurable TTL with automatic
  purge) and locally in `localStorage` (24-hour offline fallback).
- **Resume after reload, crash, or tab switch**: unfinished own drafts show a *Resume
  your draft* card or local *Restore* banner with the relative age (e.g. *12 min ago*)
  and a safe 1-line plain-text preview snippet before restoring or discarding.
- **Unsynced-edit protection**: registers a `beforeunload` guard while edits are still
  waiting for the sync debounce to flush, paired with a live status pill (*Live shared
  draft*, *Syncing…*, or *Draft saved locally*).
- **Multi-draft live collaboration**: several technicians can write separate drafts on
  the same item at once; colleagues can *Join* any active draft to follow it live in a
  sandboxed read-only `iframe` (no script execution, no remote loads).
- **Safe image sharing**: pasted images (`png`, `jpeg`, `gif`, `webp`, bounded size and
  count) are uploaded once and re-injected safely for followers and takeovers; GLPI
  document images are inlined via the follower's own session.
- **Handoff & takeover**: followers can *Request hand* (writer sees inline request
  banners and a requester count badge); the active writer can *Accept* or voluntarily
  *Hand off*; *Take over* is offered when the writer is away or released the draft. Draft
  HTML is sanitized before insertion into TinyMCE (GLPI 13 CSP-safe).

## 4. Live timeline, unread markers & list updates

- **Live timeline updates**: new followups, tasks, solutions, documents, approvals, and
  edits are merged into the timeline without reloading the page (both oldest-first and
  newest-first orders).
- **Live composing placeholders**: shows in the timeline who is currently drafting a
  followup, task, or solution.
- **Unread markers**: items updated since your last visit appear in bold with an unread
  dot in search lists, and new entries are marked in the timeline with a left accent and
  a *New* separator line (entries seen arriving live are marked read automatically).
- **Floating jump pills**: *Jump to unread* pill when the unread separator is outside
  the viewport, and *Jump to live* pill accumulating newly arrived off-screen entries.
- **List change markers & scroll preservation**: rows modified by someone else are
  highlighted with a *Refresh* banner that restores vertical scroll position across the
  reload.

## 5. Notification bell & full history page

- **Docked bell**: sits next to GLPI's global search (or next to the user menu when
  search is disabled) in both vertical and horizontal layouts, with a floating minimizable
  fallback on headerless pages.
- **Filter tabs with counts & tooltips**: *All*, *New* (unassigned), *Mine*, *Team*,
  *Observed*, *Requested*, *Others* (`STEAL` right on tickets, `READALL` on changes and
  problems), and *Resolved* / *Closed* (or combined *Ended*).
- **Complete event coverage**: creation, assignment, followups, tasks, solutions and
  refusals, status and watched field changes, approvals and reminders, `@mentions`,
  time-to-resolve SLA alerts (`ttr_soon` / `ttr_late`), planning recalls, documents,
  pending reasons, actor additions, entity transfers, and followup/task edits or
  deletions.
- **Configurable grouping & unfolding**: choose between *most important event*,
  *combined*, or *simple count* with a live preview in preferences, plus an expandable
  count pill listing every folded sub-event.
- **Daily ergonomics**:
  - 1-click *Assume* button with pending disabled state and status feedback notice.
  - 1-click *Mute / Unmute* sound toggle in the bell header.
  - Live quick-search bar (`#id`, title, entity, requesters, event, authors; `Escape`
    clears then hides).
  - `Ctrl` / `Cmd` / `Shift` / middle-click opens notifications in a new tab while marking
    them read.
  - High-contrast priority border and badge on High, Very high, and Major items.
  - Keyboard shortcuts: global `Alt+N` toggles the bell; `↓`/`↑` (`j`/`k`) navigate,
    `Enter` opens, `m` toggles read/unread keeping focus, `Escape` closes.
- **Browser tab badge & favicon dot**: prefixes the hidden leader tab's title with `(N)`
  (up to `99+`) and draws an unread dot on the favicon (configurable per browser), while
  keeping the visible tab's title clean so copying the URL from the address bar never
  includes the notification counter.
- **Audio & desktop notifications**:
  - Synthesized Web Audio chimes with distinct tones for mentions (`@`) and urgent/SLA
    alerts, per-browser volume slider (10–100%), and *Test sound* button.
  - Opt-in browser desktop notifications when GLPI is in the background.
  - Smart foreground suppression: skips sound and desktop alerts for the ticket already
    open in the active foreground tab, coordinated across tabs via `localStorage`.
- **Large-team noise controls**:
  - Group noise reduction (`notify_group_assigned`, off by default): group members stop
    receiving ordinary activity once an individual technician takes the ticket, with an
    opt-in preference to keep everything.
  - Receive vs. alert threshold (`alert_level`): everything stays in the bell while sound
    and desktop alerts can be restricted to *Important* or *Urgent* only.
  - Entity-enforced or per-user *Shared reading* among technicians.
- **Full notifications page (`front/notifications.php`)**: searchable table with Status,
  Priority, Entity, and Period filters, expandable grouped sub-events, row/select-all
  checkboxes, and batch *Mark selected read (N)*.
- **Self-service fallback**: live toast notifications (or single-tab bell) in the
  simplified interface.

## 6. Administration, accessibility & operations

- **Built-in diagnostics**: **Setup > Plugins > Realtime**,
  `php bin/console plugins:realtime:check`, and browser
  `window.__glpiRealtimeDiagnostics.snapshot()` verify PHP redis, Valkey, server health,
  WebSocket reachability, transport mode, tables, cron tasks, and DOM anchors; includes
  1-click *Copy diagnostics* (zero-PII JSON), *Send test notification*, and live *Item
  types* and *Allowed groups* filters.
- **Access control & per-entity settings**: dedicated GLPI profile right, optional
  `allowed_groups` group filter for progressive rollouts, and per-entity shared-reading
  policy tab.
- **Multi-tab efficiency**: `SharedWorker` (`realtime-worker.js`) multiplexes one upstream
  WebSocket across all open tabs in a browser profile (with automatic direct fallback),
  while user-scoped `BroadcastChannel` shares bell responses and timeline HTML across tabs,
  backed by incremental `draft_patch` deltas and the Valkey `InboxCache`.
- **Accessibility, themes & i18n**: WCAG 2.1 A/AA checked in CI on both light and dark
  GLPI themes, `prefers-reduced-motion` support, and 6 languages (`en`, `fr`, `de_DE`,
  `es_ES`, `it_IT`, `pt_BR`).
- **Fail-open & production-ready**: GLPI works unchanged if Valkey or the server is down;
  strict CSP compatibility (including GLPI 13); Prometheus metrics, `/health` and
  `/readyz` probes with graceful shutdown draining, and multi-instance HA over Valkey.
- **Inter-plugin PHP API**: `GlpiPlugin\Realtime\Api` lets other GLPI plugins push
  notifications into the bell without touching Valkey (see
  [docs/integrations.md](integrations.md)).

## 7. Interactive 3D GLPI Tech Hub (Easter Egg)

- **Hidden technician-only discovery**: in the central interface, enter the Konami Code
  (`↑ ↑ ↓ ↓ ← → ← → B A`, ignored while typing in form fields) or click the presence
  status dot 7 times rapidly to open the lazy-loaded 3D hub (`front/world.php`) — zero
  3D code is loaded on regular GLPI pages.
- **Live GLPI wings**: walk through the **Central Helpdesk Hall** (real GLPI tickets
  color-coded by priority), **Datacenter Wing** (real computers, network switches,
  printers, and monitors as blinking 3D racks), **War Room** (holographic table with real
  changes and problems), **Project Lab** (Kanban boards with completion bars), and
  **Break Corner** — all filtered strictly through GLPI's own `READ` rights and entity
  scope.
- **First-person controls & direct opening**: supports AZERTY (`ZQSD`), QWERTY (`WASD`),
  arrow keys, pointer-lock or drag mouse look, wall/furniture collision detection, a live
  radar minimap, quick wing shortcuts (`F1`–`F5`), and pressing `E` to open any targeted
  ticket, asset, change, problem, or project directly in GLPI (with an automatic Canvas 2D
  fallback when WebGL2 is unavailable).
- **Real-time multiplayer (`World:0`)**: see colleagues walking through the hub live with
  their GLPI initials and emotes (`1`–`4`), failing open to solo mode if the WebSocket is
  unavailable.
- **SLA Tribunal**: a room south of the Break Corner (`F6`). Technicians who share a
  GLPI group step up to the lectern and consent ("I play, I accept the verdict"). Five
  seconds after the first pair consents, GLPI starts a match for them, up to 8 players.
  The game is drawn among four:
  - **hot potato**: the overdue ticket burns in someone's hands, and touching a colleague
    passes it on;
  - **musical chairs**: one chair fewer than players;
  - **the phone rings**: the slowest to answer with `E` loses;
  - **SLA roulette**: pure luck.

  The players are teleported to the game's arena. The loser is "sentenced" to the group's
  most overdue ticket with no technician assigned. The verdict comes with dimmed lights,
  a spotlight, a drum roll, a holographic scroll and confetti. If nothing is overdue,
  the Tribunal acquits everyone. The loser clicks **I accept my mission**, which opens
  the ticket. A loser who walks away without clicking wears a dunce cap in the hub until
  midnight.

  Real assignment is off by default. With `tribunal_assign` on
  ([configuration](configuration.md)), accepting assigns the ticket to the loser, in
  their own session and with GLPI's own "assign to me" rules. The group's members then
  get a bell notification, "Sentenced by the SLA Tribunal". Nothing is visible to
  requesters, and nobody can assign a ticket to someone else (see
  [security](security.md#sla-tribunal-3d-hub)). The Tribunal needs Valkey: without it,
  the room says it is closed. It also needs a WebSocket server of the same version as
  the plugin: with an older one, the hub works but the room says the Tribunal needs a
  newer server.
