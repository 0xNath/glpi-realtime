<?php

/**
 * Batch grants (`Grants::grantRooms`) and `InboxCache` verified against a real
 * valkey-server configured with the exact `rt-glpi` ACL from `deploy/examples/valkey.conf.example`.
 *
 * Regression test: `ajax/grants.php` previously issued `HGET`, which is forbidden by
 * `rt-glpi`'s documented ACL and caused Valkey to fail open on every list page.
 *
 * php -d extension=igbinary -d extension=redis plugin/tests/grants_batch_test.php
 */

declare(strict_types=1);

require __DIR__ . '/bootstrap.php';

use GlpiPlugin\Realtime\Grants;
use GlpiPlugin\Realtime\InboxCache;
use GlpiPlugin\Realtime\RequestState;
use GlpiPlugin\Realtime\SessionToken;
use GlpiPlugin\Realtime\Valkey;

session_start();

// Parse the exact `user rt-glpi ...` ACL line from deploy/examples/valkey.conf.example.
$conf = file_get_contents(__DIR__ . '/../../deploy/examples/valkey.conf.example');
check(is_string($conf) && preg_match('/^user rt-glpi (.+)$/m', $conf, $m) === 1, 'valkey.conf.example defines rt-glpi ACL');
$aclTokens = preg_split('/\s+/', trim($m[1])) ?: [];
// Keep the documented commands/keyspace verbatim; only use a test password.
$aclArgs = [];
foreach ($aclTokens as $tok) {
    $aclArgs[] = str_starts_with($tok, '>') ? '>test-glpi-pass' : $tok;
}

$dir = sys_get_temp_dir() . '/glpi-rt-acl-' . getmypid();
@mkdir($dir, 0700);
$sock = $dir . '/v.sock';
$proc = proc_open(
    array_merge(
        ['valkey-server', '--port', '0', '--unixsocket', $sock, '--save', '', '--appendonly', 'no', '--user', 'default', 'off', '--user', 'rt-glpi'],
        $aclArgs
    ),
    [1 => ['file', '/dev/null', 'w'], 2 => ['file', '/dev/null', 'w']],
    $pipes
);
for ($i = 0; $i < 200 && !file_exists($sock); $i++) {
    usleep(10000);
}
register_shutdown_function(static function () use ($proc, $sock, $dir): void {
    proc_terminate($proc);
    proc_close($proc);
    @unlink($sock);
    @rmdir($dir);
});

$r = new Redis();
$r->connect($sock);
$r->auth(['rt-glpi', 'test-glpi-pass']);
$r->select(6);

// Confirm the documented rt-glpi ACL really rejects HGET (the old grants.php bug).
$hgetDenied = false;
try {
    $r->hGet('rt:g:probe:Ticket:1', 'read');
} catch (RedisException $e) {
    $hgetDenied = str_contains($e->getMessage(), 'NOPERM');
}
check($hgetDenied, 'documented rt-glpi ACL rejects HGET (old grants.php bug)');

// Wire plugin to use the restricted rt-glpi connection.
RequestState::reset();
Valkey::$override = $r;
SessionToken::$cookieSink = static function (): void {};
User::$db = [7 => ['name' => 'alice', 'picture' => null]];
Session::$uid = 7;
Session::$interface = 'central';
Session::$rights = ['ticket' => Ticket::STEAL];
Toolbox::$logs = [];

SessionToken::ensure(7);
$hash = SessionToken::currentHash();
check($hash !== null && Toolbox::$logs === [], 'session token created under rt-glpi ACL');

// 1. Batch grant multiple rooms under the strict rt-glpi ACL.
$rooms = Grants::grantRooms(['Ticket:10', 'Ticket:11', 'Ticket:10', 'bad-room', 'Ticket:0', 'UnknownType:5']);
check($rooms === ['Ticket:10', 'Ticket:11'], 'grantRooms deduplicates, filters invalid/disabled types, and writes in one pipeline');
check(Toolbox::$logs === [], 'zero Valkey ACL errors during grantRooms write');
check($r->exists(Valkey::key('g:' . $hash . ':Ticket:10')) === 1, 'Ticket:10 grant stored in Valkey');
check($r->exists(Valkey::key('g:' . $hash . ':Ticket:11')) === 1, 'Ticket:11 grant stored in Valkey');
$indexed = $r->sMembers(Valkey::key('gs:' . $hash));
sort($indexed);
check($indexed === ['Ticket:10', 'Ticket:11'], 'session grant index updated for all rooms');
check(in_array($hash, $r->sMembers(Valkey::key('gi:Ticket:10')) ?: [], true), 'item grant index updated');

// 2. Second call hits EXISTS fast-path cleanly under rt-glpi ACL (no HGET NOPERM!).
$roomsAgain = Grants::grantRooms(['Ticket:10', 'Ticket:11', 'Ticket:12']);
check($roomsAgain === ['Ticket:10', 'Ticket:11', 'Ticket:12'], 'EXISTS fast-path keeps existing grants and adds only new room');
check(Toolbox::$logs === [], 'zero Valkey ACL errors during EXISTS fast-path');
check($r->exists(Valkey::key('g:' . $hash . ':Ticket:12')) === 1, 'new Ticket:12 grant written');

// 3. InboxCache also operates cleanly under the exact rt-glpi ACL and reports hit/miss.
$ctx = InboxCache::contextHash(false, false);
$payload = ['items' => [], 'objects' => [], 'users' => [], 'counts' => ['all' => 0], 'preferences' => [], 'can_see_others' => true];
check(InboxCache::get(7, $ctx) === null && InboxCache::$lastOutcome === 'miss', 'InboxCache miss recorded under rt-glpi ACL');
InboxCache::set(7, $ctx, $payload);
check(InboxCache::get(7, $ctx) === $payload && InboxCache::$lastOutcome === 'hit', 'InboxCache hit recorded under rt-glpi ACL');
InboxCache::invalidateUsers([7]);
check(InboxCache::get(7, $ctx) === null && InboxCache::$lastOutcome === 'miss', 'InboxCache per-user invalidation works under rt-glpi ACL');
InboxCache::set(7, $ctx, $payload);
InboxCache::invalidateAll();
check(InboxCache::get(7, $ctx) === null && InboxCache::$lastOutcome === 'miss', 'InboxCache global invalidation works under rt-glpi ACL');
check(Toolbox::$logs === [], 'zero Valkey ACL errors across all InboxCache operations');

// 4. RequestState::reset() resets InboxCache::$lastOutcome to bypass.
RequestState::reset();
check(InboxCache::$lastOutcome === 'bypass', 'RequestState::reset resets InboxCache::$lastOutcome');

exit($GLOBALS['failures'] === 0 ? 0 : 1);
