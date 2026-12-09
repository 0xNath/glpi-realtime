<?php

/**
 * SQL batching, fail-open cleanup guards, and SharedRead optimization tests using an
 * in-memory DB stub that mirrors GLPI's DBmysql API (including rejecting empty IN criteria).
 * php -d extension=igbinary -d extension=redis plugin/tests/batch_sql_test.php <valkey-port>
 *
 * @license GPL-3.0-or-later
 */

declare(strict_types=1);

require __DIR__ . '/bootstrap.php';

use GlpiPlugin\Realtime\Events;
use GlpiPlugin\Realtime\GlpiDirectory;
use GlpiPlugin\Realtime\Grants;
use GlpiPlugin\Realtime\Inbox;
use GlpiPlugin\Realtime\InboxBuffer;
use GlpiPlugin\Realtime\InboxCache;
use GlpiPlugin\Realtime\InboxStore;
use GlpiPlugin\Realtime\SharedRead;

if (!function_exists('getAncestorsOf')) {
    /** @return array<int, int> */
    function getAncestorsOf(string $table, int $id): array
    {
        return $id === 0 ? [] : [0 => 0];
    }
}

if (!function_exists('getSonsOf')) {
    /** @var array<int, list<int>> */
    $GLOBALS['test_group_sons'] = [];

    /** @return array<int, int> */
    function getSonsOf(string $table, int $id): array
    {
        $out = [$id => $id];
        foreach ($GLOBALS['test_group_sons'][$id] ?? [] as $son) {
            $out[$son] = $son;
        }
        return $out;
    }
}

/** Minimal DBmysqlIterator-compatible iterable with current(). */
final class FakeIterator implements IteratorAggregate
{
    /** @param list<array<string, mixed>> $rows */
    public function __construct(private readonly array $rows) {}

    public function getIterator(): Traversable
    {
        return new ArrayIterator($this->rows);
    }

    /** @return array<string, mixed>|null */
    public function current(): ?array
    {
        return $this->rows[0] ?? null;
    }
}

if (!class_exists('DBmysql', false)) {
    class DBmysql {}
}

/**
 * In-memory DB stub supporting request/insert/update/delete/doQuery and enforcing
 * GLPI's "Empty IN are not allowed" invariant on WHERE array criteria.
 */
final class FakeDB extends DBmysql
{
    /** @var array<string, list<array<string, mixed>>> */
    public array $tables = [];
    public int $nextId = 1;
    public int $lastInsertId = 0;
    public int $affected = 0;
    /** @var list<array<string, mixed>> */
    public array $selectLog = [];
    /** @var list<string> */
    public array $insertLog = [];
    /** @var list<string> */
    public array $doQueryLog = [];

    public static function quoteName(string $name): string
    {
        return '`' . str_replace('`', '``', $name) . '`';
    }

    public function escape(string $str): string
    {
        return addslashes($str);
    }

    public function insertId(): int
    {
        return $this->lastInsertId;
    }

    public function affectedRows(): int
    {
        return $this->affected;
    }

    public function fieldExists(string $table, string $field): bool
    {
        foreach ($this->tables[$table] ?? [] as $row) {
            if (array_key_exists($field, $row)) {
                return true;
            }
        }
        return false;
    }

    /** @param array<string, mixed> $criteria */
    private function checkCriteria(array $criteria): void
    {
        foreach ($criteria as $k => $v) {
            if ($k === 'NOT' || $k === 'OR' || $k === 'AND') {
                if (is_array($v)) {
                    $this->checkCriteria($v);
                }
                continue;
            }
            if (is_int($k) && is_array($v)) {
                $this->checkCriteria($v);
                continue;
            }
            if (is_array($v) && $v === []) {
                throw new RuntimeException('Empty IN are not allowed');
            }
        }
    }

    /**
     * @param array<string, mixed> $row
     * @param array<string, mixed> $where
     */
    private function matches(array $row, array $where): bool
    {
        foreach ($where as $k => $v) {
            if ($k === 'NOT' && is_array($v)) {
                if ($this->matches($row, $v)) {
                    return false;
                }
                continue;
            }
            if (is_int($k) && is_array($v)) {
                if (!$this->matches($row, $v)) {
                    return false;
                }
                continue;
            }
            $col = str_contains((string) $k, '.') ? substr((string) $k, strpos((string) $k, '.') + 1) : (string) $k;
            $val = $row[$col] ?? null;
            if (is_array($v)) {
                if (!in_array($val, $v, false)) {
                    return false;
                }
            } elseif ($val != $v) {
                return false;
            }
        }
        return true;
    }

    /** @param array<string, mixed> $req */
    public function request(array $req): FakeIterator
    {
        $this->selectLog[] = $req;
        $fromRaw = (string) ($req['FROM'] ?? '');
        $from = preg_replace('/\s+AS\s+\w+$/i', '', $fromRaw);
        $where = (array) ($req['WHERE'] ?? []);
        $this->checkCriteria($where);

        $rows = $this->tables[$from] ?? [];
        // Handle glpi_groups_users JOIN glpi_users for GlpiDirectory::members/membersByGroup.
        if ($from === 'glpi_groups_users' && isset($req['INNER JOIN'])) {
            $users = [];
            foreach ($this->tables['glpi_users'] ?? [] as $u) {
                $users[(int) $u['id']] = $u;
            }
            $joined = [];
            foreach ($rows as $gu) {
                $u = $users[(int) $gu['users_id']] ?? null;
                if ($u !== null) {
                    $joined[] = $gu + ['is_active' => $u['is_active'] ?? 1, 'is_deleted' => $u['is_deleted'] ?? 0];
                }
            }
            $rows = $joined;
        }

        $matched = [];
        foreach ($rows as $row) {
            if ($this->matches($row, $where)) {
                $matched[] = $row;
            }
        }
        if (isset($req['COUNT']) && isset($req['GROUPBY'])) {
            $alias = (string) $req['COUNT'];
            $col = (string) (is_array($req['GROUPBY']) ? $req['GROUPBY'][0] : $req['GROUPBY']);
            $grouped = [];
            foreach ($matched as $row) {
                $k = $row[$col] ?? null;
                if (!isset($grouped[$k])) {
                    $grouped[$k] = [$col => $k, $alias => 0];
                }
                $grouped[$k][$alias]++;
            }
            $matched = array_values($grouped);
        }
        $order = $req['ORDER'] ?? null;
        if ($order === ['id DESC'] || $order === 'id DESC') {
            usort($matched, static fn(array $a, array $b): int => ((int) ($b['id'] ?? 0)) <=> ((int) ($a['id'] ?? 0)));
        }
        if (isset($req['LIMIT'])) {
            $matched = array_slice($matched, 0, (int) $req['LIMIT']);
        }
        return new FakeIterator($matched);
    }

    /** @param array<string, mixed> $params */
    public function insert(string $table, array $params): bool
    {
        $this->insertLog[] = $table;
        $id = $this->nextId++;
        $this->lastInsertId = $id;
        $this->affected = 1;
        $this->tables[$table][] = ['id' => $id] + $params;
        return true;
    }

    /**
     * @param array<string, mixed> $params
     * @param array<string, mixed> $where
     */
    public function update(string $table, array $params, array $where): bool
    {
        $this->checkCriteria($where);
        $n = 0;
        foreach ($this->tables[$table] ?? [] as $i => $row) {
            if ($this->matches($row, $where)) {
                $this->tables[$table][$i] = array_merge($row, $params);
                $n++;
            }
        }
        $this->affected = $n;
        return true;
    }

    /** @param array<string, mixed> $where */
    public function delete(string $table, array $where): bool
    {
        $this->checkCriteria($where);
        $kept = [];
        $n = 0;
        foreach ($this->tables[$table] ?? [] as $row) {
            if ($this->matches($row, $where)) {
                $n++;
            } else {
                $kept[] = $row;
            }
        }
        $this->tables[$table] = $kept;
        $this->affected = $n;
        return true;
    }

    public function doQuery(string $sql): bool
    {
        $this->doQueryLog[] = $sql;
        // Parse multi-row INSERT INTO `table` (...) VALUES (...), (...) for Inbox::TABLE.
        if (preg_match('/^INSERT INTO `([^`]+)` \(([^)]+)\) VALUES (.+)$/s', trim($sql), $m)) {
            $table = $m[1];
            $cols = array_map(static fn(string $c) => trim($c, " \t\n\r`"), explode(',', $m[2]));
            preg_match_all('/\(([^)]+)\)/', $m[3], $tuples);
            $count = 0;
            foreach ($tuples[1] as $tuple) {
                $vals = str_getcsv($tuple, ',', "'", '\\');
                $row = ['id' => $this->nextId++];
                foreach ($cols as $idx => $col) {
                    $v = trim($vals[$idx] ?? '');
                    $row[$col] = is_numeric($v) ? (int) $v : $v;
                }
                $this->tables[$table][] = $row;
                $count++;
            }
            $this->affected = $count;
        }
        return true;
    }
}

$r = test_valkey((string) ($argv[1] ?? '6379'));
$r->flushDB();
Events::$autoFlush = false;

$DB = new FakeDB();
Session::$uid = 7;
Session::$interface = 'central';

// --- 1. InboxStore::write() guards empty $uids cleanup (never throws "Empty IN are not allowed") ---
$emptyCleanupThrew = false;
try {
    InboxStore::write([], ['Ticket:5' => []]);
} catch (Throwable) {
    $emptyCleanupThrew = true;
}
check(!$emptyCleanupThrew, 'InboxStore::write skips empty uid cleanup array without empty IN error');

// --- 2. InboxStore::write() batches existing unread lookup (1 SELECT for 25 recipients, not 25) ---
$DB->tables[Inbox::TABLE] = [
    // User 10 has an unread commented row (should merge -> count=2).
    ['id' => 100, 'users_id' => 10, 'actor_users_id' => 5, 'itemtype' => 'Ticket', 'items_id' => 42, 'event' => Inbox::COMMENTED, 'channel' => 'group', 'detail' => '', 'is_read' => 0],
    // User 11 has an unread status_changed row from 2->4 (new status 2->cancel/delete).
    ['id' => 101, 'users_id' => 11, 'actor_users_id' => 5, 'itemtype' => 'Ticket', 'items_id' => 42, 'event' => Inbox::STATUS_CHANGED, 'channel' => 'direct', 'detail' => '{"status":4,"from":2}', 'is_read' => 0],
];
$DB->nextId = 200;
$DB->selectLog = [];
$rows = [];
for ($u = 10; $u < 35; $u++) {
    $rows[] = ['users_id' => $u, 'itemtype' => 'Ticket', 'items_id' => 42, 'event' => Inbox::COMMENTED, 'channel' => 'direct', 'detail' => ''];
}
// Second event in same family for user 10 (intra-batch merge!) and status revert for user 11 (cancel).
$rows[] = ['users_id' => 10, 'itemtype' => 'Ticket', 'items_id' => 42, 'event' => Inbox::FOLLOWUP_UPDATED, 'channel' => 'direct', 'detail' => ''];
$rows[] = ['users_id' => 11, 'itemtype' => 'Ticket', 'items_id' => 42, 'event' => Inbox::STATUS_CHANGED, 'channel' => 'direct', 'detail' => '{"status":2,"from":4}'];
// Two rows in the same family for a brand-new user 99 (row 1 inserts, row 2 merges into the newly inserted row).
$rows[] = ['users_id' => 99, 'itemtype' => 'Ticket', 'items_id' => 42, 'event' => Inbox::COMMENTED, 'channel' => 'direct', 'detail' => ''];
$rows[] = ['users_id' => 99, 'itemtype' => 'Ticket', 'items_id' => 42, 'event' => Inbox::COMMENTED, 'channel' => 'direct', 'detail' => ''];

$cancelled = InboxStore::write($rows, []);
check(count($DB->selectLog) === 2, 'InboxStore::write runs 1 batched SELECT per (item, family), not N+1 (got ' . count($DB->selectLog) . ')');
check($cancelled === [26], 'InboxStore::write cancels reverted status row cleanly');
$u10Rows = array_values(array_filter($DB->tables[Inbox::TABLE], static fn(array $r) => (int) $r['users_id'] === 10));
$u10Detail = json_decode((string) ($u10Rows[0]['detail'] ?? ''), true);
check(
    count($u10Rows) === 1 && ($u10Rows[0]['event'] ?? '') === Inbox::COMMENTED && ($u10Detail['count'] ?? 0) === 2 && ($u10Rows[0]['channel'] ?? '') === 'direct',
    'batched InboxStore::write merges existing unread row and folds subsequent same-batch followup_updated into it'
);
$u11Status = array_values(array_filter($DB->tables[Inbox::TABLE], static fn(array $r) => (int) $r['users_id'] === 11 && $r['event'] === Inbox::STATUS_CHANGED));
check($u11Status === [], 'cancelled unread status row deleted from DB');
$u99Rows = array_values(array_filter($DB->tables[Inbox::TABLE], static fn(array $r) => (int) $r['users_id'] === 99));
$u99Detail = json_decode((string) ($u99Rows[0]['detail'] ?? ''), true);
check(
    count($u99Rows) === 1 && ($u99Detail['count'] ?? 0) === 2,
    'intra-batch second row for newly inserted user folds into newly inserted row (count=2)'
);

// --- 3. SharedRead::propagate() filters withAccess(), batches 'seen' inserts, and memoizes technicians() ---
$dir = new FakeDirectory();
$dir->entities['Ticket:77'] = 0;
$dir->entities['Ticket:78'] = 0;
$dir->technicians[0] = [7, 20, 21, 22, 23, 24]; // 24 does NOT have plugin access
$dir->access = [7, 20, 21, 22, 23];
Inbox::$directory = $dir;
SharedRead::reset();
$DB->tables[SharedRead::TABLE] = [['entities_id' => 0, 'unread_mode' => SharedRead::SHARED]];
$DB->tables[Inbox::TABLE] = [];
$DB->insertLog = [];
$DB->doQueryLog = [];

$told1 = SharedRead::propagate(7, 'Ticket', 77, [], offered: true);
sort($told1);
check($told1 === [20, 21, 22, 23], 'SharedRead excludes technicians without plugin access (got ' . json_encode($told1) . ')');
check($DB->insertLog === [] && count($DB->doQueryLog) === 1, 'SharedRead batches seen rows in a single multi-row INSERT (inserts=' . count($DB->insertLog) . ', doQuery=' . count($DB->doQueryLog) . ')');
$seenRows = array_values(array_filter($DB->tables[Inbox::TABLE], static fn(array $r) => $r['channel'] === 'seen' && (int) $r['items_id'] === 77));
check(count($seenRows) === 4, 'multi-row INSERT wrote all 4 seen rows');

$told2 = SharedRead::propagate(7, 'Ticket', 78, [], offered: true);
check($dir->techniciansCalls === 1, 'SharedRead memoizes technicians($entity) across items in the same request (calls=' . $dir->techniciansCalls . ')');
SharedRead::reset();

// --- 4. SharedRead::propagate(deferCache: true) defers per-item cache invalidation for markTabRead() ---
$ctx = InboxCache::contextHash(false, false);
$payload = ['items' => [], 'objects' => [], 'users' => [], 'counts' => ['all' => 0], 'preferences' => [], 'can_see_others' => true];
InboxCache::set(20, $ctx, $payload);
$dir->entities['Ticket:79'] = 0;
SharedRead::propagate(7, 'Ticket', 79, [], offered: true, deferCache: true);
check(InboxCache::get(20, $ctx) === $payload, 'SharedRead::propagate(deferCache: true) leaves cache invalidation to caller coalescing');
SharedRead::reset();

// --- 5. GlpiDirectory::actorsBatch() & projectTaskMembers() batch SQL queries ---
$DB->tables['glpi_tickets_users'] = [
    ['tickets_id' => 1, 'users_id' => 10, 'type' => CommonITILActor::ASSIGN],
    ['tickets_id' => 2, 'users_id' => 11, 'type' => CommonITILActor::REQUESTER],
    ['tickets_id' => 3, 'users_id' => 12, 'type' => CommonITILActor::ASSIGN],
];
$DB->tables['glpi_groups_tickets'] = [
    ['tickets_id' => 1, 'groups_id' => 100, 'type' => CommonITILActor::ASSIGN],
    ['tickets_id' => 2, 'groups_id' => 101, 'type' => CommonITILActor::ASSIGN],
    ['tickets_id' => 3, 'groups_id' => 100, 'type' => CommonITILActor::OBSERVER],
];
$DB->tables['glpi_groups'] = [
    ['id' => 100, 'recursive_membership' => 1],
    ['id' => 101, 'recursive_membership' => 0],
    ['id' => 102, 'recursive_membership' => 0],
];
$GLOBALS['test_group_sons'] = [100 => [102]];
$DB->tables['glpi_groups_users'] = [
    ['groups_id' => 100, 'users_id' => 10], // already direct on Ticket 1
    ['groups_id' => 100, 'users_id' => 30],
    ['groups_id' => 102, 'users_id' => 31], // subgroup member of 100
    ['groups_id' => 101, 'users_id' => 32],
    ['groups_id' => 101, 'users_id' => 33], // inactive user
];
$DB->tables['glpi_users'] = [
    ['id' => 10, 'is_active' => 1, 'is_deleted' => 0],
    ['id' => 30, 'is_active' => 1, 'is_deleted' => 0],
    ['id' => 31, 'is_active' => 1, 'is_deleted' => 0],
    ['id' => 32, 'is_active' => 1, 'is_deleted' => 0],
    ['id' => 33, 'is_active' => 0, 'is_deleted' => 0],
];

$glpiDir = new GlpiDirectory();
$DB->selectLog = [];
$batchActors = $glpiDir->actorsBatch('Ticket', [1, 2, 3]);
check(count($DB->selectLog) === 5, 'GlpiDirectory::actorsBatch loads 3 tickets + 2 groups (with subgroup) in 5 batched SQL queries total (got ' . count($DB->selectLog) . ')');
check(($batchActors[1][10]['channel'] ?? '') === 'direct' && ($batchActors[1][10]['types'] ?? []) === [CommonITILActor::ASSIGN], 'actorsBatch keeps direct channel over group');
check(($batchActors[1][30] ?? null) === ['channel' => 'group', 'types' => [CommonITILActor::ASSIGN]], 'actorsBatch includes direct group member');
check(($batchActors[1][31] ?? null) === ['channel' => 'group', 'types' => [CommonITILActor::ASSIGN]], 'actorsBatch includes recursive subgroup member');
check(($batchActors[2][32] ?? null) === ['channel' => 'group', 'types' => [CommonITILActor::ASSIGN]] && !isset($batchActors[2][33]), 'actorsBatch filters inactive users');
check(($batchActors[3][31] ?? null) === ['channel' => 'group', 'types' => [CommonITILActor::OBSERVER]], 'actorsBatch assigns group role per item');

// Regression: an oversized group (> MAX members, lower groups_id) must NEVER starve a smaller
// assigned group on the same ticket or on another ticket in the same actorsBatch() chunk.
$DB->tables['glpi_tickets_users'] = [];
$DB->tables['glpi_groups_tickets'] = [
    ['tickets_id' => 100, 'groups_id' => 10, 'type' => CommonITILActor::REQUESTER],
    ['tickets_id' => 100, 'groups_id' => 20, 'type' => CommonITILActor::ASSIGN],
    ['tickets_id' => 101, 'groups_id' => 20, 'type' => CommonITILActor::ASSIGN],
];
$DB->tables['glpi_groups'] = [
    ['id' => 10, 'recursive_membership' => 0],
    ['id' => 20, 'recursive_membership' => 0],
];
$GLOBALS['test_group_sons'] = [];
$DB->tables['glpi_groups_users'] = [];
$DB->tables['glpi_users'] = [];
for ($uid = 1000; $uid < 1000 + GlpiDirectory::MAX + 50; $uid++) {
    $DB->tables['glpi_groups_users'][] = ['groups_id' => 10, 'users_id' => $uid];
    $DB->tables['glpi_users'][] = ['id' => $uid, 'is_active' => 1, 'is_deleted' => 0];
}
foreach ([5001, 5002, 5003] as $techUid) {
    $DB->tables['glpi_groups_users'][] = ['groups_id' => 20, 'users_id' => $techUid];
    $DB->tables['glpi_users'][] = ['id' => $techUid, 'is_active' => 1, 'is_deleted' => 0];
}
$starveBatch = $glpiDir->actorsBatch('Ticket', [100, 101]);
check(
    isset($starveBatch[100][5001], $starveBatch[100][5002], $starveBatch[100][5003])
        && isset($starveBatch[101][5001], $starveBatch[101][5002], $starveBatch[101][5003]),
    'oversized group (> MAX) never starves smaller assigned groups on same or sibling ticket'
);
$t100Requesters = array_filter($starveBatch[100], static fn(array $a) => in_array(CommonITILActor::REQUESTER, $a['types'], true));
check(count($t100Requesters) === GlpiDirectory::MAX, 'oversized group remains capped at GlpiDirectory::MAX (' . count($t100Requesters) . ')');

// Restore small fixture for projectTaskMembers test.
$DB->tables['glpi_groups'] = [
    ['id' => 100, 'recursive_membership' => 1],
    ['id' => 101, 'recursive_membership' => 0],
    ['id' => 102, 'recursive_membership' => 0],
];
$GLOBALS['test_group_sons'] = [100 => [102]];
$DB->tables['glpi_groups_users'] = [
    ['groups_id' => 100, 'users_id' => 10],
    ['groups_id' => 100, 'users_id' => 30],
    ['groups_id' => 102, 'users_id' => 31],
    ['groups_id' => 101, 'users_id' => 32],
    ['groups_id' => 101, 'users_id' => 33],
];
$DB->tables['glpi_users'] = [
    ['id' => 10, 'is_active' => 1, 'is_deleted' => 0],
    ['id' => 30, 'is_active' => 1, 'is_deleted' => 0],
    ['id' => 31, 'is_active' => 1, 'is_deleted' => 0],
    ['id' => 32, 'is_active' => 1, 'is_deleted' => 0],
    ['id' => 33, 'is_active' => 0, 'is_deleted' => 0],
];

// projectTaskMembers() batches all Group rows into a single members() call.
$DB->tables['glpi_projecttaskteams'] = [
    ['projecttasks_id' => 55, 'itemtype' => 'User', 'items_id' => 10],
    ['projecttasks_id' => 55, 'itemtype' => 'Group', 'items_id' => 100],
    ['projecttasks_id' => 55, 'itemtype' => 'Group', 'items_id' => 101],
];
$DB->selectLog = [];
$team = $glpiDir->projectTaskMembers(55);
check(count($DB->selectLog) === 3, 'GlpiDirectory::projectTaskMembers batches 2 groups into 3 SQL queries total (got ' . count($DB->selectLog) . ')');
check($team === [10 => 'direct', 30 => 'group', 31 => 'group', 32 => 'group'], 'projectTaskMembers returns direct user + active members of all groups/subgroups');

// Grants::existingIds() chunks >500 IDs, excludes deleted rows, and returns null when $DB is unset.
$DB->tables['glpi_tickets'] = [
    ['id' => 1, 'is_deleted' => 0],
    ['id' => 2, 'is_deleted' => 1],
    ['id' => 505, 'is_deleted' => 0],
];
$DB->tables['glpi_problems'] = [
    ['id' => 9, 'is_deleted' => 0],
];
CommonDBTM::$canViewByClass['Problem'] = false;
$DB->selectLog = [];
$manyIds = range(1, 505);
$alive = Grants::existingIds(['Ticket' => $manyIds, 'Problem' => [9], 'UnknownClass' => [1]]);
CommonDBTM::$canViewByClass = [];
check(count($DB->selectLog) === 2, 'Grants::existingIds chunks 505 IDs into 2 queries of <=500 and skips non-viewable types (got ' . count($DB->selectLog) . ')');
check(
    is_array($alive) && isset($alive['Ticket'][1], $alive['Ticket'][505]) && !isset($alive['Ticket'][2]) && !isset($alive['Problem']) && !isset($alive['UnknownClass']),
    'Grants::existingIds returns non-deleted existing IDs and skips non-viewable or unknown types'
);
$savedDb = $DB;
$DB = null;
check(Grants::existingIds(['Ticket' => [1]]) === null, 'Grants::existingIds returns null when $DB is unset');
$DB = $savedDb;

exit($GLOBALS['failures'] === 0 ? 0 : 1);
