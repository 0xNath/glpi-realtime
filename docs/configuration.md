# Configuration

Two places, which must agree where they overlap (Valkey, key prefix, cookie name):

- **The server**: `/etc/glpi-realtime/config.toml`, from
  [`deploy/examples/config.toml.example`](../deploy/examples/config.toml.example), which
  describes every setting. Each one can be overridden with an environment variable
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

To try the plugin on a few people first: remove the right from the profiles everyone
uses, and give those people a copy of their profile (Administration > Profiles > a
profile > Clone) that keeps it.

## Item types

Chosen in the plugin's settings; the server follows them (a room needs a grant GLPI wrote
for that very item). Default: tickets, changes, problems, projects, project tasks,
computers, monitors, network devices, peripherals, phones and printers; the settings also
offer other GLPI items and the custom assets of GLPI 11+. Tickets, changes and problems
get every feature; the others get presence and the single editor of their form. A
`[security] allowed_itemtypes` list in `config.toml` restricts the server further.

## Mentions

Mentions are GLPI's: typing "@" in a description, followup, task, solution or approval
offers the users to mention, if the author's profile allows it (Administration >
Profiles > a profile > Assistance, "Mentions configuration"). GLPI makes the mentioned
users observers and mails them; the bell tells them at once, unless they turned off
"When I am mentioned (@)" in its preferences.

