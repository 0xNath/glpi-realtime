# Changelog

Server and plugin share one version number, with the date of its release. Upgrades never
change your configuration: "Configuration" lists what to edit yourself. Entries marked
**Security** fix what someone could see or do beyond their rights in GLPI.

## Unreleased

- **SHA-384 hashing across sessions, fingerprints, cache keys, and draft images** (CNSA 2.0
  alignment): switched Valkey session keys (`rt:s:{sha384(token)}`, 96 hex chars),
  `ConcurrencyGuard` state fingerprints, `InboxCache` context hashes, and pasted draft
  image identifiers (`16–96` lowercase hex chars) from SHA-256 to SHA-384. No manual
  configuration changes are required; upgrade the server and plugin together (as usual via
  `deploy/install.sh`) — already-open browser tabs automatically obtain a fresh SHA-384
  session token via `ajax/session.php` and reconnect without logging users out of GLPI.
- **Removed the 3D Tech Hub easter egg and SLA Tribunal mini-game**: removed the hidden
  3D hub (`front/world.php`, `ajax/world.php`, `realtime-world.js`, `realtime-world.css`),
  the SLA Tribunal (`ajax/tribunal.php`, `tribunal_assign` setting, `sla_tribunal` bell
  event), and the virtual `"World:0"` WebSocket room and ephemeral frames (`world_move`,
  `world_peer`, `world_game`, `world_game_peer`) to keep the codebase, attack surface,
  and browser bundles focused strictly on core real-time ITSM collaboration. No manual
  configuration changes are required on upgrade: installing the update deletes any legacy
  `tribunal_assign` plugin setting automatically, and any existing `rt:trib:*` or
  `rt:g:*:World:0` Valkey keys expire on their own TTLs.
- **Presence user cards on GLPI 12.0.4+ and GLPI 13**: load hovered colleague info cards
  from GLPI's `/User/InfoCard/{id}` endpoint (which does not require reauthentication) and
  fall back to `ajax/comments.php` on GLPI 11 and GLPI 12.0.0–12.0.3, restoring hover user
  cards after GLPI's user infocard rights/reauthentication hardening.

## 1.3.1 (2026-12-21)

- **No floating notification bell in GLPI modals**: modal windows opened inside GLPI
  (such as adding an ITIL category on the fly from a ticket, display preferences, or
  Infocom modals) no longer load the browser client when `_in_modal=1` is set and skip
  booting inside modal / `Html::popHeader()` / nested GLPI iframes, preventing the
  floating bell from appearing in the modal corner while leaving full GLPI pages
  (including those embedded in external portals) unchanged.

## 1.3.0 (2026-12-10)

Configuration: no changes required. The new setting `tribunal_assign` stays off; turn it
on only if you want the Tribunal's verdict to assign the ticket. Upgrade the server
together with the plugin: the Tribunal needs a server of the same version.

- **SLA Tribunal**, a mini-game room in the 3D Tech Hub (`F6`, south of the Break
  Corner). Technicians who share an assignable GLPI group consent at the lectern; GLPI
  then starts a match among them (up to 8). The game is drawn among four: hot potato,
  musical chairs, the phone rings, SLA roulette. The loser is "sentenced" to the group's
  most overdue ticket with no technician assigned, in a verdict scene, and clicks "I
  accept my mission". If nothing is overdue, the Tribunal acquits everyone. A loser who
  walks away wears a dunce cap until midnight. See docs/features.md §7 and
  docs/security.md.
- **New setting `tribunal_assign`, off by default.** Off, accepting the verdict only
  opens the ticket. On, it assigns the ticket to the loser, in their own session and
  with GLPI's own "assign to me" rules, and the group's members get a bell notification
  (`sla_tribunal`). No GLPI followup is added, so requesters never see it. Upgrades
  leave the setting off: nothing is assigned unless an administrator turns it on
  (`bin/console config:set --context=plugin:realtime tribunal_assign 1`).
- **Protocol**: new client message `world_game` (match id, an event kind from a closed
  list, at most 4 bounded integers), relayed to the other `"World:0"` subscribers as
  `world_game_peer`. Like `world_move`, it is ephemeral, rate-limited and carries the
  anonymised identity (a token bucket per connection: a burst of 3, then 10 Hz). Older
  clients ignore it. **The Tribunal needs a server of the same version**: with an
  older server the hub still works (moves, presence) and the Tribunal says it needs a
  newer server. See docs/protocol.md.
- New endpoint `ajax/tribunal.php` (lobby, match, verdict, accept). Its state lives in
  Valkey under `trib:*` keys with short TTLs, using only the commands the `rt-glpi`
  ACL already allows. Without Valkey, the Tribunal is closed.
- Alternatives considered: a referee in the Rust server was rejected. It would mean
  four game engines and many protocol messages in the most sensitive, fuzzed component,
  at a cost to credibility for an easter egg. Browsers alone were also rejected: the
  client would be trusted for the group and the ticket, while GLPI is the only
  authority. Chosen: GLPI sets the table (group, ticket, game, seed), the browsers play
  from the same seed, and the server only relays.

## 1.2.0 (2026-12-09)

Configuration: only if you explicitly set `limits.max_message_bytes`,
`limits.max_rooms_per_connection`, or `valkey.pool_size` to `0` in `config.toml` — the
server now rejects `0` at startup (`Config::validate()`), so raise them above `0` before
restarting. No changes are required for valid deployments (`World:0` reuses existing
session, grant, and presence Valkey key prefixes).

- **3D GLPI Tech Hub / Datacenter Easter Egg**: hidden central-interface trigger (Konami
  Code `↑ ↑ ↓ ↓ ← → ← → B A` or 7 rapid clicks on the presence status dot) opens a
  lazy-loaded WebGL2 3D Tech Hub (`plugin/front/world.php`, separate `realtime-world.js`
  and `realtime-world.css` bundle with Canvas 2D fallback) populated from the technician's
  own GLPI tickets, assets, changes, problems, and projects (strictly filtered by GLPI
  `READ` rights and entity scope), with live multiplayer avatars and emotes over the
  ephemeral `"World:0"` WebSocket room (`world_move` / `world_peer`, fail-open solo mode).
- **Security** — Server authorization & startup validation:
  - Immediately released unauthorized locks (including `fields` locks held with
    `reason: "solution"` or `"pending"`) and opened unauthorized active shared drafts for
    handoff (`away: true`) on partial right downgrades during `resync` or `sub`
    resubscription, retrying cleanup automatically in the background across transient
    Valkey errors so revoked editing or draft rights cannot linger after a Valkey blip.
  - Rejected `0` for `limits.max_message_bytes`, `limits.max_rooms_per_connection`, and
    `valkey.pool_size` during server startup validation.
- **Performance & scalability**:
  - Skipped `ConcurrencyGuard` baseline SQL capture on CLI/cron runs, unauthenticated or
    denied users, non-POST HTTP methods, and form POSTs without `_glpi_rt_date_mod`,
    eliminating redundant MariaDB reads on page views and non-form writes.
  - Switched Rust WebSocket event fan-out (`events.rs`, `ws/outbox.rs`) to zero-copy
    `Utf8Bytes` payloads.
  - Automatically unwatched the new writer on `draft_take` (matching targeted
    `draft_handoff`) to avoid echoing their own subsequent draft frames back as watcher
    deliveries.
  - Unified and chunked batch item-existence SQL lookups in `Grants::existingIds()`
    (500 IDs per chunk).
- **Reliability & browser client**:
  - Fixed `SharedHub` lock, watch, and draft state races: separated confirmed lock
    ownership (`confirmedLockOwner`) from in-flight optimistic claims and reconciled lock
    ownership across racing non-force sibling locks, cancelled/departing force claimants,
    room exits, and failed `lock(force: true)` takeovers so confirmed ownership is never
    corrupted, sibling tabs or late joiners are never misled, and `EditorState.lost` never
    permanently latches; fixed the remote-unlock `srv:other` race, orphaned upstream lock
    release when a departing owner disconnects during an in-flight `force: true`, sibling
    draft watcher preservation on `draft_take` and remote handoff, and synthetic lock
    rollback.
  - Preserved GLPI `@mention` attributes (`data-user-mention="true"`, numeric
    `data-user-id`) in `sanitizeDraftHtml()`, prevented duplicate own drafts from opening,
    seeded late-mounted `LiveTimeline` caches, unified `RealtimeClient` connection resets
    so `stop()` clears `joined` room state, and retried `ajax/session.php` with backoff on
    transient network/`5xx`/`429` errors after `CLOSE_REVOKED` instead of permanently
    revoking the tab.
  - Hardened `HealthValkey` HA checks and `Events`/`Reads` fail-open paths in the PHP
    plugin.
- **Code quality & maintainability**:
  - Unified the Rust Valkey pub/sub reconnect and backoff loop across `events`, `presence`,
    `locks`, and `drafts` into `store::Listener::run`, and deduplicated `ws::rooms` grant
    refresh and snapshot replay.
  - Deduplicated PHP batch existence, `InboxStore` candidate collection, and
    `GlpiDirectory` active group-member SQL helpers.
  - Isolated the browser draft HTML sanitizer, CSS filter, pasted-image placeholder
    helpers, and sandboxed preview renderer into `client/src/draft-sanitizer.ts`.
  - Pinned `serde` to unyanked `1.0.228` after crates.io yanked `1.0.229`.
- **Documentation & Marketplace**:
  - Expanded `README.md` with an architecture overview, documentation index, refreshed
    screenshots, AI agents/development toolchain overview, and inspiring-plugin credits;
    added the GLPI Marketplace logo and metadata; updated `docs/protocol.md` and
    `docs/security.md` for partial right downgrade retries, `draft_take` auto-unwatch,
    and `@mention` sanitization.

## 1.1.1 (2026-12-08)

Configuration: optional security hardening for existing Valkey deployments — restrict
`/etc/valkey/valkey.conf` to mode `0600` (owned by `valkey:root`) and tighten `user rt-server`
in `valkey.conf` to read-only session/grant key selectors (`%R~rt:s:* %R~rt:g:* %RW~rt:p:*
%RW~rt:l:* %RW~rt:d:* %RW~rt:dl:* %RW~rt:di:* %RW~rt:dil:* %RW~rt:srv:*`), matching
`deploy/examples/valkey.conf.example`. Existing `~rt:*` ACLs continue to work unchanged.

- **Security** — Browser client hardening:
  - Pinned tab identity/profile (`<meta name="glpi-realtime-user">`) across 401 session
    refreshes (permanently revoking stale tabs on cross-tab account/profile switches),
    scoped `BroadcastChannel` payloads to the active user/profile/interface, restricted
    sandboxed draft preview iframes to an explicit CSP (`default-src 'none'; img-src data:;
    style-src 'unsafe-inline'`) with `<img src="data:image/...">` allowlisting only,
    bounded `sanitizeDraftHtml()` fixed-point loops against O(N²) CPU freezes.
- **Security** — Rust server & PHP plugin authorization hardening:
  - Enforced server-side `can(READ)` on `ajax/inbox.php` `read` (and non-deleted items in
    `InboxStore::canReadItem()`), bounded JSON body sizes (`Request::jsonBody`),
    strict GLPI 12 `Document::SEEPRIVATE` and `TicketValidation`/`ChangeValidation`
    visibility in live events and bell notifications, multi-entity helpdesk agent
    anonymization (`User::getAnonymizedNameForUser()` per item entity), entity/profile-switch
    grant revocation (`CHANGE_PROFILE` / `CHANGE_ENTITY`), private-item & validation bell
    isolation, `Health` origin/port & `SettingsForm` validation hardening, and redaction of
    the authenticated user's name (`[redacted]`) from the `Copy diagnostics` JSON in
    `plugin/front/config.php`.
  - Closed Rust `sub`/`watch` TOCTOU and `Hub::broadcast_info` grant-filtering windows,
    hardened WebSocket cookie parsing (exact byte-level cookie-name matching), rate-limited
    WebSocket ping/pong frames and proportional `watch`/`activity` costs, refreshed pasted
    image TTLs on draft updates, enforced `draft_handoff` / `draft_patch` CAS & writer
    accounting, atomic `PUT_IMAGE` orphan image purges, and `rt-server` least-privilege
    `%R~` Valkey ACL selectors.
  - Hardened `.github/workflows/claude.yml` (split `triage` into a read-only Claude job
    with `docs/**`-scoped allowlisted tools and a separate `triage_post` job pinned to the
    triggering issue number, plus `persist-credentials: false`), `.github/workflows/ci.yml`
    (archive checksum/attestation verification, Dependabot-sourced Valkey image, `:latest`
    semver/non-prerelease tag guard on tag pushes, pinned `cargo-fuzz@0.13.2`, `gettext` in
    `release-build`), local scripts (`--locked` in `scripts/test-all.sh` and
    `scripts/check-examples.sh`), `deploy/examples/apache-glpi.conf` (`<LocationMatch "^/ws$">` +
    `ProxyPassMatch`), `packaging/` (GPL `LICENSE` under `/usr/share/licenses/` in
    `.deb`/`.rpm`/OCI image, pre-existing group & RPM `$1 >= 2` handling, non-silent upgrade
    restart failures), `deploy/install.sh` (private `0700` `mktemp -d` staging,
    `--no-dereference`, rollback on `mv` failure, preflight `GLPI_USER`, configurable
    `GLPI_ADMIN`), and internal network isolation in `deploy/examples/compose.yaml`.
- **Performance & scalability**:
  - Eliminated N+1 SQL queries in `InboxAlerts` (`Directory::notifiedBatch()` scoped &
    chunked per `items_id`, batched `actorsBatch()` / `membersByGroup()` without cross-group
    `LIMIT` starvation / `projectTaskMembers()`), `InboxStore::write()` (chunked existing
    unread lookups), `SharedRead::propagate()` (chunked multi-row `'seen'` inserts and
    coalesced `InboxCache` invalidation), and `GlpiDirectory::dueRecalls()`; paginated
    `dueTickets()`, split `InboxStore::list(withRead: true)` onto `KEY user_unread` without
    filesort while prioritizing unread/unassigned items, added `KEY date_creation` for
    `InboxStore::purge()`, fixed `GlpiDirectory::others()` for `Change`/`Problem`
    (`CommonITILObject::READALL`), and short-circuited `InboxRecorder::record()` and
    `Inbox::cronSlaalert()` when `feature_bell=0`.
  - Decoupled Rust pub/sub reader, presence heartbeat, and coalescing workers across
    presence, locks, and drafts with bounded concurrency, fixed `refresh_locks` leak &
    gated stale regrants, chunked pipelined `restore_missing`, `MAX_PRESENCE_USERS` cap,
    pre-encoded per-visibility-class fan-out frames (zero JSON re-parsing), and
    pre-initialized alert counters at server startup.
  - Pipelined `SessionToken::ensure()` TTL refreshes, pruned dead hashes from `rt:us:{uid}`
    in `RightsWatch::flush()`, reduced `ActivityTracker` timer churn to a single lazy timer,
    avoided redundant `N+1` inbox reload in `InboxPage.markSelected()`, and fixed
    `MutationObserver` DOM Level 0 `<form><input name="id">` shadowing & `SharedHub`
    transport liveness/recovery in the browser client.
- **Reliability, UX & i18n**:
  - Fixed `LiveTimeline` validation request/answer key collisions (`data-item-action`),
    detached-DOM `refresh()` rollbacks, lost solution-lock renewal, GLPI tab-reload
    `attach()`, and jump-pill disconnect dismissal; fixed `FieldsEditor` active-holder
    "Take over" button visibility and clean-focus `"lost"` lockout; hardened
    `InboxController` cross-tab load races, Bell `Escape` vs Preferences modal, `InboxPage`
    vanished filter resets, `ListPresence` transient failure & Valkey-restart re-grant
    recovery, `Chime` persistent audio unlock listeners, `Toasts` hover dismissal & bounded
    deduplication, and draft size/handoff/local-storage quota eviction & iframe reuse.
  - Fixed `ConcurrencyGuard` false conflicts with plugins (such as `escalade` with the
    "Assign me as an observer" checkbox) that add/modify actors or update the item earlier
    in the same PHP request before saving the serialized `#itil-form` fields: the guard
    now snapshots the pre-mutation DB state once per request, preserving real concurrent
    conflict detection (and blaming the actual concurrent editor) while avoiding
    self-conflicts.
  - Unblocked `SolutionGuard` on reopened tickets with historical accepted solutions,
    hardened fail-open plugin hooks, added per-user `_g` generation tokens in `InboxCache`
    and immediate `SharedRead` cache invalidation; closed dirty persistent `phpredis`
    sockets on `Valkey::fail()`; ordered session-key deletion before grant cleanup on
    logout/revocation; fixed `Api::VALID_ITEMTYPE` for class names with digits; added
    UTF-8-safe `VARCHAR(255)`-bounded `InboxBuffer::encodeDetail()` and
    `JSON_INVALID_UTF8_SUBSTITUTE` on `Events`; cleaned up `ProjectTaskTeam` purge rows.
  - Completed 100% of German (`de_DE`), Spanish (`es_ES`), Italian (`it_IT`), and Brazilian
    Portuguese (`pt_BR`) plugin (`.po`/`.mo`) and browser (`plugin/locales/client/*.json`)
    translations, fixed positional `%1$s` `php-format` extraction in `scripts/i18n.py`,
    declared Rust MSRV `1.89` in `server/Cargo.toml` and `CONTRIBUTING.md`, aligned
    protocol/security/install docs with code, and expanded E2E & CI invariants
    (`allowed_groups`, `InboxCache`, `draft_patch`/`draft_handoff`, pasted draft images,
    worker cookie-save serialization).

## 1.1.0 (2026-12-08)

No configuration changes are required when upgrading from `1.0.1` (existing `config.toml`,
`valkey.conf`, and web-server vhosts continue to work unchanged; if you enforce a strict
`Content-Security-Policy`, adding `worker-src 'self'` lets browsers enable `SharedWorker`
multiplexing instead of falling back to direct per-tab WebSockets).

- **Group-based rollout filter (`allowed_groups`)**: optional setting in **Setup > Plugins
  > Realtime** restricting plugin activation to members of selected GLPI groups (including
  recursive subgroups) in addition to the `plugin_realtime` profile right, with complete
  French translations.
- **Multi-tab & server scalability**:
  - `SharedWorker` WebSocket multiplexer (`plugin/public/realtime-worker.js`) sharing a
    single upstream WebSocket across all GLPI tabs in a browser profile (with virtual
    per-tab connection IDs, sleep-safe port heartbeats, `bfcache` `pagehide`/`pageshow`
    recovery, and transparent direct WebSocket fallback).
  - Cross-tab `TabCoordinator` leader election (`BroadcastChannel` + `localStorage`) so
    only one tab fetches `ajax/inbox.php`, plays the notification chime, shows desktop
    alerts, or displays the favicon dot — and adds the `(N) ` title prefix only while
    hidden so copying the URL from the address bar never includes the notification count.
  - Cross-tab timeline HTML sharing over `BroadcastChannel` across tabs viewing the same
    item, avoiding redundant GLPI timeline reloads.
  - Valkey bell response cache (`InboxCache`, 60 s TTL, session-scoped with `rt:ic:gen`
    generation envelope and `X-GLPI-Realtime-Cache` response header), batched
    `ajax/grants.php` (fixed Valkey ACL compatibility with `rt-glpi`), batched SQL lookups
    (`InboxPreferences::getMany()`, existence, user names, unassigned tickets), and
    `O(1)` `DraftPurge` cleanup via `rt:dil:`.
  - Optional incremental `draft_patch` UTF-8 prefix/suffix frames (checked atomically in
    Valkey Lua against `base_rev`, with adaptive 700–2 000 ms debounce and transparent
    fallback to full `draft` frames) and server-side hot-path optimizations (shared
    pre-anonymized presence frames, skipping unused `draft` JSON and pure-reader
    `writer_left` Valkey round-trips).
  - Read-only browser diagnostics handle (`window.__glpiRealtimeDiagnostics.snapshot()`),
    Mermaid technical & functional diagrams (`docs/architecture.md`), and expanded
    deployment/CI invariants (full `rt-glpi` / `rt-server` ACL tests, `Health::bundle()`
    checking all three runtime client assets, and docs/code parity checks).
- **Security** — Browser client hardening:
  - Replaced regex-based draft HTML sanitization with a strict allowlist sanitizer
    (`DOMParser` + zero-regex character-level fallback) preventing mutation XSS (mXSS),
    external/GET-CSRF `<img src>`, unsafe `<a href>` schemes, CSS `url()`, and inline
    event handlers before TinyMCE insertion; resolved all CodeQL JavaScript/TypeScript
    alerts.
  - Scoped browser `localStorage` draft backups, `BroadcastChannel` inbox/timeline message
    payloads, and `SharedWorker` instances by the active GLPI user, profile, and interface
    (`<meta name="glpi-realtime-user">`, failing closed to direct WebSockets when
    unscoped) to prevent cross-profile and cross-account leaks on shared browser profiles.
- **Security** — Rust server authorization & DoS hardening:
  - Enforced live room grants on queued FIFO `draft` / `watch` deliveries, `unlock`, and
    cross-instance `draft_handoff` (including `draft_kinds` masks), fail-closed
    `WatchRegrant`, and live `refresh_session()` (`groups` + `anon_view`) on `sub` /
    resubscribe after `regrant`, `watch`, and `resync`.
  - Bounded pre-draft `draft_image_put` room slots (`MAX_DRAFTS_PER_ROOM` = 8, 60 s
    connection-bound reservation TTL promoted on `draft`), bounded per-`(room, conn)`
    draft watchers indexed by room, rate-limited rejected binary frames, and aborted slow
    client writer tasks cleanly.
- **Security** — PHP plugin privacy & access hardening:
  - Anonymized support agent names in `InboxStore::names()` for helpdesk users, enforced
    `can(READ)` on `ajax/inbox.php` `read_item` before shared-reading propagation,
    restricted private followup/task `@mentions` to users with `SEEPRIVATE`, enforced
    GLPI 12 private `Document_Item` visibility on live events, and fixed `InboxCache`
    invalidation on entity transfers and `ajax/assign.php`.
- **Reliability & concurrency fixes**:
  - Fixed `SharedHub` `wireId` overwrite, zombie port leaks, intra-browser & remote
    `draft_handoff` races, `subInFlight` retry wedges, `lockCache` ID stripping,
    `ListPresence` `O(N)` reconciliation, and `LiveTimeline` observer disposal.
  - Added CAS on forced lock takeovers, leak-free `Locks::refresh` with `Weak` mutexes,
    race-free `Presence::restore_missing` on expired Valkey fields, and `sub.quit()` on
    revocation `psubscribe` errors.

## 1.0.1 (2026-12-05)

- Fixed a false-positive conflict in `ConcurrencyGuard` ("changed this item while you were
  editing it") when saving a ticket form after ticking a task checkbox: GLPI's
  `Ticket::showForm()` attaches virtual `_`-prefixed keys (such as `_olas_id`) to
  `$item->fields` that do not exist on the fresh `getFromDB()` row during `pre_item_update`.
  `ConcurrencyGuard` now excludes `_`-prefixed virtual keys and snapshots the canonical DB
  row when rendering the form.

## 1.0.0 (2026-12-05)

First stable `1.0.0` release of **glpi-realtime** for GLPI 11 and 12.

- Notifications for large teams (#42):
  - **Group noise reduction** (`notify_group_assigned`, default `false`): group members
    receive creation, group assignment, transfers, and updates while no individual
    technician is assigned; once a technician takes the item directly, ordinary activity
    (followups, tasks, status/field edits) stops notifying group-only members unless they
    enable *Follow group items even after a technician is assigned* in bell preferences.
  - **Receive vs alert threshold** (`alert_level`, default `all`): everything still arrives
    in the bell, while sound and desktop notifications can be restricted to *Important*
    (assigned to me, mentions, approvals, SLA, priority ≥ High) or *Urgent* (mentions, SLA,
    priority ≥ Very high). Updated client translations (`fr`, `en`, `de_DE`, `es_ES`,
    `it_IT`, `pt_BR`).
- Public inter-plugin PHP notification API (`GlpiPlugin\Realtime\Api`) allowing other GLPI
  plugins to push bell notifications without touching Valkey directly, documented in
  `docs/integrations.md`.
- GLPI 13 CSP & dark-theme accessibility polish: sanitize draft HTML before `DOMParser` /
  TinyMCE insertion to satisfy strict `script-src-attr` CSP policies, improve dark-theme
  unread metadata contrast, and add dark-theme axe-core E2E coverage.
- Multi-instance HA rolling-restart integration test (`server/tests/multi.rs`) covering
  live draft handoff and cross-instance notifications.
- Documentation & licensing: added complete feature inventory in `docs/features.md`,
  refreshed `README.md`, and added the GPL-3.0 `LICENSE` file.

## 0.11.0 (2026-12-04)

- Draft resume preview & GLPI dark theme polish:
  - Local draft restore banners and own-draft resume cards now show the relative age
    (e.g. *12 min ago* / *il y a 12 min*) and a safe 1-line plain-text preview snippet
    before restoring or discarding. Updated client translations (`fr`, `en`, `de_DE`,
    `es_ES`, `it_IT`, `pt_BR`).
  - Dedicated `[data-bs-theme="dark"]` stylesheet polish in `realtime.css` for GLPI 11/12
    dark palettes (bell panel border/shadow, unread row tint, updates/editor/notice/draft
    banners, draft preview iframe surface, and `:focus-visible` outlines).
- Bell keyboard shortcuts & foreground-room alert suppression:
  - Global `Alt+N` toggles the notification bell panel; when open, `↓`/`↑` (`j`/`k`)
    navigate rows, `Enter` opens the focused item, `m` toggles read/unread while keeping
    focus, and `Escape` closes the panel.
  - Suppresses bell sound and OS desktop notifications for events on the ticket already
    open in the active foreground tab, including cross-tab coordination via `localStorage`
    so background tabs (such as ticket lists) do not double-alert.
- List, shared drafts, and admin configuration UX improvements:
  - List *Refresh* banner now preserves vertical scroll position in `sessionStorage` across
    the reload and restores it once when the same list path reloads within 30 seconds.
  - Shared drafts now register a `beforeunload` guard while local edits are still waiting
    for the send debounce timer to flush (and never prompt once synced or idle); the writer
    bar displays *Syncing…* / *Synchronisation…* during pending flushes and shows a discreet
    handoff-request count alongside the status pill when colleagues request ownership.
    Updated client translations (`fr`, `en`, `de_DE`, `es_ES`, `it_IT`, `pt_BR`).
  - Admin configuration page (`front/config.php`) adds a zero-PII *Copy diagnostics* JSON
    button, a *Send test notification* button (backed by `ajax/test_notification.php`,
    publishing directly to the administrator's own WebSocket tabs via Valkey without
    touching tickets), and a live text filter above the *Item types* checklist.
- Bell, audio & full history UX improvements:
  - Priority visual cues in the notification bell: rows with priority High (4), Very high
    (5), or Major (6+) now carry `data-priority` with a colored left accent border and a
    high-contrast `.badge.glpi-rt-priority` badge in `.glpi-rt-n-meta` (WCAG AA on light
    and dark themes).
  - Browser tab title badge & favicon unread dot: prefixes `document.title` with `(N)`
    (capped at `99+`) and draws a red unread dot on the page favicon when unread
    notifications exist, controlled by a per-browser preference (`glpi-rt-tab-badge`,
    enabled by default) in the notification preferences dialog.
  - Distinct notification tones & volume slider: `Chime` now supports per-browser volume
    (`glpi-rt-sound-volume`, 10–100%, default 50%) and distinct synthesized tones for
    mentions (`@`) and urgent / SLA alerts (`glpi-rt-sound-distinct`, enabled by default),
    with a live volume slider and force-play *Test sound* button in preferences.
  - Full notifications history page (`front/notifications.php`): added Priority and Entity
    dropdown filters alongside Status and Period, plus row/select-all checkboxes and a
    batch *Mark selected read (N)* action. Updated client translations (`fr`, `en`, `de_DE`,
    `es_ES`, `it_IT`, `pt_BR`).
- Ticket & list live UX improvements:
  - Floating jump pills on timelines: `.glpi-rt-jump-unread` jumps smoothly to the unread
    separator when it is outside the viewport (showing message count and `↓`/`↑` direction
    according to timeline order), and `.glpi-rt-jump-live` appears when newly synced live
    entries arrive off-screen and accumulates their count until viewed.
  - Fields editor stale warnings now name the specific fields changed by `item.update`
    events (e.g. status, priority) instead of a generic notice when field names are known.
  - Holding the fields lock now displays a subtle `.glpi-rt-editor.is-mine` bar with a
    *Release* / *Libérer* button when no edits are unsaved (and a save/refresh hint once
    dirty); when another active user holds the fields lock, a tooltip explains takeover
    becomes available once they are inactive.
  - Presence bar now shows a compact *Refresh* / *Actualiser* button while `offline` or
    `retrying`, and displays rounded live RTT (`ms`) from client diagnostics in the green
    status dot tooltip.
  - Shared draft writer bar now shows a discreet status indicator (*Live shared draft* with
    hover explanation, or *Draft saved locally* when offline/local-only).
  - Presence avatars in item bars and search result lists now display composing (pencil)
    and fields-editing (lock) mini-badges with activity hover tooltips and accessible
    labels. Updated client translations (`fr`, `en`, `de_DE`, `es_ES`, `it_IT`, `pt_BR`).
- Bell & notifications history page UX improvements:
  - Notification links in both the bell popover and `front/notifications.php` now respect
    `Ctrl`/`Cmd`/`Shift`/`Alt`-click and middle-click (`auxclick`) to open in a new tab or
    window natively while still marking the notification read in the background.
  - *Assume* / *Prendre en charge* buttons in both the bell and `front/notifications.php`
    now disable while the assignment request is in flight and display an accessible
    auto-dismissing status notice (`role="status"`, `aria-live="polite"`) confirming
    success or surfacing the server's error message.
  - Added a 1-click *Mute / Unmute notification sound* toggle button in the bell header
    (`aria-pressed`, optimistic icon/disabled state, persisted via `preferences.php`).
  - Added a compact toggleable quick-search bar in the bell popover (matching `#id`, title,
    entity, requesters, event summary, and authors; `Escape` clears first, then hides the
    search bar without closing the bell).
  - Added a live search filter to `front/notifications.php` (preserving input focus across
    live updates) and expandable grouped-event details (`.glpi-rt-sub-toggle`) in the
    *Detail* column matching the bell. Updated client translations (`fr`, `en`, `de_DE`,
    `es_ES`, `it_IT`, `pt_BR`).
- Notification bell UX clarity improvements:
  - Compact filter tabs in both the bell popover and the full notifications page now carry
    explanatory hover tooltips (`title`) describing each queue.
  - Grouped notifications now show a compact count + rotating-chevron pill toggle with
    `aria-expanded` and descriptive `title`/`aria-label` instead of a bare `+` chevron.
  - Footer and row controls get clearer tooltips (contextual *Mark all as read* per active
    tab, *Full history* / *Historique* link with description, explicit *Assume* tooltip).
  - Notification preferences clarify *Grouping on the same item* with concrete examples in
    each option and a live mini-preview, add concise helper notes under the Receive table,
    Shared reading, and Resolved/closed sections, indent and disable sound queue checkboxes
    when sound is off, add a *Test sound* button, and disable the Resolved/closed tab-style
    selector when neither resolved nor closed items are shown. Updated client translations
    (`fr`, `en`, `de_DE`, `es_ES`, `it_IT`, `pt_BR`).
- Checking a task checkbox in a ticket timeline no longer causes the concurrency guard to
  reject a subsequent save of the main fields form: `ConcurrencyGuard` now compares a
  fingerprint of editable fields and actors when `date_mod` advances, so timeline side
  effects (such as `date_mod`, `users_id_lastupdater`, `actiontime`, or
  `takeintoaccount*` statistics) do not trigger false conflicts while concurrent field or
  actor edits are still blocked. `Events::NOISE` also ignores `takeintoaccount*`,
  `waiting_duration`, `close_delay_stat`, and `solve_delay_stat` to prevent spurious
  `item.update` events.
- Notification bell **Observed** and **Requested** filters: technicians now have dedicated
  `Observed` / `Observés` and `Requested` / `Demandés` tabs in both the bell popover and
  the full notifications page (`front/notifications.php`), matching ITIL items where the
  user or one of their groups is an observer or requester (including active items that also
  belong to another queue such as `New`, `Mine`, or `Team`, while resolved and closed items
  stay in `Resolved`/`Closed`/`Ended` and `All` never double-counts). Includes per-queue
  sound toggles (`sound_observed`, `sound_requested`), `read_tab` support, and updated
  client translations (`fr`, `en`, `de_DE`, `es_ES`, `it_IT`, `pt_BR`).
- Graceful shutdown drain and `/readyz` readiness probe: added an atomic draining state on
  the server, a `GET /readyz` endpoint (on both the main and optional `[metrics]`
  listeners) returning `200` when ready and `503 Service Unavailable` once shutdown begins
  or when Valkey is unreachable, `503` rejection of new `/ws` upgrades while draining
  (`rt_handshakes_total{result="draining"}`), and the `rt_draining` Prometheus gauge (`0`
  or `1`). During `shutdown.grace_secs`, HTTP listeners stay up to answer `/readyz` and
  `/metrics` while active WebSocket connections drain cleanly after receiving
  `bye{shutdown}` and close code `1012`.
- Client diagnostics and live RTT inspector: the browser client now tracks in-memory
  connection health metrics (`state`, `connectAttempts`, `reconnectCount`, `messagesIn`,
  `messagesOut`, `lastErrorCode`, sorted `activeRooms`, `lastPingRttMs`, 20-sample rolling
  `avgRttMs`, and active `features`) without storing any tokens, cookies, draft text, or
  user PII, and exposes a frozen read-only `window.__glpiRealtimeDiagnostics?.snapshot()`
  helper. Periodic protocol `ping`/`pong` heartbeats measure live RTT without changing the
  WebSocket wire protocol.

## 0.10.0 (2026-12-04)

Configuration: if your Valkey ACL user `rt-glpi` comes from the previous
`valkey.conf.example`, add `+hdel` (`ACL SETUSER rt-glpi +hdel`, and in `valkey.conf`)
so the new `draftpurge` automatic action can remove expired shared drafts from room
indexes (`rt:dl:*`). The plugin's health check ("Valkey permissions") now checks `HDEL`.
Also, if your Valkey ACL user still uses `&__keyspace@*__:rt:*`, instant logout was
silently off (sessions were checked every 15 s): Valkey compares a subscribed pattern
literally, and that rule did not allow the server's subscription to session deletions.
Add it, with your `db` and `key_prefix`:
`ACL SETUSER glpi-rt '&__keyspace@6__:rt:s:*'`, and the same rule in `valkey.conf`. The
other changes are to the examples, for new installs: compare yours with them.

- Shared drafts v2 (pasted images): pasted `image/png`, `image/jpeg`, `image/gif` and
  `image/webp` images (≤ 256 KiB decoded, max 8 per draft; SVG refused) are uploaded once
  via `draft_image_put`, verified by magic bytes, stored in Valkey (`rt:di:...`, TTL
  `drafts.ttl_secs`, cleaned up on `draft_end`), replaced by lightweight placeholders in
  keystroke HTML, and fetched on demand via `draft_image_get` for follower previews and
  takeovers/resumes. Regular WebSocket messages stay capped at `limits.max_message_bytes`.
- Shared drafts v2: multiple active drafts per item (`draft_id`, optional and defaulting
  to `"default"`, up to 8 per room with new error `too_many_drafts`), optional `meta`
  key-value metadata, monotonic `rev` counter, voluntary handoff (`draft_request` and
  `draft_handoff`, targeted or open), and reclaiming or discarding one's own draft across
  reloads or tabs. Default `[drafts] ttl_secs` raised from `900` (15 min) to `86400`
  (24 h); stored in `rt:d:{room}:{kind}:{draft_id}` with room index `rt:dl:{room}`.
  Protocol v1 backwards-compatible (`docs/protocol.md`).
- **Security**: approval events (`validation.*`) are now filtered by GLPI's approval view
  rights (`see_validation`, from `TicketValidation::canView()` / `ChangeValidation::canView()`),
  and always delivered to the approval's requester, validator, and target group members.
  Readers whose profile cannot view approvals no longer receive `validation.*` events (and
  list pages are no longer notified of them). Grants written before the upgrade lack
  `see_validation` and fail closed until refreshed.
- Per-module feature toggles in **Setup > Plugins > Realtime** (`feature_presence`,
  `feature_locks`, `feature_timeline`, `feature_drafts`, `feature_bell`; all enabled by
  default): administrators can turn individual modules on or off globally. Disabling
  `feature_locks` skips the single-editor lock and server-side concurrency guards;
  disabling `feature_timeline` skips the live timeline, unread markers, and one-solution
  guard. Enabled modules are passed to the browser client via a `glpi-realtime-features`
  meta tag (absent defaults to all enabled).
- Docs: multi-instance and high-availability guidance in `docs/operations.md` (load
  balancing without sticky sessions, per-instance limits and metrics, Sentinel failover
  via a single primary endpoint, why Cluster is not supported), and a hardened
  `deploy/examples/valkey-compose.yaml` example (referenced from `docs/install.md`) for
  running Valkey 9.0 on a local unix socket on hosts whose distribution ships an older
  Redis.
- Recovery AJAX calls to GLPI after a server or Valkey restart (`resync` / reconnection
  bell reloads on `ajax/inbox.php`, `regrant` on `ajax/grant.php`, session refreshes on
  `ajax/session.php`) are spread with bounded random jitter (up to 5 s for the bell, up
  to 3 s for regrant and session refresh) so thousands of tabs do not hit PHP-FPM and
  MariaDB at once. Initial page load and live notifications are not delayed.
- Translations: added Spanish (`es_ES`), German (`de_DE`), Brazilian Portuguese (`pt_BR`)
  and Italian (`it_IT`) catalogs for both the GLPI plugin (`plugin/locales/*.{po,mo}`)
  and the browser client (`plugin/locales/client/*.json`).
- A tab whose own connection dropped (network, server restart) now says so once
  reconnected: items show "Live updates were interrupted: ... may have changed" with
  *Refresh*, lists are marked, the bell reloads, as when the server loses messages.
  Changes made meanwhile were missed silently.
- `valkey.conf.example`: two ACL users allowed only the commands each side sends,
  `rt-glpi` (GLPI) and `rt-server`, and the default user off; the keyspace rule is the
  server's exact pattern. A test runs the server as `rt-server`.
- Prometheus latency histograms (`rt_handshake_duration_seconds`,
  `rt_valkey_duration_seconds`, `rt_event_fanout_duration_seconds`) with configured
  buckets, a `GlpiRealtimeValkeySlow` example alert rule, an optional `[metrics] listen`
  secondary HTTP listener serving only `/metrics` and `/health` (not `/ws`) for scraping
  when `[listen]` uses a unix socket, and Dynatrace scraping documentation in
  `docs/operations.md`.
- `glpi-realtime.service` (and the packages' unit): also `ProcSubset=pid`, `PrivateIPC`,
  `RemoveIPC`, `SystemCallErrorNumber=EPERM` (a refused system call fails instead of
  killing the server), runtime directory `0711`; network limited to the loopback as
  commented lines, for installs with Valkey on the same host.
- Shared draft expiration can now be configured in GLPI (**Setup > Plugins > Realtime**,
  `draft_ttl_minutes`, default `1440` = 24 hours; `5`..`43200` minutes, or `0` to disable)
  and is enforced by a new `draftpurge` GLPI automatic action (every 15 minutes). It scans
  shared drafts in Valkey (both v1 and v2 formats), deletes those untouched past the
  configured duration along with their index and pasted image keys, and notifies running
  server instances on `dc` so open browsers clear them immediately.
- nginx and Apache examples: WebSocket timeouts of 5 minutes instead of 1 hour (above
  the server's 30 s pings and 90 s idle timeout), only `GET` on `/ws`. Caddy: only
  `GET /ws` to the server.
- `compose.yaml`: Caddy, glpi-realtime and Valkey with a read-only root file system,
  capabilities dropped, `no-new-privileges`; Valkey as its own user, with a health check
  the server waits for; a `caddy-config` volume.
- Load test (`server/examples/loadtest.rs`): added chaos / restart resilience options
  `--restart-server` (restarts the embedded server mid-run on the same address) and
  `--flush-valkey` (runs `FLUSHDB` to simulate a Valkey restart without persistence,
  verifies revocation, and re-seeds/reconnects with `--recovery-jitter-ms`), both gated
  by `--check` for 100% recovery and post-recovery event p99. docs/operations.md,
  "Performance".
- The server is published as packages too (.deb for Debian and Ubuntu, .rpm for RHEL and
  its derivatives; x86_64 and aarch64): binary, unit, system user, and a configuration
  created from the example only when there is none. They change nothing of a manual
  installation (its configuration, unit and binary stay; the installation says so), and
  `deploy/install.sh` leaves a packaged server to its package (new setting `SERVER`,
  `auto` by default). docs/install.md, "With packages".
- Browser client styles are now served from `plugin/public/realtime.css` (registered via
  `Hooks::ADD_CSS`) instead of injected inline `<style>` tags, compatible with strict
  Content-Security-Policy (`style-src 'self'`).
- When a GLPI version changes its pages, the features that depend on them turn
  themselves off instead of misbehaving, and the plugin's checks say so: a new check,
  "GLPI's pages", lists what browsers did not find (which feature, what, on which page and
  GLPI version). A ticket whose timeline cannot be followed live shows the "Refresh"
  banner instead. The client finds every element of GLPI's pages in one place
  (`client/src/glpi.ts`), and finds the fields form by the plugin's own hidden field rather
  than by GLPI's form id. docs/troubleshooting.md, "GLPI's pages".
- The plugin setting "WebSocket path" (`ws_path`) works: browsers connected to `/ws`
  whatever it said, while the session cookie was only sent to the configured path, so any
  other value left every browser without real-time features. Pages now tell the client
  the path (a `meta` tag in GLPI's page head).
- Upgrades start from 0.9.1: `deploy/install.sh` refuses to upgrade an older version and
  says to install 0.9.1 first (whose upgrade brings older versions up to date). The
  migrations of earlier versions (item types of 0.3.0, avatars of sessions opened before
  they existed) are gone. docs/install.md, "Upgrading".
- **Security**: shared drafts no longer reach requesters. A followup or task draft is only shared with,
  and followed by, those who may see private answers, whatever its "Private" box says:
  the box is often ticked after the text is typed, and what had been pushed live could
  not be taken back (a requester following a ticket could read an internal note being
  written). Requesters' own drafts are no longer shared either. Solutions are unchanged
  (they are never private). docs/security.md, "Shared drafts".
- Who has the plugin is a profile right: Administration > Profiles > a profile >
  Realtime, "Use" (to try it on a few people first, for instance). The upgrade gives it
  to every existing profile, so nothing changes until you remove it; profiles created
  afterwards start without it. Without it, GLPI behaves for that user as without the
  plugin (no script, no WebSocket, no bell, no notification recorded for them, no single
  editor or "one solution at a time" on their saves); what they do still reaches the
  others. A change applies to open sessions at their next request. docs/configuration.md,
  "Who has the plugin".
- Changes are no longer lost silently when the server's link to Valkey is cut (Valkey
  restarted, network) or when it falls behind a burst (a mass update, a mail collector
  run): Valkey's pub/sub keeps nothing for an absent or slow subscriber, and these
  messages were dropped without a trace. The server now notices it, logs it, counts it
  (metrics `rt_pubsub_lagged_total`, `rt_pubsub_reconnects_total`, alert
  `GlpiRealtimePubsubLagged` in the example rules), re-reads presence, locks and drafts
  from Valkey, and re-reads each connection's grants (a lost `regrant` is applied). Items
  and lists on screen show "Live updates were interrupted: ... may have changed" with
  *Refresh*, and the bell reloads. Protocol: new server message `resync`.
- Configuration (optional): `[valkey] pubsub_buffer`, messages waiting for the server
  before the oldest are lost (4096; it was fred's default of 32).
- Docs: `docs/configuration.md` now includes a Role × Object type feature matrix
  (linked from `README.md`).
- Docs: the README is now a short presentation; installing, upgrading, configuration and
  operations moved to docs/install.md, docs/configuration.md and docs/operations.md,
  building and testing to CONTRIBUTING.md, releases, packages and the CI's schedule to
  docs/maintainers.md. Troubleshooting: HTTP errors on `/ws` by status, and the longer
  answers (instant logout, GLPI's automatic actions, interrupted live updates, GLPI's
  pages) in sections of their own. The docs list every setting of
  `deploy/install.sh` and every plugin setting
  (`valkey_timeout` included); troubleshooting covers the configuration page's browser
  check, HTTP 429 and 503 refused by the server itself, and when each check fails; the
  security model says how CSRF is checked on GLPI 11. Tests now catch docs that name a
  setting, command or metric that does not exist, or leave one out.
- Bell: a ticket, change or problem put in the trash by an update that also removes
  actors (one API call, for instance) now leaves every bell; only the removed actors'
  notifications about it went.
- **Security**: shared drafts: a followed draft's pictures are fetched only from GLPI's document
  endpoint (`front/document.send.php`); other same-origin addresses in a draft's HTML are
  no longer requested with the follower's session.
- Plugin: "Valkey unavailable" is logged again (`files/_log/realtime.log`) where APCu is
  installed but disabled, as in the CLI by default (GLPI's cron, the console): the
  once-a-minute throttle took the disabled cache for "already logged".
- Avatars: the initials of names that start with a letter outside Unicode's basic plane
  (𠮷, used in Japanese and Chinese names) showed half a character.
- **Security**: translations: a client catalog (`plugin/locales/client/*.json`) can only replace the
  client's own texts; a `__proto__` key reached every object of the page.
- Bell: GLPI's answers are checked before the bell draws them; malformed rows are left
  out instead of breaking the list.
- Plugin: no more call to GLPI's `DBmysql::affectedRows()`, deprecated since GLPI 12
  (a deprecation logged at each notification read, with GLPI's log level at info or
  debug); `getAffectedRows()` where GLPI has it. Session values read through GLPI's
  getters (active entity, language), as GLPI 13 does.

## 0.9.1 (2026-12-01)

Nothing to edit.

- Bell: in GLPI's header also when the global search is off (left of the user menu, with
  either menu layout); it was floating at the bottom right.

## 0.9.0 (2026-12-01)

Nothing to edit: the upgrade (`deploy/install.sh`) creates the plugin's two new tables.

- Shared reading of notifications, per entity (Administration > Entities > Realtime):
  what a technician reads is read for the other technicians, and an unassigned ticket one
  of them opened leaves everyone's "New" queue; or per user; or each user's choice (a new
  preference of the bell, *Shared reading*, off by default); or inherited from the parent
  entity. Not set: each user's choice, so nothing changes until someone opts in. Never
  shared: mentions, approvals and planning reminders addressed to one person, and
  self-service users' notifications. The upgrade creates `glpi_plugin_realtime_entities`.
- What you have not read yet. In a ticket, change or problem, the followups, tasks,
  solutions, approvals and documents others added since your last visit are marked,
  under a line "New since your last visit" (on a first visit: since the oldest unread
  notification of your bell about it; nothing on an item you discover). In lists of
  tickets, changes and problems, the rows of items with unread notifications are in bold
  with a dot, in step with the bell. The upgrade (`deploy/install.sh`) creates the table
  of last visits, `glpi_plugin_realtime_reads`; the daily purge removes visits older than
  180 days.
- Bell: notifications of the same kind on the same item are folded until read: a
  requester answering twice is "2 new followups" (both authors named), field changes
  add up, and a status changed then changed back before you looked, or a ticket put on
  hold and taken off, is no news: the notification goes. What comes after you read it is
  a new notification. Approvals, assignments, mentions, solutions and reminders are never
  folded. Self-service: the latest toast of an item replaces the previous one.
  Protocol: `detail.count`, `detail.actors`, and `detail.from` on `status_changed`.
- Bell: more of what GLPI notifies by mail.
  - Added as a requester or an observer (you, or your group).
  - A document attached to the item.
  - Put on hold, with the pending reason, and taken off hold.
  - Followups and tasks edited or deleted, to whoever their new versions would reach
    (private ones: assigned technicians). A new preference, *Followups and tasks edited
    or deleted*, turns them off; on by default, as GLPI's own notifications of them.
  - Planning reminders of tasks (tickets, changes, problems, project tasks), to whoever
    set them, and approvals still waiting after the entity's *Approval reminder*
    interval, to their approver. Both are checked by the `slaalert` automatic action
    (every 5 minutes, GLPI's cron), whether GLPI's mail notifications are on or not.
  Nothing to edit. Protocol: new notification kinds (`actor_added`, `document_added`,
  `pending_added`, `pending_removed`, `followup_updated`, `followup_deleted`,
  `task_updated`, `task_deleted`, `planning_recall`, `validation_reminder`), shown by
  older clients as "Item updated".

## 0.8.1 (2026-11-30)

- Release: the plugin archive (`glpi-plugin-realtime-<version>.tar.bz2`) of 0.8.0 was
  damaged and could not be unpacked; use 0.8.1's (or the plugin in the server archive).
  Both architectures' builds wrote it under one name; one build now publishes it, and the
  release checks that every archive reads back whole before publishing it.
- Bell: with GLPI's horizontal menu, it sits at the top, left of the global search (in the
  bar under the menu), as with the vertical menu. It used to float at the bottom right.
- A page opened (or reconnected) while Valkey was unreachable joins its item once Valkey
  is back, without a reload: the browser asks again, with the reconnection's backoff.
- Server: `[limits] outbound_queue` below 128 is raised to 128, with a warning in the log
  and in `--check`. A batch of item events from GLPI holds up to 64 frames: with a smaller
  queue, one batch dropped every member of the item, including those reading. Nothing to
  edit: configurations that started still start.
- Fix: when GLPI removed someone's access to the item they are on, the presence bar's
  dot stayed green ("Live") next to the "You no longer have access" banner; it now says
  the item is not live.
- Server: while Valkey is unreachable, requests that need it (locks, drafts, joining an
  item) are answered "temporarily unavailable" at once. They used to wait for Valkey's
  return, and the browser's connection handled nothing else meanwhile. A command now
  waits at most 3 seconds for Valkey.

## 0.8.0 (2026-11-25)

- Lists of tickets, changes, problems and assets: a row someone else changed since the
  list was displayed (fields, status, assignment, solution, approval, document) is
  marked, and a banner above the list counts them with a "Refresh" button. No content
  reaches the list: only that the item changed, for items it may read; followups and
  tasks do not count (their visibility needs more than reading the item). Protocol: a
  new server message, `changed{room}`, to list pages (older clients ignore it).
- Bell: a ticket assigned to me (or to one of my groups) whose time to resolve is near
  or passed is announced, once per time to resolve, with the bell's sound and desktop
  settings. When: a new preference, *Time to resolve of my tickets* (30 min, 1 h by
  default, 4 h before, or never). A new automatic action, `slaalert` (every 5 minutes),
  is registered by the upgrade (`deploy/install.sh`); like the purge task it needs GLPI's
  cron (`php front/cron.php`). Tickets already late by more than a day are not announced.
- The presence bar of an item is always shown, with a dot saying whether the tab is live
  (green, "Live" when nobody else is there), connecting (amber), offline (red: lost and
  trying again, or reload the page) or not live for this item (grey); its tooltip says
  what to do. Who else is there is shown only while live.
- Presence: whether someone is active on the item (their tab focused and used) shows
  about a second sooner for the others: the tab reports a change after 200 ms of
  stability instead of 1 s.
- Plugin settings in GLPI: Setup > Plugins > Realtime has a "Settings" form (item types,
  among the default ones, other GLPI items and the custom assets of GLPI 11+; Valkey
  socket or host, database, user, password; key prefix, cookie name, WebSocket path),
  checked before they are saved.
- One list of item types: the server follows the types enabled in GLPI (every room
  needs a grant GLPI wrote for that very item); `[security] allowed_itemtypes` only
  restricts them now, and the example no longer sets it.
- Valkey restarts: the server's listeners (events, presence, locks, drafts, keyspace
  notifications) reconnect and subscribe again (before, real-time stopped until the
  server was restarted), and wait for Valkey when the server starts first. Open tabs whose
  session Valkey lost get a new one from GLPI (`ajax/session.php`) and their grants
  again, without reloading.
- Container image `ghcr.io/0xnath/glpi-realtime` (amd64, arm64; static binary, no shell,
  unprivileged, attested) and an example with GLPI's image, Valkey, MariaDB and Caddy
  (`deploy/examples/compose.yaml`); `glpi-realtime --healthcheck`.
- `deploy/install.sh` ends with what it knows: installed, upgraded from which version
  (with the "Configuration" notes of the versions in between, to edit yourself), or
  reinstalled; then what is left to do (the configuration file or the systemd unit it did
  not find, the checks' errors and warnings), or that nothing is.
- Fix: what GLPI's automatic actions change (tickets created or updated by the mail
  collector, any task) was neither notified nor shown live when GLPI's cron runs on the
  command line (`php front/cron.php`): GLPI ends such runs with `exit()` in a shutdown
  handler, before the plugin's own. The plugin now registers its handler first.
- Notification ages are right whatever the timezones: a browser in another timezone than
  GLPI's said "1 h ago" (or more) for a notification just created. The plugin now sends
  the instant with each notification (#6).
- The bell's preferences open when asked for right after the page loaded: the click did
  nothing until the notifications had arrived (on a slow GLPI, for seconds).
- Room names are canonical (`Ticket:09` is refused; found by fuzzing).
- Accessibility: the status and period filters of the notifications page are named for
  screen readers ("Filter by status", "Filter by period"); they were announced as bare
  drop-down lists; its "Assume" button gets enough contrast (2.55:1 before, WCAG asks
  4.5:1). Both found by axe.
- Accessibility: the bell's button is named by what it shows ("Notifications 3", or
  "99+"), as WCAG 2.5.3 asks; its label used to say the exact count while the badge
  showed "99+" (found by axe-core 4.14).
- Checks: the time-to-resolve alerts task (registered, enabled, run in the last 30
  minutes, from the command line) tells whether GLPI's cron runs often enough, on which
  the alerts and the notifications of the mail collector's changes depend.
- Monitoring: the README lists every metric with its labels;
  `deploy/examples/prometheus-rules.yml` has alerts (server down, Valkey unreachable,
  handshakes refused, connection limits, events rejected). The CI checks that the README,
  the Grafana dashboard and the alerts match the server's metrics.
- `SECURITY.md` (private reporting), issue and pull request templates.
- CI: load test with thresholds (2 000 connections, p99 under 1 s), fuzzing of what
  browsers and Valkey send the server, end-to-end tests of a Valkey restart and of the
  settings, and of each published release (archive checked and installed, image run).

Configuration: remove `allowed_itemtypes` from `[security]` in `config.toml` (or keep it
to restrict the item types), then restart the server.

## 0.6.0 (2026-11-24)

- Mentions: a user mentioned with "@" (GLPI's mentions) in a description, followup, task,
  solution or approval is notified at once in the bell (and on the desktop), whatever
  their role on the item; preference "When I am mentioned (@)". Only new mentions count.
- Projects, project tasks and assets get presence (on the item and on the lists) and the
  single editor of their form, with GLPI refusing to save a form older than the item; any
  GLPI item with a standard form can be enabled, custom assets included.

Configuration (upgrades keep the item types an install already has): to get projects and
assets, enable them on both sides, e.g.

```bash
php bin/console config:set --context=plugin:realtime enabled_itemtypes \
  '["Ticket","Change","Problem","Project","ProjectTask","Computer","Monitor","NetworkEquipment","Peripheral","Phone","Printer"]'
```

and the same list in `config.toml`, `[security] allowed_itemtypes` (restart the server).
The plugin's checks warn while the two differ.

## 0.5.0 (2026-11-24)

- GLPI 11 is supported (11.0.0 or later). Fixed for it: list presence, the bell's actions,
  notification preferences and "assign to me" were refused by GLPI 11's CSRF check (the
  client now sends GLPI's token when the page has one).
- `bin/console plugins:realtime:check`: the configuration page's checks from the command
  line (text or JSON, exit code 0/1/2 for monitoring), including the web server's `/ws`
  location and WebSocket upgrade; `deploy/install.sh` runs it at the end (`CHECK=0` to skip).
- Troubleshooting guide (`docs/troubleshooting.md`), linked from the checks.
- Release archives for x86_64 and aarch64 (static binaries), with build provenance
  attestations (`gh attestation verify`).
- Plugin setting `valkey_socket` also accepts `host[:port]` (TCP), not only a unix socket.
- Accessibility (WCAG 2.1 AA, checked with axe-core): contrast of the bell's active tab
  and status badges, of the "is writing" placeholders and of the checks' badges whatever
  GLPI's palette; labels on the preferences' lists.
- Fixed: the commands given by the messages and the README are GLPI's `config:set` (not
  `glpi:config:set`) and `php front/cron.php`.
- Fixed: a presence update could keep a hovered avatar's user card from opening.
- Fixed: the English text of the fields lock ("has been editing … for a moment").
- `plugin.xml` for GLPI's plugin catalog; screenshots in the README.
- Client translation template moved to `plugin/locales/client-template.json`, so that
  `plugin/locales/client/` holds translations only (Weblate).
- Tests: disposable end-to-end environment (`e2e/env/`: GLPI, glpi-realtime, Valkey,
  MariaDB in containers; the plugin installed with `deploy/install.sh`), run by the CI on
  GLPI 11.0, 12.0.0, 12.0, after an upgrade from the previous release, and (warnings
  only) on 12.0 nightly and GLPI's main branch; new tests for the bell, changes and
  problems, draft takeover, the second solution refused by GLPI, accessibility.
- CI: actions pinned to commits, Dependabot for Cargo, npm and actions.

## 0.4.0 (2026-11-24)

- GLPI refuses to save a ticket/change/problem fields form older than the database
  (optimistic concurrency, `date_mod`), whatever the browsers do.
- Rights changes apply during the session: profiles, groups, profile rights (grants
  deleted, affected tabs regrant); deactivated or deleted users are disconnected.
- Support agents are anonymized for self-service users when the entity asks GLPI to
  (`anonymize_support_agents`): presence, events, notifications, drafts, locks.
- Valkey ACL: user and password for the server (`valkey.username`, `valkey.password`) and
  the plugin (`valkey_username`, `valkey_password`, stored encrypted by GLPI).
- Load test tool (`cargo run --release --example loadtest`); 20 000 connections measured.
  Fixes found with it: listen backlog (bursts were delayed by 1–2 s), WebSocket buffers
  (memory divided by 6), `listen.type = "tcp"` in config.toml was rejected.
- Live timeline: background tabs reload once when shown, visible ones are spread.
- List pages: rows already granted are not checked again.
- Bell for self-service users (one tab); desktop notifications (opt-in per browser).
- Shared drafts: GLPI images shown in the read-only view; taking over a solution brings
  its locks along.
- Translations: plugin messages through GLPI's gettext (`plugin/locales/*.po`); other
  client languages from `plugin/locales/client/<lang>.json` (template generated).
- Accessibility: `prefers-reduced-motion`, keyboard navigation in the bell.
- Metrics for locks, drafts, notifications, list watches; example Grafana dashboard.
- End-to-end tests for the fields lock, live timeline, drafts and list presence;
  multi-instance and Valkey ACL tests; CI workflow; release archives.

Configuration: optional new keys `limits.listen_backlog` (4096),
`limits.max_watched_rooms` (200), `valkey.username`/`password`. Valkey ACL users need
the channels `rt:*` and `__keyspace@*__:rt:*` (see `deploy/examples/valkey.conf.example`).

## 0.3.0 (2026-11-24)

- Changes and problems get every feature of tickets.
- Single editor also when a solution or a "put on hold" answer is being written.
- Shared answer drafts (step 5): follow live, take over.
- Presence on list pages (`watch`).
- Deployment installs the project's files only; configuration examples for nginx,
  Apache, systemd, Valkey.

Configuration: add `"Change", "Problem"` to `security.allowed_itemtypes`.

## 0.2.0 (2026-11-24)

- Live ticket events and timeline; one solution at a time (GLPI-side guard).
- Notification bell (Notifier+ feature set): queues, preferences, sound, full page.
- Single editor for ticket fields (step 4).

## 0.1.0 (2026-11-24)

- WebSocket server, session tokens and per-item grants, presence.
