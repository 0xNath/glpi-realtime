# Configuration

Two places, which must agree where they overlap (Valkey, key prefix, cookie name):

- **The server**: `/etc/glpi-realtime/config.toml`, from
  [`deploy/examples/config.toml.example`](../deploy/examples/config.toml.example), which
  describes every setting (including `[drafts] ttl_secs`, 86400 s / 24 h by default, and
  the optional `[metrics] listen` loopback endpoint for Prometheus/Dynatrace scraping).
  Each one can be overridden with an environment variable
  `GLPI_RT_<SECTION>__<KEY>` (e.g. `GLPI_RT_VALKEY__URL`).
- **The plugin**: **Setup > Plugins > Realtime**, "Settings". The page checks the values
  before saving them.

## Plugin settings

| Setting | Default | |
|---|---|---|
| `enabled_itemtypes` | tickets, changes, problems, projects, project tasks, computers, monitors, network devices, peripherals, phones, printers | the items with real-time features (see [Item types](#item-types)); a JSON list of class names |
| `valkey_socket` | `/run/valkey/valkey.sock` | Valkey's unix socket, or `host[:port]` (port 6379 by default); the server's `[valkey] url` |
| `valkey_db` | `6` | Valkey database; the server's `[valkey] db` |
| `valkey_username`, `valkey_password` | empty (no `AUTH`) | Valkey ACL user; the password is stored encrypted with GLPI's key |
| `key_prefix` | `rt:` | prefix of every Valkey key and channel; the server's `[valkey] key_prefix` |
| `cookie_name` | `glpi_rt` | the WebSocket session cookie; the server's `[security] cookie_name` |
| `ws_path` | `/ws` | the web server's location for WebSockets |
| `draft_ttl_minutes` | `1440` (24 hours) | shared draft expiration enforced by the `draftpurge` automatic action (5 to 43200 minutes; `0` disables automatic cleanup and relies solely on the server's `[drafts] ttl_secs`) |
| `feature_presence` | `1` (enabled) | presence avatars on items and active viewers on lists (`0` disables) |
| `feature_locks` | `1` (enabled) | single-editor advisory lock and server-side concurrency / one-solution guards (`0` disables) |
| `feature_timeline` | `1` (enabled) | live timeline updates, typing indicators, one-solution guard, and unread markers (`0` disables) |
| `feature_drafts` | `1` (enabled) | shared answer drafts (`0` disables; requires `feature_timeline`) |
| `feature_bell` | `1` (enabled) | notification bell, inbox page, desktop alerts, and self-service toasts (`0` disables) |
| `tribunal_assign` | `0` (disabled) | lets the SLA Tribunal mini-game of the 3D hub really assign a ticket to the sentenced technician (`1` enables); `bin/console config:set --context=plugin:realtime tribunal_assign 1` |
| `allowed_groups` | `[]` (all users with profile right) | optional JSON list of GLPI group IDs restricting plugin activation to their members (including recursive subgroups) |
| `valkey_timeout` | `0.05` | how long GLPI waits for Valkey on each call, in seconds; command line only |

From the command line (scripts, `valkey_timeout`), as the user running GLPI:

```bash
php bin/console config:set --context=plugin:realtime valkey_timeout 0.1
```

## Who has the plugin

Administration > Profiles > a profile > **Realtime**, "Use": the users of the profiles
with this right have the plugin (presence, live updates, single editor, drafts, the bell).
Installing or upgrading gives it to every existing profile; profiles created afterwards
start without it (copies keep the original's). Without it, GLPI behaves for that user as
without the plugin: no script in their pages, no WebSocket, no bell, no notification
recorded for them, and the single editor and "one solution at a time" do not apply to
their saves; what they do still reaches the users who have it. A change applies to open
sessions at their next GLPI request, without logging in again.

The right follows the user's active profile. Notifications are recorded for a user when
any of their profiles has it.

To try the plugin on a few people first, you have two complementary options (combinable):

- **By user group** (simplest for a pilot): in **Setup > Plugins > Realtime** ("Allowed
  groups", `allowed_groups`), select one or more GLPI groups. Only members of those groups
  (including subgroups when *Recursive membership* is enabled on the group) who also have
  the profile right get the plugin. Leave all unchecked to disable group filtering.
- **By profile**: remove the right from the profiles everyone uses, and give pilot users a
  copy of their profile (Administration > Profiles > a profile > Clone) that keeps it.

## Item types

Chosen in the plugin's settings; the server follows them (a room needs a grant GLPI wrote
for that very item). Default: tickets, changes, problems, projects, project tasks,
computers, monitors, network devices, peripherals, phones and printers; the settings also
offer other GLPI items and the custom assets of GLPI 11+. Tickets, changes and problems
get every feature; the others get presence, list change markers, and the single editor of
their form. A `[security] allowed_itemtypes` list in `config.toml` restricts the server
further.

## Feature matrix

What each user gets depends on their active profile's `plugin_realtime` right (see
[Who has the plugin](#who-has-the-plugin)), their GLPI interface (technician vs
self-service), their GLPI rights on the item, and the item type.

| Feature | ITIL (`Ticket`, `Change`, `Problem`) — Technician | ITIL — Self-service | Other enabled items (assets, projects) | Without `plugin_realtime` |
|---|---|---|---|---|
| **Presence** (item & list) | Yes | Yes¹ | Yes (where readable) | No |
| **Single editor & concurrency guard** | Yes (with `UPDATE` right; also locks fields while writing a solution or putting on hold) | Only if GLPI grants `UPDATE` on the form | Yes (forms with `date_mod`, with `UPDATE` right) | No (saves are not guarded) |
| **Live timeline** ("is writing" & live reload) | Yes (plus one-solution guard) | Yes (public entries only)¹ | No | No |
| **Shared drafts** (follow & take over) | Yes (needs add + see-private rights for followups/tasks, or solve right for solutions) | No (personal draft only) | No | No |
| **Notification bell / toasts** | Full bell (queues, "Assume", desktop alerts, sound, optional shared reading) | Bell with a single "All" tab (no queues, "Assume" or shared reading; falls back to toasts if the bell cannot load)¹ | `ProjectTask` only (creation, assignments, status/progress, field/date updates, and planning reminders in the bell); no for other items | No (none recorded unless another of the user's profiles has the right) |
| **Unread markers** (timeline & lists) | Yes (timeline "New since your last visit" + bold list rows with dot) | Yes (public timeline entries + bold list rows with dot) | List rows only when an unread bell notification exists (`ProjectTask`) | No |
| **List change markers** (banner & row bar) | Yes | Yes (on lists they can view) | Yes (on lists they can view) | No |

¹ When the entity enables GLPI's *Anonymize support agents* (`anonymize_support_agents`),
support agents' names and avatars are anonymized for self-service users across presence,
live events, locks and notifications (see [the security model](./security.md#anonymized-support-agents)).

Changes made by a user **without** `plugin_realtime` still trigger live updates, list
change markers and notifications for users who do have the right.

## Mentions

Mentions are GLPI's: typing "@" in a description, followup, task, solution or approval
offers the users to mention, if the author's profile allows it (Administration >
Profiles > a profile > Assistance, "Mentions configuration"). GLPI makes the mentioned
users observers and mails them; the bell tells them at once, unless they turned off
"When I am mentioned (@)" in its preferences.

