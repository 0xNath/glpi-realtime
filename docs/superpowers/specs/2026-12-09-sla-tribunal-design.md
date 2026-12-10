# SLA Tribunal: a mini-game room in the 3D Tech Hub — design

Status: draft for the maintainer's approval (2026-12-09).

## Intent

The 3D Tech Hub (docs/features.md §7) is a hidden, technician-only easter egg. This adds
a room, the **SLA Tribunal**, where technicians of the same GLPI group take a short,
silly break together: a mini-game of 30 to 90 seconds, drawn at random, whose loser
is "sentenced" in a theatrical way to take the group's most overdue ticket.

The point is a fun moment with a comic ending, not a dispatching tool. The ticket is
the punchline.

## Goals

- A room in the hub that starts a game when at least two technicians who share a GLPI
  group are inside and have each accepted the rules.
- Four games, one drawn at random per match; players are teleported into an arena built
  for that game:
  1. **Hot potato**: the overdue ticket burns in someone's hands; touching a colleague
     passes it; a hidden timer makes it explode; the holder loses.
  2. **Musical chairs**: one chair fewer than players; when the music stops, whoever
     is standing loses.
  3. **The phone rings**: phones ring at random moments; the slowest to answer (`E`)
     over a few rounds loses.
  4. **SLA roulette**: no skill, a drawn barrel; all the show is in the staging (fair to
     players less at ease in 3D).
- A verdict staging: lights go down, a spotlight on the loser, a drum roll, the ticket
  comes down as a holographic scroll (number, title, overdue time blinking red),
  confetti and an automatic salute emote for the others.
- The loser clicks **"I accept my mission"**: with the administrator's setting on, this
  assigns the ticket to them; the group's members get a bell notification "Sentenced by
  the SLA Tribunal".

## Non-goals

- A dispatching or workload tool; scores, leaderboards, history.
- Cheat-proof games. A modified client can cheat at the game; it cannot assign anything
  to anyone else (see Security).
- Games outside the 3D hub, or for self-service users.

## Anti-goals (a failure even if it works)

- Anything that harms the project's credibility: a comic trace visible to requesters,
  a surprise assignment on an installation whose administrator never chose it, game
  logic in the Rust server, an easter egg that can break or slow regular GLPI pages.
- Anyone assigned a ticket they did not click for.
- Locking the user in: no forced screen, no blocked navigation.

## Decisions (the maintainer's)

- Trigger: entering the room plus explicit consent ("I play, I accept the verdict").
- Group: a group the players have in common.
- Ticket: the common group's most overdue ticket among those with no technician
  assigned (nobody who did not play finds a co-assignee from a game).
- The loser takes the ticket (comic ending, not a reward).
- All four games, one drawn at random, players teleported to a matching arena.
- Real assignment behind an administrator setting, **off by default** (option A). Off,
  the game plays to the verdict and the button only opens the ticket.
- The comic notification goes to the members of the group concerned, through the
  plugin's bell (not a GLPI followup, so requesters never see it).
- Architecture: approach 2 below.

## Approaches

1. **Rust server referees.** The server runs lobbies, timers and each game's rules.
   Fair and cheat-proof, but four game engines and many protocol messages in the most
   sensitive, fuzzed component. Rejected: cost and credibility.
2. **GLPI sets the table, browsers play (chosen).** GLPI (PHP, with its own rights)
   checks the common group, picks the ticket, draws the game and a random seed. The
   server gets one generic, bounded, rate-limited message relayed in `World:0`, like
   `world_move`. Browsers play with the same seed; one player's client referees close
   calls and announces the verdict. A cheater can at worst bend the referee; only the
   loser can assign the ticket, to themselves.
3. **Browsers alone.** Rejected: the client would be trusted for the group and the
   ticket, which docs/security.md excludes (GLPI is the only authority).

## Design

### Where things live today

- Hub layout and wings: `client/src/world/layout.ts` (wings `hub`, `datacenter`,
  `warroom`, `projects`, `break`; coordinates within `WORLD_COORD_LIMIT` = 60, server
  bound 64).
- Multiplayer: `client/src/world/network.ts`, room `World:0`, `world_move` →
  `world_peer` (server: `server/src/ws/rooms.rs` `world_move`, 20 Hz per connection,
  `protocol.rs` validation, anonymised identity via `world_user(anon_view)`).
- Data: `plugin/ajax/world.php` + `plugin/src/WorldData.php` (central interface only,
  grants `World:0`).
- Self-assignment with GLPI's own rule: `plugin/ajax/assign.php` (`canAssignToMe`,
  entity check, actor link).
- Bell notifications from PHP: `plugin/src/Api.php` `notify()`.
- Settings: `plugin/src/Settings.php` `DEFAULTS` and `SettingsForm.php`.

### Pieces

**1. Plugin setting.** `tribunal_assign` = `'0'` by default, in `Settings::DEFAULTS`
and the settings form, documented in docs/configuration.md. Off: no assignment and no
notification are possible through the tribunal endpoint.

**2. Lobby and match (PHP, new `plugin/ajax/tribunal.php`, `plugin/src/Tribunal.php`).**
Central interface, logged-in, `Access::check()`, same guards as `world.php`.
- `join` (POST): the user consents; GLPI stores them in a Valkey lobby with a short TTL
  (refreshed by the client while in the room).
- `state` (GET, polled ~1 s while in the room, every 15 s elsewhere for the caps, not
  while the tab is hidden outside the room): lobby members, or the match, and GLPI's
  clock (`now_ms`), against which the browser compares the match's times. Only the tab
  showing the lobby sends `lobby=1`, the only `state` that may start a match.
- When ≥ 2 consenting users share a group, GLPI creates a match: id, players, common
  group, game (random among four), seed, referee (lowest user id), start time, and the
  ticket summary (id, title, overdue duration, url). Stored in Valkey with a TTL of a
  few minutes.
- Ticket choice: open tickets (not solved or closed) whose assigned group is the common
  group and no assigned technician, with `time_to_resolve` in the past, in the active entities of the user whose
  request creates the match, readable by them; the smallest `time_to_resolve` wins.
  No overdue ticket: the match still plays and the verdict is a comic acquittal
  ("The Tribunal acquits everyone: no overdue ticket").
- `accept` (POST, match id): the user must be a player of that match; then, only when
  `tribunal_assign` is on, the same checks as `assign.php` (`can READ`,
  `canAssignToMe`, entity access), the ticket must still be open, overdue and without
  an assigned technician; assign,
  then `Api::notify` to the group's members with a tribunal event. Off, or refused:
  the reply gives the ticket url only.
- Without Valkey, the tribunal is unavailable and the room says so (fail-open like the
  rest of the hub).

**3. Server (Rust).** One new client message, relayed to the other `World:0` members as
a new server message: a match id (bounded string), an event kind from a closed list
(for example `tag`, `seat`, `answer`, `verdict`, `ready`), and a few bounded numbers.
Validated in `protocol.rs`, rate-limited per connection like `world_move`, anonymised
identity as `world_peer`, ephemeral (never stored). Fuzz target and protocol doc
updated; listed as a protocol change in the pull request and the CHANGELOG.

**4. Client (TypeScript, `client/src/world/`, lazy-loaded bundle only).**
- The Tribunal room: a new wing reachable from the hub, with a door sign and a consent
  prompt at the entrance.
- Four arenas placed away from the wings, inside the coordinate limits; players are
  teleported there at match start and back to the Tribunal afterwards.
- Game logic per game, deterministic from the seed; the referee client decides close
  calls and sends `verdict`; other clients show it.
- Verdict staging (spotlight, drum roll, scroll, confetti) and the "I accept my mission"
  button; the loser who leaves without clicking wears a dunce cap on their avatar in the
  hub until the next day (client-side, comic only).
- Texts through the hub's i18n (`client/src/world/i18n.ts`), French and English.

### Security

- No one can assign a ticket to someone else: assignment happens only in the clicking
  user's own session, with GLPI's own rule, which the bell's "Assume" already allows.
  The tribunal gives no right a technician does not already have.
- GLPI decides the group, the ticket and the match; the server only relays bounded,
  rate-limited ephemeral events among `World:0` members.
- docs/security.md gets a paragraph on this.

### Credibility

- Off by default for the real assignment; the easter egg stays hidden.
- No GLPI followup or requester-visible trace; the comic text lives in the hub and in
  the bell of the group's technicians.
- No impact on regular pages: all code in the lazy-loaded world bundle and endpoints
  that are only called from the hub.

### Calls made while writing this up (Claude's, for the maintainer to check)

- **Matching.** A match gathers every consenting user in the room who shares one group.
  The group must be one tickets can be assigned to. Only direct membership counts, not
  subgroups. When the players share several groups, GLPI takes the one whose overdue
  ticket is the most overdue (lowest id on a tie). A match starts 5 seconds after the
  first eligible pair is found, so others can still join; it takes 8 players at most.
  Anyone who arrives later waits for the next match.
- **Ticket visibility.** GLPI picks the ticket in the session of the user whose request
  creates the match. `state` is built per user: a player who cannot read the ticket
  (`can READ` in their own session) sees "Ticket #N — classified" instead of its title.
  If the loser cannot assign it to themselves, the verdict ends with "The Tribunal lacks
  jurisdiction" and assigns nothing.
- **Who accepts.** The referee's client also posts the verdict to GLPI (`verdict`,
  accepted from the match's referee only, once). `accept` is then allowed only for that
  loser, only once, so the notification goes out at most once per match. A lying
  referee can only name a loser, who still has to click.
- **Dunce cap.** GLPI stores it in Valkey until midnight, server time. The hub reads the
  list of capped users from `ajax/tribunal.php`: no protocol change.
- **Bell off.** With `tribunal_assign` on but the bell feature off, the tribunal still
  assigns and sends no notification.

## Tests

- PHP: lobby and common-group matching, ticket choice (most overdue, none overdue,
  already assigned to a technician, outside entity), `accept` with the setting off and on, non-player refused.
- Rust: message validation, rate limit, relay only within `World:0`, fuzz target.
- Client: each game's outcome deterministic from a seed, referee verdict, staging state.
- e2e: two seeded technicians of one group enter, consent, play a match (forced game
  and seed in the test environment), the loser accepts; ticket assigned with the
  setting on, untouched with it off; group members get the notification.

## Left to the builder

Exact coordinates and look of the room and arenas, game timings, message field names,
polling interval and TTLs, the exact comic wording.
