# Protocol v1

One upstream WebSocket per browser profile via `SharedWorker` (`realtime-worker.js`),
multiplexing open tabs with virtual per-tab `conn` identifiers (`${realConn}:${portId}`)
and transparent direct WebSocket fallback (one WebSocket per tab when `SharedWorker` is
unavailable or blocked by CSP): `wss://<glpi-host>/ws`. On `pagehide` / `pageshow`
(`bfcache` transitions), tabs cleanly detach and re-attach without leaking stale presence
or locks.

## Handshake

| Check | Failure |
|---|---|
| `Origin` header is in `security.allowed_origins` | `403` |
| Cookie `glpi_rt` holds a 64-hex token whose `sha256` is a live `rt:s:{hash}` key | `401` |
| Fewer than `max_connections_per_user` connections for this user | `429` |
| Fewer than `max_connections` on this instance, not draining, Valkey reachable | `503` |

The cookie is set by the plugin (HttpOnly, Secure, SameSite=Strict, `Path=/ws`): the
browser sends it automatically, JavaScript never reads it.

## Text frames (JSON)

Every message carries `"v": 1`. A client may add an integer `"id"`, echoed in the reply.

### Client → server

| `t` | Fields | Reply |
|---|---|---|
| `sub` | `room` (`"Ticket:42"`, `"Change:7"`, `"Computer:3"`, `"Glpi\\CustomAsset\\ServerAsset:4"`: a PHP class name and a canonical id; restricted by `security.allowed_itemtypes` when set) | `subscribed` or `error` |
| `unsub` | `room` | `unsubscribed` |
| `ping` | — | `pong` |
| `activity` | `active` (bool) | none; presence lists change for the other members |
| `lock` | `room`, `force?`, `scope?` (`fields`, `solution`), `reason?` (`solution`, `pending`) | `lock` (see [Single editor](#single-editor)) |
| `unlock` | `room`, `scope?` | `lock` |
| `draft` | `room`, `kind` (`followup`, `task`, `solution`), `draft_id?` (default `"default"`), `html`, `private?`, `meta?` | none, or `error` `locked` / `too_large` / `too_many_drafts` / `bad_request` / `forbidden` |
| `draft_patch` | `room`, `kind`, `draft_id?`, `base_rev`, `prefix`, `suffix`, `insert`, `private?`, `meta?` | none, or `error` `bad_request` (stale `base_rev` or invalid UTF-8 offsets) / `locked` / `too_large` / `forbidden` |
| `draft_end` | `room`, `kind`, `draft_id?` | none |
| `draft_watch` | `room`, `kind`, `draft_id?`, `on` | `draft` (current content) when `on` |
| `draft_take` | `room`, `kind`, `draft_id?` | `draft` (now ours) or `error` `locked` |
| `draft_request` | `room`, `kind`, `draft_id?` | none; `draft_request` delivered to the active writer |
| `draft_handoff` | `room`, `kind`, `draft_id?`, `to_conn?` | none; transfers to `to_conn` or opens handoff |
| `draft_image_put` | `room`, `kind`, `draft_id?`, `image_id`, `mime`, `data` (base64) | `draft_image_ok` or `error` (`too_large`, `too_many_drafts`, `bad_request`, `forbidden`, `locked`) |
| `draft_image_get` | `room`, `kind`, `draft_id?`, `image_id` | `draft_image` (`mime`/`data` or `null`) or `error` |
| `watch` | `rooms` (list of items, replaces the previous set) | `watching{rooms}`: those with a `read` grant (max `limits.max_watched_rooms`) |
| `compose` | `room`, `kind` (`followup`, `task`, `solution`, `validation`, `document`) or `null` | none; presence lists change |
| `world_move` | `x`, `y`, `z`, `yaw`, `emote?` (`wave`, `coffee`, `alert`, `celebrate`) | none; broadcasts `world_peer` to other `"World:0"` subscribers (min 50 ms throttle) |
| `world_game` | `m` (match id, 1 to 16 lowercase hex), `k` (`ready`, `tag`, `seat`, `answer`, `spin`, `verdict`), `a` (at most 4 integers in `[-1000000, 1000000]`) | none; broadcasts `world_game_peer` to other `"World:0"` subscribers (token bucket: burst 3, one per 100 ms), or `error` `forbidden` (`not subscribed`) / `bad_request` (`invalid game event`) |

A `sub` succeeds only if GLPI wrote a grant `rt:g:{hash}:{room}` with `read=1` for this
session (the plugin does it when the item is displayed, or through `ajax/grant.php`).
A `sub` on a room already joined re-reads the grant: it refreshes the flags, or, when the
grant is gone, removes the connection from the room and answers `forbidden`.

### Server → client

| `t` | Fields | When |
|---|---|---|
| `hello` | `conn`, `user{id,name}`, `ping_interval`, `lock_ttl` | right after the handshake |
| `subscribed` / `unsubscribed` | `room` | replies |
| `unsubscribed` | `room`, `reason: "forbidden"` | the server removed the subscription (unanswered `regrant`) |
| `pong` | — | reply |
| `error` | `code`, `message` | see codes |
| `bye` | `reason` | just before the server closes |
| `presence` | `room`, `users[{id,name,since,active,avatar?,composing?}]` | after `subscribed`, then whenever the list changes |
| `event` | `room`, `kind`, `by{id,name}`, `item{type,id}?`, `fields[]?` | something changed on the item |
| `regrant` | `room` | rights on the item may have changed |
| `changed` | `room` | to list pages following the item (`watch`): it changed; no content |
| `lock` | `room`, `scope`, `holder{conn,id,name,since,avatar?,reason?}` or `null` | after `subscribed`, on change, reply to `lock`/`unlock` |
| `draft` | `room`, `kind`, `draft_id`, `draft{writer,html,private,meta?,updated,rev,handoff_open}` or `null` | to followers, on each change, and to the new writer on `draft_take` / targeted `draft_handoff` |
| `draft_info` | `room`, `kind`, `draft_id`, `writer` or `null`, `private`, `updated`, `away`, `rev` | to members allowed to follow it, after `subscribed` and on change |
| `draft_request` | `room`, `kind`, `draft_id`, `by{id,name,conn}` | to the active writer when an allowed member asks for the hand |
| `draft_image_ok` | `room`, `kind`, `draft_id`, `image_id` | reply to `draft_image_put` |
| `draft_image` | `room`, `kind`, `draft_id`, `image_id`, `mime` or `null`, `data` or `null` | reply to `draft_image_get` |
| `notification` | `nid`, `kind`, `room`, `by{id,name}`, `alert` | the user's notifications changed |
| `world_peer` | `conn`, `user{id,name,avatar?}`, `x`, `y`, `z`, `yaw`, `emote?` | another subscriber moved or emoted in `"World:0"` (ephemeral, never echoed back) |
| `world_game_peer` | `conn`, `user{id,name,avatar?}`, `m`, `k`, `a` | another subscriber's mini-game event in `"World:0"` (ephemeral, never echoed back) |
| `resync` | — | events, list changes or notifications may have been lost (see [Lost messages](#lost-messages)) |

Self-service sessions of entities that anonymize support agents receive agents' names
and avatars anonymized in every frame (see the security model).

Error codes: `bad_request`, `unsupported_version`, `forbidden`, `rate_limited`,
`too_many_rooms`, `locked`, `too_large`, `too_many_drafts`, `internal`.

## Presence

**List pages** (search results of tickets, changes, problems) show who is on each row: the
client asks GLPI for grants on the displayed rows (`ajax/grants.php`, `READ` checked per
item), then sends `watch`. It receives `presence` for those items without being listed in
them, and without events, locks or drafts; instead, `changed{room}` when one of them changed
in a way anyone who may read it sees (an event without `vis.right`: fields, status, actors,
solution, public documents; not followups, tasks, approvals, or GLPI 12 private documents,
whose visibility needs more than `read`; never on a regrant). The client marks the row and offers to refresh the list.

`presence` lists everyone currently subscribed to the room, **one entry per user**
(several tabs count once), ordered by arrival (`since`, Unix seconds). It includes the
recipient: clients hide their own user id.

- `active`: the user is active on at least one tab — visible, focused (focus inside an
  iframe such as the rich-text editor counts) and used within the last 5 minutes.
  Clients send `activity` only when their state changes (after 200 ms of stability) and,
  after a reconnection, before subscribing if they are inactive (the server assumes
  active for a new connection).
- `avatar`: `{picture, initials, color, fg}` computed by the plugin with GLPI's own
  functions (picture thumbnail, else initials on the user's color, or the default
  picture when the entity disables initials). `picture` is a same-origin path or empty.
  The server re-validates every field (relative path with a restricted character set,
  `#hex` colors, at most 4 alphanumeric initials) and the client checks them again.
- Hovering an avatar shows GLPI's user card (`GET /User/InfoCard/{id}` on GLPI 12.0.4+
  and 13, falling back to `POST ajax/comments.php` on GLPI 11 and 12.0.0–12.0.3; GLPI's
  rights apply).
- A connection that subscribes always receives the list.
- Other members receive it only when it changes (arrival, departure, expiry).
- Server side, each connection is a field of the Valkey hash `rt:p:{room}` with a 45 s
  field TTL refreshed every 15 s, so entries of a crashed instance disappear by themselves.
  Changes are announced on `rt:pc` to every instance.

## Item events

Published by the plugin from GLPI's item hooks, once per item at the end of each GLPI
request (web, API, cron, mail collector), on the Valkey channel `rt:ev`. **No content**:
clients show "Bob added a followup" and the user reloads from GLPI.

| `kind` | `item` | Seen by members with |
|---|---|---|
| `item.update` (+ `fields`: changed field names), `item.delete`, `item.restore`, `item.purge` | — | `read` |
| `followup.add` / `.update` / `.delete` | `ITILFollowup` | public: `see_public_followup`; private: `see_private_followup`; always the author |
| `task.add` / `.update` / `.delete` | `TicketTask` | public: `see_public_task`; private: `see_private_task`, or `see_private_task_groups` and a member of the technician group; always the author and the technician |
| `solution.add` / `.update` | `ITILSolution` | `read` |
| `validation.add` / `.update` / `.delete` | `TicketValidation` / `ChangeValidation` | `see_validation`; always the requester, the validator, and members of the target group |
| `document.add` / `.delete` (attached to the item itself) | `Document` | public: `read`; private (GLPI 12): `see_private_document` or author |
| `actor.add` / `.update` / `.delete` | — | `read` |

`by.id` is 0 for automatic actions. Rules mirror GLPI's `canViewItem()`; flags come from the
session's grant and groups from the session key, both written by GLPI.

### Regrant

A batch may carry `sessions` (token hashes): the regrant then concerns those sessions
only (their user's profile, groups or rights changed), the other members keep their
grants and keep receiving events.

Removing or changing an actor, or moving the ticket to another entity, may remove
someone's access. The plugin then deletes **every** grant on the item (index
`rt:gi:{room}`) and marks the batch `regrant`. Each member receives `regrant` and from then
on no event for that room. The client waits a short random jitter (up to 3 s), calls
`ajax/grant.php` (GLPI rewrites the grant, or deletes it if `READ` is now refused) and
sends `sub` again: `subscribed`, or `forbidden` and the connection leaves the room.
Without a new `sub` within `events.regrant_timeout_secs` (30 s), the server sends
`unsubscribed{reason: forbidden}`.

### Lost messages

Valkey's pub/sub keeps nothing: what the plugin (or another server instance) publishes
while a server's subscriber reconnects to Valkey is lost, and so is what overflows a
subscriber's buffer when the server falls behind a burst (`valkey.pubsub_buffer`
messages, 4096 by default). The server notices both (metrics `rt_pubsub_reconnects_total`
and `rt_pubsub_lagged_total`, a log line) and, once subscribed again:

- reads presence, locks and drafts of its rooms again from Valkey and sends what changed
  (`presence`, `lock`, `draft` / `draft_info`);
- sends `resync` to every connection: item events, list changes and notifications cannot
  be replayed. The client shows the "Refresh" banner on the items it displays (whatever
  it already listed stays), marks a list page as possibly out of date, and reloads the
  bell;
- reads each connection's grants again: a grant GLPI deleted meanwhile (a `regrant` that
  was lost) is handled as a `regrant`, and if the user kept `read` but lost edit, solution,
  or draft rights, any unauthorized locks they hold are released and any unauthorized
  active drafts are opened for handoff (`away: true`), retrying automatically if Valkey
  fails transiently.

A client that does not know `resync` ignores it (unknown types are ignored).

The same loss happens to a tab whose own WebSocket drops (network, server restart): what
was published while it reconnected never reaches it. The client handles it as a `resync`
of its own, once it is subscribed again to every item it shows (or at `hello` when it
shows none); not on the tab's first connection.

To protect GLPI (PHP-FPM and MariaDB) from a thundering herd when thousands of tabs
recover together after a server or Valkey restart, the client spreads recovery AJAX calls
with bounded random jitter (`client/src/backoff.ts`): up to 5 s on top of the 250 ms
debounce for bell reloads (`ajax/inbox.php` on `resync` or reconnection `hello`), and up
to 3 s for grant recomputation (`ajax/grant.php`) and session refresh (`ajax/session.php`).
Initial page load and live notifications are not delayed.

## Single editor

One person at a time edits an item's **fields**: the fields panel (`form#itil-form`:
status, urgency, category, actors…), its Save button, and the title/description of the
main item. The timeline (followups, tasks, solutions) is not locked.

- The client sends `lock` on the first edit (focus, typing, opening a dropdown), then every
  `lock_ttl / 3` seconds while editing; `unlock` after a minute without input when nothing
  is unsaved. Saving reloads the page: the connection closes and the server releases the
  lock. A lock that is not renewed expires after `locks.ttl_secs` (30 s).
- **Answers that change the status hold the fields too.** Writing a solution, or a
  followup/task with *Put on hold* checked, takes the fields lock with
  `reason: "solution"` (needs `solve`) or `reason: "pending"` (needs `add_followup` or
  `add_task`, plus at least one technician right: `update`, `solve`, `add_task`, or
  `see_private_followup`). Others see the fields locked and why (no take over); and while someone
  else edits the fields, the Solution button is disabled and *Put on hold* is unchecked.
- Taking the lock needs the grant flag `update`, and no pending `regrant`
  (`forbidden` otherwise). `force: true` takes it from a holder whose tab is inactive
  (presence) or who left the item; otherwise the reply names the current holder.
- Stored in `rt:l:{room}` (JSON holder, TTL), taken and released atomically (Lua) so that
  a connection only renews or releases its own. Changes are announced on `rt:lc`.
- Others see the fields disabled and who edits ("Take over" when the holder is inactive).
  After an `event` changing the fields (`item.*`, `actor.*`) by anyone else, the page
  stays read-only until refreshed, so nobody saves values older than GLPI's; the holder
  gets a warning instead.
- The lock is **advisory**: GLPI still accepts any update its rights allow (API, mail
  collector, a browser without the client). GLPI's own item lock (*Lock items*), when
  enabled, removes the Save button: the client then does nothing.

## Live timeline

- **Who is writing.** Opening one of GLPI's answer forms (`#new-{Class}-block`) sends
  `compose{kind}`; closing or submitting it sends `compose{null}`. The kind travels in the
  presence entry of the connection (same TTL, same cleanup), and other members show a
  placeholder ("Alice is writing a followup…") where new items appear, in their own
  timeline order.
- **New items.** On `followup.*`, `task.*`, `solution.*`, `validation.*`, `document.*`
  events, the client fetches the ticket tab again (`data-glpi-ajax-content`, rendered by
  GLPI for this user, rights included) and merges its timeline: new entries inserted next
  to their neighbours, edited ones replaced, deleted ones removed. Entries being edited and
  the answer forms are never touched. Nothing of the content travels on the WebSocket.
- **One solution at a time.** Opening the solution form takes the `solution` lock (grant
  flag `solve`), renewed like the fields lock. Meanwhile, and once a solution was proposed
  by someone else, the Solution button is disabled for the others. GLPI enforces it: the
  plugin's `pre_item_add` on ITILSolution refuses a solution when the item already has one
  that is not refused, under a MariaDB `GET_LOCK` so that two simultaneous saves cannot
  both pass.

## Shared drafts

Multiple shared drafts per item, keyed by `kind` (`followup`, `task`, `solution`) and
`draft_id` (1–32 ASCII `[A-Za-z0-9_-]`, optional on client messages and defaulting to
`"default"`), up to 8 active drafts per room (`too_many_drafts` beyond). Written in
GLPI's own editor (TinyMCE): the writer's client sends `draft` as they type (pasted
images uploaded separately via `draft_image_put` and replaced with placeholders), with optional `meta` (at most 16 string pairs, keys ≤ 64 bytes, values
≤ 256 bytes); the first write makes it the writer and increments `rev`, others get
`locked` and keep a personal draft. Once `draft_info` confirms `rev`, subsequent edits
that keep a significant prefix/suffix unchanged may send an incremental `draft_patch`
(`base_rev`, UTF-8 byte `prefix` / `suffix` lengths, and `insert` replacement); the server
checks `base_rev` atomically in Lua and rejects stale or misaligned patches with
`bad_request`, upon which the client falls back seamlessly to a full `draft`.

- Sharing, following, requesting and taking over need the grant flag `add_followup`,
  `add_task` or `solve`, plus `see_private_followup` / `see_private_task` for followups
  and tasks, whatever `private` says: an answer may become private until it is sent, and
  what was pushed cannot be taken back. Without them, `draft` is answered `forbidden` and
  the client keeps a personal draft.
- Members allowed to follow it get `draft_info` (metadata only: who writes, `private`,
  `updated`, `away`, `rev`; no content). "Join" sends `draft_watch`; followers receive
  `draft` on each change and show it read-only in a sandboxed frame (no script, no remote
  load).
- `draft_take` makes the caller the writer when the writer's tab is inactive or gone, when
  handoff is open (`away: true` in `draft_info`), or when the caller is the same user
  (reclaiming their own draft after a reload or from another tab); the server also
  unwatches the caller on that draft so their subsequent edits are not echoed back as
  watcher frames. The reply carries the text, which opens in the caller's own answer form,
  and the former writer is told someone took it over.
- `draft_request` lets an allowed member ask the active writer for the hand: the writer's
  connection receives `draft_request{room, kind, draft_id, by{id, name, conn}}`.
- `draft_handoff` lets the active writer hand off voluntarily: with `to_conn` (an allowed
  member in the room), ownership transfers atomically, the recipient is unwatched on that
  draft, and they receive `draft`; without `to_conn`, `handoff_open` is set so `away`
  becomes `true` and any allowed member may take over immediately.
- Submitting or closing the form sends `draft_end` (the same user may also discard their
  own abandoned draft when `away` is `true`). Drafts are stored in
  `rt:d:{room}:{kind}:{draft_id}` (and indexed in `rt:dl:{room}` with field TTL) for
  `drafts.ttl_secs` (86 400 s / 24 h by default), written atomically (Lua).
- **Pasted images**: when the editor contains `data:image/(png|jpeg|gif|webp);base64,...`
  images (≤ 256 KiB decoded, at most 8 unique images per draft; SVG is never accepted), the
  writer uploads each unique image once via `draft_image_put` (keyed by a deterministic
  lowercase hex `image_id` of 16–64 chars) and replaces the `<img>` in the shared HTML
  with `<img data-glpi-rt-img="{image_id}" alt="image">` so keystrokes stay lightweight.
  The server verifies the MIME type, decoded size and magic bytes, stores the image in
  `rt:di:{room}:{kind}:{draft_id}:{image_id}` (indexed in `rt:dil:{room}:{kind}:{draft_id}`
  with TTL `drafts.ttl_secs`) and deletes all attached images on `draft_end`. An image
  uploaded before the first `draft` frame reserves a room slot bound to the uploader's
  connection for 60 s (enforcing the 8-draft room limit) and is promoted to
  `drafts.ttl_secs` when the first `draft` write commits. Followers
  and taking-over writers fetch images on demand via `draft_image_get` (same grant check).
  Regular messages remain capped at `limits.max_message_bytes` (64 KiB); only
  `draft_image_put` / `draft_image` frames may use up to 384 KiB on the wire.
- The content is never logged. Rights are those of the grant GLPI wrote for each session.

## Notifications

Personal notifications ("bell", Notifier+ feature set) are **stored by GLPI** in
`glpi_plugin_realtime_notifications` and **read from GLPI**: the bell calls
`ajax/inbox.php`, which loads every item and checks `READ` in the user's session before
returning its title, status or requester. The WebSocket only says *"your bell changed"*.

The plugin publishes on `rt:ev`, without `room` when no item event goes with it:

```json
{"by":{"id":7,"name":"Alice"},"notify":[{"to":[9,12],"kind":"assigned","item":"Ticket:5"},
                                        {"to":[7],"kind":"inbox","sync":true}]}
```

Every connected tab of each recipient receives `notification{nid, kind, room, by, alert}`
and refreshes its bell (coordinated across tabs in the same browser profile by a single
leader tab—excluding `front/notifications.php`—which fetches `ajax/inbox.php` once and
broadcasts the response over `BroadcastChannel`). `alert: true` only in the recipient's
active tabs (all of them when none is active): the leader tab plays the chime and shows
the desktop notification depending on the user's preferences. `sync` (read
in another tab, preferences saved) never alerts and reaches the author's own tabs; its
`kind` is `inbox` and `room` is empty. The author of a change is never notified of it.

| Event (`kind`) | Recipients |
|---|---|
| `created` | actors of a new ticket/change/problem; **unassigned**: every technician of its entity (no row stored, the "New" queue is computed when the bell is read) |
| `assigned` | assigned user, members of the assigned group (subgroups when membership is recursive), project task team member |
| `commented` | public followup: every actor and "others"; private: assigned technicians only |
| `task_added` | public task: actors and "others"; private: assignees; always the task technician |
| `solution` / `solution_refused` | actors and "others" / assigned technicians (replaces `status_changed`) |
| `status_changed`, `updated` (`detail.fields`) | actors and "others" |
| `validation_asked` / `validation_done` | approver (user or group members) / assigned technicians with validation rights and the validation requester |
| `transferred` | entity changed: actors, or technicians of the new entity when unassigned |
| `mentioned` (`detail.in`: `description`, `followup`, `task`, `solution`, `validation`) | users newly mentioned ("@name", GLPI's rich text mentions), subject to visibility rules (private followups require `followup` `SEEPRIVATE` on the item's entity; private tasks require `task` `SEEPRIVATE`, the task technician `users_id_tech`, or members of `groups_id_tech` with `task` `SEEPRIVATEGROUPS`; validations require the validation requester, target approver(s), or central `TicketValidation`/`ChangeValidation` rights on the item's entity); the user's *When I am mentioned* preference |
| `actor_added` (`detail.role`: `requester`, `observer`) | the user added as requester or observer, members of the group added; not when the item was just created, assigned to them or mentions them (that says it) |
| `document_added` | a document attached to the item itself (one in a followup is `commented`): actors and "others"; private (GLPI 12): assigned technicians with `document` `SEEPRIVATE` right; not when something else of the same request says it |
| `pending_added` (`detail.reason`: its name) / `pending_removed` | pending reason set / lifted: actors and "others" (replaces `status_changed`; a reason replaced is `pending_added`, one lifted by a solution is `solution`) |
| `followup_updated`, `followup_deleted`, `task_updated`, `task_deleted` | like a new followup or task (private: assigned technicians); a task's content, state, dates or duration; none when the item itself is purged; the user's *Followups and tasks edited or deleted* preference |
| `planning_recall` (`detail.when`: Unix seconds, `detail.task`: `TicketTask:12`...) | GLPI's planning reminder of a task (ITIL tasks: on their item; project tasks), to whoever set it, once its time came (up to a day late), once; checked by the `slaalert` task, whether GLPI's own notifications are on or not; published with author 0 |
| `validation_reminder` (`detail.validation`, `detail.n`) | an approval still waiting after its entity's *Approval reminder* interval: its approver (user, or the group's members), once per interval elapsed (within a day of it); checked by the `slaalert` task; published with author 0 |
| `ttr_soon` / `ttr_late` (`detail.ttr`: Unix seconds) | tickets, not solved or closed: assigned users and members of assigned groups, within their *Time to resolve* preference before it (30 min, 1 h by default, 4 h, or never) / once passed (up to a day late); once per time to resolve; checked every 5 minutes by the `slaalert` task; published with author 0 (GLPI's own alert, never withheld) |
| `sla_tribunal` (`detail.loser`: user id) | 3D hub SLA Tribunal verdict accepted with `tribunal_assign` enabled: members of the match's group (channel `group`, never folded, never creates a GLPI followup) |

**Folding** (`InboxMerge`): a notification joins the recipient's **unread** one of the
same family on the same item instead of adding a row; that row takes the latest date,
author and channel. Read ones are never touched: what comes after reading is a new row.

| Family | Folded |
|---|---|
| `commented` + `followup_updated`, `task_added` + `task_updated` | counted (`detail.count`); a new one says more than an edit, and an edit of an unread new one adds nothing |
| `followup_deleted`, `task_deleted`, `document_added` | counted |
| `updated` | every field changed since (`detail.fields`) |
| `status_changed` (`detail.from`: the status left) | the latest status; **back to the one the user knew: the notification goes** |
| `pending_added` / `pending_removed` | put on hold and lifted (or the reverse) before reading: the notification goes; another reason: the latest |
| `actor_added` | same role only |

A folded row lists its authors in `detail.actors` (the latest 5). Never folded: approvals,
assignments, mentions, solutions, creations, transfers, reminders. A notification that
cancels one is not pushed as such: the recipient's tabs refresh silently (`sync`).

"Others": technicians with the `STEAL` right on tickets (or `READALL` on changes and
problems) on the item's entity who enabled *Notify others*.
Queues are computed per reader: **New** (nobody assigned), **Mine**, **Team** (one of my
groups), **Observed**, **Requested**, **Others**, **Resolved**, **Closed** (or one
**Ended** tab). Opening an item marks
its notifications read. Rows are removed when the item is trashed or purged, or for a user
who is no longer an actor; a daily task purges read rows after 30 days and rows of inactive
users.

**Unread in the timeline**: `glpi_plugin_realtime_reads` keeps when each user last
displayed each ticket, change or problem. The item's form (`post_item_form`) prints, before
recording the visit, `<span hidden data-glpi-realtime-unread='["ITILFollowup:12",
"TicketTask:3", "Document_Item:7", "TicketValidation:2:validation-answer", ...]'>`: the
timeline entries others added since (keys as GLPI's timeline names them: `data-itemtype`,
`data-items-id`, `data-item-action`; at most 100). Only ids: the client marks the entries
GLPI chose to show this user, and ignores the others. A first visit starts at the user's
oldest unread notification on the item; without one, nothing is marked. List rows are
marked from the bell's list (unread items), without another request.

**Shared reading** (`SharedRead`): per entity (Administration > Entities > Realtime:
inherited from the parent, shared, per user, or each user's choice: their *Shared
reading* preference; the root entity, when not set, leaves the choice to each user). The
item's entity decides. When a technician in shared mode reads notifications of an item
(opens it, clicks it in the bell, marks it or a tab read), the same notifications (same
events) of the other technicians in shared mode are read too, and an unassigned ticket
that was in the reader's "New" queue leaves theirs; their tabs refresh (`sync`). Only
what the reader had: the author of a change, who has no notification of it, reads nothing
for the others by displaying the item again. Never shared: mentions, approvals asked of
one person and their reminders, planning reminders, self-service users' notifications,
and the timeline's "new since your last visit".

The self-service interface shows a single-tab ("All") bell (without queues, "Assume", or
shared reading), and falls back to live toast notifications for each `alert` if the bell
cannot load.

## 3D Tech Hub (`World:0`)

The interactive 3D Tech Hub (`plugin/front/world.php`) uses the dedicated virtual room
`"World:0"` (exact key only; any other `World:<id>` is rejected with `bad_request`). It is
authorized identically to item rooms via a session grant `rt:g:{hash}:World:0` (`read=1`)
written by GLPI for central-interface technicians and revoked automatically on logout or
profile switch.

- Subscribing to `"World:0"` is allowed regardless of `security.allowed_itemtypes`, emits
  standard `presence` updates (`rt:p:World:0`) on join/leave/disconnect, and rejects
  item-editing operations (`lock`, `unlock`, `compose`, `draft*`) and `watch`.
- Subscribers send ephemeral `world_move` frames (`x`, `z` finite in `[-64, 64]`, `y`
  finite in `[0, 16]`, finite `yaw`, optional `emote` in `wave` / `coffee` / `alert` /
  `celebrate`). The server enforces a minimum 50 ms broadcast interval (20 Hz max) in
  addition to normal inbound rate limiting and fans out a pre-encoded `world_peer` frame
  to every other `"World:0"` subscriber without writing anything to Valkey.
- Subscribers send ephemeral `world_game` frames for the hub's mini-games: a match id
  `m` (1 to 16 lowercase hex digits), a kind `k` (`ready`, `tag`, `seat`, `answer`,
  `spin`, `verdict`) and at most 4 integers `a`, each in `[-1000000, 1000000]`. The
  server only checks these bounds and relays them as `world_game_peer` (with the
  sender's `conn` and `user`, anonymized like `world_peer`) to every other `"World:0"`
  subscriber, through a token bucket per connection (a burst of 3 events, then one
  more every 100 ms, so 10 Hz sustained; events beyond it are dropped silently),
  without writing anything to Valkey. Game rules, and what the numbers
  mean, are the browsers' business; the server never interprets them. A sender not
  subscribed to `"World:0"` gets `forbidden` (`not subscribed`), an event outside the
  bounds `bad_request` (`invalid game event`).
- Clients degrade cleanly to solo exploration when the WebSocket is unavailable or an
  older server rejects `"World:0"` / `world_move`.
- The SLA Tribunal needs a server of the same version as the plugin: a server older
  than `world_game` (1.2.0 and before) answers it with `bad_request` (unknown message).
  The client remembers the ids of its `world_game` frames: an error on one of them
  never stops `world_move` (the avatar, its keepalives and the presence the referee
  relies on keep going). `bad_request` / `unsupported_version` turns mini-games off for
  the connection (the hub says "The Tribunal needs a newer server" and that client posts
  no verdict); `forbidden` (`not subscribed`, e.g. during a regrant) keeps the event
  queued until the next `subscribed`.

## Closing

| `bye.reason` | Close code | Client behaviour |
|---|---|---|
| `revoked` | 4001 | The GLPI session ended or changed, or Valkey lost it: ask GLPI (`ajax/session.php`, at most every 30 s); if it issued a new token, reconnect, else stay disconnected until the next GLPI page. Two handshakes refused in a row (401) are handled the same way. A room refused after a reconnection is granted again by GLPI (`ajax/grant.php`) once before being reported lost. |
| `shutdown` | 1012 | Reconnect with backoff (server restart). |
| `policy` | 1008 | Too many rate-limit violations. Reconnect with backoff. |
| `idle` | 1001 | No traffic (including pongs) for `idle_timeout_secs`. Reconnect. |
| `slow` | 1013 | Client too slow to read (its outgoing queue is full): dropped; the `bye` usually cannot reach it. Reconnect. |
| (none) | 1009 | Message larger than the wire limit (`max(max_message_bytes, 384 KiB)` when `max_message_bytes >= 64 KiB`, to allow `draft_image_put`; non-image frames between `max_message_bytes` and the wire limit receive `error` `too_large` while keeping the socket open). |

Reconnection delay: exponential from 0.5 s to 30 s with jitter (`client/src/backoff.ts`).

## Binary frames

Not used: rejected with `bad_request` and counted against the same per-connection and
per-user rate limits (`max_violations` closes with `policy` / `1008`) as text frames.
