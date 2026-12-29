<?php

/**
 * Verifies that every Valkey command the PHP plugin sends is allowed by the `rt-glpi`
 * ACL user shipped in `deploy/examples/valkey.conf.example`:
 * 1. Static audit of every Redis/pipeline method call across `plugin/{src,ajax,front}`.
 * 2. Live integration run against an ephemeral `valkey-server` configured with the exact
 *    `user default off ...` and `user rt-glpi ...` rules from `valkey.conf.example`,
 *    exercising every PHP Valkey code path (`SessionToken`, `Grants`, `Events`,
 *    `RightsWatch`, `InboxCache`, `Anchors`, `DraftPurge`, `Api`, `HealthValkey`).
 *
 * php -d extension=igbinary -d extension=redis plugin/tests/acl_test.php
 */

declare(strict_types=1);

session_start();

require __DIR__ . '/bootstrap.php';

use GlpiPlugin\Realtime\Access;
use GlpiPlugin\Realtime\Anchors;
use GlpiPlugin\Realtime\Api;
use GlpiPlugin\Realtime\DraftPurge;
use GlpiPlugin\Realtime\Events;
use GlpiPlugin\Realtime\Grants;
use GlpiPlugin\Realtime\Health;
use GlpiPlugin\Realtime\HealthValkey;
use GlpiPlugin\Realtime\InboxCache;
use GlpiPlugin\Realtime\RightsWatch;
use GlpiPlugin\Realtime\SessionToken;
use GlpiPlugin\Realtime\Settings;
use GlpiPlugin\Realtime\Valkey;

$root = dirname(__DIR__, 2);
$exampleConf = (string) file_get_contents("$root/deploy/examples/valkey.conf.example");

// --- Parse user rt-glpi from deploy/examples/valkey.conf.example -------------------------
$rtGlpiLine = null;
foreach (explode("\n", $exampleConf) as $line) {
    $trimmed = trim($line);
    if (str_starts_with($trimmed, 'user rt-glpi ')) {
        $rtGlpiLine = $trimmed;
        break;
    }
}
check($rtGlpiLine !== null, 'deploy/examples/valkey.conf.example defines user rt-glpi');
if ($rtGlpiLine === null) {
    exit(1);
}

$tokens = preg_split('/\s+/', $rtGlpiLine) ?: [];
// Drop leading "user"
$userArgs = array_slice($tokens, 1);
$password = null;
$allowedCmds = [];
foreach ($userArgs as $tok) {
    if (str_starts_with($tok, '>')) {
        $password = substr($tok, 1);
    } elseif (str_starts_with($tok, '+')) {
        $cmd = strtolower(substr($tok, 1));
        $allowedCmds[$cmd] = true;
        // Subcommands like client|setname also permit base token check when needed
        if (str_contains($cmd, '|')) {
            $allowedCmds[explode('|', $cmd, 2)[0]] = true;
        }
    }
}
check($password === 'CHANGE-ME-glpi', 'valkey.conf.example uses expected placeholder password for rt-glpi');
check(count($allowedCmds) >= 20, count($allowedCmds) . ' commands parsed from rt-glpi ACL');

// --- 1. Static audit of PHP Redis method calls in plugin/{src,ajax,front} ----------------
$nonCommandMethods = [
    'connect' => true,
    'pconnect' => true,
    'close' => true,
    'setoption' => true,
    'getlasterror' => true,
    'clearlasterror' => true,
    'isconnected' => true,
];

$auditedCmds = [];
$disallowedCalls = [];
$dirs = ["$root/plugin/src", "$root/plugin/ajax", "$root/plugin/front"];
foreach ($dirs as $dir) {
    $it = new RecursiveIteratorIterator(new RecursiveDirectoryIterator($dir, FilesystemIterator::SKIP_DOTS));
    foreach ($it as $file) {
        if (!$file->isFile() || !str_ends_with($file->getFilename(), '.php')) {
            continue;
        }
        $src = (string) file_get_contents($file->getPathname());
        if (!str_contains($src, 'Redis') && !str_contains($src, 'Valkey::')) {
            continue;
        }
        $rel = substr($file->getPathname(), strlen($root) + 1);
        $toks = token_get_all($src);
        $n = count($toks);

        // Identify variables holding a Redis instance or pipeline in this file.
        $redisVars = ['$r' => true, '$pipe' => true];
        for ($i = 0; $i < $n; $i++) {
            if (is_array($toks[$i]) && $toks[$i][0] === T_STRING && $toks[$i][1] === 'Redis') {
                // e.g. `Redis $foo`
                for ($j = $i + 1; $j < min($n, $i + 4); $j++) {
                    if (is_array($toks[$j]) && $toks[$j][0] === T_WHITESPACE) {
                        continue;
                    }
                    if (is_array($toks[$j]) && $toks[$j][0] === T_VARIABLE) {
                        $redisVars[$toks[$j][1]] = true;
                    }
                    break;
                }
            }
        }

        $skipTrivia = static function (array $tokens, int $pos, int $len): int {
            while (
                $pos < $len
                && is_array($tokens[$pos])
                && in_array($tokens[$pos][0], [T_WHITESPACE, T_COMMENT, T_DOC_COMMENT], true)
            ) {
                $pos++;
            }
            return $pos;
        };

        for ($i = 0; $i < $n; $i++) {
            if (!is_array($toks[$i]) || $toks[$i][0] !== T_VARIABLE || !isset($redisVars[$toks[$i][1]])) {
                continue;
            }
            // Walk chained `->method(...)` calls on this Redis/pipeline expression.
            $k = $i + 1;
            while ($k < $n) {
                $k = $skipTrivia($toks, $k, $n);
                if ($k >= $n || !is_array($toks[$k]) || $toks[$k][0] !== T_OBJECT_OPERATOR) {
                    break;
                }
                $k = $skipTrivia($toks, $k + 1, $n);
                if ($k >= $n || !is_array($toks[$k]) || $toks[$k][0] !== T_STRING) {
                    break;
                }
                $method = strtolower($toks[$k][1]);
                $lineNo = $toks[$k][2];
                $k = $skipTrivia($toks, $k + 1, $n);
                if ($k >= $n || $toks[$k] !== '(') {
                    break;
                }
                // Advance past balanced argument list to continue chain inspection.
                $depth = 0;
                while ($k < $n) {
                    if ($toks[$k] === '(') {
                        $depth++;
                    } elseif ($toks[$k] === ')') {
                        $depth--;
                        if ($depth === 0) {
                            $k++;
                            break;
                        }
                    }
                    $k++;
                }

                if (isset($nonCommandMethods[$method])) {
                    continue;
                }
                $auditedCmds[$method] = true;
                if (!isset($allowedCmds[$method])) {
                    $disallowedCalls[] = "$rel:$lineNo -> $method()";
                }
            }
        }
    }
}
check(count($auditedCmds) >= 15, count($auditedCmds) . ' distinct Redis commands statically audited across plugin/');
check(
    $disallowedCalls === [],
    'every PHP Redis command is allowed by rt-glpi ACL' . ($disallowedCalls === [] ? '' : ': ' . implode(', ', $disallowedCalls))
);

// --- 2. Live integration test against valkey-server with exact rt-glpi ACL ---------------
$valkeyBin = trim((string) shell_exec('command -v valkey-server 2>/dev/null || true'));
if ($valkeyBin === '') {
    echo "ok   valkey-server not found: live rt-glpi ACL test skipped\n";
    exit($GLOBALS['failures'] === 0 ? 0 : 1);
}

$sock = stream_socket_server('tcp://127.0.0.1:0');
if ($sock === false) {
    echo "FAIL could not allocate ephemeral port for valkey-server\n";
    exit(1);
}
$addr = stream_socket_get_name($sock, false);
$port = (int) substr((string) strrchr((string) $addr, ':'), 1);
fclose($sock);

$cmd = array_merge(
    [
        $valkeyBin,
        '--port', (string) $port,
        '--bind', '127.0.0.1',
        '--save', '',
        '--appendonly', 'no',
        '--user', 'default', 'off', 'resetkeys', 'resetchannels', '-@all',
        '--user',
    ],
    $userArgs,
    ['--user', 'testadmin', 'on', '>test-admin-pw', '~*', '&*', '+@all']
);

$proc = proc_open(
    $cmd,
    [0 => ['file', '/dev/null', 'r'], 1 => ['file', '/dev/null', 'w'], 2 => ['pipe', 'w']],
    $pipes
);
check(is_resource($proc), 'started ephemeral valkey-server with rt-glpi ACL on port ' . $port);
if (!is_resource($proc)) {
    exit(1);
}
register_shutdown_function(static function () use ($proc, $pipes): void {
    if (isset($pipes[2]) && is_resource($pipes[2])) {
        fclose($pipes[2]);
    }
    proc_terminate($proc);
    proc_close($proc);
});

// Wait for Valkey to accept connections.
$ready = false;
for ($i = 0; $i < 50; $i++) {
    $fp = @fsockopen('127.0.0.1', $port, $errno, $errstr, 0.1);
    if (is_resource($fp)) {
        fclose($fp);
        $ready = true;
        break;
    }
    usleep(50_000);
}
check($ready, 'ephemeral ACL valkey-server is listening');
if (!$ready) {
    exit(1);
}

// Admin client ONLY for test fixtures and independent state verification.
$admin = new Redis();
$admin->connect('127.0.0.1', $port, 1.0);
$admin->auth(['testadmin', 'test-admin-pw']);
$admin->select(6);

// Plugin client authenticated strictly as `rt-glpi` from deploy/examples/valkey.conf.example.
$rtGlpi = new Redis();
$rtGlpi->connect('127.0.0.1', $port, 1.0);
check($rtGlpi->auth(['rt-glpi', (string) $password]) === true, 'rt-glpi authenticates with example password');
check($rtGlpi->select(6) === true, 'rt-glpi selects db 6');

// Sanity check: seed a real hash and confirm ACL actively returns NOPERM on HGET and SET.
$admin->hSet('rt:acl:probe', 'f', 'present');
$hgetErr = '';
try {
    $res = $rtGlpi->hGet('rt:acl:probe', 'f');
    $hgetErr = $res === false ? (string) ($rtGlpi->getLastError() ?? '') : 'unexpectedly allowed';
} catch (RedisException $e) {
    $hgetErr = $e->getMessage();
}
$rtGlpi->clearLastError();
$admin->del('rt:acl:probe');
check(str_contains($hgetErr, 'NOPERM'), 'rt-glpi ACL actively blocks HGET with NOPERM (' . $hgetErr . ')');

$setErr = '';
try {
    $res = $rtGlpi->set('rt:acl:probe', '1');
    $setErr = $res === false ? (string) ($rtGlpi->getLastError() ?? '') : 'unexpectedly allowed';
} catch (RedisException $e) {
    $setErr = $e->getMessage();
}
$rtGlpi->clearLastError();
check(str_contains($setErr, 'NOPERM'), 'rt-glpi ACL actively blocks SET with NOPERM (' . $setErr . ')');

// Wire the plugin to the ACL-restricted client.
Valkey::reset();
Valkey::$override = $rtGlpi;
Toolbox::$logs = [];
Session::$uid = 42;
Session::$rights = [
    'plugin_realtime' => READ,
    'followup' => ITILFollowup::SEEPUBLIC | ITILFollowup::SEEPRIVATE,
    'task' => TicketTask::SEEPUBLIC | TicketTask::SEEPRIVATE,
];
$_SESSION['glpiactiveprofile'] = ['id' => 4];
$_SESSION['glpiactive_entity'] = 0;
$_SESSION['glpiactiveentities'] = [0];
$_SESSION['glpigroups'] = [10, 20];
User::$db[42] = ['name' => 'Alice', 'picture' => null];
Settings::reset();

// 2.1 Api::isAvailable (PING)
check(Api::isAvailable() === true, 'Api::isAvailable() succeeds under rt-glpi ACL');

// 2.2 HealthValkey (INFO server, permissions probe, servers SCAN + GET)
$verCheck = HealthValkey::version($rtGlpi);
check($verCheck['status'] === Health::OK, 'HealthValkey::version() succeeds under rt-glpi ACL');
$permCheck = HealthValkey::permissions($rtGlpi);
check($permCheck['status'] === Health::OK, 'HealthValkey::permissions() passes all 12 probes under rt-glpi ACL');

$admin->set(Valkey::key('srv:acl-test'), json_encode([
    'version' => '1.0.1',
    'instance' => 'acl-test',
    'connections' => 2,
    'cookie_name' => 'glpi_rt',
    'allowed_origins' => ['https://glpi.example.org'],
    'allowed_itemtypes' => [],
    'keyspace_events' => true,
    'keyspace_config' => 'ok',
]));
Health::$urlBase = 'https://glpi.example.org/';
Health::$requestOrigin = 'https://glpi.example.org';
Health::$version = '1.0.1';
$srvChecks = HealthValkey::servers($rtGlpi);
check(($srvChecks[0]['status'] ?? '') === Health::OK, 'HealthValkey::servers() (SCAN + GET) succeeds under rt-glpi ACL');

// 2.3 SessionToken (HMSET, SADD, EXPIRE, DEL, plus scope-change grant revocation + PUBLISH)
SessionToken::ensure(42);
$hash = SessionToken::currentHash();
check(is_string($hash) && strlen($hash) === 64, 'SessionToken::ensure() creates session under rt-glpi ACL');
check($admin->exists(SessionToken::sessionKey((string) $hash)) === 1, 'session key written in Valkey');
SessionToken::ensure(42); // slides TTL + syncs facts
check($admin->ttl(SessionToken::sessionKey((string) $hash)) > 0, 'SessionToken slide/refresh succeeds under rt-glpi ACL');

$tScope = new Ticket(['id' => 103]);
check(Grants::write($tScope) === true, 'Grants::write() succeeds before scope switch');
$_SESSION['glpiactiveprofile'] = ['id' => 5];
SessionToken::ensure(42);
check(
    $admin->exists(Valkey::key("g:$hash:Ticket:103")) === 0 && $admin->exists(Valkey::key("gs:$hash")) === 0,
    'SessionToken profile switch revokes grants and publishes regrant under rt-glpi ACL'
);
$_SESSION['glpiactiveprofile'] = ['id' => 4];
SessionToken::ensure(42);

// 2.4 Grants (single write, batch grantRooms, revokeItem, revokeSession)
Ticket::$actors = [101 => [], 102 => []];
$t1 = new Ticket(['id' => 101]);
$t1->updatable = true;
check(Grants::write($t1) === true, 'Grants::write() succeeds under rt-glpi ACL');
check($admin->hGet(Valkey::key("g:$hash:Ticket:101"), 'read') === '1', 'single grant hash written');

$granted = Grants::grantRooms(['Ticket:101', 'Ticket:102']);
check($granted === ['Ticket:101', 'Ticket:102'], 'Grants::grantRooms() batch (EXISTS + pipeline HMSET/SADD/EXPIRE) succeeds under rt-glpi ACL');
check($admin->hGet(Valkey::key("g:$hash:Ticket:102"), 'read') === '1', 'batched grant hash written');

Grants::revokeAll($rtGlpi, 'Ticket:102');
check($admin->exists(Valkey::key("g:$hash:Ticket:102")) === 0, 'Grants::revokeAll() succeeds under rt-glpi ACL');

// 2.5 Events (PUBLISH rt:ev)
check(Events::publishTestNotification(42) === true, 'Events::publishTestNotification() succeeds under rt-glpi ACL');
$t1Upd = new Ticket(['id' => 101], ['status']);
Events::record($t1Upd, 'update');
Events::flush();
check($rtGlpi->getLastError() === null && Toolbox::$logs === [], 'Events::flush() publishes under rt-glpi ACL without fail-open');

// 2.6 InboxCache (HGETALL rt:ic:gen + rt:ic:{uid}, HSET, EXPIRE, DEL)
$genBefore = InboxCache::get(42, 'ctx-a');
check($genBefore === null, 'InboxCache::get() miss succeeds under rt-glpi ACL');
InboxCache::set(42, 'ctx-a', ['items' => [['id' => 1]]], InboxCache::$lastGen);
$hit = InboxCache::get(42, 'ctx-a');
check(is_array($hit) && ($hit['items'][0]['id'] ?? 0) === 1, 'InboxCache::set()/get() round-trip succeeds under rt-glpi ACL');
InboxCache::invalidateUsers([42]);
check(InboxCache::get(42, 'ctx-a') === null, 'InboxCache::invalidateUsers() (DEL + HSET _g + EXPIRE) succeeds under rt-glpi ACL');
$staleGen = InboxCache::$lastGen;
InboxCache::invalidateUsers([42]);
InboxCache::set(42, 'ctx-a', ['items' => [['id' => 999]]], $staleGen);
check(InboxCache::get(42, 'ctx-a') === null, 'InboxCache::set() with stale per-user generation is skipped under rt-glpi ACL');
InboxCache::set(42, 'ctx-a', ['items' => [['id' => 2]]]);
InboxCache::invalidateAll();
check(InboxCache::get(42, 'ctx-a') === null, 'InboxCache::invalidateAll() (rt:ic:gen HSET) succeeds under rt-glpi ACL');

// 2.7 Anchors (HSET + EXPIRE pipeline, HGETALL, DEL)
Anchors::$glpiVersion = '12.0.0';
check(Anchors::record(['feature' => 'timeline', 'missing' => ['.itil-timeline'], 'page' => '/front/ticket.form.php']), 'Anchors::record() succeeds under rt-glpi ACL');
check(isset(Anchors::reports($rtGlpi)['timeline']), 'Anchors::reports() succeeds under rt-glpi ACL');
Anchors::clear($rtGlpi);
check(Anchors::reports($rtGlpi) === [], 'Anchors::clear() succeeds under rt-glpi ACL');

// 2.8 DraftPurge (SCAN rt:d:*, GET, DEL, HDEL rt:dl:*, HGETALL rt:dil:*, SCAN rt:di:*, PUBLISH rt:dc)
$oldTs = time() - 7200;
$admin->set(Valkey::key('d:Ticket:9:followup:d1'), json_encode(['updated' => $oldTs, 'html' => '<p>old</p>']));
$admin->hSet(Valkey::key('dl:Ticket:9'), 'followup:d1', '1');
$admin->hSet(Valkey::key('dil:Ticket:9:followup:d1'), 'img1', '1');
$admin->set(Valkey::key('di:Ticket:9:followup:d1:img1'), '{"mime":"image/png","data":"AA=="}');
$admin->set(Valkey::key('di:Ticket:9:followup:d1:orphan1'), '{"mime":"image/png","data":"BB=="}');
$purged = DraftPurge::purge(60, time());
check($purged === 1, 'DraftPurge::purge() succeeds under rt-glpi ACL');
check(
    $admin->exists(Valkey::key('d:Ticket:9:followup:d1')) === 0
        && $admin->hExists(Valkey::key('dl:Ticket:9'), 'followup:d1') === false
        && $admin->exists(Valkey::key('dil:Ticket:9:followup:d1')) === 0
        && $admin->exists(Valkey::key('di:Ticket:9:followup:d1:img1')) === 0
        && $admin->exists(Valkey::key('di:Ticket:9:followup:d1:orphan1')) === 0,
    'DraftPurge deleted draft, room index, image index, indexed image, and orphan image under rt-glpi ACL'
);

// 2.9 RightsWatch (SMEMBERS rt:us:*, EXISTS, SREM, SMEMBERS rt:gs:*, DEL, PUBLISH rt:ev)
$admin->sAdd(Valkey::key('us:42'), 'deadhash00000000000000000000000000000000000000000000000000000000');
Grants::write($t1);
RightsWatch::reset();
RightsWatch::record(new Group_User(['users_id' => 42, 'groups_id' => 10]), 'add');
$regrants = RightsWatch::flush($rtGlpi);
check(isset($regrants['Ticket:101']), 'RightsWatch::flush() (group change) returns room regrants under rt-glpi ACL');
check($admin->exists(Valkey::key("g:$hash:Ticket:101")) === 0, 'RightsWatch::flush() clears grants under rt-glpi ACL');
check(
    !$admin->sIsMember(Valkey::key('us:42'), 'deadhash00000000000000000000000000000000000000000000000000000000'),
    'RightsWatch::flush() prunes dead session hash from rt:us:{uid} under rt-glpi ACL'
);

Grants::write($t1);
RightsWatch::reset();
RightsWatch::record(new User(['id' => 42, 'is_active' => 0], ['is_active']), 'update');
RightsWatch::flush($rtGlpi);
check(
    $admin->exists(SessionToken::sessionKey((string) $hash)) === 0
        && $admin->exists(Valkey::key("g:$hash:Ticket:101")) === 0,
    'RightsWatch::flush() (user deactivated) revokes session and grants under rt-glpi ACL'
);

// 2.10 SessionToken::revoke() + Grants::revokeSession() + RightsWatch::revokeExcludedByGroups()
SessionToken::ensure(42);
$hash2 = (string) SessionToken::currentHash();
Grants::write($t1);
SessionToken::revoke();
check(
    $admin->exists(SessionToken::sessionKey($hash2)) === 0
        && $admin->exists(Valkey::key("g:$hash2:Ticket:101")) === 0
        && !$admin->sIsMember(Valkey::key('us:42'), $hash2),
    'SessionToken::revoke() deletes session, grants and rt:us:{uid} entry under rt-glpi ACL'
);

SessionToken::ensure(42);
$hash3 = (string) SessionToken::currentHash();
Grants::write($t1);
Access::$userGroupsLookup = static fn(int $u): array => [99];
RightsWatch::revokeExcludedByGroups([10]);
Access::$userGroupsLookup = null;
check(
    $admin->exists(SessionToken::sessionKey($hash3)) === 0
        && $admin->exists(Valkey::key("g:$hash3:Ticket:101")) === 0,
    'RightsWatch::revokeExcludedByGroups() revokes sessions and grants under rt-glpi ACL'
);

// 2.11 Confirm zero Valkey errors or fail-open events occurred
$downProp = new ReflectionProperty(Valkey::class, 'down');
check($downProp->getValue() === false, 'Valkey fail-open ($down) was never triggered during rt-glpi ACL suite');
check($rtGlpi->getLastError() === null, 'phpredis reported zero ACL errors (' . (string) $rtGlpi->getLastError() . ')');
check(Toolbox::$logs === [], 'no Valkey failure logged (' . json_encode(Toolbox::$logs) . ')');

$rtGlpi->close();
$admin->close();

exit($GLOBALS['failures'] === 0 ? 0 : 1);
