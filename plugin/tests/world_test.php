<?php

/**
 * 3D GLPI World backend tests:
 * - `Grants::writeWorld()` under the exact `rt-glpi` ACL from `valkey.conf.example`,
 *   including session/profile-switch/logout revocation, central-only guard, and fail-open;
 * - `WorldData::collect()`: central-only enforcement, `can(READ)` + entity + non-deleted +
 *   non-template filtering, caps/limits (16/24/8/8/8), round-robin asset balance, batched
 *   unassigned check (zero N+1), permission-aware stats, and empty-DB resilience;
 * - `plugin/ajax/world.php` and `plugin/front/world.php`: auth guards, central-only 403,
 *   JSON schema contract, CSP compliance (zero inline JS/CSS), and `docs_test.php` invariants.
 *
 * Runs standalone (`php plugin/tests/world_test.php`) or with phpredis against a live
 * ACL-enforced valkey-server (`php -d extension=igbinary -d extension=redis plugin/tests/world_test.php`).
 *
 * @license GPL-3.0-or-later
 */

declare(strict_types=1);

// Buffer test output so in-process endpoint tests (`header()`, `http_response_code()`)
// never trigger "headers already sent" warnings under PHP CLI.
ob_start();
register_shutdown_function(static function (): void {
    while (ob_get_level() > 0) {
        ob_end_flush();
    }
});

// Parse the exact `user rt-glpi ...` ACL line from deploy/examples/valkey.conf.example.
$root = dirname(__DIR__, 2);
$valkeyConf = (string) file_get_contents("$root/deploy/examples/valkey.conf.example");
$rtGlpiLine = null;
foreach (explode("\n", $valkeyConf) as $line) {
    $trimmed = trim($line);
    if (str_starts_with($trimmed, 'user rt-glpi ')) {
        $rtGlpiLine = $trimmed;
        break;
    }
}
$aclAllowed = [];
$aclTokens = [];
if ($rtGlpiLine !== null) {
    $aclTokens = array_slice(preg_split('/\s+/', $rtGlpiLine) ?: [], 1);
    foreach ($aclTokens as $tok) {
        if (str_starts_with($tok, '+')) {
            $cmd = strtolower(substr($tok, 1));
            $aclAllowed[$cmd] = true;
            if (str_contains($cmd, '|')) {
                $aclAllowed[explode('|', $cmd, 2)[0]] = true;
            }
        }
    }
}

// When invoked via plain `php` without phpredis loaded, provide an in-memory Redis double
// that enforces the exact `rt-glpi` ACL allowlist so every assertion still executes.
$hasNativeRedis = extension_loaded('redis');
if (!class_exists('Redis')) {
    class RedisException extends RuntimeException {}

    class Redis
    {
        public const PIPELINE = 2;
        public const OPT_READ_TIMEOUT = 3;

        /** @var array<string, mixed> */
        public array $store = [];
        /** @var array<string, int> */
        public array $ttls = [];
        /** @var array<string, true> */
        public array $acl = [];
        public bool $enforceAcl = true;
        public bool $throwOnOp = false;
        private bool $inPipeline = false;
        /** @var list<mixed> */
        private array $pipeRes = [];

        private function guard(string $cmd): void
        {
            if ($this->throwOnOp) {
                throw new RedisException('simulated Valkey outage');
            }
            if ($this->enforceAcl && $this->acl !== [] && !isset($this->acl[strtolower($cmd)])) {
                throw new RedisException("NOPERM this user has no permissions to run the '$cmd' command");
            }
        }

        private function ret(mixed $val): mixed
        {
            if ($this->inPipeline) {
                $this->pipeRes[] = $val;
                return $this;
            }
            return $val;
        }

        public function multi(int $mode = self::PIPELINE): self
        {
            $this->guard('multi');
            $this->inPipeline = true;
            $this->pipeRes = [];
            return $this;
        }

        /** @return list<mixed> */
        public function exec(): array
        {
            $this->guard('exec');
            $res = $this->pipeRes;
            $this->inPipeline = false;
            $this->pipeRes = [];
            return $res;
        }

        public function ttl(string $key): mixed
        {
            $this->guard('ttl');
            if (!array_key_exists($key, $this->store)) {
                return $this->ret(-2);
            }
            return $this->ret($this->ttls[$key] ?? -1);
        }

        public function exists(string $key): mixed
        {
            $this->guard('exists');
            return $this->ret(array_key_exists($key, $this->store) ? 1 : 0);
        }

        public function expire(string $key, int $ttl): mixed
        {
            $this->guard('expire');
            if (!array_key_exists($key, $this->store)) {
                return $this->ret(false);
            }
            $this->ttls[$key] = $ttl;
            return $this->ret(true);
        }

        public function hSet(string $key, string $field, string $value): mixed
        {
            $this->guard('hset');
            $cur = is_array($this->store[$key] ?? null) ? $this->store[$key] : [];
            $isNew = !array_key_exists($field, $cur);
            $cur[$field] = $value;
            $this->store[$key] = $cur;
            return $this->ret($isNew ? 1 : 0);
        }

        /** @param array<string, mixed> $values */
        public function hMSet(string $key, array $values): mixed
        {
            $this->guard('hmset');
            $cur = is_array($this->store[$key] ?? null) ? $this->store[$key] : [];
            foreach ($values as $k => $v) {
                $cur[(string) $k] = (string) $v;
            }
            $this->store[$key] = $cur;
            return $this->ret(true);
        }

        public function hGet(string $key, string $field): mixed
        {
            $this->guard('hget');
            $cur = is_array($this->store[$key] ?? null) ? $this->store[$key] : [];
            return $this->ret($cur[$field] ?? false);
        }

        public function sAdd(string $key, string ...$members): mixed
        {
            $this->guard('sadd');
            $cur = is_array($this->store[$key] ?? null) ? $this->store[$key] : [];
            $added = 0;
            foreach ($members as $m) {
                if (!isset($cur[$m])) {
                    $cur[$m] = true;
                    $added++;
                }
            }
            $this->store[$key] = $cur;
            return $this->ret($added);
        }

        public function sRem(string $key, string ...$members): mixed
        {
            $this->guard('srem');
            $cur = is_array($this->store[$key] ?? null) ? $this->store[$key] : [];
            $removed = 0;
            foreach ($members as $m) {
                if (isset($cur[$m])) {
                    unset($cur[$m]);
                    $removed++;
                }
            }
            if ($cur === []) {
                unset($this->store[$key], $this->ttls[$key]);
            } else {
                $this->store[$key] = $cur;
            }
            return $this->ret($removed);
        }

        public function sMembers(string $key): mixed
        {
            $this->guard('smembers');
            $cur = is_array($this->store[$key] ?? null) ? $this->store[$key] : [];
            return $this->ret(array_keys($cur));
        }

        public function del(string|array ...$keys): mixed
        {
            $this->guard('del');
            $n = 0;
            foreach ($keys as $k) {
                foreach ((is_array($k) ? $k : [$k]) as $single) {
                    if (array_key_exists((string) $single, $this->store)) {
                        unset($this->store[(string) $single], $this->ttls[(string) $single]);
                        $n++;
                    }
                }
            }
            return $this->ret($n);
        }

        public function publish(string $channel, string $message): mixed
        {
            $this->guard('publish');
            return $this->ret(0);
        }

        public function close(): bool
        {
            return true;
        }
    }
}

require __DIR__ . '/bootstrap.php';

use Glpi\Exception\Http\AccessDeniedHttpException;
use GlpiPlugin\Realtime\Access;
use GlpiPlugin\Realtime\Grants;
use GlpiPlugin\Realtime\RequestState;
use GlpiPlugin\Realtime\SessionToken;
use GlpiPlugin\Realtime\Settings;
use GlpiPlugin\Realtime\Valkey;
use GlpiPlugin\Realtime\WorldData;

// --- Minimal GLPI asset/project/Html doubles for standalone tests -----------------------

if (!class_exists('NetworkEquipment')) {
    final class NetworkEquipment extends CommonDBTM {}
}
if (!class_exists('Printer')) {
    final class Printer extends CommonDBTM {}
}
if (!class_exists('Monitor')) {
    final class Monitor extends CommonDBTM {}
}
if (!class_exists('Phone')) {
    final class Phone extends CommonDBTM {}
}
if (!class_exists('Project')) {
    final class Project extends CommonDBTM
    {
        public const READMY = 1;
        public const READALL = 1024;
    }
}
if (!class_exists('Html')) {
    final class Html
    {
        public static function header(string $title, string $url = '', string $sector = '', string $item = ''): void
        {
            echo '<header data-glpi-title="' . htmlescape($title) . '"></header>';
        }

        public static function footer(): void
        {
            echo '<footer></footer>';
        }

        /** @param array<string, mixed> $options */
        public static function css(string $url, array $options = [], bool $minify = true): string
        {
            $v = isset($options['version']) ? '?v=' . rawurlencode((string) $options['version']) : '';
            return '<link rel="stylesheet" type="text/css" href="' . htmlescape($url . $v) . '" media="all">';
        }

        /** @param array<string, mixed> $options */
        public static function script(string $url, array $options = [], bool $minify = true): string
        {
            $v = isset($options['version']) ? '?v=' . rawurlencode((string) $options['version']) : '';
            $type = (string) ($options['type'] ?? 'text/javascript');
            return '<script type="' . htmlescape($type) . '" src="' . htmlescape($url . $v) . '"></script>';
        }
    }
}
if (!function_exists('getEntitiesRestrictCriteria')) {
    /**
     * Mirrors GLPI's entity restriction on active entities (with optional is_recursive).
     *
     * @return array<mixed>
     */
    function getEntitiesRestrictCriteria(
        string $table = '',
        string $field = '',
        int|array|string $value = '',
        bool|string $is_recursive = false,
        bool $complete_request = false
    ): array {
        $col = ($table !== '' ? "{$table}." : '') . ($field !== '' ? $field : 'entities_id');
        $active = $_SESSION['glpiactiveentities'] ?? [Session::getActiveEntity()];
        $ids = array_values(array_map('intval', is_array($active) ? $active : [0]));
        if ($is_recursive) {
            $recCol = ($table !== '' ? "{$table}." : '') . 'is_recursive';
            return [
                'OR' => [
                    [$col => $ids],
                    [$recCol => 1, $col => [0]],
                ],
            ];
        }
        return [$col => $ids];
    }
}

// --- In-memory DB stub with full WHERE/OR/NOT/LEFT JOIN/ORDER/LIMIT/COUNT support -------

final class WorldFakeIterator implements IteratorAggregate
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

final class WorldFakeDB
{
    /** @var array<string, list<array<string, mixed>>> */
    public array $tables = [];
    /** @var array<string, list<string>> table => columns */
    public array $schema = [
        'glpi_tickets'           => ['id', 'name', 'status', 'priority', 'urgency', 'date_mod', 'entities_id', 'is_deleted'],
        'glpi_changes'           => ['id', 'name', 'status', 'priority', 'date_mod', 'entities_id', 'is_deleted'],
        'glpi_problems'          => ['id', 'name', 'status', 'priority', 'date_mod', 'entities_id', 'is_deleted'],
        'glpi_projects'          => ['id', 'name', 'percent_done', 'projectstates_id', 'date_mod', 'entities_id', 'is_recursive', 'is_deleted', 'is_template'],
        'glpi_projectstates'     => ['id', 'name', 'is_finished'],
        'glpi_computers'         => ['id', 'name', 'serial', 'comment', 'date_mod', 'entities_id', 'is_recursive', 'is_deleted', 'is_template'],
        'glpi_networkequipments' => ['id', 'name', 'serial', 'comment', 'date_mod', 'entities_id', 'is_recursive', 'is_deleted', 'is_template'],
        'glpi_printers'          => ['id', 'name', 'serial', 'comment', 'date_mod', 'entities_id', 'is_recursive', 'is_deleted', 'is_template'],
        'glpi_monitors'          => ['id', 'name', 'serial', 'comment', 'date_mod', 'entities_id', 'is_recursive', 'is_deleted', 'is_template'],
        'glpi_phones'            => ['id', 'name', 'serial', 'comment', 'date_mod', 'entities_id', 'is_recursive', 'is_deleted', 'is_template'],
        'glpi_tickets_users'     => ['id', 'tickets_id', 'users_id', 'type'],
        'glpi_groups_tickets'    => ['id', 'tickets_id', 'groups_id', 'type'],
    ];
    /** @var list<array<string, mixed>> */
    public array $selectLog = [];

    public function fieldExists(string $table, string $field): bool
    {
        return in_array($field, $this->schema[$table] ?? [], true);
    }

    /** @param array<mixed> $criteria */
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
     * @param array<mixed> $where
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
            if ($k === 'OR' && is_array($v)) {
                $any = false;
                foreach ($v as $subK => $subV) {
                    $branch = is_int($subK) && is_array($subV) ? $subV : [$subK => $subV];
                    if ($this->matches($row, $branch)) {
                        $any = true;
                        break;
                    }
                }
                if (!$any) {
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
            $key = (string) $k;
            $val = array_key_exists($key, $row)
                ? $row[$key]
                : (str_contains($key, '.') ? ($row[substr($key, strpos($key, '.') + 1)] ?? null) : null);

            if ($v === null) {
                if ($val !== null) {
                    return false;
                }
                continue;
            }
            if (is_array($v) && count($v) === 2 && is_string($v[0] ?? null) && in_array($v[0], ['>=', '>', '<=', '<', '<>'], true)) {
                $op = $v[0];
                $rhs = $v[1];
                $ok = match ($op) {
                    '>=' => $val >= $rhs,
                    '>'  => $val > $rhs,
                    '<=' => $val <= $rhs,
                    '<'  => $val < $rhs,
                    '<>' => $val != $rhs,
                };
                if (!$ok) {
                    return false;
                }
                continue;
            }
            if (is_array($v)) {
                if (!in_array($val, $v, false)) {
                    return false;
                }
                continue;
            }
            if ($val != $v) {
                return false;
            }
        }
        return true;
    }

    /** @param array<string, mixed> $req */
    public function request(array $req): WorldFakeIterator
    {
        $this->selectLog[] = $req;
        $from = (string) ($req['FROM'] ?? '');
        $where = (array) ($req['WHERE'] ?? []);
        $this->checkCriteria($where);

        $rows = [];
        foreach ($this->tables[$from] ?? [] as $r) {
            $prefixed = $r;
            foreach ($r as $col => $val) {
                $prefixed["{$from}.{$col}"] = $val;
            }
            $rows[] = $prefixed;
        }

        // Handle LEFT JOINs for projects (glpi_projectstates AS ps) and unassigned ticket stats (tu, gt).
        if (isset($req['LEFT JOIN']) && is_array($req['LEFT JOIN'])) {
            foreach ($req['LEFT JOIN'] as $joinSpec => $onSpec) {
                if (!preg_match('/^(\S+)\s+AS\s+(\w+)$/i', (string) $joinSpec, $jm)) {
                    continue;
                }
                $jTable = $jm[1];
                $alias = $jm[2];
                $jRows = $this->tables[$jTable] ?? [];
                $on = (array) ($onSpec['ON'] ?? []);
                $extraAnd = [];
                $leftCol = '';
                $rightCol = '';
                foreach ($on as $ok => $ov) {
                    if ($ok === $alias && is_string($ov)) {
                        $rightCol = $ov;
                    } elseif ($ok === $from && is_string($ov)) {
                        $leftCol = $ov;
                    } elseif (is_int($ok) && is_array($ov) && isset($ov['AND']) && is_array($ov['AND'])) {
                        $extraAnd = $ov['AND'];
                    }
                }
                $expanded = [];
                foreach ($rows as $baseRow) {
                    $lhsVal = $baseRow["{$from}.{$leftCol}"] ?? $baseRow[$leftCol] ?? null;
                    $found = false;
                    foreach ($jRows as $jr) {
                        if (($jr[$rightCol] ?? null) != $lhsVal) {
                            continue;
                        }
                        $extraOk = true;
                        foreach ($extraAnd as $ek => $ev) {
                            $ec = str_contains((string) $ek, '.') ? substr((string) $ek, strpos((string) $ek, '.') + 1) : (string) $ek;
                            if (($jr[$ec] ?? null) != $ev) {
                                $extraOk = false;
                                break;
                            }
                        }
                        if (!$extraOk) {
                            continue;
                        }
                        $found = true;
                        $merged = $baseRow;
                        foreach ($jr as $jc => $jv) {
                            $merged["{$alias}.{$jc}"] = $jv;
                        }
                        $expanded[] = $merged;
                    }
                    if (!$found) {
                        $merged = $baseRow;
                        foreach ($this->schema[$jTable] ?? ['id'] as $jc) {
                            $merged["{$alias}.{$jc}"] = null;
                        }
                        $expanded[] = $merged;
                    }
                }
                $rows = $expanded;
            }
        }

        $matched = [];
        foreach ($rows as $row) {
            if ($this->matches($row, $where)) {
                $matched[] = $row;
            }
        }

        if (isset($req['COUNT'])) {
            $alias = (string) $req['COUNT'];
            return new WorldFakeIterator([[$alias => count($matched)]]);
        }

        if (isset($req['ORDER'])) {
            $orders = is_array($req['ORDER']) ? $req['ORDER'] : [$req['ORDER']];
            usort($matched, static function (array $a, array $b) use ($orders): int {
                foreach ($orders as $ord) {
                    $parts = preg_split('/\s+/', trim((string) $ord)) ?: [];
                    $col = $parts[0] ?? 'id';
                    $dir = strtoupper($parts[1] ?? 'ASC') === 'DESC' ? -1 : 1;
                    $va = $a[$col] ?? (str_contains($col, '.') ? ($a[substr($col, strpos($col, '.') + 1)] ?? null) : null);
                    $vb = $b[$col] ?? (str_contains($col, '.') ? ($b[substr($col, strpos($col, '.') + 1)] ?? null) : null);
                    if ($va != $vb) {
                        return ($va <=> $vb) * $dir;
                    }
                }
                return 0;
            });
        }

        if (!empty($req['DISTINCT']) && isset($req['SELECT']) && is_array($req['SELECT']) && count($req['SELECT']) === 1) {
            $col = (string) $req['SELECT'][0];
            $plain = str_contains($col, '.') ? substr($col, strpos($col, '.') + 1) : $col;
            $seen = [];
            $uniq = [];
            foreach ($matched as $row) {
                $v = $row[$col] ?? $row[$plain] ?? null;
                $sk = (string) $v;
                if (!isset($seen[$sk])) {
                    $seen[$sk] = true;
                    $uniq[] = $row;
                }
            }
            $matched = $uniq;
        }

        if (isset($req['LIMIT'])) {
            $matched = array_slice($matched, 0, (int) $req['LIMIT']);
        }

        return new WorldFakeIterator($matched);
    }
}

/** Test double implementing GLPI's `can($id, READ)` and `getLinkURL()`. */
final class FakeWorldItem extends CommonDBTM
{
    /** @var array<string, array<int, array<string, mixed>>> itemtype => id => row */
    public static array $records = [];
    /** @var array<string, array<int, bool>> itemtype => id => readable */
    public static array $readableMap = [];
    /** @var list<string> log of every `can($id, READ)` invocation */
    public static array $canCalls = [];

    public function __construct(private readonly string $itemtype)
    {
        parent::__construct();
    }

    public function can($id, $right): bool
    {
        $id = (int) $id;
        self::$canCalls[] = "{$this->itemtype}:{$id}";
        if ($right !== READ) {
            return false;
        }
        $row = self::$records[$this->itemtype][$id] ?? null;
        if ($row === null) {
            return false;
        }
        if (!(self::$readableMap[$this->itemtype][$id] ?? true)) {
            return false;
        }
        $this->fields = $row;
        return true;
    }

    public function getLinkURL(): string
    {
        $slug = strtolower($this->itemtype);
        return WorldData::rootDoc() . "/front/{$slug}.form.php?id=" . $this->getID();
    }
}

// --- Start session & set up Valkey (real ACL-enforced valkey-server when phpredis loaded) -

session_start();
check($rtGlpiLine !== null && count($aclAllowed) >= 20, 'valkey.conf.example defines rt-glpi ACL');

$rtClient = null;
$adminClient = null;

if ($hasNativeRedis) {
    $valkeyBin = trim((string) shell_exec('command -v valkey-server 2>/dev/null || true'));
    check($valkeyBin !== '', 'valkey-server binary available for live ACL test');
    $dir = sys_get_temp_dir() . '/glpi-rt-world-' . getmypid();
    @mkdir($dir, 0700);
    $sock = $dir . '/v.sock';
    $aclArgs = [];
    foreach ($aclTokens as $tok) {
        $aclArgs[] = str_starts_with($tok, '>') ? '>test-world-pass' : $tok;
    }
    $cmd = array_merge(
        [$valkeyBin, '--port', '0', '--unixsocket', $sock, '--save', '', '--appendonly', 'no', '--user', 'default', 'off', '--user'],
        $aclArgs,
        ['--user', 'testadmin', 'on', '>test-admin-pw', '~*', '&*', '+@all']
    );
    $proc = proc_open($cmd, [1 => ['file', '/dev/null', 'w'], 2 => ['file', '/dev/null', 'w']], $pipes);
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
    $rtClient = new Redis();
    $rtClient->connect($sock);
    $rtClient->auth(['rt-glpi', 'test-world-pass']);
    $rtClient->select(6);

    $adminClient = new Redis();
    $adminClient->connect($sock);
    $adminClient->auth(['testadmin', 'test-admin-pw']);
    $adminClient->select(6);
} else {
    $rtClient = new Redis();
    $rtClient->acl = $aclAllowed;
    $rtClient->enforceAcl = true;
    $adminClient = $rtClient;
}

$inspectHGet = static function (string $key, string $field) use ($adminClient, $hasNativeRedis): mixed {
    if (!$hasNativeRedis) {
        $prev = $adminClient->enforceAcl;
        $adminClient->enforceAcl = false;
        $v = $adminClient->hGet($key, $field);
        $adminClient->enforceAcl = $prev;
        return $v;
    }
    return $adminClient->hGet($key, $field);
};

// --- 1. Grants::writeWorld(): Valkey grant, gs index, revocation, central-only, fail-open -

RequestState::reset();
Valkey::$override = $rtClient;
SessionToken::$cookieSink = static function (): void {};
User::$db = [7 => ['name' => 'Alice Martin', 'picture' => null]];
Session::$uid = 7;
Session::$interface = 'central';
$_SESSION['glpifriendlyname'] = 'Alice Martin';
$_SESSION['glpiactiveprofile'] = ['id' => 4];
$_SESSION['glpiactive_entity'] = 0;
$_SESSION['glpiactiveentities'] = [0, 1];
Toolbox::$logs = [];

SessionToken::ensure(7);
$hash = SessionToken::currentHash();
check(is_string($hash) && strlen($hash) === 64, 'session token created for central technician');

Grants::writeWorld();
$worldKey = Valkey::key("g:$hash:World:0");
$gsKey = Valkey::key("gs:$hash");
check($inspectHGet($worldKey, 'read') === '1', 'Grants::writeWorld() writes rt:g:{hash}:World:0 with read=1');
check($adminClient->ttl($worldKey) > 0, 'Grants::writeWorld() sets positive session TTL on World:0 grant');
$gsMembers = $adminClient->sMembers($gsKey);
check(is_array($gsMembers) && in_array('World:0', $gsMembers, true), 'Grants::writeWorld() registers World:0 in rt:gs:{hash}');
check($adminClient->ttl($gsKey) > 0, 'Grants::writeWorld() sets positive TTL on rt:gs:{hash}');
check(Toolbox::$logs === [], 'Grants::writeWorld() triggers zero Valkey/ACL errors under rt-glpi ACL');

// Profile switch immediately revokes World:0 via rt:gs:{hash}.
$_SESSION['glpiactiveprofile'] = ['id' => 5];
SessionToken::ensure(7);
check($adminClient->exists($worldKey) === 0, 'profile switch revokes rt:g:{hash}:World:0 immediately');
check($adminClient->exists($gsKey) === 0, 'profile switch clears rt:gs:{hash}');

// Re-grant under new profile, then logout (SessionToken::revoke()) clears World:0 immediately.
Grants::writeWorld();
check($inspectHGet($worldKey, 'read') === '1', 'World:0 re-granted after profile switch');
SessionToken::revoke();
check($adminClient->exists($worldKey) === 0, 'SessionToken::revoke() (logout) deletes rt:g:{hash}:World:0');
check($adminClient->exists($gsKey) === 0, 'SessionToken::revoke() deletes rt:gs:{hash}');

// Explicit hash works standalone and Grants::revokeSession() clears it.
$explicitHash = str_repeat('a', 64);
Grants::writeWorld($explicitHash);
$explicitWorldKey = Valkey::key("g:$explicitHash:World:0");
check($inspectHGet($explicitWorldKey, 'read') === '1', 'Grants::writeWorld($explicitHash) writes World:0 grant');
$revokedRooms = Grants::revokeSession($rtClient, $explicitHash);
check(in_array('World:0', $revokedRooms, true) && $adminClient->exists($explicitWorldKey) === 0, 'Grants::revokeSession() clears World:0 grant');

// Non-central (helpdesk) session MUST NOT get a World:0 grant.
SessionToken::ensure(7);
$h2 = (string) SessionToken::currentHash();
Session::$interface = 'helpdesk';
Grants::writeWorld();
Grants::writeWorld($h2);
check($adminClient->exists(Valkey::key("g:$h2:World:0")) === 0, 'Grants::writeWorld() refuses helpdesk interface');
Session::$interface = 'central';

// Fail-open when Valkey is down (no exception thrown).
if ($hasNativeRedis) {
    // A client whose connection failed: a never-connected phpredis 6 client would lazily
    // connect to 127.0.0.1:6379 and reach any Valkey running on the machine.
    $broken = new Redis();
    try {
        $broken->connect("$dir/absent.sock");
    } catch (Throwable) {
    }
    $brokenIsDown = false;
    try {
        $broken->ping();
    } catch (Throwable) {
        $brokenIsDown = true;
    }
    check($brokenIsDown, 'the simulated outage client cannot reach any Valkey');
    Valkey::$override = $broken;
} else {
    $rtClient->throwOnOp = true;
}
$failedOpen = true;
try {
    Grants::writeWorld($h2);
} catch (Throwable) {
    $failedOpen = false;
}
check($failedOpen, 'Grants::writeWorld() fails open when Valkey is down');
if (!$hasNativeRedis) {
    $rtClient->throwOnOp = false;
}
Valkey::reset();
Valkey::$override = $rtClient;
Toolbox::$logs = [];

// --- 2. WorldData::collect(): central-only, empty DB, security filtering, caps & zero N+1 -

WorldData::reset();
WorldData::$rootDocOverride = '/glpi';
WorldData::$canViewOverride = static fn(string $type): bool => true;
WorldData::$itemFactory = static fn(string $type): CommonDBTM => new FakeWorldItem($type);
WorldData::$statusLabelOverride = static fn(string $type, int $s): string => match ($s) {
    1 => 'New',
    2 => 'Assigned',
    5 => 'Solved',
    6 => 'Closed',
    default => "Status $s",
};
WorldData::$priorityLabelOverride = static fn(int $p): string => match ($p) {
    6 => 'Major',
    5 => 'Very high',
    4 => 'High',
    3 => 'Medium',
    default => 'Low',
};

// 2a. Central-only enforcement on WorldData::collect().
Session::$interface = 'helpdesk';
$deniedHelpdesk = false;
try {
    WorldData::collect();
} catch (AccessDeniedHttpException) {
    $deniedHelpdesk = true;
}
check($deniedHelpdesk, 'WorldData::collect() denies helpdesk interface with AccessDeniedHttpException');
Session::$interface = 'central';

// 2b. Empty DB returns valid schema with empty lists and zero stats (no empty-IN errors).
$DB = new WorldFakeDB();
Session::$rights = [
    'ticket'  => CommonITILObject::READALL,
    'change'  => CommonITILObject::READALL,
    'problem' => CommonITILObject::READALL,
    'project' => Project::READALL,
];
$empty = WorldData::collect();
check(
    $empty['tickets'] === [] && $empty['assets'] === [] && $empty['changes'] === [] && $empty['problems'] === [] && $empty['projects'] === [],
    'WorldData::collect() handles empty DB cleanly without empty-IN SQL errors'
);
check(
    $empty['stats'] === [
        'open_tickets'       => 0,
        'urgent_tickets'     => 0,
        'unassigned_tickets' => 0,
        'computers'          => 0,
        'network'            => 0,
        'printers'           => 0,
        'changes'            => 0,
        'problems'           => 0,
        'projects'           => 0,
    ],
    'WorldData::collect() returns all 9 zeroed stats keys on empty DB'
);
check(
    $empty['user']['id'] === 7
        && $empty['user']['name'] === 'Alice Martin'
        && $empty['user']['initials'] !== ''
        && str_starts_with($empty['user']['color'], '#')
        && $empty['ws_path'] === '/ws'
        && $empty['root_doc'] === '/glpi',
    'WorldData::collect() returns user identity, ws_path, and root_doc'
);

// 2c. Seed realistic + adversarial rows (unreadable, deleted, templates, foreign entity, finished projects).
$DB = new WorldFakeDB();
FakeWorldItem::$records = [];
FakeWorldItem::$readableMap = [];
FakeWorldItem::$canCalls = [];

$seed = static function (string $type, string $table, array $row, bool $readable = true) use ($DB): void {
    $DB->tables[$table][] = $row;
    FakeWorldItem::$records[$type][(int) $row['id']] = $row;
    FakeWorldItem::$readableMap[$type][(int) $row['id']] = $readable;
};

// 30 open tickets in entity 0/1: 4 unreadable, 2 deleted, 2 foreign entity (99), 22 readable open -> capped at 16.
for ($i = 1; $i <= 26; $i++) {
    $prio = ($i <= 5) ? 5 : 3;
    $row = [
        'id'          => $i,
        'name'        => "Ticket #$i title",
        'status'      => ($i <= 10) ? 1 : 2,
        'priority'    => $prio,
        'urgency'     => $prio,
        'date_mod'    => sprintf('2026-12-08 10:%02d:00', $i),
        'entities_id' => 0,
        'is_deleted'  => 0,
    ];
    $readable = !in_array($i, [2, 4, 6, 8], true); // 4 unreadable tickets MUST never appear
    $seed('Ticket', 'glpi_tickets', $row, $readable);
}
// Deleted ticket (101) & foreign entity ticket (102) & closed ticket (103)
$seed('Ticket', 'glpi_tickets', ['id' => 101, 'name' => 'Deleted secret', 'status' => 1, 'priority' => 6, 'urgency' => 6, 'date_mod' => '2026-12-08 23:59:00', 'entities_id' => 0, 'is_deleted' => 1], true);
$seed('Ticket', 'glpi_tickets', ['id' => 102, 'name' => 'Other entity secret', 'status' => 1, 'priority' => 6, 'urgency' => 6, 'date_mod' => '2026-12-08 23:59:00', 'entities_id' => 99, 'is_deleted' => 0], true);
$seed('Ticket', 'glpi_tickets', ['id' => 103, 'name' => 'Solved old', 'status' => 5, 'priority' => 3, 'urgency' => 3, 'date_mod' => '2026-12-08 09:00:00', 'entities_id' => 0, 'is_deleted' => 0], true);

// Assign tickets 1 (user) and 3 (group); leave 5, 7, 9... unassigned!
$DB->tables['glpi_tickets_users'] = [
    ['id' => 1, 'tickets_id' => 1, 'users_id' => 7, 'type' => CommonITILActor::ASSIGN],
    ['id' => 2, 'tickets_id' => 5, 'users_id' => 9, 'type' => CommonITILActor::REQUESTER], // requester is NOT assignee!
];
$DB->tables['glpi_groups_tickets'] = [
    ['id' => 1, 'tickets_id' => 3, 'groups_id' => 10, 'type' => CommonITILActor::ASSIGN],
];

// 50 readable assets (10 per type) + unreadable + deleted + template + foreign entity!
$assetSpecs = [
    ['Computer', 'glpi_computers', 'SRV'],
    ['NetworkEquipment', 'glpi_networkequipments', 'SW'],
    ['Printer', 'glpi_printers', 'PRN'],
    ['Monitor', 'glpi_monitors', 'MON'],
    ['Phone', 'glpi_phones', 'PHN'],
];
foreach ($assetSpecs as [$cls, $tbl, $pfx]) {
    for ($i = 1; $i <= 10; $i++) {
        $seed($cls, $tbl, [
            'id'           => $i,
            'name'         => "$pfx-PROD-$i",
            'serial'       => "SN-$pfx-$i",
            'comment'      => "  Line1\n   Line2   " . str_repeat('x', 180),
            'date_mod'     => sprintf('2026-12-08 11:%02d:00', $i),
            'entities_id'  => 0,
            'is_recursive' => 0,
            'is_deleted'   => 0,
            'is_template'  => 0,
        ], $i !== 10); // id=10 unreadable!
    }
    // Deleted, template, and foreign entity rows
    $seed($cls, $tbl, ['id' => 201, 'name' => "$pfx-DEL", 'serial' => '', 'comment' => '', 'date_mod' => '2026-12-08 23:59:00', 'entities_id' => 0, 'is_recursive' => 0, 'is_deleted' => 1, 'is_template' => 0], true);
    $seed($cls, $tbl, ['id' => 202, 'name' => "$pfx-TPL", 'serial' => '', 'comment' => '', 'date_mod' => '2026-12-08 23:59:00', 'entities_id' => 0, 'is_recursive' => 0, 'is_deleted' => 0, 'is_template' => 1], true);
    $seed($cls, $tbl, ['id' => 203, 'name' => "$pfx-EXT", 'serial' => '', 'comment' => '', 'date_mod' => '2026-12-08 23:59:00', 'entities_id' => 99, 'is_recursive' => 0, 'is_deleted' => 0, 'is_template' => 0], true);
}

// 12 Changes & 12 Problems (with unreadable id=12 and deleted id=301).
foreach ([['Change', 'glpi_changes'], ['Problem', 'glpi_problems']] as [$cls, $tbl]) {
    for ($i = 1; $i <= 12; $i++) {
        $seed($cls, $tbl, [
            'id'          => $i,
            'name'        => "$cls #$i",
            'status'      => 2,
            'priority'    => ($i <= 3) ? 5 : 3,
            'date_mod'    => sprintf('2026-12-08 12:%02d:00', $i),
            'entities_id' => 0,
            'is_deleted'  => 0,
        ], $i !== 12);
    }
    $seed($cls, $tbl, ['id' => 301, 'name' => "$cls DEL", 'status' => 2, 'priority' => 6, 'date_mod' => '2026-12-08 23:59:00', 'entities_id' => 0, 'is_deleted' => 1], true);
}

// 12 Active Projects + 1 finished + 1 template + 1 unreadable + 1 deleted.
$DB->tables['glpi_projectstates'] = [
    ['id' => 1, 'name' => 'In progress', 'is_finished' => 0],
    ['id' => 2, 'name' => 'Finished', 'is_finished' => 1],
];
for ($i = 1; $i <= 12; $i++) {
    $seed('Project', 'glpi_projects', [
        'id'               => $i,
        'name'             => "Project #$i",
        'percent_done'     => $i === 1 ? 120 : ($i * 7),
        'projectstates_id' => ($i % 2 === 0) ? 1 : 0,
        'date_mod'         => sprintf('2026-12-08 13:%02d:00', $i),
        'entities_id'      => 0,
        'is_recursive'     => 0,
        'is_deleted'       => 0,
        'is_template'      => 0,
    ], $i !== 12);
}
$seed('Project', 'glpi_projects', ['id' => 401, 'name' => 'Done Project', 'percent_done' => 100, 'projectstates_id' => 2, 'date_mod' => '2026-12-08 23:59:00', 'entities_id' => 0, 'is_recursive' => 0, 'is_deleted' => 0, 'is_template' => 0], true);
$seed('Project', 'glpi_projects', ['id' => 402, 'name' => 'Template Project', 'percent_done' => 0, 'projectstates_id' => 1, 'date_mod' => '2026-12-08 23:59:00', 'entities_id' => 0, 'is_recursive' => 0, 'is_deleted' => 0, 'is_template' => 1], true);
$seed('Project', 'glpi_projects', ['id' => 403, 'name' => 'Deleted Project', 'percent_done' => 10, 'projectstates_id' => 1, 'date_mod' => '2026-12-08 23:59:00', 'entities_id' => 0, 'is_recursive' => 0, 'is_deleted' => 1, 'is_template' => 0], true);

$data = WorldData::collect();

// Verify exact caps.
check(count($data['tickets']) === WorldData::MAX_TICKETS, 'tickets capped at 16 (got ' . count($data['tickets']) . ')');
check(count($data['assets']) === WorldData::MAX_ASSETS, 'assets capped at 24 (got ' . count($data['assets']) . ')');
check(count($data['changes']) === WorldData::MAX_CHANGES, 'changes capped at 8 (got ' . count($data['changes']) . ')');
check(count($data['problems']) === WorldData::MAX_PROBLEMS, 'problems capped at 8 (got ' . count($data['problems']) . ')');
check(count($data['projects']) === WorldData::MAX_PROJECTS, 'projects capped at 8 (got ' . count($data['projects']) . ')');

// Verify unreadable / deleted / template / foreign-entity items NEVER appear.
$ticketIds = array_column($data['tickets'], 'id');
check(array_intersect($ticketIds, [2, 4, 6, 8, 101, 102]) === [], 'unreadable, deleted, and foreign-entity tickets are never returned');
$assetIds = array_map(static fn(array $a): string => $a['itemtype'] . ':' . $a['id'], $data['assets']);
$forbiddenAssets = [];
foreach ($assetSpecs as [$cls]) {
    foreach ([10, 201, 202, 203] as $badId) {
        if (in_array("$cls:$badId", $assetIds, true)) {
            $forbiddenAssets[] = "$cls:$badId";
        }
    }
}
check($forbiddenAssets === [], 'unreadable, deleted, template, and foreign-entity assets are never returned');
check(array_intersect(array_column($data['changes'], 'id'), [12, 301]) === [], 'unreadable/deleted changes never returned');
check(array_intersect(array_column($data['problems'], 'id'), [12, 301]) === [], 'unreadable/deleted problems never returned');
check(array_intersect(array_column($data['projects'], 'id'), [12, 401, 402, 403]) === [], 'unreadable/finished/template/deleted projects never returned');

// Verify round-robin asset balance across all 5 asset types.
$assetTypesPresent = array_values(array_unique(array_column($data['assets'], 'itemtype')));
sort($assetTypesPresent);
check(
    $assetTypesPresent === ['Computer', 'Monitor', 'NetworkEquipment', 'Phone', 'Printer'],
    'round-robin asset allocation balances all 5 asset types'
);
check(
    mb_strlen($data['assets'][0]['comment']) <= 160 && !str_contains($data['assets'][0]['comment'], "\n"),
    'asset comments are whitespace-normalized and bounded to 160 chars'
);

// Verify batched unassigned flag accuracy (ticket 1 user-assigned, ticket 3 group-assigned, ticket 5 requester-only => unassigned).
$ticketsById = [];
foreach ($data['tickets'] as $t) {
    $ticketsById[$t['id']] = $t;
}
check(($ticketsById[1]['unassigned'] ?? null) === false, 'user-assigned ticket marked unassigned=false');
check(($ticketsById[3]['unassigned'] ?? null) === false, 'group-assigned ticket marked unassigned=false');
check(($ticketsById[5]['unassigned'] ?? null) === true, 'requester-only ticket marked unassigned=true');

// Verify zero N+1 & bounded SQL LIMITs.
$actorQueries = 0;
$unboundedSelects = [];
foreach ($DB->selectLog as $q) {
    $from = (string) ($q['FROM'] ?? '');
    if (in_array($from, ['glpi_tickets_users', 'glpi_groups_tickets'], true)) {
        $actorQueries++;
        continue;
    }
    if (isset($q['COUNT'])) {
        continue;
    }
    if (!isset($q['LIMIT']) || (int) $q['LIMIT'] <= 0 || (int) $q['LIMIT'] > 48) {
        $unboundedSelects[] = $from;
    }
}
check($actorQueries === 2, "ticket assignment lookup batched in 2 SQL queries total (got $actorQueries)");
check($unboundedSelects === [], 'every non-COUNT SELECT query uses a bounded SQL LIMIT (<= 48)');

// Verify exact JSON schema keys on each item shape.
check(
    array_keys($data['tickets'][0]) === ['id', 'name', 'status', 'status_label', 'priority', 'priority_label', 'urgency', 'unassigned', 'date_mod', 'url'],
    'ticket object matches exact JSON schema'
);
check(
    array_keys($data['assets'][0]) === ['itemtype', 'id', 'name', 'serial', 'comment', 'url'],
    'asset object matches exact JSON schema'
);
check(
    array_keys($data['changes'][0]) === ['id', 'name', 'status', 'status_label', 'priority', 'priority_label', 'url'],
    'change object matches exact JSON schema'
);
check(
    array_keys($data['problems'][0]) === ['id', 'name', 'status', 'status_label', 'priority', 'priority_label', 'url'],
    'problem object matches exact JSON schema'
);
check(
    array_keys($data['projects'][0]) === ['id', 'name', 'percent_done', 'url'],
    'project object matches exact JSON schema'
);
check(str_starts_with($data['tickets'][0]['url'], '/glpi/front/ticket.form.php?id='), 'item URLs respect root_doc');

// Verify percent_done clamping (project 1 had 120 in DB) and fallback to recent solved tickets
// plus defensive post-can() filtering of deleted/template/foreign-entity rows.
$prevDb = $DB;
$prevRecords = FakeWorldItem::$records;
$prevReadable = FakeWorldItem::$readableMap;
$DB2 = new WorldFakeDB();
FakeWorldItem::$records = [
    'Project' => [
        1 => ['id' => 1, 'name' => 'Clamped', 'percent_done' => 145, 'projectstates_id' => 0, 'date_mod' => '2026-12-08 10:00:00', 'entities_id' => 0, 'is_recursive' => 0, 'is_deleted' => 0, 'is_template' => 0],
    ],
    'Ticket' => [
        10 => ['id' => 10, 'name' => 'Open one', 'status' => 2, 'priority' => 4, 'urgency' => 3, 'date_mod' => '2026-12-08 11:00:00', 'entities_id' => 0, 'is_deleted' => 0],
        11 => ['id' => 11, 'name' => 'Solved recent', 'status' => 5, 'priority' => 3, 'urgency' => 3, 'date_mod' => '2026-12-08 10:30:00', 'entities_id' => 0, 'is_deleted' => 0],
        // SQL row claims entities_id=0/is_deleted=0, but loaded item fields reveal foreign entity (99):
        12 => ['id' => 12, 'name' => 'Entity drift', 'status' => 2, 'priority' => 5, 'urgency' => 5, 'date_mod' => '2026-12-08 12:00:00', 'entities_id' => 99, 'is_deleted' => 0],
    ],
    'Computer' => [
        // SQL row claims clean, but loaded item reveals is_template=1:
        20 => ['id' => 20, 'name' => 'Template drift', 'serial' => 'TPL', 'comment' => '', 'date_mod' => '2026-12-08 12:00:00', 'entities_id' => 0, 'is_recursive' => 0, 'is_deleted' => 0, 'is_template' => 1],
    ],
];
FakeWorldItem::$readableMap = [
    'Project'  => [1 => true],
    'Ticket'   => [10 => true, 11 => true, 12 => true],
    'Computer' => [20 => true],
];
$DB2->tables['glpi_projects'] = [FakeWorldItem::$records['Project'][1]];
$DB2->tables['glpi_tickets'] = [
    FakeWorldItem::$records['Ticket'][10],
    FakeWorldItem::$records['Ticket'][11],
    ['id' => 12, 'name' => 'Entity drift', 'status' => 2, 'priority' => 5, 'urgency' => 5, 'date_mod' => '2026-12-08 12:00:00', 'entities_id' => 0, 'is_deleted' => 0],
];
$DB2->tables['glpi_computers'] = [
    ['id' => 20, 'name' => 'Template drift', 'serial' => 'TPL', 'comment' => '', 'date_mod' => '2026-12-08 12:00:00', 'entities_id' => 0, 'is_recursive' => 0, 'is_deleted' => 0, 'is_template' => 0],
];
$DB = $DB2;
$clamped = WorldData::collect();
check(($clamped['projects'][0]['percent_done'] ?? -1) === 100, 'project percent_done clamped to 100');
check(array_column($clamped['tickets'], 'id') === [10, 11], 'open tickets prioritized before recent solved fallback, and post-can() entity check blocks entity 99');
check($clamped['assets'] === [], 'post-can() defensive check blocks template item even if SQL did not');
$DB = $prevDb;
FakeWorldItem::$records = $prevRecords;
FakeWorldItem::$readableMap = $prevReadable;

// Verify READALL stats vs restricted READMY stats (no unauthorized count leak!) & denied canView().
check(
    $data['stats']['open_tickets'] === 26
        && $data['stats']['urgent_tickets'] === 5
        && $data['stats']['unassigned_tickets'] === 24
        && $data['stats']['computers'] === 10
        && $data['stats']['network'] === 10
        && $data['stats']['printers'] === 10
        && $data['stats']['changes'] === 12
        && $data['stats']['problems'] === 12
        && $data['stats']['projects'] === 12,
    'READALL stats return exact active-entity aggregates'
);

// Without READALL on Ticket/Change/Problem/Project and without canView on Computer:
Session::$rights = []; // no READALL!
WorldData::$canViewOverride = static fn(string $type): bool => $type !== Computer::class;
$restricted = WorldData::collect();
check($restricted['stats']['computers'] === 0, 'denied Computer::canView() reports 0 computers in stats');
check(
    array_filter($restricted['assets'], static fn(array $a): bool => $a['itemtype'] === 'Computer') === [],
    'denied Computer::canView() excludes computers from assets'
);
check(
    $restricted['stats']['open_tickets'] === count($restricted['tickets']),
    'without Ticket READALL, stats.open_tickets derives only from can(READ)-verified items (no entity count leak)'
);
WorldData::$canViewOverride = static fn(string $type): bool => true;

// --- 3. Endpoint execution & security invariants (ajax/world.php & front/world.php) -----

// 3a. Execute plugin/ajax/world.php for unauthenticated, missing-access, POST (405), helpdesk GET (403), and central GET (200).
Session::$uid = false;
Session::$interface = 'central';
$_SERVER['REQUEST_METHOD'] = 'GET';
$ajaxUnauth = false;
try {
    ob_start();
    require "$root/plugin/ajax/world.php";
} catch (AccessDeniedHttpException) {
    $ajaxUnauth = true;
} finally {
    ob_end_clean();
}
check($ajaxUnauth, 'ajax/world.php rejects unauthenticated requests via Session::checkLoginUser()');

Session::$uid = 7;
Access::$lookup = static fn(): int => 0;
Access::reset();
$ajaxNoRight = false;
try {
    ob_start();
    require "$root/plugin/ajax/world.php";
} catch (AccessDeniedHttpException) {
    $ajaxNoRight = true;
} finally {
    ob_end_clean();
}
check($ajaxNoRight, 'ajax/world.php rejects users without plugin_realtime right via Access::check()');
Access::$lookup = static fn(): int => Access::USE;
Access::reset();

$_SERVER['REQUEST_METHOD'] = 'POST';
http_response_code(200);
ob_start();
require "$root/plugin/ajax/world.php";
$postOut = (string) ob_get_clean();
check(http_response_code() === 405 && (json_decode($postOut, true)['error'] ?? '') === 'GET only', 'ajax/world.php rejects POST with HTTP 405 JSON');

$_SERVER['REQUEST_METHOD'] = 'GET';
Session::$interface = 'helpdesk';
$hBefore = (string) SessionToken::currentHash();
$adminClient->del(Valkey::key("g:$hBefore:World:0"));
http_response_code(200);
ob_start();
require "$root/plugin/ajax/world.php";
$helpdeskOut = (string) ob_get_clean();
check(
    http_response_code() === 403 && (json_decode($helpdeskOut, true)['error'] ?? '') === 'Central interface required',
    'ajax/world.php rejects non-central (helpdesk) with HTTP 403 JSON'
);
check($adminClient->exists(Valkey::key("g:$hBefore:World:0")) === 0, 'ajax/world.php does not grant World:0 on 403');

Session::$interface = 'central';
http_response_code(200);
ob_start();
require "$root/plugin/ajax/world.php";
$centralOut = (string) ob_get_clean();
$centralJson = json_decode($centralOut, true);
$hAfter = (string) SessionToken::currentHash();
check(
    http_response_code() === 200
        && is_array($centralJson)
        && array_keys($centralJson) === ['user', 'ws_path', 'root_doc', 'stats', 'tickets', 'assets', 'changes', 'problems', 'projects'],
    'ajax/world.php returns HTTP 200 JSON matching exact top-level schema'
);
check($inspectHGet(Valkey::key("g:$hAfter:World:0"), 'read') === '1', 'ajax/world.php grants World:0 in Valkey');

// 3b. Execute plugin/front/world.php for helpdesk (AccessDeniedHttpException) and central (CSP-safe shell).
Session::$interface = 'helpdesk';
$frontDenied = false;
try {
    ob_start();
    require "$root/plugin/front/world.php";
} catch (AccessDeniedHttpException) {
    $frontDenied = true;
} finally {
    ob_end_clean();
}
check($frontDenied, 'front/world.php throws AccessDeniedHttpException for helpdesk interface');

Session::$interface = 'central';
$_SESSION['glpilanguage'] = 'fr_FR';
$adminClient->del(Valkey::key("g:$hAfter:World:0"));
ob_start();
require "$root/plugin/front/world.php";
$frontHtml = (string) ob_get_clean();
check(str_contains($frontHtml, 'id="glpi-rt-world-root"'), 'front/world.php renders #glpi-rt-world-root');
check(str_contains($frontHtml, 'data-api="/glpi/plugins/realtime/ajax/world.php"'), 'front/world.php passes data-api');
check(str_contains($frontHtml, 'data-ws-path="/ws"'), 'front/world.php passes data-ws-path');
check(str_contains($frontHtml, 'data-lang="fr_FR"'), 'front/world.php passes data-lang');
check(str_contains($frontHtml, 'data-back-url="/glpi/front/central.php"'), 'front/world.php passes data-back-url');
check(str_contains($frontHtml, '/plugins/realtime/realtime-world.css'), 'front/world.php loads realtime-world.css');
check(str_contains($frontHtml, '/plugins/realtime/realtime-world.js'), 'front/world.php loads realtime-world.js');
check(
    !preg_match('/<script(?![^>]*\bsrc=)/i', $frontHtml) && !preg_match('/<style\b/i', $frontHtml) && !preg_match('/\sstyle=/i', $frontHtml),
    'front/world.php emits zero inline JS or CSS (100% CSP compliant)'
);
check($inspectHGet(Valkey::key("g:$hAfter:World:0"), 'read') === '1', 'front/world.php grants World:0 in Valkey');

// 3c. Verify docs_test.php AJAX auth invariants on plugin/ajax/world.php directly.
$ajaxSrc = (string) file_get_contents("$root/plugin/ajax/world.php");
check(str_contains($ajaxSrc, 'Session::checkLoginUser();'), 'plugin/ajax/world.php calls Session::checkLoginUser()');
check(str_contains($ajaxSrc, 'Access::check();'), 'plugin/ajax/world.php calls Access::check()');

WorldData::reset();
if ($hasNativeRedis) {
    $rtClient->close();
    $adminClient->close();
}

exit($GLOBALS['failures'] === 0 ? 0 : 1);
