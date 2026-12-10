<?php

/**
 * SLA Tribunal core (Tribunal.php): shared groups, group choice, the Valkey lobby, match
 * creation and the overdue ticket choice. Runs against a valkey-server that enforces the
 * exact `user rt-glpi` ACL line of deploy/examples/valkey.conf.example.
 *
 * php -d extension=igbinary -d extension=redis plugin/tests/tribunal_test.php
 *
 * @license GPL-3.0-or-later
 */

declare(strict_types=1);

// Buffer test output so the in-process endpoint tests (`header()`, `http_response_code()`)
// never trigger "headers already sent" warnings under PHP CLI.
ob_start();
register_shutdown_function(static function (): void {
    while (ob_get_level() > 0) {
        ob_end_flush();
    }
});

// --- The rt-glpi ACL line, and a valkey-server enforcing it ------------------------------

$root = dirname(__DIR__, 2);
$rtGlpiLine = null;
foreach (explode("\n", (string) file_get_contents("$root/deploy/examples/valkey.conf.example")) as $line) {
    if (str_starts_with(trim($line), 'user rt-glpi ')) {
        $rtGlpiLine = trim($line);
        break;
    }
}
if ($rtGlpiLine === null || !extension_loaded('redis')) {
    fwrite(STDERR, "FAIL tribunal_test needs the rt-glpi ACL line and the redis extension\n");
    exit(1);
}
$aclTokens = array_slice(preg_split('/\s+/', $rtGlpiLine) ?: [], 1);
$aclAllowed = [];
foreach ($aclTokens as $tok) {
    if (str_starts_with($tok, '+')) {
        $aclAllowed[strtolower(explode('|', substr($tok, 1), 2)[0])] = true;
    }
}

$valkeyBin = trim((string) shell_exec('command -v valkey-server 2>/dev/null || true'));
if ($valkeyBin === '') {
    fwrite(STDERR, "FAIL tribunal_test needs valkey-server\n");
    exit(1);
}
$dir = sys_get_temp_dir() . '/glpi-rt-trib-' . getmypid();
@mkdir($dir, 0700);
$sock = $dir . '/v.sock';
$aclArgs = array_map(static fn(string $t): string => str_starts_with($t, '>') ? '>test-trib-pass' : $t, $aclTokens);
$proc = proc_open(
    array_merge(
        [$valkeyBin, '--port', '0', '--unixsocket', $sock, '--save', '', '--appendonly', 'no', '--user', 'default', 'off', '--user'],
        $aclArgs,
        ['--user', 'testadmin', 'on', '>test-admin-pw', '~*', '&*', '+@all']
    ),
    [1 => ['file', '/dev/null', 'w'], 2 => ['file', '/dev/null', 'w']],
    $pipes
);
for ($i = 0; $i < 200 && !file_exists($sock); $i++) {
    usleep(10_000);
}
register_shutdown_function(static function () use ($proc, $sock, $dir): void {
    if (is_resource($proc)) {
        proc_terminate($proc);
        proc_close($proc);
    }
    @unlink($sock);
    @rmdir($dir);
});

require __DIR__ . '/bootstrap.php';

use GlpiPlugin\Realtime\Tribunal;
use GlpiPlugin\Realtime\Valkey;

$rt = new Redis();
$rt->connect($sock);
$rt->auth(['rt-glpi', 'test-trib-pass']);
$rt->select(6);
$admin = new Redis();
$admin->connect($sock);
$admin->auth(['testadmin', 'test-admin-pw']);
$admin->select(6);

if (!function_exists('getEntitiesRestrictCriteria')) {
    /** @return array<mixed> active entities only, like GLPI without recursion */
    function getEntitiesRestrictCriteria(string $table = '', string $field = '', mixed $value = '', bool|string $is_recursive = false): array
    {
        $ids = array_map('intval', (array) ($_SESSION['glpiactiveentities'] ?? [0]));
        return [($table !== '' ? "$table." : '') . ($field !== '' ? $field : 'entities_id') => $ids];
    }
}

if (!class_exists('DBmysql', false)) {
    class DBmysql {}
}

/**
 * A small DBmysql iterator double: FROM/INNER JOIN/LEFT JOIN with aliases, WHERE (=, IN,
 * NULL, comparison operators, NOT, OR, AND, nested), ORDER, LIMIT, SELECT aliasing,
 * GROUPBY with a MIN aggregate (`'MIN' => 'table.col AS alias'`). An
 * unknown column in WHERE throws, so typos in the code under test do not pass silently.
 */
final class TribunalFakeDB extends DBmysql
{
    /** @var array<string, list<array<string, mixed>>> */
    public array $tables = [];
    /** @var array<string, list<string>> */
    public array $schema = [
        'glpi_tickets'        => ['id', 'name', 'status', 'entities_id', 'is_deleted', 'time_to_resolve'],
        'glpi_groups_tickets' => ['id', 'tickets_id', 'groups_id', 'type'],
        'glpi_tickets_users'  => ['id', 'tickets_id', 'users_id', 'type'],
        'glpi_groups_users'   => ['id', 'users_id', 'groups_id'],
        'glpi_groups'         => ['id', 'name', 'is_assign'],
    ];
    /** @var list<array<string, mixed>> */
    public array $log = [];

    public function fieldExists(string $table, string $field): bool
    {
        return in_array($field, $this->schema[$table] ?? [], true);
    }

    /** @return array{0: string, 1: string} table, alias */
    private static function split(string $spec): array
    {
        if (preg_match('/^(\S+)\s+AS\s+(\w+)$/i', $spec, $m)) {
            return [$m[1], $m[2]];
        }
        return [$spec, $spec];
    }

    /**
     * @param array<string, mixed> $row
     * @return array<string, mixed>
     */
    private function prefixed(string $table, string $alias, array $row): array
    {
        $out = [];
        foreach ($this->schema[$table] as $col) {
            $out["$alias.$col"] = $row[$col] ?? null;
            $out["$table.$col"] = $row[$col] ?? null;
        }
        return $out;
    }

    /**
     * @param array<string, mixed> $row
     * @param array<mixed> $where
     */
    private function matches(array $row, array $where, string $base): bool
    {
        foreach ($where as $k => $v) {
            if ($k === 'NOT') {
                if ($this->matches($row, (array) $v, $base)) {
                    return false;
                }
                continue;
            }
            if ($k === 'OR') {
                $any = false;
                foreach ((array) $v as $sk => $sv) {
                    if ($this->matches($row, is_int($sk) ? (array) $sv : [$sk => $sv], $base)) {
                        $any = true;
                        break;
                    }
                }
                if (!$any) {
                    return false;
                }
                continue;
            }
            if ($k === 'AND' || is_int($k)) {
                if (!$this->matches($row, (array) $v, $base)) {
                    return false;
                }
                continue;
            }
            $col = str_contains((string) $k, '.') ? (string) $k : "$base.$k";
            if (!array_key_exists($col, $row)) {
                throw new RuntimeException("Unknown column $k");
            }
            $val = $row[$col];
            if ($v === null) {
                $ok = $val === null;
            } elseif (is_array($v) && isset($v[0]) && in_array($v[0], ['<', '<=', '>', '>=', '<>'], true)) {
                $ok = $val !== null && match ($v[0]) {
                    '<' => $val < $v[1],
                    '<=' => $val <= $v[1],
                    '>' => $val > $v[1],
                    '>=' => $val >= $v[1],
                    '<>' => $val != $v[1],
                };
            } elseif (is_array($v)) {
                if ($v === []) {
                    throw new RuntimeException('Empty IN');
                }
                $ok = $val !== null && in_array($val, $v, false);
            } else {
                $ok = $val !== null && $val == $v;
            }
            if (!$ok) {
                return false;
            }
        }
        return true;
    }

    /**
     * @param list<array<string, mixed>> $rows
     * @param array<string, mixed> $joins
     * @return list<array<string, mixed>>
     */
    private function join(array $rows, array $joins, bool $left, string $base): array
    {
        foreach ($joins as $spec => $def) {
            [$jt, $ja] = self::split((string) $spec);
            $on = (array) $def['ON'];
            $pairs = [];
            $extra = [];
            foreach ($on as $k => $v) {
                if (is_int($k)) {
                    $extra[] = $v;
                } else {
                    $pairs[(string) $k] = (string) $v;
                }
            }
            $other = array_values(array_diff(array_keys($pairs), [$ja]))[0];
            $out = [];
            foreach ($rows as $row) {
                $found = false;
                foreach ($this->tables[$jt] ?? [] as $jr) {
                    $merged = $row + $this->prefixed($jt, $ja, $jr);
                    if ($merged["$ja.{$pairs[$ja]}"] != $row["$other.{$pairs[$other]}"]) {
                        continue;
                    }
                    if ($extra !== [] && !$this->matches($merged, $extra, $base)) {
                        continue;
                    }
                    $found = true;
                    $out[] = $merged;
                }
                if (!$found && $left) {
                    $out[] = $row + $this->prefixed($jt, $ja, []);
                }
            }
            $rows = $out;
        }
        return $rows;
    }

    /**
     * @param array<string, mixed> $req
     * @return ArrayIterator<int, array<string, mixed>>
     */
    public function request(array $req): ArrayIterator
    {
        $this->log[] = $req;
        [$table, $alias] = self::split((string) $req['FROM']);
        $rows = array_map(fn(array $r): array => $this->prefixed($table, $alias, $r), $this->tables[$table] ?? []);
        $rows = $this->join($rows, (array) ($req['INNER JOIN'] ?? []), false, $alias);
        $rows = $this->join($rows, (array) ($req['LEFT JOIN'] ?? []), true, $alias);
        $rows = array_values(array_filter($rows, fn(array $r): bool => $this->matches($r, (array) ($req['WHERE'] ?? []), $alias)));
        $orders = (array) ($req['ORDER'] ?? []);
        usort($rows, static function (array $a, array $b) use ($orders, $alias): int {
            foreach ($orders as $o) {
                [$c, $d] = array_pad(preg_split('/\s+/', trim((string) $o)) ?: [], 2, 'ASC');
                $c = str_contains($c, '.') ? $c : "$alias.$c";
                $cmp = ($a[$c] <=> $b[$c]) * (strtoupper($d) === 'DESC' ? -1 : 1);
                if ($cmp !== 0) {
                    return $cmp;
                }
            }
            return 0;
        });
        if (isset($req['LIMIT'])) {
            $rows = array_slice($rows, 0, (int) $req['LIMIT']);
        }
        $full = static fn(string $c): string => str_contains($c, '.') ? $c : "$alias.$c";
        if (isset($req['GROUPBY'])) {
            $grouped = [];
            foreach ($rows as $r) {
                $k = implode('|', array_map(static fn(mixed $c): string => (string) $r[$full((string) $c)], (array) $req['GROUPBY']));
                $grouped[$k][] = $r;
            }
        } else {
            $grouped = array_map(static fn(array $r): array => [$r], $rows);
        }
        $out = [];
        foreach ($grouped as $group) {
            $o = [];
            foreach ((array) ($req['SELECT'] ?? []) as $fn => $s) {
                $s = (string) $s;
                if ($fn === 'MIN') {
                    [$col, $as] = preg_split('/\s+AS\s+/i', $s) ?: [$s, $s];
                    $vals = array_filter(array_column($group, $full($col)), static fn(mixed $v): bool => $v !== null);
                    $o[$as] = $vals === [] ? null : min($vals);
                    continue;
                }
                if (!is_int($fn)) {
                    throw new RuntimeException("Unsupported SELECT $fn");
                }
                $o[str_contains($s, '.') ? substr($s, strrpos($s, '.') + 1) : $s] = $group[0][$full($s)];
            }
            $out[] = $o;
        }
        return new ArrayIterator($out);
    }
}

/** A ticket whose `can(READ)` the test decides, with GLPI's link URL. */
final class TribunalFakeTicket extends CommonDBTM
{
    /** @var array<int, true> */
    public static array $unreadable = [];

    public function can($id, $right): bool
    {
        $this->fields = ['id' => (int) $id];
        return $right === READ && !isset(self::$unreadable[(int) $id]);
    }

    public function getLinkURL(): string
    {
        return '/glpi/front/ticket.form.php?id=' . $this->getID();
    }
}

$resetAll = static function () use ($admin): void {
    $admin->flushDB();
    Tribunal::reset();
    Valkey::reset();
    Toolbox::$logs = [];
};

$_SESSION['glpiactiveentities'] = [0, 1];
User::$db = [];
for ($u = 1; $u <= 60; $u++) {
    User::$db[$u] = ['name' => "Tech $u", 'picture' => null];
}

// --- 1. sharedGroups ---------------------------------------------------------------------

$shared = Tribunal::sharedGroups([1, 2, 3, 4], [1 => [20, 10], 2 => [10], 3 => [20, 30], 4 => []]);
check($shared === [10 => [1, 2], 20 => [1, 3]], 'sharedGroups: pairs sharing different groups, singletons and groupless users left out');
check(
    Tribunal::sharedGroups([3, 1, 2], [1 => [10], 2 => [10], 3 => [10]]) === [10 => [3, 1, 2]],
    'sharedGroups: members keep the order of $uids'
);
check(Tribunal::sharedGroups([1, 2], [1 => [10], 2 => [20]]) === [], 'sharedGroups: nothing in common gives []');
check(Tribunal::sharedGroups([1, 1], [1 => [10]]) === [], 'sharedGroups: a user counted twice is still one member');

// --- 2. chooseGroup ----------------------------------------------------------------------

$three = [10 => [1, 2], 20 => [1, 3], 30 => [2, 3]];
check(Tribunal::chooseGroup($three, [10 => 5000, 20 => 1000, 30 => null]) === 20, 'chooseGroup: the most overdue ticket wins');
check(Tribunal::chooseGroup($three, [10 => 1000, 20 => 1000, 30 => 2000]) === 10, 'chooseGroup: tie goes to the lowest group id');
check(Tribunal::chooseGroup($three, [10 => null, 20 => null]) === 10, 'chooseGroup: no overdue ticket anywhere goes to the lowest group id');
check(Tribunal::chooseGroup([], []) === null, 'chooseGroup: no shared group gives null');

// --- 3. Lobby ----------------------------------------------------------------------------

$resetAll();
Valkey::$override = $rt;
$lobbyKey = Valkey::key('trib:lobby');
Tribunal::join(1, 1000);
Tribunal::join(1, 1001); // the same technician from a second tab
check(Tribunal::lobby(1001) === [1], 'lobby: two tabs of one user give one entry');
$entry = json_decode((string) $admin->hGet($lobbyKey, '1'), true);
check($entry === ['since' => 1000, 'seen' => 1001], 'lobby: a second join keeps since and refreshes seen');
check($admin->ttl($lobbyKey) > 0, 'lobby: the hash has a TTL');
Tribunal::join(2, 1002);
check(Tribunal::lobby(1002) === [1, 2], 'lobby: members ordered by arrival');
check(Tribunal::lobby(1016) === [2], 'lobby: an entry not seen for 15 s is dropped');
check($admin->hExists($lobbyKey, '1') === false, 'lobby: the stale entry is removed from Valkey');
Tribunal::leave(2);
check(Tribunal::lobby(1016) === [], 'lobby: leave removes the user');

// --- 4. maybeStart -----------------------------------------------------------------------

$groups = [];
$tickets = [];
$DB = new TribunalFakeDB();
$DB->tables['glpi_groups'] = [
    ['id' => 10, 'name' => 'Network', 'is_assign' => 1],
    ['id' => 20, 'name' => 'Servers', 'is_assign' => 1],
    ['id' => 40, 'name' => 'Desk', 'is_assign' => 1],
    ['id' => 60, 'name' => 'Lonely', 'is_assign' => 1],
];
$withOverrides = static function () use (&$groups, &$tickets): void {
    Tribunal::$groupsOverride = static function (array $uids) use (&$groups): array {
        $out = [];
        foreach ($uids as $u) {
            if (isset($groups[$u])) {
                $out[$u] = $groups[$u];
            }
        }
        return $out;
    };
    Tribunal::$ticketOverride = static function (int $g) use (&$tickets): ?array {
        return $tickets[$g] ?? null;
    };
    // Unfiltered ranking: every eligible ticket counts, whoever asks.
    Tribunal::$rankOverride = static function (array $gids) use (&$tickets): array {
        $out = [];
        foreach ($gids as $g) {
            if (isset($tickets[$g])) {
                $out[$g] = $tickets[$g]['ttr'];
            }
        }
        return $out;
    };
};

$resetAll();
Valkey::$override = $rt;
$withOverrides();
$metaKey = Valkey::key('trib:meta');
$groups = [1 => [10, 20], 2 => [10, 20], 50 => [60]];
$tickets = [
    10 => ['id' => 7, 'name' => 'Printer on fire', 'ttr' => 1500, 'url' => '/t/7'],
    20 => ['id' => 8, 'name' => 'Disk full', 'ttr' => 1200, 'url' => '/t/8'],
];
Tribunal::join(50, 1999);
Tribunal::join(1, 2000);
check(Tribunal::maybeStart(1, 2000) === null, 'maybeStart: a single user does not start');
check($admin->hGet($metaKey, 'pair_at') === false, 'maybeStart: no eligible pair, no pair_at');
Tribunal::join(2, 2001);
check(Tribunal::maybeStart(2, 2001) === null, 'maybeStart: the first eligible pair does not start at once');
check($admin->hGet($metaKey, 'pair_at') === '2001', 'maybeStart: pair_at set when the first eligible pair is found');
check(Tribunal::maybeStart(1, 2005) === null, 'maybeStart: no start before 5 s after pair_at');
check(Tribunal::maybeStart(2, 2006) === null, 'maybeStart: only the lowest uid of the group creates the match');
check(Tribunal::lobby(2006) === [50, 1, 2], 'maybeStart: the lobby is untouched until the match starts');
$mid = Tribunal::maybeStart(1, 2006);
check(is_string($mid) && preg_match('/^[0-9a-f]{16}$/', $mid) === 1, 'maybeStart: starts at 5 s with a 16-hex match id');
$m = Tribunal::match((string) $mid);
check(is_array($m), 'match: the stored match is readable');
check(
    $m !== null
        && $m['id'] === $mid
        && in_array($m['game'], Tribunal::GAMES, true)
        && is_int($m['seed']) && $m['seed'] >= 0 && $m['seed'] <= 0xFFFFFFFF
        && $m['players'] === [['id' => 1, 'name' => 'Tech 1'], ['id' => 2, 'name' => 'Tech 2']]
        && $m['referee'] === 1
        && $m['starts_at'] === 2009000,
    'match: id, game, seed, players with names, referee = lowest id, starts_at = now + 3 s in ms'
);
check(
    $m !== null && $m['group'] === ['id' => 20, 'name' => 'Servers'] && $m['ticket'] === $tickets[20],
    'match: of several shared groups, the one with the most overdue ticket, and its ticket'
);
check(array_keys($m ?? []) === ['id', 'game', 'seed', 'players', 'referee', 'group', 'starts_at', 'ticket'], 'match: exactly the documented keys');
check(Tribunal::currentMatchOf(1) === $mid && Tribunal::currentMatchOf(2) === $mid, 'currentMatchOf: each player points to the match');
check(Tribunal::currentMatchOf(50) === null, 'currentMatchOf: null for a user in no match');
$curTtl = $admin->ttl(Valkey::key('trib:cur:1'));
$mTtl = $admin->ttl(Valkey::key("trib:m:$mid"));
check($curTtl > 0 && $curTtl <= Tribunal::MATCH_TTL && $mTtl > 0 && $mTtl <= Tribunal::MATCH_TTL, 'match and trib:cur keys expire after MATCH_TTL');
check(Tribunal::lobby(2006) === [50], 'maybeStart: players leave the lobby, a user without a shared group stays');
check($admin->hGet($metaKey, 'pair_at') === false, 'maybeStart: pair_at cleared once the match is created');
check(Tribunal::match('0123456789abcdef') === null && Tribunal::match('../x') === null, 'match: unknown or malformed id gives null');

// A second creation from another tab of the creator, which read the lobby before the match removed it.
$admin->hSet($lobbyKey, '1', json_encode(['since' => 2000, 'seen' => 2010]));
$admin->hSet($lobbyKey, '2', json_encode(['since' => 2001, 'seen' => 2010]));
Tribunal::maybeStart(1, 2010);
check(Tribunal::maybeStart(1, 2016) === null, 'maybeStart: users already in a match are not matched again (other tab)');
check(Tribunal::currentMatchOf(1) === $mid, 'maybeStart: the first match stays current');

// Joining again after a match is a new consent: the old match is forgotten.
Tribunal::join(1, 2100);
check(Tribunal::currentMatchOf(1) === null, 'join: a new consent leaves the previous match');

// pair_at is reset when the lobby no longer holds an eligible pair.
$resetAll();
Valkey::$override = $rt;
$withOverrides();
$groups = [1 => [10], 2 => [10]];
$tickets = [];
Tribunal::join(1, 3000);
Tribunal::join(2, 3000);
Tribunal::maybeStart(1, 3000);
check($admin->hGet($metaKey, 'pair_at') === '3000', 'pair_at set for the pair');
Tribunal::leave(2);
Tribunal::maybeStart(1, 3002);
check($admin->hGet($metaKey, 'pair_at') === false, 'pair_at reset when the pair breaks up');
Tribunal::join(2, 3003);
check(Tribunal::maybeStart(1, 3003) === null && Tribunal::maybeStart(1, 3007) === null, 'a pair formed later gets its own 5 s window');
$mid2 = Tribunal::maybeStart(1, 3008);
$m2 = Tribunal::match((string) $mid2);
check(
    $m2 !== null && $m2['group'] === ['id' => 10, 'name' => 'Network'] && $m2['ticket'] === null,
    'match: no overdue ticket gives ticket null (acquittal)'
);

// 9 consenting users of one group: 8 players by arrival, the 9th waits.
$resetAll();
Valkey::$override = $rt;
$withOverrides();
$groups = array_fill_keys(range(11, 19), [40]);
// Arrival order differs from id order: 11, the lowest id, arrives eighth.
$order = [12, 13, 14, 15, 16, 17, 18, 11, 19];
foreach ($order as $i => $u) {
    Tribunal::join($u, 4000 + $i);
}
Tribunal::maybeStart(12, 4008);
check(Tribunal::maybeStart(12, 4013) === null, 'maybeStart: the creator is the lowest uid among the players, not the first arrival');
$mid3 = Tribunal::maybeStart(11, 4013);
$m3 = Tribunal::match((string) $mid3);
check(
    $m3 !== null && array_column($m3['players'], 'id') === [12, 13, 14, 15, 16, 17, 18, 11] && $m3['referee'] === 11,
    'maybeStart: 9 consenting give 8 players in arrival order, referee the lowest id'
);
check(Tribunal::lobby(4013) === [19], 'maybeStart: the 9th stays in the lobby');
check($admin->hGet($metaKey, 'pair_at') === false, 'maybeStart: the late arrival waits for a new pair');

// The e2e tests' forced game and seed: only with the test plugin rtseed active, only from
// its own configuration context, only a well-formed value.
$forceMatch = static function (int $t) use ($resetAll, $rt, $withOverrides, &$groups, &$tickets): ?array {
    $resetAll();
    Valkey::$override = $rt;
    $withOverrides();
    $groups = [1 => [10], 2 => [10]];
    $tickets = [];
    Tribunal::join(1, $t);
    Tribunal::join(2, $t);
    Tribunal::maybeStart(1, $t);
    return Tribunal::match((string) Tribunal::maybeStart(1, $t + Tribunal::GATHER_SECONDS));
};
Config::$contexts['plugin:rtseed'] = ['tribunal_force' => 'roulette:7'];
Plugin::$active = [];
$seeds = [];
$games = [];
for ($i = 0; $i < 6; $i++) {
    $mf = $forceMatch(6000 + 10 * $i);
    $seeds[] = $mf['seed'] ?? -1;
    $games[$mf['game'] ?? ''] = true;
}
check(Tribunal::forced() === null, 'forced: ignored when rtseed is not active (any production GLPI)');
check(!in_array(7, $seeds, true) && count(array_unique($seeds)) > 1, 'forced: without rtseed, seeds stay drawn');
Plugin::$active = ['rtseed'];
check(Tribunal::forced() === ['game' => 'roulette', 'seed' => 7], 'forced: read from plugin:rtseed when rtseed is active');
$mf = $forceMatch(7000);
check($mf !== null && $mf['game'] === 'roulette' && $mf['seed'] === 7, 'forced: the match gets the forced game and seed');
$badForce = true;
foreach (['', 'roulette', 'bowling:7', 'roulette:-1', 'roulette:4294967296', 'roulette:7 ', 'chairs:1:2'] as $bad) {
    Config::$contexts['plugin:rtseed'] = ['tribunal_force' => $bad];
    $badForce = $badForce && Tribunal::forced() === null;
}
check($badForce, 'forced: a malformed value is ignored');
Config::$contexts = [];
Config::$values['tribunal_force'] = 'roulette:7';
check(Tribunal::forced() === null, "forced: never read from the plugin's own settings");
Config::$fail = true;
check(Tribunal::forced() === null, 'forced: no database, nothing forced');
Config::$fail = false;
unset(Config::$values['tribunal_force']);
Plugin::$active = [];

// Callers whose sessions see different tickets still agree on the group and its creator.
// Disjoint groups 10 {1, 2} and 20 {3, 4}: user 1 can only read group 20's ticket, user 3
// only group 10's; ranking on what each one can read would make each defer to the other.
$resetAll();
Valkey::$override = $rt;
$withOverrides();
$groups = [1 => [10], 2 => [10], 3 => [20], 4 => [20]];
$tickets = [
    10 => ['id' => 7, 'name' => 'Printer on fire', 'ttr' => 1000, 'url' => '/t/7'],
    20 => ['id' => 8, 'name' => 'Disk full', 'ttr' => 2000, 'url' => '/t/8'],
];
$viewer = 0;
$visible = [1 => [20], 3 => [10]];
Tribunal::$ticketOverride = static function (int $g) use (&$tickets, &$viewer, $visible): ?array {
    return in_array($g, $visible[$viewer] ?? [], true) ? $tickets[$g] : null;
};
foreach ([1, 2, 3, 4] as $u) {
    Tribunal::join($u, 6000);
}
Tribunal::maybeStart(1, 6000);
$created = [];
foreach ([3, 1, 4, 2] as $u) { // the same instant, in any order
    $viewer = $u;
    $id = Tribunal::maybeStart($u, 6005);
    if ($id !== null) {
        $created[$u] = $id;
    }
}
$m5 = count($created) === 1 && isset($created[1]) ? Tribunal::match($created[1]) : null;
check(
    $m5 !== null && $m5['group']['id'] === 10 && array_column($m5['players'], 'id') === [1, 2],
    'divergent visibility (disjoint groups): every caller ranks alike, exactly one match, by the lowest uid of the most overdue group'
);
check($m5 !== null && $m5['ticket'] === null, 'divergent visibility: the ticket is picked in the creator\'s session (unreadable: acquittal)');
check(Tribunal::lobby(6005) === [3, 4], 'divergent visibility: the other group waits for its own match');

// Overlapping groups 10 {1, 2} and 20 {2, 3}: user 1 can only read 10's ticket, user 2 only
// 20's; both decide at the same instant: user 2 must not end up in two matches.
$resetAll();
Valkey::$override = $rt;
$withOverrides();
$groups = [1 => [10], 2 => [10, 20], 3 => [20]];
$tickets = [
    10 => ['id' => 7, 'name' => 'Printer on fire', 'ttr' => 2000, 'url' => '/t/7'],
    20 => ['id' => 8, 'name' => 'Disk full', 'ttr' => 1000, 'url' => '/t/8'],
];
$visible = [1 => [10], 2 => [20]];
Tribunal::$ticketOverride = static function (int $g) use (&$tickets, &$viewer, $visible): ?array {
    return in_array($g, $visible[$viewer] ?? [], true) ? $tickets[$g] : null;
};
foreach ([1, 2, 3] as $u) {
    Tribunal::join($u, 6100);
}
Tribunal::maybeStart(1, 6100);
$created = [];
foreach ([1, 2, 3] as $u) {
    $viewer = $u;
    $id = Tribunal::maybeStart($u, 6105);
    if ($id !== null) {
        $created[$u] = $id;
    }
}
$m6 = count($created) === 1 && isset($created[2]) ? Tribunal::match($created[2]) : null;
check(
    $m6 !== null && $m6['group']['id'] === 20 && array_column($m6['players'], 'id') === [2, 3] && $m6['ticket'] === $tickets[20],
    'divergent visibility (overlapping groups): one match, for the most overdue group, created by its lowest uid'
);
check(Tribunal::lobby(6105) === [1], 'divergent visibility: user 2 is in one match only, user 1 waits');

// touch(): refreshes a lobby member, never re-adds a player nor touches its match.
$resetAll();
Valkey::$override = $rt;
$withOverrides();
$groups = [1 => [10], 2 => [10]];
$tickets = [];
Tribunal::join(1, 7000);
Tribunal::join(2, 7000);
Tribunal::touch(1, 7010);
check(Tribunal::lobby(7020) === [1], 'touch: keeps a lobby member from going stale (the untouched one is dropped)');
check(json_decode((string) $admin->hGet($lobbyKey, '1'), true) === ['since' => 7000, 'seen' => 7010], 'touch: keeps since, refreshes seen');
Tribunal::touch(3, 7020);
check(Tribunal::lobby(7020) === [1], 'touch: never adds a user who did not join');
Tribunal::touch(1, 7040);
check(Tribunal::lobby(7040) === [], 'touch: a stale entry is not revived');
Tribunal::join(1, 7100);
Tribunal::join(2, 7100);
Tribunal::maybeStart(1, 7100);
$mid7 = Tribunal::maybeStart(1, 7105);
check(is_string($mid7), 'touch: a match was created');
Tribunal::touch(1, 7106);
Tribunal::touch(2, 7106);
check(Tribunal::currentMatchOf(1) === $mid7 && Tribunal::currentMatchOf(2) === $mid7, 'touch: players keep their current match');
check(Tribunal::lobby(7106) === [], 'touch: players are not re-added to the lobby');
// A member re-added by a racing tab (entry present, already in a match) is not refreshed.
$admin->hSet($lobbyKey, '1', json_encode(['since' => 7100, 'seen' => 7101]));
Tribunal::touch(1, 7107);
check(json_decode((string) $admin->hGet($lobbyKey, '1'), true)['seen'] === 7101, 'touch: no refresh for a user already in a match');

// --- 5. DB queries: assignGroupsOf, worstTicket, a match built from the database ----------

$resetAll();
Valkey::$override = $rt;
$now = time();
$at = static fn(int $delta): string => date('Y-m-d H:i:s', $now + $delta);
$DB->tables['glpi_groups'][] = ['id' => 70, 'name' => 'Watchers', 'is_assign' => 0];
$DB->tables['glpi_groups_users'] = [
    ['id' => 1, 'users_id' => 1, 'groups_id' => 10],
    ['id' => 2, 'users_id' => 1, 'groups_id' => 70],
    ['id' => 3, 'users_id' => 2, 'groups_id' => 10],
    ['id' => 4, 'users_id' => 2, 'groups_id' => 70],
    ['id' => 5, 'users_id' => 4, 'groups_id' => 20],
];
check(Tribunal::assignGroupsOf([1, 2, 3]) === [1 => [10], 2 => [10]], 'assignGroupsOf: direct memberships of groups with is_assign = 1');
$queries = count($DB->log);
check(Tribunal::assignGroupsOf([]) === [] && count($DB->log) === $queries, 'assignGroupsOf: no query for no user');

$ticket = static function (int $id, ?string $ttr, array $extra = []) use ($DB): void {
    $DB->tables['glpi_tickets'][] = $extra + ['id' => $id, 'name' => "Ticket $id", 'status' => 2, 'entities_id' => 0, 'is_deleted' => 0, 'time_to_resolve' => $ttr];
};
$groupLink = static function (int $tid, int $gid, int $type = CommonITILActor::ASSIGN) use ($DB): void {
    $DB->tables['glpi_groups_tickets'][] = ['id' => count($DB->tables['glpi_groups_tickets'] ?? []) + 1, 'tickets_id' => $tid, 'groups_id' => $gid, 'type' => $type];
};
$userLink = static function (int $tid, int $uid, int $type) use ($DB): void {
    $DB->tables['glpi_tickets_users'][] = ['id' => count($DB->tables['glpi_tickets_users'] ?? []) + 1, 'tickets_id' => $tid, 'users_id' => $uid, 'type' => $type];
};
$DB->tables['glpi_tickets'] = [];
$DB->tables['glpi_groups_tickets'] = [];
$DB->tables['glpi_tickets_users'] = [];
$ticket(101, $at(-3600));                 // eligible
$groupLink(101, 10);
$ticket(102, $at(-7200));                 // a technician is assigned
$groupLink(102, 10);
$userLink(102, 9, CommonITILActor::ASSIGN);
$ticket(103, $at(-9000), ['status' => CommonITILObject::SOLVED]);
$groupLink(103, 10);
$ticket(104, $at(3600));                  // not overdue yet
$groupLink(104, 10);
$ticket(105, null);                       // no time to resolve
$groupLink(105, 10);
$ticket(106, $at(-8000));                 // group only observer
$groupLink(106, 10, CommonITILActor::OBSERVER);
$ticket(107, $at(-8500), ['is_deleted' => 1]);
$groupLink(107, 10);
$ticket(108, $at(-8600), ['entities_id' => 99]);
$groupLink(108, 10);
$ticket(109, $at(-8700));                 // not readable in this session
$groupLink(109, 10);
TribunalFakeTicket::$unreadable = [109 => true];
$ticket(110, $at(-9900));                 // another group
$groupLink(110, 20);
$ticket(111, $at(-4000));                 // a requester, no technician: eligible, most overdue
$groupLink(111, 10);
$userLink(111, 3, CommonITILActor::REQUESTER);
$ticket(112, $at(-9500), ['status' => CommonITILObject::CLOSED]);
$groupLink(112, 10);
Tribunal::$itemFactory = static fn(): CommonDBTM => new TribunalFakeTicket();

check(
    Tribunal::worstTicket(10) === ['id' => 111, 'name' => 'Ticket 111', 'ttr' => strtotime($at(-4000)), 'url' => '/glpi/front/ticket.form.php?id=111'],
    'worstTicket: the most overdue eligible ticket (assigned technician, solved, closed, not overdue, no TTR, observer group, deleted, other entity, unreadable excluded)'
);
check(Tribunal::worstTicket(30) === null, 'worstTicket: no eligible ticket gives null');
$last = end($DB->log);
check(is_array($last) && ($last['LIMIT'] ?? null) === 10, 'worstTicket: looks at the 10 oldest time_to_resolve at most');

Tribunal::join(1, $now);
Tribunal::join(2, $now);
Tribunal::join(3, $now);
Tribunal::maybeStart(1, $now);
$mid4 = Tribunal::maybeStart(1, $now + Tribunal::GATHER_SECONDS);
$m4 = Tribunal::match((string) $mid4);
check(
    $m4 !== null
        && array_column($m4['players'], 'id') === [1, 2]
        && $m4['group'] === ['id' => 10, 'name' => 'Network']
        && ($m4['ticket']['id'] ?? null) === 111,
    'maybeStart from the database: assign group, its name and its most overdue ticket'
);

// groupRanks: unfiltered MIN(time_to_resolve) of eligible tickets per group.
$_SESSION['glpiactiveentities'] = [5];
$ranks = Tribunal::groupRanks([10, 20, 30]);
ksort($ranks);
check(
    $ranks === [10 => strtotime($at(-8700)), 20 => strtotime($at(-9900))],
    'groupRanks: per group, the oldest eligible time to resolve, whatever the session (other entity, unreadable included)'
);
$_SESSION['glpiactiveentities'] = [0, 1];

// From the database, callers in different entities: same group, one match.
$resetAll();
Valkey::$override = $rt;
Tribunal::$itemFactory = static fn(): CommonDBTM => new TribunalFakeTicket();
$DB->tables['glpi_groups_users'] = [
    ['id' => 1, 'users_id' => 21, 'groups_id' => 10],
    ['id' => 2, 'users_id' => 22, 'groups_id' => 10],
    ['id' => 3, 'users_id' => 23, 'groups_id' => 20],
    ['id' => 4, 'users_id' => 24, 'groups_id' => 20],
];
$DB->tables['glpi_tickets'] = [];
$DB->tables['glpi_groups_tickets'] = [];
$DB->tables['glpi_tickets_users'] = [];
$ticket(201, $at(-5000), ['entities_id' => 1]); // group 10, most overdue, entity 1 only
$groupLink(201, 10);
$ticket(202, $at(-1000), ['entities_id' => 2]); // group 20, entity 2 only
$groupLink(202, 20);
TribunalFakeTicket::$unreadable = [];
$entitiesOf = [21 => [2], 22 => [2], 23 => [1], 24 => [1]];
foreach ([21, 22, 23, 24] as $u) {
    Tribunal::join($u, $now);
}
Tribunal::maybeStart(21, $now);
$created = [];
foreach ([23, 21, 24, 22] as $u) {
    $_SESSION['glpiactiveentities'] = $entitiesOf[$u];
    $id = Tribunal::maybeStart($u, $now + Tribunal::GATHER_SECONDS);
    if ($id !== null) {
        $created[$u] = $id;
    }
}
$_SESSION['glpiactiveentities'] = [0, 1];
$m8 = count($created) === 1 && isset($created[21]) ? Tribunal::match($created[21]) : null;
check(
    $m8 !== null && $m8['group']['id'] === 10 && $m8['ticket'] === null,
    'from the database, callers in different entities: one match for the most overdue group, ticket picked in the creator\'s entities'
);

// --- 6. Endpoint ajax/tribunal.php ------------------------------------------------------

use Glpi\Exception\Http\AccessDeniedHttpException;
use GlpiPlugin\Realtime\Access;
use GlpiPlugin\Realtime\Events;
use GlpiPlugin\Realtime\Inbox;
use GlpiPlugin\Realtime\InboxBuffer;
use GlpiPlugin\Realtime\Request;
use GlpiPlugin\Realtime\Settings;

/** An ITIL ticket double for accept(): rows, READ, canAssignToMe and the entity are the test's. */
final class TribunalItilTicket extends CommonITILObject
{
    /** @var array<int, int> id => entities_id */
    public static array $rows = [];
    /** @var array<int, true> */
    public static array $unreadable = [];
    public static bool $canAssign = true;

    public static function getType(): string
    {
        return 'Ticket';
    }

    public function getFromDB($id): bool
    {
        if (!isset(self::$rows[(int) $id])) {
            return false;
        }
        $this->fields = ['id' => (int) $id, 'entities_id' => self::$rows[(int) $id]];
        return true;
    }

    public function can($id, $right): bool
    {
        $this->fields += ['id' => (int) $id];
        return $right === READ && !isset(self::$unreadable[(int) $id]);
    }

    public function canAssignToMe(): bool
    {
        return self::$canAssign;
    }

    public function getLinkURL(): string
    {
        return '/glpi/front/ticket.form.php?id=' . $this->getID();
    }
}

/**
 * Runs the endpoint as Session::$uid.
 *
 * @param array<string, mixed>|null $body
 * @param array<string, string> $query more GET parameters
 * @return array{0: int, 1: mixed}
 */
$call = static function (string $method, ?string $action = null, ?array $body = null, array $query = []) use ($root): array {
    $_SERVER['REQUEST_METHOD'] = $method;
    $_GET = $method === 'GET' && $action !== null ? ['action' => $action] + $query : [];
    Request::$body = $body === null ? '' : (string) json_encode($body);
    http_response_code(200);
    ob_start();
    try {
        require "$root/plugin/ajax/tribunal.php";
    } finally {
        $out = (string) ob_get_clean();
        Request::$body = null;
    }
    return [(int) http_response_code(), json_decode($out, true)];
};
$denied = static function (callable $fn): bool {
    ob_start();
    try {
        $fn();
    } catch (AccessDeniedHttpException) {
        return true;
    } finally {
        ob_end_clean();
    }
    return false;
};

$resetAll();
Valkey::$override = $rt;
Events::$autoFlush = false;
$dirDouble = new FakeDirectory();
$dirDouble->groups[10] = [3, 5, 8, 12];
Inbox::$directory = $dirDouble;
Tribunal::$itemFactory = static fn(): CommonDBTM => new TribunalItilTicket();
$groups = [3 => [10], 5 => [10], 8 => [10]];
$tickets = [];
$withOverrides();
Tribunal::$ticketOverride = static fn(int $g): ?array => null;
CommonITILActor::$added = [];

// 6a. Guards.
Session::$uid = false;
check($denied(static fn() => $call('GET', 'state')), 'endpoint: not logged in is refused');
Session::$uid = 3;
Access::$lookup = static fn(): int => 0;
Access::reset();
check($denied(static fn() => $call('GET', 'state')), 'endpoint: Access::check() refuses users without the plugin right');
Access::$lookup = static fn(): int => Access::USE;
Access::reset();
Session::$interface = 'helpdesk';
[$code, $out] = $call('GET', 'state');
check($code === 403 && is_array($out) && !isset($out['available']), 'endpoint: helpdesk interface gets 403');
[$code] = $call('POST', null, ['action' => 'join']);
check($code === 403 && Tribunal::lobby(time()) === [], 'endpoint: helpdesk interface cannot join');
Session::$interface = 'central';
[$code] = $call('POST', null, ['action' => 'state']);
check($code === 405, 'endpoint: state is GET only');
[$code] = $call('GET', 'join');
check($code === 405 && Tribunal::lobby(time()) === [], 'endpoint: join is POST only');
[$code] = $call('PUT', 'state');
check($code === 405, 'endpoint: other methods refused');
[$code] = $call('POST', null, ['action' => 'nope']);
check($code === 400, 'endpoint: unknown action gives 400');

// 6b. join, state, leave.
[$code, $out] = $call('POST', null, ['action' => 'join']);
check($code === 200 && $out === ['ok' => true], 'join: {"ok": true}');
Session::$uid = 9;
$before = (int) floor(microtime(true) * 1000);
[$code, $out] = $call('GET', 'state');
$after = (int) floor(microtime(true) * 1000);
check(
    is_array($out) && is_int($out['now_ms'] ?? null) && $out['now_ms'] >= $before && $out['now_ms'] <= $after,
    'state: now_ms is GLPI\'s clock in unix ms (the client corrects its own clock with it)'
);
check(
    $code === 200 && is_array($out)
        && array_keys($out) === ['available', 'assign_enabled', 'lobby', 'starts_in_ms', 'match', 'verdict', 'accepted', 'caps', 'now_ms']
        && $out['available'] === true && $out['assign_enabled'] === false
        && $out['lobby'] === [['id' => 3, 'name' => 'Tech 3']]
        && $out['starts_in_ms'] === null && $out['match'] === null && $out['verdict'] === null
        && $out['accepted'] === false && $out['caps'] === [],
    'state: the documented keys, lobby members with names'
);
check(Tribunal::lobby(time()) === [3], 'state: a user who did not join is not added');
$admin->hSet($lobbyKey, '3', json_encode(['since' => time() - 10, 'seen' => time() - 10]));
Session::$uid = 3;
$call('GET', 'state');
$seen = json_decode((string) $admin->hGet($lobbyKey, '3'), true);
check(is_array($seen) && $seen['seen'] >= time() - 1 && $seen['since'] === time() - 10, 'state: refreshes the seen time of a lobby member');
Session::$uid = 5;
$call('POST', null, ['action' => 'join']);
[, $out] = $call('GET', 'state');
check($out['starts_in_ms'] === null && $admin->hGet($metaKey, 'pair_at') === false, 'state without lobby=1: no matching (not even pair_at)');
[, $out] = $call('GET', 'state', null, ['lobby' => '1']);
check(is_int($out['starts_in_ms'] ?? null) && $out['starts_in_ms'] > 0 && $out['starts_in_ms'] <= Tribunal::GATHER_SECONDS * 1000, 'state: an eligible pair gives starts_in_ms');
// Only a tab in the lobby (lobby=1) may create the match: every other hub tab of the
// creator polls too, and two creators' tabs would race (no SETNX in the ACL).
$admin->hSet($metaKey, 'pair_at', (string) (time() - Tribunal::GATHER_SECONDS - 1));
Session::$uid = 3;
foreach ([3, 5] as $u) {
    Session::$uid = $u;
    $call('GET', 'state');
    $call('GET', 'state', null, ['lobby' => '0']);
}
check(Tribunal::currentMatchOf(3) === null && Tribunal::currentMatchOf(5) === null && Tribunal::lobby(time()) === [3, 5], 'state without lobby=1 never creates a match');
Session::$uid = 3;
$call('GET', 'state', null, ['lobby' => '1']);
$mLobby = Tribunal::currentMatchOf(3);
check(is_string($mLobby) && Tribunal::currentMatchOf(5) === $mLobby, 'state with lobby=1 creates the match (lowest uid)');
foreach ([3, 5] as $u) {
    $admin->del(Valkey::key("trib:cur:$u"));
}
$admin->del(Valkey::key("trib:m:$mLobby"));
Tribunal::join(3, time());
Tribunal::join(5, time());
Session::$uid = 5;
[$code, $out] = $call('POST', null, ['action' => 'leave']);
check($code === 200 && $out === ['ok' => true] && Tribunal::lobby(time()) === [3], 'leave: {"ok": true}, the user leaves the lobby');

// 6c. A match, as maybeStart() writes it.
$mkMatch = static function (array $players, ?int $ticketId, int $gid = 10) use ($admin): string {
    $id = bin2hex(random_bytes(8));
    $match = [
        'id' => $id, 'game' => 'potato', 'seed' => 42,
        'players' => array_map(static fn(int $p): array => ['id' => $p, 'name' => "Tech $p"], $players),
        'referee' => min($players), 'group' => ['id' => $gid, 'name' => 'Network'], 'starts_at' => time() * 1000,
        'ticket' => $ticketId === null ? null : ['id' => $ticketId, 'name' => "Ticket $ticketId", 'ttr' => time() - 3600, 'url' => "/glpi/front/ticket.form.php?id=$ticketId"],
    ];
    $admin->hSet(Valkey::key("trib:m:$id"), 'json', json_encode($match));
    $admin->expire(Valkey::key("trib:m:$id"), Tribunal::MATCH_TTL);
    foreach ($players as $p) {
        $admin->hSet(Valkey::key("trib:cur:$p"), 'm', $id);
    }
    return $id;
};
$admin->del($lobbyKey);
$mA = $mkMatch([3, 5, 8], 301);
TribunalItilTicket::$unreadable = [301 => true];
Session::$uid = 5;
[, $out] = $call('GET', 'state');
check(
    ($out['match']['id'] ?? null) === $mA && ($out['match']['ticket']['id'] ?? null) === 301
        && array_key_exists('name', $out['match']['ticket'] ?? []) && $out['match']['ticket']['name'] === null,
    'state: a player who cannot read the ticket gets its name as null'
);
check(array_key_exists('ttr', $out['match']['ticket'] ?? []) && $out['match']['ticket']['ttr'] === null, 'state: a player who cannot read the ticket gets no ttr either');
TribunalItilTicket::$unreadable = [];
[, $out] = $call('GET', 'state');
check(($out['match']['ticket']['name'] ?? null) === 'Ticket 301', 'state: a player who can read the ticket gets its name');
check(is_int($out['match']['ticket']['ttr'] ?? null), 'state: a player who can read the ticket gets its ttr');
check(Tribunal::lobby(time()) === [], 'state: a player is not added to the lobby');

// 6d. verdict.
$verdict = static fn(string $m, mixed $loser, ?array $absent = null): array => $call('POST', null, ['action' => 'verdict', 'match' => $m, 'loser' => $loser] + ($absent === null ? [] : ['absent' => $absent]));
$verdictOf = static fn(string $m): mixed => $admin->hGet(Valkey::key("trib:m:$m"), 'verdict');
Session::$uid = 9;
[$code] = $verdict($mA, 8);
check($code === 403 && $verdictOf($mA) === false, 'verdict: refused from a non-player');
Session::$uid = 5;
[$code] = $verdict($mA, 8);
check($code === 403 && $verdictOf($mA) === false, 'verdict: refused from a player who is not the referee');
[$code] = $verdict($mA, 8, [5]);
check($code === 403 && $verdictOf($mA) === false, 'verdict: absent may not hold the caller');
[$code] = $verdict($mA, 8, [3, 9]);
check($code === 403 && $verdictOf($mA) === false, 'verdict: absent may only hold players');
[$code] = $verdict($mA, 9, [3]);
check($code === 403 && $verdictOf($mA) === false, 'verdict: the loser must be a player');
[$code] = $verdict($mA, '8', [3]);
check($code === 400 && $verdictOf($mA) === false, 'verdict: a non-integer loser is rejected');
[$code] = $verdict($mA, 8, ['3']);
check($code === 400 && $verdictOf($mA) === false, 'verdict: non-integer absent ids are rejected');
[$code] = $verdict('zz', 8, [3]);
check($code === 403, 'verdict: a malformed match id is refused');
[$code, $out] = $verdict($mA, 8, [3]);
check($code === 200 && $out === ['ok' => true] && $verdictOf($mA) === '8', 'verdict: accepted from the successor when the referee is absent');
$capOf = static fn(int $u): mixed => $admin->hGet(Valkey::key('trib:caps'), (string) $u);
check($capOf(8) === (string) strtotime('tomorrow'), 'verdict: the loser wears the cap until midnight');
check($admin->ttl(Valkey::key('trib:caps')) > 0, 'verdict: the caps hash expires');
Session::$uid = 3;
[$code, $out] = $verdict($mA, 5);
check($code === 200 && $out === ['ok' => false] && $verdictOf($mA) === '8' && $capOf(5) === false, 'verdict: a second verdict is ignored');
[, $out] = $call('GET', 'state');
check(($out['verdict'] ?? null) === ['loser' => 8] && ($out['accepted'] ?? null) === false && ($out['caps'] ?? null) === [8], 'state: verdict, accepted and caps');

// 6e. accept.
$accept = static fn(string $m): array => $call('POST', null, ['action' => 'accept', 'match' => $m]);
$tribunalRows = static fn(): array => array_values(array_filter(InboxBuffer::pendingRows(), static fn(array $r): bool => $r['event'] === Inbox::TRIBUNAL));
$DB->tables['glpi_tickets'] = [];
$DB->tables['glpi_groups_tickets'] = [];
$DB->tables['glpi_tickets_users'] = [];
foreach ([301, 302, 303, 304] as $tid) {
    $ticket($tid, $at(-3600));
    $groupLink($tid, 10);
    TribunalItilTicket::$rows[$tid] = 0;
}
Session::$uid = 5;
[$code] = $accept($mA);
check($code === 403, 'accept: refused for a player who is not the loser');
Session::$uid = 9;
[$code] = $accept($mA);
check($code === 403, 'accept: refused for a non-player');
Session::$uid = 8;
InboxBuffer::reset();
[$code, $out] = $accept($mA);
check(
    $code === 200 && $out === ['ok' => true, 'outcome' => 'open_only', 'url' => '/glpi/front/ticket.form.php?id=301']
        && CommonITILActor::$added === [] && $tribunalRows() === [],
    'accept, setting off: open_only, ticket untouched, no notification'
);

Config::$values['tribunal_assign'] = '1';
Settings::reset();
$mB = $mkMatch([3, 8], 302);
Session::$uid = 3;
$verdict($mB, 8);
Session::$uid = 8;
InboxBuffer::reset();
[$code, $out] = $accept($mB);
check($code === 200 && $out === ['ok' => true, 'outcome' => 'assigned', 'url' => '/glpi/front/ticket.form.php?id=302'], 'accept, setting on: assigned');
check(
    CommonITILActor::$added === [['Ticket_User', ['tickets_id' => 302, 'users_id' => 8, 'type' => CommonITILActor::ASSIGN, 'use_notification' => 1]]],
    'accept: the loser is assigned as technician, like assign.php'
);
$rows = $tribunalRows();
check(
    count($rows) === 3
        && array_column($rows, 'users_id') === [3, 5, 12]
        && array_unique(array_column($rows, 'channel')) === ['group']
        && array_unique(array_column($rows, 'items_id')) === [302]
        && json_decode($rows[0]['detail'], true) === ['loser' => 8],
    'accept: one sla_tribunal notification to each group member (not the loser), channel group, detail loser'
);
check($capOf(8) === false, 'accept: the cap is cleared');
check($admin->hGet(Valkey::key("trib:m:$mB"), 'accepted') !== false, 'accept: the match is marked accepted');
[, $out] = $call('GET', 'state');
check(($out['accepted'] ?? null) === true, 'state: accepted true after accept');
CommonITILActor::$added = [];
InboxBuffer::reset();
[$code] = $accept($mB);
check($code === 403 && CommonITILActor::$added === [] && $tribunalRows() === [], 'accept: a second accept is refused');

// Assigned meanwhile: no jurisdiction.
$mC = $mkMatch([3, 8], 303);
Session::$uid = 3;
$verdict($mC, 8);
$userLink(303, 12, CommonITILActor::ASSIGN);
Session::$uid = 8;
InboxBuffer::reset();
[$code, $out] = $accept($mC);
check(
    $code === 200 && $out === ['ok' => false, 'outcome' => 'no_jurisdiction', 'url' => '/glpi/front/ticket.form.php?id=303']
        && CommonITILActor::$added === [] && $tribunalRows() === [],
    'accept: a ticket assigned meanwhile gives no_jurisdiction, no assignment, no notification'
);

// canAssignToMe() refused: no jurisdiction.
$mD = $mkMatch([3, 8], 304);
Session::$uid = 3;
$verdict($mD, 8);
Session::$uid = 8;
TribunalItilTicket::$canAssign = false;
[, $out] = $accept($mD);
check(($out['outcome'] ?? null) === 'no_jurisdiction' && CommonITILActor::$added === [], 'accept: canAssignToMe() refused gives no_jurisdiction');
TribunalItilTicket::$canAssign = true;

// No ticket: acquittal.
$mE = $mkMatch([3, 8], null);
Session::$uid = 3;
$verdict($mE, 8);
Session::$uid = 8;
[$code, $out] = $accept($mE);
check($code === 200 && $out === ['ok' => true, 'outcome' => 'acquitted', 'url' => ''] && CommonITILActor::$added === [], 'accept: no ticket gives acquitted');

// Bell off: assigned, no notification.
Config::$values['feature_bell'] = '0';
Settings::reset();
$DB->tables['glpi_tickets_users'] = [];
$mF = $mkMatch([3, 8], 304);
Session::$uid = 3;
$verdict($mF, 8);
Session::$uid = 8;
InboxBuffer::reset();
[$code, $out] = $accept($mF);
check(($out['outcome'] ?? null) === 'assigned' && count(CommonITILActor::$added) === 1 && $tribunalRows() === [], 'accept, bell off: assigned without notification');
unset(Config::$values['feature_bell'], Config::$values['tribunal_assign']);
Settings::reset();
InboxBuffer::reset();

// 6f. assign.php shares GlpiDirectory::assignSelf().
$assignSrc = (string) file_get_contents("$root/plugin/ajax/assign.php");
$tribSrc = (string) file_get_contents("$root/plugin/src/Tribunal.php");
check(str_contains($assignSrc, 'GlpiDirectory::assignSelf($item, $uid)') && str_contains($tribSrc, 'GlpiDirectory::assignSelf('), 'assign.php and the Tribunal both assign through GlpiDirectory::assignSelf()');

// --- 7. Only rt-glpi ACL commands --------------------------------------------------------

check(Toolbox::$logs === [], 'every Valkey command ran under the rt-glpi ACL without error');
$src = (string) file_get_contents("$root/plugin/src/Tribunal.php");
preg_match_all('/\$r->(\w+)\(/', $src, $calls);
$used = array_unique(array_map('strtolower', $calls[1]));
$refused = array_values(array_filter($used, static fn(string $c): bool => !isset($aclAllowed[$c])));
check($used !== [] && $refused === [], 'Tribunal.php only calls commands of the rt-glpi ACL' . ($refused !== [] ? ': ' . implode(', ', $refused) : ''));

// --- 8. Valkey down: fail-open -------------------------------------------------------------

$resetAll();
// A client whose connection failed (a never-connected phpredis 6 client would lazily
// connect to 127.0.0.1:6379, possibly a real Valkey on the machine).
$broken = new Redis();
try {
    $broken->connect("$dir/absent.sock");
} catch (Throwable) {
}
Valkey::$override = $broken;
$threw = false;
$lobbyDown = $startDown = $curDown = 'not run';
try {
    Tribunal::join(1, 5000);
    $lobbyDown = Tribunal::lobby(5000);
    $startDown = Tribunal::maybeStart(1, 5010);
    $curDown = Tribunal::currentMatchOf(1);
    Tribunal::leave(1);
} catch (Throwable) {
    $threw = true;
}
check(!$threw, 'Valkey down: no exception');
check($lobbyDown === [] && $startDown === null && $curDown === null, 'Valkey down: join is a no-op, lobby() is [], no match');
Session::$uid = 3;
[$code, $out] = $call('GET', 'state');
check($code === 200 && $out === ['available' => false], 'Valkey down: state gives {"available": false}');
$downAll = true;
foreach (['join', 'leave', 'verdict', 'accept'] as $a) {
    [$code, $out] = $call('POST', null, ['action' => $a, 'match' => '0123456789abcdef', 'loser' => 3]);
    $downAll = $downAll && $code === 200 && $out === ['available' => false];
}
check($downAll, 'Valkey down: every POST action gives {"available": false}');
Valkey::$override = $rt;
Valkey::reset();
check(Tribunal::lobby(5000) === [], 'Valkey down: nothing was written');

Tribunal::reset();
$rt->close();
$admin->close();
exit($GLOBALS['failures'] === 0 ? 0 : 1);
