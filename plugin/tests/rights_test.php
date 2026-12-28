<?php

/**
 * Rights changed during a session: grants deleted, sessions revoked.
 * php -d extension=igbinary -d extension=redis plugin/tests/rights_test.php <valkey-port>
 */

declare(strict_types=1);

require __DIR__ . '/bootstrap.php';

use GlpiPlugin\Realtime\Events;
use GlpiPlugin\Realtime\Grants;
use GlpiPlugin\Realtime\Inbox;
use GlpiPlugin\Realtime\InboxBuffer;
use GlpiPlugin\Realtime\RightsWatch;
use GlpiPlugin\Realtime\SessionToken;
use GlpiPlugin\Realtime\Valkey;

$r = test_valkey((string) ($argv[1] ?? '6379'));
$r->flushDB();
session_start();
Events::$autoFlush = false;
Inbox::$directory = new FakeDirectory();
InboxBuffer::$writer = static function (): void {};
SessionToken::$cookieSink = static function (): void {};
User::$db = [7 => ['name' => 'alice', 'picture' => null]];
Session::$uid = 7;

SessionToken::ensure(7);
$h = SessionToken::currentHash();
check($r->sIsMember(Valkey::key('us:7'), $h) === true && $r->ttl(Valkey::key('us:7')) > 0, 'sessions indexed per user');
Grants::write(new Ticket(['id' => 5]));
Grants::write(new Ticket(['id' => 6]));
$rooms = $r->sMembers(Valkey::key('gs:' . $h));
sort($rooms);
check($rooms === ['Ticket:5', 'Ticket:6'], 'grants indexed per session');

// A profile given to the user: their grants go.
Events::onAdd(new Profile_User(['id' => 1, 'users_id' => 7, 'profiles_id' => 4]));
Events::flush();
check($r->exists(Valkey::key('g:' . $h . ':Ticket:5'), Valkey::key('g:' . $h . ':Ticket:6'), Valkey::key('gs:' . $h)) === 0, 'profile change: every grant of the user\'s sessions deleted');
check($r->sIsMember(Valkey::key('gi:Ticket:5'), $h) === false, 'and unindexed from the items');
check($r->exists(SessionToken::sessionKey($h)) === 1, 'the session itself stays');

// A profile's rights change: its users.
Grants::write(new Ticket(['id' => 5]));
RightsWatch::$usersOfProfile = static fn(int $p) => $p === 4 ? [7] : [];
Events::onUpdate(new ProfileRight(['id' => 9, 'profiles_id' => 4, 'name' => 'ticket'], ['rights']));
Events::flush();
check($r->exists(Valkey::key('g:' . $h . ':Ticket:5')) === 0, 'profile rights changed: grants of its users deleted');

// Deactivated: sessions revoked (the server closes the connections) AND room grants cleaned up.
Grants::write(new Ticket(['id' => 5]));
Events::onUpdate(new User(['id' => 7, 'is_active' => 0], ['is_active']));
Events::flush();
check(
    $r->exists(SessionToken::sessionKey($h)) === 0
        && $r->exists(Valkey::key('us:7')) === 0
        && $r->exists(Valkey::key('g:' . $h . ':Ticket:5')) === 0
        && $r->sIsMember(Valkey::key('gi:Ticket:5'), $h) === false,
    'user deactivated: sessions and room grants revoked'
);

// Regrant prunes dead/expired hashes AND revokes live legacy 64-hex SHA-256 hashes from rt:us:{uid}
// without poisoning the regrant session list with invalid 64-hex entries.
SessionToken::ensure(7);
$liveH = (string) SessionToken::currentHash();
Grants::write(new Ticket(['id' => 5]));
$deadH = str_repeat('d', 96);
$legacyLiveH = str_repeat('e', 64);
$r->hMSet(SessionToken::sessionKey($legacyLiveH), ['uid' => '7', 'name' => 'alice']);
$r->expire(SessionToken::sessionKey($legacyLiveH), 300);
$r->hSet(Valkey::key('g:' . $legacyLiveH . ':Ticket:5'), 'read', '1');
$r->sAdd(Valkey::key('gs:' . $legacyLiveH), 'Ticket:5');
$r->sAdd(Valkey::key('us:7'), $deadH, $legacyLiveH);
RightsWatch::record(new Group_User(['id' => 20, 'users_id' => 7, 'groups_id' => 3]), 'add');
$regrantRooms = RightsWatch::flush($r);
check(
    $r->sIsMember(Valkey::key('us:7'), $deadH) === false
        && $r->sIsMember(Valkey::key('us:7'), $legacyLiveH) === false
        && $r->exists(SessionToken::sessionKey($legacyLiveH)) === 0
        && $r->exists(Valkey::key('g:' . $legacyLiveH . ':Ticket:5')) === 0
        && $r->sIsMember(Valkey::key('us:7'), $liveH) === true
        && ($regrantRooms['Ticket:5'] ?? []) === [$liveH],
    'RightsWatch::flush prunes dead and legacy 64-hex hashes while returning only 96-hex SHA-384 sessions for regrant'
);
Events::onUpdate(new User(['id' => 7, 'is_active' => 1, 'realname' => 'x'], ['realname']));
check(RightsWatch::pending()['revoke'] === [], 'other user updates: nothing');

// The profile itself edited or deleted: its users get new grants; a new profile has none.
$regrant = static function (): array {
    $p = RightsWatch::pending()['regrant'];
    Events::flush();
    return $p;
};
Events::onUpdate(new Profile(['id' => 4], ['interface']));
check($regrant() === [7], 'profile edited: its users regranted');
Events::onPurge(new Profile(['id' => 4]));
check($regrant() === [7], 'profile deleted: its users regranted');
Events::onAdd(new Profile(['id' => 4]));
check($regrant() === [], 'new profile: nobody has it yet');
Events::onUpdate(new ProfileRight(['id' => 9, 'profiles_id' => 0], ['rights']));
check($regrant() === [], 'right without a profile: nobody');
Events::onAdd(new Group_User(['id' => 2, 'users_id' => 7, 'groups_id' => 3]));
check($regrant() === [7], 'group membership changed: the user regranted (group rights, group tickets)');
Events::onPurge(new User(['id' => 7]));
check(RightsWatch::pending()['revoke'] === [7], 'user deleted: sessions revoked');
Events::flush();

// User trashed via item_update(is_deleted=1): sessions revoked.
Events::onUpdate(new User(['id' => 7, 'is_deleted' => 1], ['is_deleted']));
check(RightsWatch::pending()['revoke'] === [7], 'user trashed via is_deleted update: sessions revoked');
Events::flush();

// ProfileRight removing plugin_realtime right revokes sessions immediately (not just regrant).
RightsWatch::$usersOfProfile = static fn(int $p) => $p === 4 ? [7] : [];
Events::onUpdate(new ProfileRight(['id' => 10, 'profiles_id' => 4, 'name' => GlpiPlugin\Realtime\Access::RIGHT, 'rights' => 0], ['rights']));
check(RightsWatch::pending()['revoke'] === [7], 'ProfileRight removing plugin_realtime USE revokes user sessions');
Events::flush();
Events::onPurge(new ProfileRight(['id' => 10, 'profiles_id' => 4, 'name' => GlpiPlugin\Realtime\Access::RIGHT, 'rights' => 1]));
check(RightsWatch::pending()['revoke'] === [7], 'ProfileRight purge of plugin_realtime revokes user sessions');
Events::flush();

// Profile_User / Group_User update changing users_id affects oldvalues['users_id'] too.
$dir = new FakeDirectory();
$dir->access = [8, 9];
GlpiPlugin\Realtime\Inbox::$directory = $dir;
$pu = new Profile_User(['id' => 5, 'users_id' => 9, 'profiles_id' => 4], ['users_id']);
$pu->oldvalues = ['users_id' => 8];
Events::onUpdate($pu);
$pendingRegrant = RightsWatch::pending()['regrant'];
sort($pendingRegrant);
check($pendingRegrant === [8, 9], 'Profile_User users_id update regrants both old and new user');
Events::flush();

// Profile_User purge revokes sessions when user no longer holds any profile with plugin_realtime.
$dir->access = [8]; // user 9 lost their last profile with plugin_realtime
Events::onPurge(new Profile_User(['id' => 6, 'users_id' => 9, 'profiles_id' => 4]));
check(RightsWatch::pending()['revoke'] === [9], 'Profile_User purge revokes sessions when user lost all plugin_realtime profiles');
Events::flush();
$dir->access = [8, 9];
Events::onPurge(new Profile_User(['id' => 7, 'users_id' => 8, 'profiles_id' => 4]));
check(RightsWatch::pending()['revoke'] === [] && RightsWatch::pending()['regrant'] === [8], 'Profile_User purge regrants (does not revoke) when user still holds another allowed profile');
Events::flush();
GlpiPlugin\Realtime\Inbox::$directory = null;

// Group_User purge dropping user outside allowed_groups revokes their session.
Config::$values = ['allowed_groups' => '[10]'];
GlpiPlugin\Realtime\Settings::reset();
GlpiPlugin\Realtime\Access::$userGroupsLookup = static fn(int $u): array => $u === 7 ? [99] : [10];
Events::onPurge(new Group_User(['id' => 3, 'users_id' => 7, 'groups_id' => 10]));
check(RightsWatch::pending()['revoke'] === [7], 'Group_User purge dropping user outside allowed_groups revokes session');
Events::flush();

// Config tightening allowed_groups revokes active sessions of excluded users while keeping members.
Config::$values = ['allowed_groups' => '[]'];
GlpiPlugin\Realtime\Settings::reset();
GlpiPlugin\Realtime\Access::$lookup = static fn(): int => GlpiPlugin\Realtime\Access::USE;
GlpiPlugin\Realtime\Access::reset();
Session::$uid = 7;
SessionToken::ensure(7);
$h7 = SessionToken::currentHash();
unset($_SESSION['plugin_realtime']);
Session::$uid = 8;
SessionToken::ensure(8);
$h8 = SessionToken::currentHash();
Config::$values = ['allowed_groups' => '[10]'];
GlpiPlugin\Realtime\Settings::reset();
GlpiPlugin\Realtime\Access::reset();
RightsWatch::revokeExcludedByGroups([10]);
check(
    $r->exists(SessionToken::sessionKey((string) $h7)) === 0
        && $r->exists(SessionToken::sessionKey((string) $h8)) === 1,
    'revokeExcludedByGroups revokes sessions of excluded users and keeps allowed-group members'
);
Config::$values = [];
GlpiPlugin\Realtime\Settings::reset();
GlpiPlugin\Realtime\Access::$userGroupsLookup = null;
GlpiPlugin\Realtime\Access::reset();

exit($GLOBALS['failures'] === 0 ? 0 : 1);
