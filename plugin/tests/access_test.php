<?php

/**
 * The profile right to use the plugin (Access): without it, GLPI as without the plugin.
 * php -d extension=igbinary -d extension=redis plugin/tests/access_test.php <valkey-port>
 */

declare(strict_types=1);

require __DIR__ . '/bootstrap.php';

use GlpiPlugin\Realtime\Access;
use GlpiPlugin\Realtime\Events;
use GlpiPlugin\Realtime\Grants;
use GlpiPlugin\Realtime\Inbox;
use GlpiPlugin\Realtime\InboxBuffer;
use GlpiPlugin\Realtime\SessionToken;
use GlpiPlugin\Realtime\Settings;
use GlpiPlugin\Realtime\SolutionGuard;
use GlpiPlugin\Realtime\Valkey;

$r = test_valkey((string) ($argv[1] ?? '6379'));
$r->flushDB();
session_start();
Events::$autoFlush = false;
SessionToken::$cookieSink = static function (): void {};
User::$db = [7 => ['name' => 'alice', 'picture' => null]];

// --- Who has the right: the active profile's, read once per request -------------------
$rights = [4 => Access::USE, 5 => 0, 6 => null]; // 6: no row (plugin not upgraded yet)
$lookups = [];
Access::$lookup = static function (int $p) use (&$rights, &$lookups): ?int {
    $lookups[] = $p;
    return $rights[$p] ?? null;
};
/** Sets the active profile's right, as an administrator would, then a new request. */
$setRight = static function (?int $bits) use (&$rights): void {
    $rights[4] = $bits;
    Access::reset();
};
Session::$uid = false;
$_SESSION['glpiactiveprofile'] = ['id' => 4];
check(Access::allowed() === false, 'nobody logged in: no plugin');
Session::$uid = 7;
check(Access::allowed() === true, 'profile with the right: allowed');
check(Access::allowed() === true && $lookups === [4], 'one lookup per request');
$_SESSION['glpiactiveprofile'] = ['id' => 5, Access::RIGHT => Access::USE];
check(Access::allowed() === false, 'profile without it: not allowed (whatever the session says)');
$_SESSION['glpiactiveprofile'] = ['id' => 6];
check(Access::allowed() === true, 'right not created for that profile (plugin not upgraded): as before');
$_SESSION['glpiactiveprofile'] = ['id' => 4];

$denied = false;
$setRight(0);
try {
    Access::check();
} catch (\Glpi\Exception\Http\AccessDeniedHttpException) {
    $denied = true;
}
check($denied, 'AJAX endpoints and pages: 403 without the right');

// --- No token, and the one they had is revoked -------------------------------------
$setRight(Access::USE);
SessionToken::ensure(7);
$h = SessionToken::currentHash();
check($h !== null && $r->exists(SessionToken::sessionKey($h)) === 1, 'with the right: token issued');
$setRight(0); // right removed from the profile; the user's next request
SessionToken::ensure(7);
check(SessionToken::currentHash() === null && $r->exists(SessionToken::sessionKey((string) $h)) === 0, 'right removed: token revoked (the server closes the connections)');
SessionToken::ensure(7);
check(SessionToken::currentHash() === null, 'and no new one');

// --- Item forms: nothing printed, nothing granted ------------------------------------
$t = new Ticket(['id' => 42, 'date_mod' => '2026-01-01 10:00:00']);
ob_start();
Grants::onPostItemForm(['item' => $t, 'options' => []]);
check(ob_get_clean() === '', 'form: no room, no unread markers, no concurrency field');

// --- One solution at a time: not for them -------------------------------------------
$calls = 0;
SolutionGuard::$counter = static function () use (&$calls): int {
    $calls++;
    return 1;
};
SolutionGuard::$mutex = static fn(): bool => true;
$s = new ITILSolution();
$s->input = ['itemtype' => 'Ticket', 'items_id' => 42];
SolutionGuard::onPreAdd($s);
check(is_array($s->input) && $calls === 0, 'solution guard: not applied to a user without the right');
$setRight(Access::USE);
SolutionGuard::onPreAdd($s);
check($s->input === false, 'applied with it');
$setRight(0);
Session::$uid = false;
$s->input = ['itemtype' => 'Ticket', 'items_id' => 42];
SolutionGuard::onPreAdd($s);
check($s->input === false, 'and to GLPI\'s own tasks (no user)');
SolutionGuard::releaseAll();
Session::$uid = 7;

// --- Notifications: only to users who have the plugin -------------------------------
$dir = new FakeDirectory();
$dir->access = [11, 31];
Inbox::$directory = $dir;
$written = [];
InboxBuffer::$writer = static function (array $rows) use (&$written): void {
    $written = $rows;
};
InboxBuffer::add(11, 'Ticket', 5, Inbox::COMMENTED, 'direct', [], []);
InboxBuffer::add(12, 'Ticket', 5, Inbox::COMMENTED, 'direct', [], []);
InboxBuffer::broadcast('Ticket', 5, Inbox::CREATED, [31, 32], []);
InboxBuffer::broadcast('Ticket', 6, Inbox::CREATED, [33], []);
$pushes = InboxBuffer::flush();
check(array_column($written, 'users_id') === [11], 'rows written only for users with the right');
check($pushes === [['Ticket:5', Inbox::COMMENTED, [11], false], ['Ticket:5', Inbox::CREATED, [31], false]], 'live pushes too (an item nobody may hear of: none)');

// --- Optional allowed_groups filter: further restricts activation by user group --------
$setRight(Access::USE);
$userGroups = [7 => [10, 20]];
Access::$userGroupsLookup = static function (int $u) use (&$userGroups): array {
    return $userGroups[$u] ?? [];
};

Config::$values = ['allowed_groups' => '[10,30]'];
Settings::reset();
Access::reset();
check(Access::allowed() === true, 'allowed_groups: user in an allowed group is allowed');
SessionToken::ensure(7);
$gh = SessionToken::currentHash();
check($gh !== null && $r->exists(SessionToken::sessionKey($gh)) === 1, 'allowed_groups: token issued for member');

// User removed from allowed group -> denied on next request and WS token revoked.
$userGroups[7] = [99];
Access::reset();
check(Access::allowed() === false, 'allowed_groups: user outside allowed groups is denied');
$groupDenied = false;
try {
    Access::check();
} catch (\Glpi\Exception\Http\AccessDeniedHttpException) {
    $groupDenied = true;
}
check($groupDenied, 'allowed_groups: Access::check throws 403 outside allowed groups');
SessionToken::ensure(7);
check(SessionToken::currentHash() === null && $r->exists(SessionToken::sessionKey((string) $gh)) === 0, 'allowed_groups: token revoked when user leaves allowed group');

// Empty allowed_groups restores profile-only behavior.
Config::$values = ['allowed_groups' => '[]'];
Settings::reset();
Access::reset();
check(Access::allowed() === true, 'allowed_groups empty: falls back to profile right alone');
Access::$userGroupsLookup = null;

// --- Fail closed when active profile ID is missing (<= 0) or DB throws -----------------
Access::$lookup = null;
Access::reset();
Session::$uid = 7;
$_SESSION['glpiactiveprofile'] = ['id' => 0];
check(Access::allowed() === false, 'missing/zero active profile id fails closed');
$_SESSION['glpiactiveprofile'] = ['id' => 4];
$GLOBALS['DB'] = new class {
    public function request(array $criteria): never
    {
        throw new RuntimeException('db unavailable');
    }
};
Access::reset();
check(Access::allowed() === false, 'database error in profileRights fails closed');

// Missing profile row fails closed once plugin_realtime is installed globally, and fails open only before install.
$GLOBALS['DB'] = new class {
    public int $globalRows = 1;

    public function request(array $criteria): object
    {
        $row = null;
        if (isset($criteria['COUNT'])) {
            $row = ['cpt' => $this->globalRows];
        }
        return new class ($row) {
            public function __construct(private ?array $row)
            {
            }

            public function current(): ?array
            {
                return $this->row;
            }
        };
    }
};
$_SESSION['glpiactiveprofile'] = ['id' => 9];
Access::reset();
check(Access::allowed() === false, 'missing profilerights row fails closed when plugin_realtime exists globally');
$GLOBALS['DB']->globalRows = 0;
Access::reset();
check(Access::allowed() === true, 'missing profilerights row fails open only when plugin_realtime has zero global rows (pre-upgrade)');
unset($GLOBALS['DB']);

exit($GLOBALS['failures'] === 0 ? 0 : 1);
