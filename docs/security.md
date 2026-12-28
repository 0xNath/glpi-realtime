# Security model

## Principles

1. **GLPI is the only authority.** The Rust server never reads MariaDB nor PHP sessions.
   It only reads what the plugin wrote in Valkey after GLPI checked identities and rights.
2. **Fail open for GLPI, fail closed for real time.** If Valkey or the server is down, GLPI
   works as without the plugin (50 ms timeout, then Valkey is skipped for the request).
   If a check cannot be made, the server refuses (401/503, `forbidden`, `internal`).
3. **No content in transit** except shared answer drafts (step 5), only to members GLPI
   allows to add that kind of answer and to see private ones (a draft may become private
   until it is sent: every draft is treated as private), never logged, shown in a sandboxed frame. Item events carry kinds, ids and changed field names;
   browsers reload the content from GLPI.

## Session token

| Property | How |
|---|---|
| Unguessable | 256 bits from `random_bytes(32)` |
| Not readable by JavaScript (XSS) | Cookie `HttpOnly` |
| Not sent elsewhere | `Path=/ws`, `Secure`, `SameSite=Strict` |
| Not stored in clear | Valkey key is `sha256(token)`; the token only exists in the cookie |
| Bound to the GLPI session | Hash kept in `$_SESSION`; TTL = PHP session lifetime, slid by each GLPI request |
| Revoked on logout | `post_init` on `/front/logout.php` deletes the key |
| Revoked on identity change | Impersonation: new token, old key deleted |
| Revocation reaches open sockets | Keyspace notifications (instant, with `[revocation] keyspace_events = true`) + sweep every 15 s (`sweep_interval_secs`) |

Cross-site WebSocket hijacking is blocked by the `Origin` allow-list (SameSite=Strict
already prevents the cookie from being sent from another site).

## Authorization

- A grant `rt:g:{hash}:{Itemtype}:{id}` is written only after `$item->can($id, READ)`,
  when GLPI displays the item, on `ajax/grant.php`, or in batch on `ajax/grants.php` (same
  check).
- Grants belong to one token: they cannot be reused by another session.
- Grants expire with the session token. Flags (`see_public_followup`,
  `see_private_followup`, `see_public_task`, `see_private_task`, `see_private_task_groups`,
  `see_private_document`, `see_validation`) filter item events, live draft deliveries and list-watch changes with
  the rules of GLPI's `canViewItem()` / `canView()`: a session never learns that a private
  followup, task, approval or GLPI 12 private document exists unless GLPI would show it.
  Mentions (`@name`) inside private followups notify only central users whose profile
  grants `followup` `SEEPRIVATE` on the item's entity; mentions inside private tasks
  notify only central users with `task` `SEEPRIVATE` on the item's entity, the task
  technician (`users_id_tech`), and members of `groups_id_tech` with `task`
  `SEEPRIVATEGROUPS`; mentions inside approvals (`validation`) notify only the
  validation requester, the target approver(s), and central users with
  `TicketValidation`/`ChangeValidation` rights on the item's entity.
- Rights changes on an item (actor removed or demoted, entity moved) delete every grant on
  it. Members receive no further event, draft frame or watch notification until GLPI
  grants them again (`regrant`), and are removed from the item after 30 s otherwise. On `sub`, `watch`, and `resync`, the server also re-reads `rt:s:{hash}` so updated groups
  and helpdesk anonymization take effect immediately without reconnecting; if a member keeps `read` but loses editing, solution, or draft rights, any unauthorized locks they hold (including `fields` locks held for a solution or put-on-hold answer) are released and any unauthorized active drafts are immediately opened for handoff (`away: true`), retrying automatically in the background if Valkey fails transiently. `ajax/grant.php` deletes the
  grant when GLPI refuses `READ`.
- Notifications are addressed by user id, chosen by the plugin among the item's actors
  (and technicians of its entity for unassigned items). The WebSocket frame carries the
  item reference and the author's name only. The bell reads its list from GLPI, in the
  recipient's session: every item is loaded and must pass `can(READ)` before its title,
  status or requesters are returned, so entity, profile and actor changes apply at once.
  Per-user bell responses cached in Valkey (`rt:ic:{uid}`, 60 s TTL) are keyed by session
  context (interface, active profile, active entities, groups, language, `STEAL` right,
  and query flags), stamped with pre-query global (`rt:ic:gen`) and per-user (`_g`)
  generation tokens, and invalidated on item writes, entity transfers, read-state updates,
  shared-read propagation/mode changes, `ajax/assign.php`, preference changes and
  `RightsWatch`.
  Ajax endpoints act on the session user's rows only; `ajax/inbox.php`'s `read` and
  `read_item` actions verify `can(READ)` on non-deleted items before propagating shared
  reading; "Assume" uses GLPI's `canAssignToMe()`. CSRF: GLPI's own check on every POST
  (GLPI 11: its CSRF token, sent as `X-Glpi-Csrf-Token`; GLPI 12: `Sec-Fetch-Site`/`Origin`).
- Events are published by the plugin only; the server validates every batch (kinds, item
  types, field names, sizes) and drops malformed ones. Valkey itself is a trust boundary:
  whoever can write to it can forge sessions, grants and events. Keep it local, behind
  its `0660` socket and, if it also listens on TCP, an ACL or `requirepass`.
- A room is joined only with a grant the plugin wrote for that very item, and the plugin
  writes grants for its `enabled_itemtypes` only: the server follows that list. A room
  name is `<PHP class name>:<id>` (canonical id, at most 100 characters of class name,
  checked before it becomes part of a Valkey key); `[security] allowed_itemtypes`, when
  set, restricts the item types further (defense in depth).
- Valkey restarted without persistence: sessions and grants are gone. The server closes
  the sockets as revoked (sweep); a tab then makes one GLPI request
  (`ajax/session.php`): GLPI, which still knows the user, issues a new token (logged out:
  refused, the tab stays disconnected), and grants are asked again through
  `ajax/grant.php`, so GLPI decides again on every item. At most one such request per
  tab every 30 s.

## Single editor

Taking the fields lock requires the grant flag `update` computed by GLPI
(`canUpdateItem()`); a connection can only renew or release its own lock, and can take
another's only when that holder's tab is inactive or gone. The lock is advisory: it does
not replace GLPI's rights checks on save.

## Live timeline and solutions

Timeline items are never sent over the WebSocket: each browser reloads its ticket tab from
GLPI, in its own session, and merges the timeline entries GLPI rendered for it. A second
solution is refused by GLPI itself (plugin `pre_item_add`, serialized per item with
MariaDB `GET_LOCK`), whatever the browsers do.

## Shared drafts

A draft's HTML comes from another user's editor: followers render it in an
`<iframe sandbox>` (no scripts, opaque origin) whose CSP forbids any load, so it can
neither run code in their page nor reveal them to a remote host. Before a taken-over,
handed-off or resumed draft is inserted into TinyMCE, the client passes its HTML through a
strict allowlist sanitizer (`client/src/draft-sanitizer.ts`: `DOMParser` with a zero-regex
character-level fallback) that strips dangerous elements, inline event handlers, CSS
`url()`/`@import`, unsafe link schemes (`javascript:`, `data:`, protocol-relative `//`) in
`<a href>`, and external or GET-CSRF `<img src>` URLs (allowing only safe inline image
data URLs, GLPI document paths, and GLPI `@mention` `<span>` attributes
`data-user-mention="true"` and numeric `data-user-id`), defending against mutation XSS
(mXSS).
Browser-side draft backups, cross-tab channels (`localStorage`, `BroadcastChannel`), and
the `SharedWorker` multiplexer name (`realtime-worker.js`) are scoped by the active GLPI
user, interface, and profile (`<meta name="glpi-realtime-user">`, failing closed to direct
WebSockets when unscoped) so switching profiles or accounts in a shared browser profile
never leaks drafts, WebSocket sessions, or cached room/inbox/timeline data.

The server checks the writer's and each follower's grant flags (including live checks on
`draft_watch`, `draft_handoff` and queued deliveries), as for a private answer whatever
the "Private" box says: it is often ticked after the text is typed, and what was pushed
cannot be taken back. Requesters (who may add followups but not see private ones) neither
follow nor share drafts; drafts are capped at 48 KiB (at most 8 per item) and expire after
24 h (`drafts.ttl_secs`) after their last change. Pasted images attached to a draft are
strictly limited to `image/png`, `image/jpeg`, `image/gif` and `image/webp` (never
`image/svg+xml`), verified by magic bytes after base64 decoding, capped at 256 KiB decoded
and 8 images per draft (at most ~2 MiB per draft in Valkey, expiring after
`drafts.ttl_secs` and deleted on `draft_end`). Uploading an image before the first `draft`
frame creates a short-lived 60 s slot reservation bound to the uploader's connection
(still enforcing the 8-draft room cap) that is promoted to `drafts.ttl_secs` on the first
write, preventing pre-draft image poisoning or room-slot lockout. Plan Valkey memory
accordingly on large deployments or lower `drafts.ttl_secs` if memory is tight.

## Rights changes during a session

Adding or removing a profile or a group to a user, or changing a profile's rights, deletes
every grant of that user's sessions (indexes `rt:us:{uid}`, `rt:gs:{hash}`), invalidates
their bell cache (`rt:ic:{uid}`), and tells their open tabs to regrant (only theirs).
Deactivating, trashing or purging a user revokes their sessions: the server closes their
connections.

Access to the plugin (`Access::allowed()` on GLPI requests and `Access::check()` on plugin
pages and AJAX endpoints, combining the active profile's `plugin_realtime` right in
Administration > Profiles > Realtime with the optional `allowed_groups` setting) is
checked on every GLPI request: a session that loses access has its token revoked (the
server closes its connections), gets no new one, no grant, and a 403 from the plugin's
pages and AJAX endpoints. It decides who has the plugin, not what anyone may see: every
item is still checked by GLPI's own rights.

## Saving the fields

The fields form carries the item's `date_mod` and canonical state fingerprint as displayed;
GLPI (plugin `pre_item_update`) refuses to save it if the item changed meanwhile, and
tells the user who changed it. Mutations performed earlier within the same PHP request
(such as another plugin adding an actor right before submitting the serialized item form)
snapshot the pre-mutation state once so the guard still rejects genuine concurrent edits
without self-conflicting. This holds even for a browser without the client or a lock taken
over.

## Anonymized support agents

When the entity anonymizes agents for self-service users, the plugin computes how each
agent appears to them (GLPI's generic name or nickname, neutral initials, no picture).
The server applies it to every frame sent to a self-service session of such an entity
(presence, authors, lock holders, draft writers) and strips it from every other frame;
`InboxStore::names()` applies the same anonymization to actor names returned by
`ajax/inbox.php`.

## Values displayed in other users' pages

Names and avatars travel from one user's session to others' pages. Names are inserted as
text only (`textContent`, `aria-label`). Avatar pictures must be same-origin relative
paths made of a restricted character set (no quote, parenthesis, backslash or space, no
`//`), colors must be `#hex`: checked by the server and again by the client before being
used in `style`. User cards come from GLPI itself (`GET /User/InfoCard/{id}` on GLPI
12.0.4+ and 13, enforcing `User: READ` and entity scope without requiring
reauthentication, with fallback to `POST ajax/comments.php` on GLPI 11 and
12.0.0–12.0.3).

## Reports about GLPI's pages

A browser that does not find in GLPI's page what a feature decorates tells the plugin
(`ajax/anchors.php`, logged-in users with the plugin's right): which feature, the CSS
selectors it missed, the page's path. The plugin accepts only its known features and
selector-like strings, keeps the last report per feature a week in Valkey (`rt:anchors`),
and shows it as a warning of its checks. A user can thus put a misleading warning there,
nothing more.

## SLA Tribunal (3D hub)

The hub's mini-game gives no right a technician does not already have.

- **GLPI decides the group, the ticket and the match** (`ajax/tribunal.php`, central
  interface, logged-in users with the plugin's access). The group is one tickets can be
  assigned to, shared by the players through direct membership. The ticket is chosen in
  the session of the player whose request creates the match: open, overdue, its group
  assigned, no technician assigned, and readable there. In every other player's `state`,
  a ticket that player cannot read has no title and no time to resolve ("classified").
  The match and lobby state live in Valkey (`rt:trib:*`) with short TTLs.
- **Nobody can assign a ticket to someone else.** Only the loser GLPI recorded may
  accept. With `tribunal_assign` off (the default), accepting only gives the ticket's
  link, changes nothing in GLPI and may be repeated. On, the assignment happens in the
  clicking user's own session, with `assign.php`'s rules: `can(READ)`, `canAssignToMe()`,
  access to the ticket's entity, and the ticket still eligible; the match is marked
  accepted before assigning, so the assignment and the notification happen at most once
  (a refusal releases the mark, and the loser may try again). The comic notification goes to the group's members through the
  plugin's bell, never as a GLPI followup, so requesters never see it.
- **The game itself is played by the browsers and can be cheated.** The server only
  relays bounded, rate-limited and ephemeral `world_game` frames among `"World:0"`
  subscribers, with the same anonymised identity as `world_peer`. It stores nothing and
  runs no game logic.
- **The verdict is the referee's word.** The referee is the lowest user id among the
  players, or the next one when the referee is gone. GLPI accepts a verdict only from a
  player of the match, naming a player, and only from the lowest id once the `absent`
  players are left out. That absence is asserted by the client: a dishonest client can
  claim the referee is gone and send the verdict itself. At most, it names a loser, who
  still has to click "I accept my mission" in their own session. Nobody can assign a
  ticket to someone else.
- **Test-only hook.** The end-to-end tests impose the game and the seed with
  `tribunal_force`. That value is read only when the test plugin `rtseed` is active
  (`e2e/env/rtseed`, which neither `deploy/install.sh` nor a release archive contains),
  and only from that plugin's own configuration context (`plugin:rtseed`). On any other
  GLPI, the game and the seed are always drawn with `random_int()`.

## Abuse limits (per instance)

Connections per user and per instance, message size, rooms per connection, watched drafts
per room and connection, token buckets per connection and per user (covering both text
and rejected binary frames), disconnection after repeated violations, idle timeout,
bounded outbound queue (slow clients are dropped and their writer task aborted), handshake
rate limit in nginx.

## Process isolation

systemd sandbox: dedicated user, no capabilities, read-only system, no home, private
`/tmp` and `/dev`, W^X memory, syscall filter, only UNIX/INET sockets. The socket is
`0660`, owned by the web server's group (`listen.group`): only it can connect.

## Known limits

- Anonymized agents are computed with the agent's own active entity (GLPI uses the
  viewer's): with different settings per entity, the agent's entity decides.
- During the regrant window (≤ 30 s) a member who lost access still appears in others'
  presence lists until removed or expired, but receives no further presence updates,
  events, draft frames, or list-watch notifications.
- On GLPI 12, private `Document_Item` attachments enforce private visibility; on GLPI 11
  (where documents have no private flag), documents attached to the item are announced to
  every reader of the ticket (kind and id only).
- Logout revocation relies on `post_init` running for `/front/logout.php` (verified by the
  end-to-end tests, on GLPI 11.0 and 12.0); the session TTL is the fallback.
