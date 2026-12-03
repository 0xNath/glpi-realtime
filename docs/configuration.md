# Configuration

Server: [`deploy/examples/config.toml.example`](../deploy/examples/config.toml.example);
each value can be overridden with `GLPI_RT_<SECTION>__<KEY>`. Plugin: **Setup > Plugins >
Realtime**, "Settings" (item types; Valkey socket or host, database, user, password; key
prefix, cookie name, WebSocket path), checked before they are saved; Valkey, key prefix
and cookie name must match the server. (Scripts: `bin/console config:set
--context=plugin:realtime <name> <value>`, with the names `enabled_itemtypes` (a JSON
list), `valkey_socket`, `valkey_db`, `valkey_username`, `valkey_password`, `key_prefix`,
`cookie_name`, `ws_path`; and `valkey_timeout`, only there: how long GLPI waits for Valkey
on each call, in seconds, `0.05` by default.)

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

