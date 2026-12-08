<?php

/**
 * What the plugin does when something it relies on fails or is missing: GLPI throwing
 * (session facts, avatar, configuration), a session token gone from Valkey, Valkey
 * protected by an ACL user (right and wrong password).
 * php -d extension=igbinary -d extension=redis plugin/tests/failopen_test.php <valkey-port>
 */

declare(strict_types=1);

require __DIR__ . '/bootstrap.php';

use GlpiPlugin\Realtime\Grants;
use GlpiPlugin\Realtime\RequestState;
use GlpiPlugin\Realtime\SessionToken;
use GlpiPlugin\Realtime\Settings;
use GlpiPlugin\Realtime\Valkey;

/** GLPI's key: secured configs are stored as "enc:<clear>" here; anything else fails. */
final class GLPIKey
{
    public function decrypt(string $value): string
    {
        if (!str_starts_with($value, 'enc:')) {
            throw new RuntimeException('cannot decrypt (GLPI key changed?)');
        }
        return substr($value, 4);
    }
}

// APCu loaded but off for the CLI (apc.enable_cli=0, its default; the CI's PHP): every
// apcu_* call fails. Without APCu here, the same is emulated.
if (!extension_loaded('apcu')) {
    function apcu_enabled(): bool { return false; }
    function apcu_add(string $key, mixed $value, int $ttl = 0): bool { return false; }
    function apcu_delete(string $key): bool { return false; }
}

$r = test_valkey((string) ($argv[1] ?? '6379'));
$r->flushDB();
session_start();
SessionToken::$cookieSink = static function (): void {};
User::$db = [7 => ['name' => 'alice', 'picture' => null]];
Session::$uid = 7;

// --- No grant without a live session token -----------------------------------------------
// The token was revoked (logout elsewhere, rights watch, expiry) but this PHP session still
// remembers its hash: a grant written now would outlive the session it belongs to.
SessionToken::ensure(7);
$hash = SessionToken::currentHash();
$t = new Ticket(['id' => 5]);
$r->del(SessionToken::sessionKey($hash));
check(!Grants::write($t), 'no grant once the session token is gone from Valkey');
check($r->exists(Valkey::key('g:' . $hash . ':Ticket:5')) === 0 && $r->sCard(Valkey::key('gi:Ticket:5')) === 0, 'nothing written for it');
check(Grants::revokeSession($r, $hash) === [], 'a session without grants: nothing to revoke');
SessionToken::ensure(7);
check(SessionToken::currentHash() !== $hash && Grants::write($t), 'the next request issues a new token, and grants again');

// --- GLPI failing never stops the token ---------------------------------------------------
SessionToken::revoke();
User::$fail = true;
Entity::$fail = true;
check(SessionToken::avatar(7) === [], 'avatar: GLPI throws, no avatar');
check(SessionToken::anonymous(7) === null, 'anonymized identity: GLPI throws, none');
Session::$interface = 'helpdesk';
check(SessionToken::anonView() === false, 'anonymized view: GLPI throws, names shown as GLPI would without the setting');
SessionToken::ensure(7);
$h = SessionToken::currentHash();
$s = $h === null ? [] : $r->hGetAll(SessionToken::sessionKey($h));
check(($s['uid'] ?? null) === '7' && $s['avatar'] === '[]' && $s['anon'] === '' && $s['anon_view'] === '0', 'token issued anyway, without the facts GLPI could not give');
User::$fail = false;
Entity::$fail = false;
Session::$interface = 'central';

// --- Settings ----------------------------------------------------------------------------
Config::$fail = true;
Settings::reset();
check(Settings::get('key_prefix') === 'rt:' && Settings::get('ws_path') === '/ws', 'configuration unreadable (not installed yet): defaults');
Config::$fail = false;
Config::$values = ['enabled_itemtypes' => 'not json'];
Settings::reset();
check(Settings::enabledItemtypes() === ['Ticket', 'Change', 'Problem'], 'unreadable item type list: tickets, changes and problems');
Config::$values = ['enabled_itemtypes' => '["Ticket","NoSuchClass","Computer",42,"stdClass"]'];
Settings::reset();
check(Settings::enabledItemtypes() === ['Ticket', 'Computer'], 'only existing GLPI item classes are kept');
Config::$values = ['valkey_password' => 'enc:s3cret'];
Settings::reset();
check(Settings::valkeyPassword() === 's3cret', 'password decrypted with GLPI\'s key');
Config::$values = ['valkey_password' => 'garbage'];
Settings::reset();
check(Settings::valkeyPassword() === '', 'password that cannot be decrypted: none (Valkey refuses, the plugin fails open)');

// --- Valkey with an ACL user ---------------------------------------------------------------
$tmp = strlen(sys_get_temp_dir()) < 60 ? sys_get_temp_dir() : '/tmp';
$dir = $tmp . '/rt-php-' . getmypid();
@mkdir($dir);
$sock = $dir . '/v.sock';
$proc = proc_open(
    ['valkey-server', '--port', '0', '--unixsocket', $sock, '--save', '', '--appendonly', 'no',
     '--user', 'default', 'off', '--user', 'glpi-rt', 'on', '>s3cret', '~rt:*', '&rt:*', '+@all'],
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

$settings = ['valkey_socket' => $sock, 'valkey_db' => '3', 'valkey_username' => 'glpi-rt', 'valkey_timeout' => '0.5'];
$use = static function (array $values): void {
    Config::$values = $values;
    RequestState::reset();
    Valkey::$override = null;
    $_SESSION = [];
    Toolbox::$logs = [];
    if (function_exists('apcu_delete')) {
        apcu_delete('plugin_realtime_valkey_error'); // the once-a-minute log throttle
    }
};

$use($settings + ['valkey_password' => 'garbage']);
SessionToken::ensure(7);
check(SessionToken::currentHash() === null, 'password GLPI cannot decrypt: no token, GLPI goes on');
$use($settings + ['valkey_password' => 'enc:wrong']);
$start = microtime(true);
SessionToken::ensure(7);
check(SessionToken::currentHash() === null, 'wrong password: no token');
check(Valkey::run(static fn() => 'reached', 'skipped') === 'skipped', 'Valkey skipped for the rest of the request');
check(microtime(true) - $start < 0.5, 'without retrying');
check(count(Toolbox::$logs) === 1 && str_contains(Toolbox::$logs[0][1], 'Valkey unavailable'), 'failure logged once');
if (apcu_enabled()) {
    Valkey::reset(); // the next request, within the minute
    SessionToken::ensure(7);
    check(count(Toolbox::$logs) === 1, 'and not again by the next requests of the minute (APCu)');
}

$use($settings + ['valkey_password' => 'enc:s3cret']);
SessionToken::ensure(7);
$h = SessionToken::currentHash();
check($h !== null && Toolbox::$logs === [], 'right password: token issued');
check(Valkey::client() === Valkey::client(), 'one connection for the whole request');
$acl = new Redis();
$acl->connect($sock);
$acl->auth(['glpi-rt', 's3cret']);
$acl->select(3);
check($acl->hGet('rt:s:' . $h, 'uid') === '7', 'session written as the ACL user, in the configured database');

// --- Uncaught Throwables in Grants::onPostItemForm & SessionToken::onPostInit fail open ---
final class ThrowingAsset extends CommonDBTM
{
    public function can($id, $right): bool
    {
        throw new RuntimeException('broken custom asset can()');
    }
}
$use($settings + ['valkey_password' => 'enc:s3cret', 'enabled_itemtypes' => json_encode(['Ticket', ThrowingAsset::class])]);
SessionToken::ensure(7);
$throwing = new ThrowingAsset(['id' => 99]);
$caughtUnexpected = false;
Toolbox::$logs = [];
ob_start();
try {
    Grants::onPostItemForm(['item' => $throwing, 'options' => []]);
} catch (Throwable) {
    $caughtUnexpected = true;
}
$out = ob_get_clean();
check(!$caughtUnexpected && $out === '', 'Grants::onPostItemForm catches Throwable from Grants::write($item)');
check(
    array_filter(Toolbox::$logs, static fn(array $l) => $l[0] === 'realtime' && str_contains($l[1], 'room grant skipped')) !== [],
    'Grants::onPostItemForm logs room grant failure'
);

$savedLookup = GlpiPlugin\Realtime\Access::$lookup;
GlpiPlugin\Realtime\Access::$lookup = static function (): int {
    throw new RuntimeException('db crashed in onPostInit');
};
GlpiPlugin\Realtime\Access::reset();
SessionToken::$allowCli = true;
Toolbox::$logs = [];
$initThrew = false;
try {
    SessionToken::onPostInit();
} catch (Throwable) {
    $initThrew = true;
}
SessionToken::$allowCli = false;
GlpiPlugin\Realtime\Access::$lookup = $savedLookup;
GlpiPlugin\Realtime\Access::reset();
check(!$initThrew, 'SessionToken::onPostInit catches Throwable and fails open');
check(
    array_filter(Toolbox::$logs, static fn(array $l) => $l[0] === 'realtime' && str_contains($l[1], 'session token skipped')) !== [],
    'SessionToken::onPostInit logs session token failure'
);

// --- Events::flush() clears RightsWatch queues even when Valkey is down ------------------
$use($settings + ['valkey_password' => 'enc:wrong']);
GlpiPlugin\Realtime\Events::$autoFlush = false;
GlpiPlugin\Realtime\RightsWatch::reset();
GlpiPlugin\Realtime\RightsWatch::record(new Group_User(['users_id' => 7, 'groups_id' => 1]), 'add');
GlpiPlugin\Realtime\RightsWatch::record(new User(['id' => 9, 'is_active' => 0], ['is_active']), 'update');
check(
    GlpiPlugin\Realtime\RightsWatch::pending() === ['regrant' => [7], 'revoke' => [9]],
    'RightsWatch recorded pending regrant and revoke before flush'
);
GlpiPlugin\Realtime\Events::flush();
check(
    GlpiPlugin\Realtime\RightsWatch::pending() === ['regrant' => [], 'revoke' => []],
    'Events::flush() drains RightsWatch queues even when Valkey fails open'
);

exit($GLOBALS['failures'] === 0 ? 0 : 1);
