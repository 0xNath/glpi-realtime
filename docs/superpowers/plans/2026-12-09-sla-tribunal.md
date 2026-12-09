# SLA Tribunal Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A room of the 3D Tech Hub where technicians of a shared GLPI group play a random mini-game; the loser is theatrically sentenced to the group's most overdue unassigned ticket and may assign it to themselves.

**Architecture:** GLPI (PHP, `Tribunal.php` + `ajax/tribunal.php`, state in Valkey) runs the lobby, picks the group, ticket, game and seed, records the referee's verdict and performs the loser's self-assignment. The Rust server only relays one new bounded, rate-limited ephemeral message (`world_game` → `world_game_peer`) in `World:0`. Browsers play deterministically from the seed; the referee client (lowest user id still present) decides and posts the verdict.

**Tech Stack:** PHP 8 (GLPI 11/12 plugin), Rust (tokio, serde; `server/`), TypeScript (WebGL2 hub, `client/src/world/`), Valkey, Playwright.

**Spec:** `docs/superpowers/specs/2026-12-09-sla-tribunal-design.md`

## Global Constraints

- Answer the maintainer in French; code, comments, docs, commit messages in English.
- Work on branch `claude/sla-tribunal`; pull request with auto-merge; never push to `master`.
- The PR description and CHANGELOG list the protocol change (`world_game`/`world_game_peer`) and the new setting `tribunal_assign` (default `'0'`), with alternatives considered.
- No new Valkey ACL commands: PHP uses only those of `user rt-glpi` in `deploy/examples/valkey.conf.example` (`get del exists expire ttl hgetall hset hmset hdel sadd srem smembers scan publish multi exec discard`).
- No new dependencies.
- All tribunal client code lives in the lazy-loaded world bundle (`realtime-world.js`); nothing added to `realtime.js` except the bell label for `sla_tribunal`.
- Real assignment only when `tribunal_assign = '1'`; no GLPI followup or requester-visible trace.
- Eligible ticket: status not solved/closed, not deleted, assigned group = the common group, no assigned technician (`glpi_tickets_users` type ASSIGN), `time_to_resolve` < now; smallest `time_to_resolve` first.
- Matching: consenting room members sharing one group with `is_assign = 1`, direct membership only; several shared groups → the one whose eligible ticket is most overdue (lowest group id on tie or when none has one); match starts **5 seconds** after the first eligible pair; at most 8 players; late arrivals wait for the next match.
- Games: `potato`, `chairs`, `phone`, `roulette`; one drawn at random per match.
- Players who cannot read the ticket see "Ticket #N — classified"; a loser who cannot assign it gets "The Tribunal lacks jurisdiction" and nothing is assigned; no eligible ticket → comic acquittal.
- Verdict accepted from the match's referee only, once; `accept` from that loser only, once; the bell notification goes out at most once per match, to the group's members, event slug `sla_tribunal`.
- Dunce cap: stored by GLPI until midnight server time, set when the verdict names a loser, cleared by `accept`.
- Bell feature off with `tribunal_assign` on: assign, no notification.
- Texts French and English. Run `python3 scripts/i18n.py` after plugin strings, `(cd client && npm run i18n-template)` after client strings, `(cd client && npm run build)` after client changes (bundle committed).

## Review Focus

1. **The referee closes their tab mid-match**: the next lowest user id still present (seen in `world_peer` in the last 5 s) becomes referee; GLPI accepts its verdict. Test in Task 6 (`referee.test`) and Task 3 (`verdict from successor referee`).
2. **The ticket changes between match start and accept** (solved, assigned to someone, no longer overdue): `accept` returns `no_jurisdiction`, assigns nothing, no notification. Test in Task 3.
3. **Valkey unavailable**: `ajax/tribunal.php` answers `{"available": false}` with 200; the hub keeps working and the Tribunal door says "closed". Test in Task 3 and Task 8.
4. **Same technician in two tabs**: the lobby is keyed by user id; they count once and appear once in the match. Test in Task 2.
5. **An anonymised viewer** (`anon_view`) receives `world_game_peer` with the anonymised identity, exactly like `world_peer`. Test in Task 4.

---

### Task 1: Setting `tribunal_assign`

**Files:**
- Modify: `plugin/src/Settings.php` (`DEFAULTS`)
- Modify: `plugin/src/SettingsForm.php` (one checkbox, under the bell section)
- Modify: `docs/configuration.md`
- Test: `plugin/tests/settings_test.php`

**Interfaces:**
- Produces: `Settings::tribunalAssign(): bool` (true only when the stored value is exactly `'1'`).

- [ ] **Step 1: Failing tests** in `settings_test.php`: default `Settings::tribunalAssign() === false`; stored `'1'` → true; stored `'yes'`/`'2'` → false; the settings form renders a checkbox named `tribunal_assign` unchecked by default and saving it stores `'1'`/`'0'`.
- [ ] **Step 2: Run** `scripts/test-php.sh` → the new assertions FAIL.
- [ ] **Step 3: Implement** the `DEFAULTS` entry `'tribunal_assign' => '0'` (comment: real assignment by the 3D hub's SLA Tribunal, off by default), the accessor and the form field (label "Let the SLA Tribunal of the 3D hub assign tickets to the sentenced technician").
- [ ] **Step 4: Document** it in `docs/configuration.md` next to the other plugin settings (what it does, default off, `bin/console config:set --context=plugin:realtime tribunal_assign 1`).
- [ ] **Step 5: Run** `scripts/test-php.sh` and `python3 scripts/i18n.py` → PASS, catalogs complete.
- [ ] **Step 6: Commit** `feat(plugin): tribunal_assign setting, off by default`.

### Task 2: Tribunal core (lobby, matching, ticket choice)

**Files:**
- Create: `plugin/src/Tribunal.php`
- Test: `plugin/tests/tribunal_test.php` (same structure as `world_test.php`: standalone, ACL-enforced valkey-server from the `rt-glpi` line, overrides reset between cases)

**Interfaces:**
- Constants: `GAMES = ['potato','chairs','phone','roulette']`, `LOBBY_STALE_SECONDS = 15`, `GATHER_SECONDS = 5`, `MAX_PLAYERS = 8`, `MATCH_TTL = 300`.
- Valkey keys (via `Valkey::key()`): `trib:lobby` (hash uid → JSON `{"since":int,"seen":int}`), `trib:meta` (hash `pair_at`), `trib:m:{matchId}` (hash `json` → match JSON, `verdict`, `accepted`), `trib:cur:{uid}` (hash `m` → matchId, TTL `MATCH_TTL`), `trib:caps` (hash uid → unix expiry).
- Pure: `Tribunal::sharedGroups(list<int> $uids, array<int, list<int>> $groupsByUser): array<int, list<int>>` — group id → its members among `$uids`, only groups with ≥ 2, sorted by group id.
- Pure: `Tribunal::chooseGroup(array<int, list<int>> $shared, array<int, ?int> $worstTtrByGroup): ?int` — smallest `time_to_resolve` timestamp wins, ties and all-null → lowest group id.
- DB: `Tribunal::assignGroupsOf(list<int> $uids): array<int, list<int>>` (direct `glpi_groups_users`, groups with `is_assign = 1`); test override `Tribunal::$groupsOverride`.
- DB: `Tribunal::worstTicket(int $groupsId): ?array{id:int, name:string, ttr:int, url:string}` — eligible tickets (Global Constraints), in the session's active entities, first that `can($id, READ)` among the 10 oldest `time_to_resolve`; test override `Tribunal::$ticketOverride`.
- Storage: `Tribunal::join(int $uid, int $now): void`, `Tribunal::leave(int $uid): void`, `Tribunal::lobby(int $now): list<int>` (drops entries not seen for `LOBBY_STALE_SECONDS`).
- `Tribunal::maybeStart(int $uid, int $now): ?string` — returns a new match id or null. Only the lowest uid of the chosen pair/group creates the match (no `SETNX` in the ACL: this confines the race to that user's own tabs; a second creation from another tab first checks `trib:cur:{uid}` with `exists`). Starts when `now >= pair_at + GATHER_SECONDS`; players = the group's lobby members by `since`, at most `MAX_PLAYERS`; removes them from the lobby; writes `trib:m:*` and each `trib:cur:{uid}` in one `MULTI`.
- Match JSON (also the `state` payload, Task 3): `{"id": 16 hex chars, "game": one of GAMES, "seed": uint32, "players": [{"id":int,"name":string}], "referee": int, "group": {"id":int,"name":string}, "starts_at": unix ms, "ticket": null | {"id":int,"name":string,"ttr":int,"url":string}}`; `game` via `random_int` over `GAMES`, `seed` via `random_int(0, 0xFFFFFFFF)`, `id` via `bin2hex(random_bytes(8))`, `referee` = lowest player id, `starts_at` = now + 3 s (countdown).
- `Tribunal::match(string $id): ?array`, `Tribunal::currentMatchOf(int $uid): ?string`.

- [ ] **Step 1: Failing tests**: `sharedGroups` (3 users, pairs share different groups; one user in no group); `chooseGroup` (most overdue wins; tie → lowest id; none → lowest id); lobby (join twice from "two tabs" = one entry; stale entry dropped after 15 s; leave); `maybeStart` (no start before 5 s after `pair_at`; starts at 5 s; only lowest uid creates; 9 consenting → 8 players, 9th stays in lobby; users without shared group stay); ticket choice against a seeded DB or override (most overdue; assigned-technician ticket excluded; solved excluded; not overdue excluded; none → `ticket: null`); every Valkey command used is in the `rt-glpi` ACL; Valkey down → `join` no-op and `lobby()` returns `[]`.
- [ ] **Step 2: Run** `php plugin/tests/tribunal_test.php` → FAIL (class missing).
- [ ] **Step 3: Implement** `Tribunal.php` per the interfaces; all Valkey access through `Valkey::run()` (fail-open).
- [ ] **Step 4: Register** the test in `scripts/test-php.sh` if tests are listed there; run `scripts/test-php.sh` and `scripts/phpstan.sh` → PASS.
- [ ] **Step 5: Commit** `feat(plugin): SLA Tribunal lobby, matching and ticket choice`.

### Task 3: Endpoint `ajax/tribunal.php` (state, verdict, accept, caps, notification)

**Files:**
- Create: `plugin/ajax/tribunal.php`
- Modify: `plugin/src/Tribunal.php`
- Modify: `plugin/src/Inbox.php` (constant `TRIBUNAL = 'sla_tribunal'`)
- Modify: `client/src/inbox.ts` + client i18n labels (`events.sla_tribunal`: EN "Sentenced by the SLA Tribunal", FR "Désigné(e) par le Tribunal du SLA")
- Test: `plugin/tests/tribunal_test.php`, `client/test/inbox.test.ts`

**Interfaces:**
- Guards like `ajax/world.php`: `Session::checkLoginUser()`, `Access::check()`, central interface only (403), JSON, `no-store`. POST bodies via `Request::jsonBody(4096)`.
- GET `?action=state` → `{"available": bool, "assign_enabled": bool, "lobby": [{"id","name"}], "starts_in_ms": int|null, "match": Match|null, "verdict": {"loser": int}|null, "accepted": bool, "caps": [int]}`. Only `join` adds to the lobby; `state` from a lobby member refreshes its `seen` (polling keeps it in). Calls `maybeStart` for the caller. `match.ticket.name` replaced by `null` when the caller cannot `can(id, READ)` (client shows "classified").
- POST `{"action":"join"}` / `{"action":"leave"}` → `{"ok": true}`.
- POST `{"action":"verdict","match":id,"loser":uid}`: caller must be a player; `loser` must be a player; the caller must be the lowest player id once the optional `"absent": [uid]` players are removed (`absent` must not contain the caller), so the recorded referee or its successor. First verdict wins (`hset` only when `verdict` field missing, checked with `hgetall` inside the same request; tabs race accepted). Sets the loser's cap until next midnight (`strtotime('tomorrow')`).
- POST `{"action":"accept","match":id}` → `{"ok": bool, "outcome": "assigned"|"open_only"|"no_jurisdiction"|"acquitted", "url": string}`:
  - not a player / not the recorded loser / already accepted → 403;
  - `ticket` null → `acquitted`;
  - `tribunal_assign` off → `open_only`;
  - else the ticket must still be eligible (re-query) and pass `assign.php`'s checks (`can READ`, `canAssignToMe`, `haveAccessToEntity`) → assign the caller as `CommonITILActor::ASSIGN` the same way `assign.php` does, mark `accepted`, clear the cap, `Api::notify('Ticket', $id, Inbox::TRIBUNAL, $groupMemberIds, ['channel' => 'group', 'detail' => ['loser' => $uid]])` (skipped silently when the bell is off) → `assigned`; otherwise → `no_jurisdiction`.
  - Extract the shared assignment code from `assign.php` into `Tribunal`-independent helper `GlpiDirectory::assignSelf(CommonITILObject $item, int $uid): bool` and use it in both endpoints.
- Valkey down → every action returns `{"available": false}` (200).

- [ ] **Step 1: Failing tests**: guards (not logged in, helpdesk interface 403, GET-only state, POST-only others); state hides ticket name from a player without READ; verdict refused from non-player, from a player who is not the referee, accepted from the successor when the referee is listed `absent`, second verdict ignored; accept: non-loser 403, setting off → `open_only` and ticket untouched, on → `assigned` + one `sla_tribunal` notification to group members + cap cleared, second accept 403, ticket assigned meanwhile → `no_jurisdiction` and no notification, ticket null → `acquitted`, bell off → assigned without notification; Valkey down → `available: false`; `assign.php` behaviour unchanged (its existing tests still pass). Client: `eventText` for `sla_tribunal` returns the label.
- [ ] **Step 2: Run** `scripts/test-php.sh` and `(cd client && npm test --silent)` → new tests FAIL.
- [ ] **Step 3: Implement** the endpoint, `Tribunal::recordVerdict(...)`, `Tribunal::accept(...)`, `GlpiDirectory::assignSelf(...)`, the `Inbox::TRIBUNAL` constant and the client label.
- [ ] **Step 4: Run** `scripts/test-php.sh`, `scripts/phpstan.sh`, client tests, `python3 scripts/i18n.py`, `(cd client && npm run i18n-template)` → PASS.
- [ ] **Step 5: Commit** `feat(plugin): SLA Tribunal endpoint, verdict and self-assignment`.

### Task 4: Protocol `world_game` / `world_game_peer` (server)

**Files:**
- Modify: `server/src/protocol.rs`, `server/src/ws/run.rs`, `server/src/ws/rooms.rs`, `server/src/ws/mod.rs`
- Modify: `server/fuzz/fuzz_targets/message.rs` (if it lists message shapes), `docs/protocol.md`
- Modify: `client/src/protocol.ts` (types only)
- Test: `server/src/protocol.rs` (unit), `server/tests/world.rs`, `scripts/test-contract.sh` fixtures if they enumerate messages

**Interfaces:**
- Client → server: `{"v":1,"t":"world_game","m":"<1..16 lowercase hex>","k":"<kind>","a":[i32, ...]}`; kinds `WORLD_GAME_KINDS = ["ready","tag","seat","answer","spin","verdict"]`; `a` at most 4 integers, each in `[-1_000_000, 1_000_000]`.
- Server → others in `World:0`: `{"v":1,"t":"world_game_peer","conn":..., "user": WorldUser, "m":..., "k":..., "a":[...]}`, identity through `world_user(anon_view)`.
- `pub fn valid_world_game(m: &str, k: &str, a: &[i32]) -> bool` in `protocol.rs`.
- `WORLD_GAME_MIN_INTERVAL = 100 ms` per connection (field `last_world_game: Option<Instant>`); faster frames are dropped silently like `world_move`.
- Errors: not subscribed → `Forbidden "not subscribed"`; invalid → `BadRequest "invalid game event"`.
- TS: `ClientMsg` gains `{ t: "world_game"; m: string; k: WorldGameKind; a: number[] }`, `ServerMsg` gains `world_game_peer`; `export type WorldGameKind`.

- [ ] **Step 1: Failing tests**: decode/encode round trip; `valid_world_game` rejects uppercase/long `m`, unknown `k`, 5 numbers, out-of-range number; integration: two technicians in `World:0` receive each other's `world_game_peer`, a third outside `World:0` receives nothing, a frame sent 50 ms after the previous is dropped, an anonymised viewer gets the anonymised identity (Review Focus 5), unsubscribed sender gets `forbidden`.
- [ ] **Step 2: Run** `(cd server && cargo test --locked -q world)` → FAIL.
- [ ] **Step 3: Implement** following `world_move` exactly (same broadcast helper, ephemeral, never stored).
- [ ] **Step 4: Document** the messages in `docs/protocol.md` next to `world_move`; add TS types.
- [ ] **Step 5: Run** `(cd server && cargo clippy --all-targets --locked -q -- -D warnings && cargo test --locked -q)`, `scripts/test-contract.sh`, `(cd server && cargo fuzz run message --target x86_64-unknown-linux-gnu -- -max_total_time=60)` → PASS, no crash.
- [ ] **Step 6: Commit** `feat(server): world_game relay for the hub's mini-games`.

### Task 5: Client tribunal transport

**Files:**
- Create: `client/src/world/tribunal.ts`
- Modify: `client/src/world/network.ts` (send/receive `world_game`)
- Test: `client/test/tribunal.test.ts`

**Interfaces:**
- `WorldNetwork.sendGame(m: string, k: WorldGameKind, a: number[]): boolean` and option `onGame?: (ev: { fromUserId: number; m: string; k: WorldGameKind; a: number[] }) => void`.
- `WorldNetwork.presentUserIds(nowMs: number): number[]` — ids seen in `world_peer` within the last 5 000 ms, plus self.
- `class TribunalClient` with constructor `{ rootDoc: string; fetch?: typeof fetch; now?: () => number; onState: (s: TribunalState) => void }`; methods `join(): Promise<void>`, `leave(): Promise<void>`, `poll(): Promise<TribunalState>` (every 1 000 ms while inside the room, every 3 000 ms elsewhere for caps), `verdict(matchId: string, loser: number, absent: number[]): Promise<void>`, `accept(matchId: string): Promise<AcceptReply>`. Uses `client/src/http.ts` for CSRF headers.
- `TribunalState` / `AcceptReply` mirror Task 3's JSON exactly.

- [ ] **Step 1: Failing tests**: `poll` parses state and calls `onState`; `available: false` → state with `available: false` and no throw; network error → keeps the last state; `join` sends the CSRF header; `sendGame` drops when not live; `presentUserIds` forgets a peer after 5 s.
- [ ] **Step 2: Run** `(cd client && npm test --silent)` → FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** typecheck, lint, tests → PASS.
- [ ] **Step 5: Commit** `feat(client): SLA Tribunal transport`.

### Task 6: The four games (pure logic)

**Files:**
- Create: `client/src/world/games/rng.ts`, `types.ts`, `referee.ts`, `potato.ts`, `chairs.ts`, `phone.ts`, `roulette.ts`, `index.ts`
- Test: `client/test/games.test.ts`

**Interfaces:**
- `mulberry32(seed: number): () => number` in `rng.ts`.
- `types.ts`:
  ```ts
  export type GameId = "potato" | "chairs" | "phone" | "roulette";
  export interface GameSetup { matchId: string; players: number[]; selfId: number; seed: number; startsAtMs: number }
  export interface GameEvent { from: number; k: WorldGameKind; a: number[] }
  export interface Outgoing { k: WorldGameKind; a: number[] }
  export interface PlayerPos { x: number; z: number }
  export interface Game {
    readonly id: GameId;
    /** Local input (E key, arrival on a chair). Returns a frame to broadcast, if any. */
    input(kind: "action", nowMs: number, self: PlayerPos): Outgoing | null;
    receive(ev: GameEvent, nowMs: number): void;
    /** Advances timers; `positions` keyed by user id. Returns frames to broadcast. */
    tick(nowMs: number, positions: Map<number, PlayerPos>): Outgoing[];
    /** Loser decided by this client's view of the game, or null while playing. */
    outcome(): number | null;
    hud(nowMs: number): { title: string; detail: string; secondsLeft: number | null };
  }
  export function createGame(id: GameId, setup: GameSetup): Game;
  ```
- `referee.ts`: `currentReferee(players: number[], present: number[]): number | null` — lowest player id in `present`.
- Rules, all randomness from `mulberry32(seed)` so every client agrees:
  - **potato**: initial holder = `players[floor(r()*n)]`; fuse 20–40 s; holder passes by coming within 1.5 m of a player and pressing `E` → `tag [targetId]`; 1 s immunity after a pass; holder at fuse end loses. Referee's own history decides on conflicting tags.
  - **chairs**: `n-1` chairs; music for 8–15 s; when it stops, reaching a chair (within 0.8 m) sends `seat [chairIndex]`; first `seat` per chair received by the referee wins it; the one without a chair after 6 s loses (single round).
  - **phone**: 3 rounds, rings at 3–8 s random delays; `answer [round, ms since ring]`; the largest total reaction time loses; a missing answer counts 3 000 ms; answering before the ring adds 2 000 ms.
  - **roulette**: 6 chambers spun on `spin`; each player in id order pulls in turn (2 s each, automatic if idle); the bullet's chamber = `floor(r()*6)`; the player pulling it loses; if all survive a round, the cylinder re-spins (new `r()` draws).
- `GAME_DURATION_CAP_MS = 90_000`: past it the referee declares the current holder/slowest/next in turn as loser so a match always ends.

- [ ] **Step 1: Failing tests**: `mulberry32` deterministic; each game: two clients with the same setup and the same events reach the same `outcome()`; potato pass immunity and fuse end; chairs with 2 players (1 chair) and 8 players; phone early answer penalty and missing answer; roulette determinism and re-spin; `currentReferee` with the lowest player absent (Review Focus 1); cap at 90 s.
- [ ] **Step 2: Run** → FAIL. **Step 3: Implement.** **Step 4: Run** typecheck, lint, tests → PASS.
- [ ] **Step 5: Commit** `feat(client): SLA Tribunal mini-games`.

### Task 7: Tribunal room and arenas in the layout

**Files:**
- Modify: `client/src/world/types.ts` (`WingId` gains `"tribunal"`), `client/src/world/layout.ts`, `client/src/world/minimap.ts`, `client/src/world/i18n.ts` (`wings.tribunal`, `wingShort.tribunal`)
- Test: `client/test/world.test.ts`

**Interfaces:**
- Tribunal room south of the break corner: box `{minX: -8, maxX: 8, minZ: 20, maxZ: 32}`, door from the break corner, sign "SLA Tribunal", a judge's bench, a consent lectern (interactable id `tribunal-consent`).
- `export const ARENAS: Record<GameId, { box: Box2; spawn: (i: number, n: number) => { x: number; z: number; yaw: number } }>` — four separate boxes inside `WORLD_COORD_LIMIT` (60), not reachable on foot (walls on all sides), e.g. potato `x 34..54, z -20..0`, chairs `x 34..54, z 6..26`, phone `x -54..-34, z -20..0`, roulette `x -54..-34, z 6..26`.
- `export function chairPositions(n: number): { x: number; z: number }[]` (circle in the chairs arena).
- `F6` shortcut to the Tribunal.

- [ ] **Step 1: Failing tests**: `wingAt` inside the box → `"tribunal"`; arenas within `WORLD_COORD_LIMIT` and not overlapping wings; spawn points inside their arena and ≥ 1 m apart for 8 players; `moveWithCollisions` cannot walk from the hub into an arena; `pickInteractable` finds the lectern.
- [ ] **Step 2: Run** → FAIL. **Step 3: Implement.** **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `feat(client): Tribunal room and game arenas`.

### Task 8: Match flow, staging, dunce cap

**Files:**
- Create: `client/src/world/tribunal-flow.ts` (state machine), `client/src/world/staging.ts` (spotlight, scroll, confetti, overlay DOM)
- Modify: `client/src/world/index.ts`, `client/src/world/engine.ts` (spotlight, dunce cap mesh on avatars, teleport), `client/src/world/i18n.ts`, `plugin/public/realtime-world.css`
- Test: `client/test/tribunal-flow.test.ts`

**Interfaces:**
- `type FlowPhase = "outside" | "consent" | "lobby" | "countdown" | "playing" | "verdict" | "done" | "closed"`.
- `class TribunalFlow` constructor `{ selfId: number; tribunal: TribunalClient; net: WorldNetwork; teleport: (x: number, z: number, yaw: number) => void; now: () => number }`; methods `enterRoom()`, `leaveRoom()`, `consent()`, `onState(s: TribunalState)`, `onGame(ev)`, `tick(nowMs, positions)`, `action()`, `acceptMission(): Promise<AcceptReply>`; getter `view(): FlowView` for the overlay (`phase`, `lobbyNames`, `countdownS`, `hud`, `verdict: {loserName, ticketLabel, overdue, isSelf} | null`, `acceptOutcome`).
- Flow: entering the room shows the consent prompt ("I play, I accept the verdict"); consent → `join`; match in state → teleport to `ARENAS[game].spawn(index, n)` at `starts_at`; referee posts `verdict` with `absent` = players not in `net.presentUserIds()`; on verdict every client runs the staging (lights down 1.5 s, spotlight on loser, drum roll via WebAudio oscillator, scroll with `#id — name` or "classified", overdue duration in red, confetti, others emit `celebrate`), loser sees "I accept my mission" (`open_only`/`assigned` → opens `url` in a new tab; `no_jurisdiction`/`acquitted` → comic text), everyone teleported back to the Tribunal after 12 s.
- Dunce cap drawn on avatars whose user id is in `state.caps`.
- Labels (FR/EN) added to `WorldLabels`: consent, lobby, countdown, each game's title and rules line, verdict lines (sentenced, classified, acquitted, lacks jurisdiction, accept button, assigned confirmation, open-only line), closed door (Valkey down).

- [ ] **Step 1: Failing tests**: phase transitions from mocked states; teleport called with the arena spawn; only the referee posts the verdict, with the right `absent`; successor referee posts when the first leaves; loser vs others view; `acquitted` and `no_jurisdiction` texts; `available: false` → `closed`.
- [ ] **Step 2: Run** → FAIL. **Step 3: Implement**, wiring into `index.ts`/`engine.ts`. **Step 4: Run** typecheck, lint, tests, `npm run i18n-template`, `npm run build` → PASS, bundle rebuilt.
- [ ] **Step 5: Commit** `feat(client): SLA Tribunal match flow and verdict staging`.

### Task 9: End-to-end, docs, changelog

**Files:**
- Modify: `e2e/env/rtseed/src/Console/ItemCommand.php` or `SeedCommand.php` (an assignable group with rt-alice and rt-carol, an overdue unassigned ticket for it; a way to force game and seed: test-only setting `tribunal_force` read by `Tribunal` only when the rtseed plugin is active)
- Create: `e2e/tests/tribunal.spec.ts`
- Modify: `docs/features.md` (§7), `docs/security.md` (paragraph from the spec's Security section), `docs/configuration.md` (already Task 1), `CHANGELOG.md` (Unreleased: feature, new setting off by default, protocol messages, alternatives)

**Interfaces:**
- Consumes everything above; `test.use({ exclusive: true })` since the lobby is global.

- [ ] **Step 1: Write** `tribunal.spec.ts`: two browser contexts (alice, carol) open the hub, walk/teleport (`F6`) into the Tribunal, consent, forced `roulette` with a seed whose loser is known; verdict overlay shows on both; loser clicks accept; with `tribunal_assign` off the ticket has no assignee; with it on the loser is assigned and the other gets the `sla_tribunal` bell notification; a non-player stays unaffected.
- [ ] **Step 2: Run** `e2e/env/up.sh`, `e2e/env/sync.sh`, `cd e2e && E2E_ENV_FILE=../.e2e.local.env npx playwright test tribunal` → PASS (also on `GLPI_VERSION=11.0`).
- [ ] **Step 3: Write** the docs and CHANGELOG entries.
- [ ] **Step 4: Run** `scripts/test-all.sh` and `scripts/coverage.sh` → PASS; report uncovered tribunal lines.
- [ ] **Step 5: Commit** `test(e2e): SLA Tribunal; docs and changelog`, push, open the PR (decisions and alternatives in the description), `gh pr merge --auto --squash`.
