<?php

/**
 * @license GPL-3.0-or-later
 */

declare(strict_types=1);

namespace GlpiPlugin\Realtime;

use CommonDBTM;
use CommonITILActor;
use CommonITILObject;
use Redis;
use Session;
use Ticket;

/**
 * SLA Tribunal (3D hub easter egg): the lobby of consenting technicians, the matching of
 * those who share an assignable GLPI group, and the choice of that group's most overdue
 * ticket with no technician assigned. State lives in Valkey (fail-open: without Valkey
 * the lobby is empty and no match starts); GLPI's database decides groups and tickets.
 *
 * Keys (under `key_prefix`):
 * - `trib:lobby`  hash uid => {"since": int, "seen": int}
 * - `trib:meta`   hash `pair_at` (unix time the first eligible pair was seen)
 * - `trib:m:{id}` hash `json` (the match), later `verdict` (the loser's uid), `accepted`
 *   (unix time); TTL MATCH_TTL
 * - `trib:cur:{uid}` hash `m` => match id; TTL MATCH_TTL
 * - `trib:caps`   hash uid => unix expiry of the dunce cap
 *
 * Only commands of the `rt-glpi` ACL are used (no SETNX/ZADD/INCR, no Lua).
 *
 * @phpstan-type TribunalTicket array{id: int, name: string, ttr: int, url: string}
 * @phpstan-type TribunalMatch array{
 *     id: string,
 *     game: string,
 *     seed: int,
 *     players: list<array{id: int, name: string}>,
 *     referee: int,
 *     group: array{id: int, name: string},
 *     starts_at: int,
 *     ticket: TribunalTicket|null,
 * }
 * @phpstan-type TribunalRecord array{match: TribunalMatch, loser: int|null, accepted: bool}
 * @phpstan-type TribunalAccept array{outcome: 'assigned'|'open_only'|'no_jurisdiction'|'acquitted', url: string}
 */
final class Tribunal
{
    public const GAMES = ['potato', 'chairs', 'phone', 'roulette'];
    public const LOBBY_STALE_SECONDS = 15;
    public const GATHER_SECONDS = 5;
    public const MAX_PLAYERS = 8;
    public const MATCH_TTL = 300;

    /** Countdown between match creation and the game's start. */
    private const COUNTDOWN_SECONDS = 3;
    /** Tickets read per group when looking for one the session can read. */
    private const TICKET_CANDIDATES = 10;
    /** Lobby and meta hashes vanish when nobody refreshes them. */
    private const LOBBY_TTL = 4 * self::LOBBY_STALE_SECONDS;

    /** @internal tests: (\Closure(list<int>): array<int, list<int>>)|null */
    public static ?\Closure $groupsOverride = null;

    /** @internal tests: (\Closure(int): (TribunalTicket|null))|null */
    public static ?\Closure $ticketOverride = null;

    /** @internal tests: (\Closure(list<int>): array<int, int>)|null, replaces groupRanks() */
    public static ?\Closure $rankOverride = null;

    /** @internal tests: (\Closure(): CommonDBTM)|null, the ticket object used for `can()` */
    public static ?\Closure $itemFactory = null;

    /** @internal tests */
    public static function reset(): void
    {
        self::$groupsOverride = null;
        self::$ticketOverride = null;
        self::$rankOverride = null;
        self::$itemFactory = null;
    }

    // --- Pure helpers ---------------------------------------------------------------------

    /**
     * Groups shared by at least two of $uids.
     *
     * @param list<int> $uids
     * @param array<int, list<int>> $groupsByUser uid => group ids
     * @return array<int, list<int>> group id => its members among $uids (in $uids order), sorted by group id
     */
    public static function sharedGroups(array $uids, array $groupsByUser): array
    {
        $members = [];
        foreach (array_values(array_unique($uids)) as $uid) {
            foreach (array_unique($groupsByUser[$uid] ?? []) as $gid) {
                $members[$gid][] = $uid;
            }
        }
        $members = array_filter($members, static fn(array $m): bool => count($m) >= 2);
        ksort($members);
        return $members;
    }

    /**
     * The group whose eligible ticket is the most overdue (smallest time to resolve); the
     * lowest group id on a tie or when no group has one.
     *
     * @param array<int, list<int>> $shared
     * @param array<int, ?int> $worstTtrByGroup group id => time to resolve (unix) or null
     */
    public static function chooseGroup(array $shared, array $worstTtrByGroup): ?int
    {
        $best = null;
        $bestTtr = null;
        $ids = array_keys($shared);
        sort($ids);
        foreach ($ids as $gid) {
            $ttr = $worstTtrByGroup[$gid] ?? null;
            if ($best === null || ($ttr !== null && ($bestTtr === null || $ttr < $bestTtr))) {
                $best = $gid;
                $bestTtr = $ttr;
            }
        }
        return $best;
    }

    // --- Database -------------------------------------------------------------------------

    /**
     * Direct memberships of groups tickets can be assigned to (no subgroups).
     *
     * @param list<int> $uids
     * @return array<int, list<int>> uid => group ids (users in no such group are absent)
     */
    public static function assignGroupsOf(array $uids): array
    {
        if (self::$groupsOverride !== null) {
            /** @var array<int, list<int>> $overridden */
            $overridden = (self::$groupsOverride)($uids);
            return $overridden;
        }
        global $DB;
        if ($uids === [] || !$DB instanceof \DBmysql) {
            return [];
        }
        $out = [];
        foreach ($DB->request([
            'SELECT'     => ['gu.users_id', 'gu.groups_id'],
            'FROM'       => 'glpi_groups_users AS gu',
            'INNER JOIN' => ['glpi_groups AS g' => ['ON' => ['g' => 'id', 'gu' => 'groups_id']]],
            'WHERE'      => ['gu.users_id' => array_values(array_unique($uids)), 'g.is_assign' => 1],
            'ORDER'      => ['gu.groups_id ASC'],
        ]) as $row) {
            if (!is_array($row) || !is_numeric($row['users_id'] ?? null) || !is_numeric($row['groups_id'] ?? null)) {
                continue;
            }
            $uid = (int) $row['users_id'];
            $gid = (int) $row['groups_id'];
            if (!in_array($gid, $out[$uid] ?? [], true)) {
                $out[$uid][] = $gid;
            }
        }
        return $out;
    }

    /**
     * The group's most overdue eligible ticket readable in this session: not solved or
     * closed, not deleted, the group assigned, no technician assigned, time to resolve
     * past, in the active entities.
     *
     * @return TribunalTicket|null
     */
    public static function worstTicket(int $groupsId): ?array
    {
        if (self::$ticketOverride !== null) {
            /** @var TribunalTicket|null $overridden */
            $overridden = (self::$ticketOverride)($groupsId);
            return $overridden;
        }
        global $DB;
        if (!$DB instanceof \DBmysql) {
            return null;
        }
        $t = 'glpi_tickets';
        $criteria = self::eligibleCriteria([$groupsId]);
        $criteria['WHERE'][] = getEntitiesRestrictCriteria($t, '', '', false);
        $rows = $DB->request([
            'SELECT' => ["$t.id", "$t.name", "$t.time_to_resolve"],
            'ORDER'  => ["$t.time_to_resolve ASC", "$t.id ASC"],
            'LIMIT'  => self::TICKET_CANDIDATES,
        ] + $criteria);
        foreach ($rows as $row) {
            if (!is_array($row) || !is_numeric($row['id'] ?? null) || !is_string($row['time_to_resolve'] ?? null)) {
                continue;
            }
            $id = (int) $row['id'];
            $ttr = strtotime($row['time_to_resolve']);
            if ($id <= 0 || $ttr === false) {
                continue;
            }
            $item = self::newTicket();
            if (!$item->can($id, READ)) {
                continue;
            }
            $name = is_string($row['name'] ?? null) ? trim($row['name']) : '';
            return [
                'id'   => $id,
                'name' => $name !== '' ? $name : '#' . $id,
                'ttr'  => $ttr,
                'url'  => $item->getLinkURL(),
            ];
        }
        return null;
    }

    /**
     * FROM, JOINs and WHERE of the eligible tickets of $groups, whatever the session:
     * not deleted, not solved or closed, one of the groups assigned, no technician
     * assigned, time to resolve past.
     *
     * @param list<int> $groups
     * @return array{FROM: string, 'INNER JOIN': array<string, mixed>, 'LEFT JOIN': array<string, mixed>, WHERE: list<array<mixed>>}
     */
    private static function eligibleCriteria(array $groups): array
    {
        $t = 'glpi_tickets';
        $closed = array_values(array_unique(array_map(
            static fn(mixed $s): int => is_numeric($s) ? (int) $s : -1,
            [...Ticket::getSolvedStatusArray(), ...Ticket::getClosedStatusArray()]
        )));
        $where = [
            ["$t.is_deleted" => 0, 'gt.groups_id' => $groups, 'tu.id' => null],
            ["$t.time_to_resolve" => ['<', date('Y-m-d H:i:s')]],
            ['NOT' => ["$t.time_to_resolve" => null]],
        ];
        if ($closed !== []) {
            $where[] = ['NOT' => ["$t.status" => $closed]];
        }
        return [
            'FROM'       => $t,
            'INNER JOIN' => [
                'glpi_groups_tickets AS gt' => [
                    'ON' => ['gt' => 'tickets_id', $t => 'id', ['AND' => ['gt.type' => CommonITILActor::ASSIGN]]],
                ],
            ],
            'LEFT JOIN'  => [
                'glpi_tickets_users AS tu' => [
                    'ON' => ['tu' => 'tickets_id', $t => 'id', ['AND' => ['tu.type' => CommonITILActor::ASSIGN]]],
                ],
            ],
            'WHERE'      => $where,
        ];
    }

    /**
     * The smallest time to resolve among each group's eligible tickets, the same for every
     * session (no entity or `can()` filter): every would-be creator ranks the shared groups
     * alike, so they agree on the group and on who creates its match. Only timestamps,
     * never ticket data.
     *
     * @param list<int> $groups
     * @return array<int, int> group id => unix time (groups without an eligible ticket absent)
     */
    public static function groupRanks(array $groups): array
    {
        if (self::$rankOverride !== null) {
            /** @var array<int, int> $overridden */
            $overridden = (self::$rankOverride)($groups);
            return $overridden;
        }
        global $DB;
        if ($groups === [] || !$DB instanceof \DBmysql) {
            return [];
        }
        $out = [];
        foreach ($DB->request([
            'SELECT'  => ['gt.groups_id', 'MIN' => 'glpi_tickets.time_to_resolve AS ttr'],
            'GROUPBY' => ['gt.groups_id'],
        ] + self::eligibleCriteria(array_values(array_unique($groups)))) as $row) {
            if (!is_array($row) || !is_numeric($row['groups_id'] ?? null) || !is_string($row['ttr'] ?? null)) {
                continue;
            }
            $ttr = strtotime($row['ttr']);
            if ($ttr !== false) {
                $out[(int) $row['groups_id']] = $ttr;
            }
        }
        return $out;
    }

    private static function newTicket(): CommonDBTM
    {
        if (self::$itemFactory !== null) {
            $item = (self::$itemFactory)();
            if ($item instanceof CommonDBTM) {
                return $item;
            }
        }
        return new Ticket();
    }

    private static function groupName(int $groupsId): string
    {
        global $DB;
        if ($DB instanceof \DBmysql) {
            foreach ($DB->request(['SELECT' => ['name'], 'FROM' => 'glpi_groups', 'WHERE' => ['id' => $groupsId], 'LIMIT' => 1]) as $row) {
                $name = is_array($row) && is_string($row['name'] ?? null) ? trim($row['name']) : '';
                if ($name !== '') {
                    return $name;
                }
            }
        }
        return '#' . $groupsId;
    }

    private static function userName(int $uid): string
    {
        $name = trim((string) getUserName($uid));
        return $name !== '' ? $name : '#' . $uid;
    }

    // --- Lobby (Valkey) -------------------------------------------------------------------

    private static function key(string $suffix): string
    {
        return Valkey::key('trib:' . $suffix);
    }

    /**
     * The user consents to play. A second join while in the lobby (another tab) keeps the
     * arrival time; a new consent (not in the lobby, or a stale entry) forgets the user's
     * previous match.
     */
    public static function join(int $uid, int $now): void
    {
        Valkey::run(static function (Redis $r) use ($uid, $now): void {
            $lobby = self::key('lobby');
            $entry = self::decodeLobby($r->hGetAll($lobby))[$uid] ?? null;
            $present = $entry !== null && $now - $entry['seen'] < self::LOBBY_STALE_SECONDS;
            $since = $present ? $entry['since'] : $now;
            $r->multi();
            if (!$present) {
                $r->del(self::key("cur:$uid"));
            }
            $r->hSet($lobby, (string) $uid, (string) json_encode(['since' => $since, 'seen' => $now]));
            $r->expire($lobby, self::LOBBY_TTL);
            $r->exec();
        });
    }

    /**
     * Keeps a lobby member in (polling): refreshes `seen` only when the user's entry is
     * present and fresh, and the user is not in a match. Never adds an entry, never touches
     * `trib:cur:*` (only join() is a consent).
     */
    public static function touch(int $uid, int $now): void
    {
        Valkey::run(static function (Redis $r) use ($uid, $now): void {
            $lobby = self::key('lobby');
            $r->multi();
            $r->hGetAll($lobby);
            $r->exists(self::key("cur:$uid"));
            $res = $r->exec();
            if (!is_array($res) || !in_array($res[1] ?? 1, [0, false], true)) {
                return;
            }
            $entry = self::decodeLobby($res[0] ?? null)[$uid] ?? null;
            if ($entry === null || $now - $entry['seen'] >= self::LOBBY_STALE_SECONDS) {
                return;
            }
            $r->multi();
            $r->hSet($lobby, (string) $uid, (string) json_encode(['since' => $entry['since'], 'seen' => $now]));
            $r->expire($lobby, self::LOBBY_TTL);
            $r->exec();
        });
    }

    public static function leave(int $uid): void
    {
        Valkey::run(static fn(Redis $r): mixed => $r->hDel(self::key('lobby'), (string) $uid));
    }

    /**
     * Lobby members by arrival (then id), dropping those not seen for LOBBY_STALE_SECONDS.
     *
     * @return list<int>
     */
    public static function lobby(int $now): array
    {
        return array_keys(self::lobbyEntries($now));
    }

    /** @return array<int, array{since: int, seen: int}> */
    private static function lobbyEntries(int $now): array
    {
        return Valkey::run(static function (Redis $r) use ($now): array {
            $lobby = self::key('lobby');
            $entries = self::decodeLobby($r->hGetAll($lobby));
            $stale = [];
            foreach ($entries as $uid => $e) {
                if ($now - $e['seen'] >= self::LOBBY_STALE_SECONDS) {
                    $stale[] = (string) $uid;
                    unset($entries[$uid]);
                }
            }
            if ($stale !== []) {
                $r->hDel($lobby, ...$stale);
            }
            uksort($entries, static fn(int $a, int $b): int => [$entries[$a]['since'], $a] <=> [$entries[$b]['since'], $b]);
            return $entries;
        }, []);
    }

    /**
     * @param mixed $raw an HGETALL reply
     * @return array<int, array{since: int, seen: int}>
     */
    private static function decodeLobby(mixed $raw): array
    {
        $out = [];
        foreach (is_array($raw) ? $raw : [] as $uid => $json) {
            $e = is_string($json) ? json_decode($json, true) : null;
            if ((int) $uid > 0 && is_array($e) && is_int($e['since'] ?? null) && is_int($e['seen'] ?? null)) {
                $out[(int) $uid] = ['since' => $e['since'], 'seen' => $e['seen']];
            }
        }
        return $out;
    }

    // --- Matching -------------------------------------------------------------------------

    /**
     * Called on the user's polls. Tracks when the lobby first holds an eligible pair and,
     * GATHER_SECONDS later, creates the match, only when $uid is the lowest id among its
     * players (no SETNX in the ACL: the race is confined to that user's own tabs, and
     * lobby members already in a match are left out).
     *
     * @return string|null the new match id
     */
    public static function maybeStart(int $uid, int $now): ?string
    {
        $entries = self::lobbyEntries($now);
        if (!isset($entries[$uid])) {
            return null;
        }
        $uids = self::withoutMatch(array_keys($entries));
        $shared = $uids === [] ? [] : self::sharedGroups($uids, self::assignGroupsOf($uids));
        $shared = array_map(static fn(array $m): array => array_slice($m, 0, self::MAX_PLAYERS), $shared);

        $meta = self::key('meta');
        if ($shared === []) {
            Valkey::run(static fn(Redis $r): mixed => $r->hDel($meta, 'pair_at'));
            return null;
        }
        $pairAt = Valkey::run(static function (Redis $r) use ($meta, $now): int {
            $v = $r->hGetAll($meta);
            if (is_array($v) && is_numeric($v['pair_at'] ?? null)) {
                return (int) $v['pair_at'];
            }
            $r->multi();
            $r->hSet($meta, 'pair_at', (string) $now);
            $r->expire($meta, self::LOBBY_TTL);
            $r->exec();
            return $now;
        });
        if ($pairAt === null || $now < $pairAt + self::GATHER_SECONDS) {
            return null;
        }

        // Cheap check before any ticket query: $uid must create in at least one group.
        $creates = array_filter($shared, static fn(array $m): bool => in_array($uid, $m, true) && min($m) === $uid);
        if ($creates === []) {
            return null;
        }
        // The same choice in every session; the ticket itself is then picked in the
        // creator's session (null when it can read none: acquittal).
        $gid = self::chooseGroup($shared, self::groupRanks(array_keys($shared)));
        $players = $gid === null ? [] : $shared[$gid];
        if ($players === [] || min($players) !== $uid) {
            return null;
        }
        $ticket = self::worstTicket($gid);

        $forced = self::forced();
        $match = [
            'id'        => bin2hex(random_bytes(8)),
            'game'      => $forced['game'] ?? self::GAMES[random_int(0, count(self::GAMES) - 1)],
            'seed'      => $forced['seed'] ?? random_int(0, 0xFFFFFFFF),
            'players'   => array_map(static fn(int $p): array => ['id' => $p, 'name' => self::userName($p)], $players),
            'referee'   => min($players),
            'group'     => ['id' => $gid, 'name' => self::groupName($gid)],
            'starts_at' => ($now + self::COUNTDOWN_SECONDS) * 1000,
            'ticket'    => $ticket,
        ];
        $json = json_encode($match);
        if ($json === false) {
            return null;
        }
        $ok = Valkey::run(static function (Redis $r) use ($match, $json, $players, $meta): bool {
            $mKey = self::key('m:' . $match['id']);
            $r->multi();
            $r->hMSet($mKey, ['json' => $json]);
            $r->expire($mKey, self::MATCH_TTL);
            $r->hDel(self::key('lobby'), ...array_map('strval', $players));
            foreach ($players as $p) {
                $cur = self::key("cur:$p");
                $r->hSet($cur, 'm', $match['id']);
                $r->expire($cur, self::MATCH_TTL);
            }
            $r->hDel($meta, 'pair_at');
            $res = $r->exec();
            return is_array($res);
        }, false);
        return $ok ? $match['id'] : null;
    }

    /**
     * The game and seed the end-to-end tests impose (`<game>:<seed>`, e.g. `roulette:7`), so
     * that they know the loser in advance. Read only when the test plugin `rtseed`
     * (e2e/env/rtseed, never installed by deploy/install.sh nor shipped in a release) is
     * active, and from that plugin's own configuration context (`plugin:rtseed`), never from
     * this plugin's settings: on any other GLPI the game and the seed are always drawn.
     *
     * @internal e2e
     * @return array{game: string, seed: int}|null
     */
    public static function forced(): ?array
    {
        try {
            if (!\Plugin::isPluginActive('rtseed')) {
                return null;
            }
            $raw = \Config::getConfigurationValues('plugin:rtseed', ['tribunal_force'])['tribunal_force'] ?? null;
        } catch (\Throwable) {
            return null;
        }
        if (
            !is_string($raw)
            || preg_match('/^(potato|chairs|phone|roulette):(\d{1,10})$/', $raw, $m) !== 1
            || (int) $m[2] > 0xFFFFFFFF
        ) {
            return null;
        }
        return ['game' => $m[1], 'seed' => (int) $m[2]];
    }

    /**
     * Lobby members not already in a match (a tab that read the lobby before a match took
     * them out, or a refresh that raced with it).
     *
     * @param list<int> $uids
     * @return list<int>
     */
    private static function withoutMatch(array $uids): array
    {
        if (count($uids) < 2) {
            return [];
        }
        return Valkey::run(static function (Redis $r) use ($uids): array {
            $r->multi();
            foreach ($uids as $u) {
                $r->exists(self::key("cur:$u"));
            }
            $res = $r->exec();
            if (!is_array($res)) {
                return [];
            }
            $free = [];
            foreach ($uids as $i => $u) {
                if (in_array($res[$i] ?? 1, [0, false], true)) {
                    $free[] = $u;
                }
            }
            return $free;
        }, []);
    }

    /** @return TribunalMatch|null */
    public static function match(string $id): ?array
    {
        if (preg_match('/^[0-9a-f]{16}$/', $id) !== 1) {
            return null;
        }
        return Valkey::run(static function (Redis $r) use ($id): ?array {
            $h = $r->hGetAll(self::key("m:$id"));
            $m = is_array($h) && is_string($h['json'] ?? null) ? json_decode($h['json'], true) : null;
            if (!is_array($m)) {
                return null;
            }
            /** @var TribunalMatch $m written by maybeStart() */
            return $m;
        });
    }

    public static function currentMatchOf(int $uid): ?string
    {
        return Valkey::run(static function (Redis $r) use ($uid): ?string {
            $h = $r->hGetAll(self::key("cur:$uid"));
            $id = is_array($h) && is_string($h['m'] ?? null) ? $h['m'] : '';
            return $id !== '' ? $id : null;
        });
    }

    // --- Endpoint (ajax/tribunal.php) -----------------------------------------------------

    /** Whether Valkey answers: without it the tribunal is closed. */
    public static function available(): bool
    {
        return Valkey::run(static fn(Redis $r): bool => $r->ping() !== false, false);
    }

    /**
     * What the user's hub shows: the lobby, the countdown, the user's match with its verdict,
     * the capped users, and GLPI's clock (`now_ms`, unix ms: the browser compares the
     * match's times with it, not with its own clock). The ticket's name and time to resolve
     * are null when the user cannot read it.
     *
     * @return array{
     *     available: true,
     *     assign_enabled: bool,
     *     lobby: list<array{id: int, name: string}>,
     *     starts_in_ms: int|null,
     *     match: array<string, mixed>|null,
     *     verdict: array{loser: int}|null,
     *     accepted: bool,
     *     caps: list<int>,
     *     now_ms: int,
     * }
     */
    public static function state(int $uid, int $now): array
    {
        $lobby = self::lobby($now);
        $startsIn = null;
        if (in_array($uid, $lobby, true)) {
            $pairAt = Valkey::run(static function (Redis $r): ?int {
                $v = $r->hGetAll(self::key('meta'));
                return is_array($v) && is_numeric($v['pair_at'] ?? null) ? (int) $v['pair_at'] : null;
            });
            if ($pairAt !== null) {
                $startsIn = max(0, $pairAt + self::GATHER_SECONDS - $now) * 1000;
            }
        }
        $cur = self::currentMatchOf($uid);
        $record = $cur !== null ? self::record($cur) : null;
        $match = null;
        if ($record !== null && self::isPlayer($record['match'], $uid)) {
            $match = $record['match'];
            if ($match['ticket'] !== null && !self::newTicket()->can($match['ticket']['id'], READ)) {
                $match['ticket']['name'] = null;
                $match['ticket']['ttr'] = null;
            }
        } else {
            $record = null;
        }
        return [
            'available'      => true,
            'assign_enabled' => Settings::tribunalAssign(),
            'lobby'          => array_map(static fn(int $u): array => ['id' => $u, 'name' => self::userName($u)], $lobby),
            'starts_in_ms'   => $startsIn,
            'match'          => $match,
            'verdict'        => $record !== null && $record['loser'] !== null ? ['loser' => $record['loser']] : null,
            'accepted'       => $record !== null && $record['accepted'],
            'caps'           => self::caps($now),
            'now_ms'         => (int) floor(microtime(true) * 1000),
        ];
    }

    /**
     * The match with its verdict and acceptance.
     *
     * @return TribunalRecord|null
     */
    public static function record(string $id): ?array
    {
        if (preg_match('/^[0-9a-f]{16}$/', $id) !== 1) {
            return null;
        }
        return Valkey::run(static function (Redis $r) use ($id): ?array {
            return self::decodeRecord($r->hGetAll(self::key("m:$id")));
        });
    }

    /**
     * @param mixed $h an HGETALL reply of `trib:m:{id}`
     * @return TribunalRecord|null
     */
    private static function decodeRecord(mixed $h): ?array
    {
        $m = is_array($h) && is_string($h['json'] ?? null) ? json_decode($h['json'], true) : null;
        if (!is_array($m) || !is_array($m['players'] ?? null) || !is_array($m['group'] ?? null)) {
            return null;
        }
        /** @var TribunalMatch $match written by maybeStart() */
        $match = $m;
        $loser = is_string($h['verdict'] ?? null) && ctype_digit($h['verdict']) ? (int) $h['verdict'] : null;
        return ['match' => $match, 'loser' => $loser, 'accepted' => isset($h['accepted'])];
    }

    /** @param TribunalMatch $match */
    private static function isPlayer(array $match, int $uid): bool
    {
        return in_array($uid, self::playerIds($match), true);
    }

    /**
     * @param TribunalMatch $match
     * @return list<int>
     */
    private static function playerIds(array $match): array
    {
        return array_map(static fn(array $p): int => $p['id'], $match['players']);
    }

    /**
     * Records the referee's verdict: $caller must be a player, $loser a player, and $caller
     * the lowest id once the $absent players (never the caller) are left out: the referee,
     * or its successor when the referee is gone. The first verdict wins (two tabs of the
     * referee may race: either verdict is the referee's own). The loser wears the cap until
     * midnight.
     *
     * @param list<int> $absent
     * @return 'recorded'|'ignored'|'forbidden'
     */
    public static function recordVerdict(string $id, int $caller, int $loser, array $absent, int $now): string
    {
        if (preg_match('/^[0-9a-f]{16}$/', $id) !== 1) {
            return 'forbidden';
        }
        return Valkey::run(static function (Redis $r) use ($id, $caller, $loser, $absent, $now): string {
            $mKey = self::key("m:$id");
            $record = self::decodeRecord($r->hGetAll($mKey));
            if ($record === null) {
                return 'forbidden';
            }
            $players = self::playerIds($record['match']);
            if (
                !in_array($caller, $players, true)
                || !in_array($loser, $players, true)
                || in_array($caller, $absent, true)
                || array_diff($absent, $players) !== []
                || ($present = array_diff($players, $absent)) === []
                || min($present) !== $caller
            ) {
                return 'forbidden';
            }
            if ($record['loser'] !== null) {
                return 'ignored';
            }
            $until = (int) strtotime('tomorrow', $now);
            $caps = self::key('caps');
            $r->multi();
            $r->hSet($mKey, 'verdict', (string) $loser);
            $r->expire($mKey, self::MATCH_TTL); // time to accept; never a key without TTL
            $r->hSet($caps, (string) $loser, (string) $until);
            $r->expire($caps, max(1, $until - $now));
            $r->exec();
            return 'recorded';
        }, 'forbidden');
    }

    /**
     * Users wearing the dunce cap (expired ones are dropped).
     *
     * @return list<int>
     */
    public static function caps(int $now): array
    {
        return Valkey::run(static function (Redis $r) use ($now): array {
            $caps = self::key('caps');
            $h = $r->hGetAll($caps);
            $out = [];
            $expired = [];
            foreach (is_array($h) ? $h : [] as $uid => $until) {
                if ((int) $uid <= 0) {
                    continue;
                }
                if (is_numeric($until) && (int) $until > $now) {
                    $out[] = (int) $uid;
                } else {
                    $expired[] = (string) $uid;
                }
            }
            if ($expired !== []) {
                $r->hDel($caps, ...$expired);
            }
            sort($out);
            return $out;
        }, []);
    }

    /**
     * The recorded loser accepts the mission. With `tribunal_assign` on and the ticket still
     * eligible and assignable by the user in their own session (assign.php's checks), the
     * user is assigned and the group's members are told through the bell. Accepting takes
     * the cap off. A second accept after an assignment is refused.
     *
     * @return TribunalAccept|null null: not the recorded loser of the match, or already accepted
     */
    public static function accept(string $id, int $uid, int $now): ?array
    {
        $record = self::record($id);
        if ($record === null || $record['loser'] !== $uid || $record['accepted'] || !self::isPlayer($record['match'], $uid)) {
            return null;
        }
        self::clearCap($uid);
        $ticket = $record['match']['ticket'];
        if ($ticket === null) {
            return ['outcome' => 'acquitted', 'url' => ''];
        }
        $url = $ticket['url'];
        if (!Settings::tribunalAssign()) {
            return ['outcome' => 'open_only', 'url' => $url];
        }
        // Claimed before assigning, released on refusal: the notification goes out once.
        $mKey = self::key("m:$id");
        $claimed = Valkey::run(static function (Redis $r) use ($mKey, $now): bool {
            $r->multi();
            $r->hSet($mKey, 'accepted', (string) $now);
            $r->expire($mKey, self::MATCH_TTL);
            return is_array($r->exec());
        }, false);
        if (!$claimed) {
            return null;
        }
        $tid = $ticket['id'];
        $gid = $record['match']['group']['id'];
        $item = self::newTicket();
        if (
            !$item instanceof CommonITILObject
            || !self::stillEligible($tid, $gid)
            || !$item->getFromDB($tid)
            || !$item->can($tid, READ)
            || !$item->canAssignToMe()
            || !Session::haveAccessToEntity($item->getEntityID())
            || !GlpiDirectory::assignSelf($item, $uid)
        ) {
            Valkey::run(static fn(Redis $r): mixed => $r->hDel($mKey, 'accepted'));
            return ['outcome' => 'no_jurisdiction', 'url' => $url];
        }
        if (Settings::featureEnabled('bell')) {
            Api::notify('Ticket', $tid, Inbox::TRIBUNAL, Inbox::dir()->groupMembers($gid), [
                'channel' => 'group',
                'detail'  => ['loser' => $uid],
            ]);
        }
        return ['outcome' => 'assigned', 'url' => $url];
    }

    private static function clearCap(int $uid): void
    {
        Valkey::run(static fn(Redis $r): mixed => $r->hDel(self::key('caps'), (string) $uid));
    }

    /** The ticket is still one the tribunal may assign: same rules as when it was chosen. */
    private static function stillEligible(int $ticketId, int $groupsId): bool
    {
        global $DB;
        if (!$DB instanceof \DBmysql) {
            return false;
        }
        $criteria = self::eligibleCriteria([$groupsId]);
        $criteria['WHERE'][] = ['glpi_tickets.id' => $ticketId];
        foreach ($DB->request(['SELECT' => ['glpi_tickets.id'], 'LIMIT' => 1] + $criteria) as $row) {
            if (is_array($row) && is_numeric($row['id'] ?? null) && (int) $row['id'] === $ticketId) {
                return true;
            }
        }
        return false;
    }
}
