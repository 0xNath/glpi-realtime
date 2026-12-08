<?php

/**
 * Valkey inbox cache: scoping, TTL, per-user & global invalidation, RightsWatch &
 * InboxBuffer integration, and fail-open when Valkey is down.
 * php -d extension=igbinary -d extension=redis plugin/tests/inbox_cache_test.php <valkey-port>
 */

declare(strict_types=1);

require __DIR__ . '/bootstrap.php';

use GlpiPlugin\Realtime\Events;
use GlpiPlugin\Realtime\Inbox;
use GlpiPlugin\Realtime\InboxBuffer;
use GlpiPlugin\Realtime\InboxCache;
use GlpiPlugin\Realtime\RightsWatch;
use GlpiPlugin\Realtime\Settings;
use GlpiPlugin\Realtime\Valkey;

$r = test_valkey((string) ($argv[1] ?? '6379'));
$r->flushDB();
Events::$autoFlush = false;
Inbox::$directory = new FakeDirectory();
InboxBuffer::$writer = static function (): array {
    return [];
};

// 1. Context hash changes whenever session scope or query flags change.
Session::$interface = 'central';
Session::$rights = ['ticket' => Ticket::STEAL];
$_SESSION['glpiactiveprofile'] = ['id' => 4];
$_SESSION['glpiactiveentities'] = [0, 2];
$_SESSION['glpigroups'] = [10, 20];
$_SESSION['glpilanguage'] = 'fr_FR';

$ctxBase = InboxCache::contextHash(false, false);
$ctxWithRead = InboxCache::contextHash(true, false);
$ctxFull = InboxCache::contextHash(false, true);
check($ctxBase !== $ctxWithRead && $ctxBase !== $ctxFull, 'query flags produce distinct cache contexts');

// Entity/group order is normalized.
$_SESSION['glpiactiveentities'] = [2, 0];
$_SESSION['glpigroups'] = [20, 10];
check(InboxCache::contextHash(false, false) === $ctxBase, 'entity/group order is normalized');

$_SESSION['glpiactiveentities'] = [0];
check(InboxCache::contextHash(false, false) !== $ctxBase, 'active entity switch changes context');
$_SESSION['glpiactiveentities'] = [0, 2];

$_SESSION['glpilanguage'] = 'en_GB';
check(InboxCache::contextHash(false, false) !== $ctxBase, 'language switch changes context');
$_SESSION['glpilanguage'] = 'fr_FR';

Session::$interface = 'helpdesk';
check(InboxCache::contextHash(false, false) !== $ctxBase, 'interface switch changes context');
Session::$interface = 'central';

// 2. Cache miss -> set -> hit with TTL, isolated per user and context.
$payload = ['items' => [['id' => 1, 'key' => 'Ticket:5']], 'objects' => [], 'users' => [], 'counts' => ['all' => 1], 'preferences' => [], 'can_see_others' => true];
check(InboxCache::get(7, $ctxBase) === null, 'initial cache miss');
InboxCache::set(7, $ctxBase, $payload);
InboxCache::set(8, $ctxBase, $payload);
check(InboxCache::get(7, $ctxBase) === $payload, 'cache hit returns stored payload');
check(InboxCache::get(7, $ctxFull) === null, 'different context is a miss');
$ttl = $r->ttl(Valkey::key('ic:7'));
check($ttl > 0 && $ttl <= InboxCache::TTL, 'cached hash has bounded TTL');

// 3. Per-user invalidation clears only that user.
InboxCache::invalidateUsers([7]);
check(InboxCache::get(7, $ctxBase) === null, 'invalidated user misses');
check(InboxCache::get(8, $ctxBase) === $payload, 'other user remains cached');

// 4. Global invalidation (O(1) generation bump) invalidates everyone.
InboxCache::set(7, $ctxBase, $payload);
InboxCache::invalidateAll();
check(InboxCache::get(7, $ctxBase) === null && InboxCache::get(8, $ctxBase) === null, 'global invalidation clears all users');

// 4b. Writing another context after invalidateAll() must NEVER resurrect a pre-invalidation context.
InboxCache::set(7, $ctxBase, $payload);
InboxCache::invalidateAll();
$freshFull = ['items' => [], 'objects' => [], 'users' => [], 'counts' => ['all' => 0], 'preferences' => [], 'can_see_others' => true];
InboxCache::set(7, $ctxFull, $freshFull);
check(InboxCache::get(7, $ctxFull) === $freshFull, 'newly written ctxFull hits');
check(InboxCache::get(7, $ctxBase) === null, 'pre-invalidation ctxBase is NOT resurrected when ctxFull is written');

// 4c. Concurrent invalidateAll() between get() and set($expectedGen) never caches stale DB output.
check(InboxCache::get(7, $ctxBase) === null, 'miss observes pre-query generation');
$genBeforeDb = InboxCache::$lastGen;
InboxCache::invalidateAll();
InboxCache::set(7, $ctxBase, $payload, $genBeforeDb);
check(InboxCache::get(7, $ctxBase) === null, 'stale DB result stamped with pre-invalidation gen is ignored');

// 4c2. Concurrent per-user invalidateUsers([7]) between get() and set($expectedGen) never caches stale DB output.
check(InboxCache::get(7, $ctxBase) === null, 'miss observes pre-query per-user generation');
$userGenBeforeDb = InboxCache::$lastGen;
InboxCache::invalidateUsers([7]);
InboxCache::set(7, $ctxBase, $payload, $userGenBeforeDb);
check(InboxCache::get(7, $ctxBase) === null, 'stale DB result stamped with pre-invalidateUsers gen is ignored');
// Fresh query after invalidateUsers([7]) populates and hits cleanly.
check(InboxCache::get(7, $ctxBase) === null, 'fresh miss observes bumped per-user generation');
InboxCache::set(7, $ctxBase, $payload, InboxCache::$lastGen);
check(InboxCache::get(7, $ctxBase) === $payload, 'fresh DB result after invalidateUsers hits cleanly');

// 4d. Entity transfer invalidates all cached inboxes on flush (old-entity technicians lose cached titles).
InboxCache::set(7, $ctxBase, $payload);
InboxCache::set(8, $ctxBase, $payload);
Events::onUpdate(new Ticket(['id' => 5, 'entities_id' => 2], ['entities_id']));
InboxBuffer::flush();
check(InboxCache::get(7, $ctxBase) === null && InboxCache::get(8, $ctxBase) === null, 'entity transfer invalidates all user inbox caches');

// 4e. Assigning a ticket via standard GLPI form/API (Ticket_User ASSIGN) invalidates cached "New" queues
//     even when the acting technician assigns to themselves (skipped by InboxBuffer::add).
InboxCache::set(7, $ctxBase, $payload);
InboxCache::set(8, $ctxBase, $payload);
Session::$uid = 7;
Events::onAdd(new Ticket_User(['tickets_id' => 5, 'users_id' => 7, 'type' => CommonITILActor::ASSIGN]));
InboxBuffer::flush();
check(InboxCache::get(7, $ctxBase) === null && InboxCache::get(8, $ctxBase) === null, 'form/API ticket assignment invalidates all cached inboxes');

// 5. RightsWatch::flush invalidates regranted and revoked users.
InboxCache::set(7, $ctxBase, $payload);
InboxCache::set(8, $ctxBase, $payload);
Events::onAdd(new Group_User(['id' => 1, 'users_id' => 7, 'groups_id' => 3]));
RightsWatch::flush($r);
check(InboxCache::get(7, $ctxBase) === null, 'RightsWatch regrant invalidates user inbox cache');
check(InboxCache::get(8, $ctxBase) === $payload, 'unrelated user stays cached after RightsWatch');

// 6. InboxBuffer::flush invalidates synced / notified users and handles global cleanup.
InboxCache::set(7, $ctxBase, $payload);
InboxCache::set(8, $ctxBase, $payload);
InboxBuffer::sync(7);
InboxBuffer::flush();
check(InboxCache::get(7, $ctxBase) === null, 'InboxBuffer sync invalidates user cache');
check(InboxCache::get(8, $ctxBase) === $payload, 'other user unaffected by single sync');

InboxCache::set(7, $ctxBase, $payload);
InboxBuffer::cleanup('Ticket:5', null);
InboxBuffer::flush();
check(InboxCache::get(7, $ctxBase) === null && InboxCache::get(8, $ctxBase) === null, 'global cleanup invalidates all user caches');

// 6b. Author skipped by InboxBuffer::add() / broadcast() still gets their own InboxCache invalidated on flush.
Session::$uid = 7;
InboxCache::set(7, $ctxBase, $payload);
InboxCache::set(8, $ctxBase, $payload);
InboxBuffer::add(7, 'Ticket', 5, 'status_changed', 'direct', ['status' => 5], []);
InboxBuffer::flush();
check(InboxCache::get(7, $ctxBase) === null, 'author skipped by InboxBuffer::add still has InboxCache invalidated on flush');
check(InboxCache::get(8, $ctxBase) === $payload, 'unrelated user stays cached when only author acted');

InboxCache::set(7, $ctxBase, $payload);
InboxCache::set(8, $ctxBase, $payload);
InboxBuffer::broadcast('Ticket', 6, 'created', [7], []);
InboxBuffer::flush();
check(InboxCache::get(7, $ctxBase) === null, 'author skipped by InboxBuffer::broadcast still has InboxCache invalidated on flush');
check(InboxCache::get(8, $ctxBase) === $payload, 'unrelated user stays cached after solo broadcast');

// 7. Fail-open when Valkey is down.
$saved = Valkey::$override;
Valkey::$override = null;
Valkey::reset();
Config::$values['plugin:realtime']['valkey_socket'] = '127.0.0.1:1';
Settings::reset();
check(InboxCache::get(7, $ctxBase) === null, 'fail-open get returns null when Valkey is unreachable');
InboxCache::set(7, $ctxBase, $payload);
InboxCache::invalidateUsers([7]);
InboxCache::invalidateAll();
Valkey::$override = $saved;

exit($GLOBALS['failures'] === 0 ? 0 : 1);
