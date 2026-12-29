<?php

/**
 * Plugin behaviour against a real Valkey.
 * php -d extension=igbinary -d extension=redis plugin/tests/plugin_test.php <valkey-port>
 */

declare(strict_types=1);

require __DIR__ . '/bootstrap.php';

use GlpiPlugin\Realtime\Grants;
use GlpiPlugin\Realtime\SessionToken;
use GlpiPlugin\Realtime\Settings;
use GlpiPlugin\Realtime\Valkey;

$r = test_valkey((string) ($argv[1] ?? '6379'));
$r->flushDB();
session_start();
$ttl = Settings::sessionTtl();

User::$db = [
    7 => ['name' => 'alice', 'picture' => null],
    9 => ['name' => 'bob', 'picture' => 'ab/bob.png'],
];

// --- Token issuance --------------------------------------------------------------
$cookies = [];
SessionToken::$cookieSink = function (string $name, string $value, array $options) use (&$cookies) {
    $cookies[] = [$name, $value, $options];
};
Session::$uid = 7;
$_SESSION['glpifriendlyname'] = 'Alice Martin';
SessionToken::ensure(7);
$h1 = SessionToken::currentHash();
[$cname, $cvalue, $copts] = $cookies[0] ?? ['', '', []];
check($cname === 'glpi_rt' && preg_match('/^[0-9a-f]{64}$/', $cvalue) === 1, 'cookie carries a 64-hex token');
check(hash('sha384', $cvalue) === $h1, 'only the sha384 of the token is kept server-side');
check(
    $copts['httponly'] === true && $copts['secure'] === true && $copts['samesite'] === 'Strict'
        && $copts['path'] === '/ws' && $copts['expires'] === 0,
    'cookie is HttpOnly, Secure, SameSite=Strict, limited to /ws, session-only'
);
check($r->keys('*' . $cvalue . '*') === [], 'clear token never written to Valkey');
check(is_string($h1) && strlen($h1) === 96, 'token hash stored in the PHP session');
$k1 = SessionToken::sessionKey($h1);
$stored = $r->hGetAll($k1);
check($stored['uid'] === '7' && $stored['name'] === 'Alice Martin', 'session key holds uid and name');
check(
    json_decode($stored['avatar'], true) === ['picture' => '', 'initials' => 'AL', 'color' => '#5a7f9e', 'fg' => '#ffffff'],
    'avatar without picture: GLPI initials and colors'
);
check($r->ttl($k1) > 0 && $r->ttl($k1) <= $ttl, 'session key has the PHP session TTL');

// --- Sliding, no re-issue ---------------------------------------------------------
$r->expire($k1, 10);
SessionToken::ensure(7);
check(SessionToken::currentHash() === $h1, 'same token on following requests');
check(count($cookies) === 1, 'no new cookie while the token is alive');
check($r->ttl($k1) > 10, 'TTL slid by the request');

// --- Key vanished: a new token is issued ------------------------------------------
$r->del($k1);
SessionToken::ensure(7);
$h2 = SessionToken::currentHash();
check($h2 !== null && $h2 !== $h1 && $r->exists(SessionToken::sessionKey($h2)) === 1, 're-issued after the key vanished');

// --- Legacy SHA-256 (64-hex) session upgraded cleanly in place --------------------
$legacyHash = str_repeat('a', 64);
$r->hMSet(SessionToken::sessionKey($legacyHash), ['uid' => '7', 'name' => 'Alice Martin']);
$r->expire(SessionToken::sessionKey($legacyHash), $ttl);
$r->sAdd(Valkey::key('us:7'), $legacyHash);
$r->hSet(Valkey::key('g:' . $legacyHash . ':Ticket:42'), 'read', '1');
$r->sAdd(Valkey::key('gs:' . $legacyHash), 'Ticket:42');
$_SESSION['plugin_realtime'] = ['uid' => 7, 'hash' => $legacyHash, 'facts' => [], 'scope' => 'u7:central:p0:e0'];
$cookiesBeforeLegacy = count($cookies);
SessionToken::syncFacts(7);
check($r->exists(SessionToken::sessionKey($legacyHash)) === 1, 'syncFacts skips legacy 64-hex session without publishing invalid regrant');
SessionToken::ensure(7);
$hUpgraded = SessionToken::currentHash();
check(
    is_string($hUpgraded)
        && strlen($hUpgraded) === SessionToken::HASH_LEN
        && count($cookies) === $cookiesBeforeLegacy + 1
        && $r->exists(SessionToken::sessionKey($legacyHash)) === 0
        && $r->exists(Valkey::key('g:' . $legacyHash . ':Ticket:42')) === 0
        && $r->sIsMember(Valkey::key('us:7'), $legacyHash) === false
        && $r->exists(SessionToken::sessionKey($hUpgraded)) === 1,
    'ensure() revokes live legacy 64-hex SHA-256 session and issues fresh 96-hex SHA-384 token + cookie'
);
$h2 = $hUpgraded;

// --- Impersonation: identity change revokes the old token -------------------------
Session::$uid = 9;
SessionToken::ensure(9);
$h3 = SessionToken::currentHash();
check($h3 !== $h2, 'new token for the new identity');
check($r->exists(SessionToken::sessionKey($h2)) === 0, 'old identity token revoked');
check($r->hGet(SessionToken::sessionKey($h3), 'uid') === '9', 'new token carries the new uid');
check(
    json_decode($r->hGet(SessionToken::sessionKey($h3), 'avatar'), true)['picture'] === '/front/document.send.php?file=_pictures/ab/bob.png',
    'avatar with picture: GLPI thumbnail URL'
);
Entity::$initials = false;
check(SessionToken::avatar(7)['picture'] === '/pics/picture.png', 'initials disabled by the entity: default picture');
Entity::$initials = true;
check(SessionToken::avatar(12345) === [], 'unknown user: no avatar');

// --- Grants -------------------------------------------------------------------------
$t = new Ticket();
$t->fields['id'] = 42;
$t->updatable = true;
Session::$rights = ['followup' => ITILFollowup::SEEPRIVATE, 'task' => 0];
check(Grants::write($t), 'grant written for a readable ticket');
$g = $r->hGetAll(Valkey::key('g:' . $h3 . ':Ticket:42'));
check(($g['read'] ?? null) === '1' && ($g['update'] ?? null) === '1', 'grant flags read/update');
check(($g['see_private_followup'] ?? null) === '1' && ($g['see_private_task'] ?? null) === '0', 'private visibility flags follow GLPI rights');
check(($g['see_private_followup_groups'] ?? null) === '0', 'group private flag');
check(($g['see_validation'] ?? null) === '0', 'see_validation is 0 without ticketvalidation right');
Session::$rights['ticketvalidation'] = TicketValidation::VALIDATE;
check(Grants::flags($t)['see_validation'] === true, 'see_validation is true with ticketvalidation right');
$ch = new Change(['id' => 11]);
check(Grants::flags($ch)['see_validation'] === false, 'change: see_validation is false without changevalidation right');
Session::$rights['changevalidation'] = ChangeValidation::VALIDATE;
check(Grants::flags($ch)['see_validation'] === true, 'change: see_validation is true with changevalidation right');
check(Grants::flags(new Problem(['id' => 12]))['see_validation'] === false, 'problem: see_validation is always false');
unset(Session::$rights['ticketvalidation'], Session::$rights['changevalidation']);
// GLPI 11's Session::haveRight() returns the profile's bits (an int): flags stay booleans.
Session::$glpi11 = true;
$flags = Grants::flags($t);
Session::$glpi11 = false;
check(
    array_filter($flags, 'is_bool') === $flags && $flags['see_private_followup'] === true && $flags['see_private_task'] === false,
    'grant flags are booleans with GLPI 11\'s haveRight() too'
);
$gttl = $r->ttl(Valkey::key('g:' . $h3 . ':Ticket:42'));
check($gttl > 0 && $gttl <= $r->ttl(SessionToken::sessionKey($h3)), 'grant expires with the session');

$t->updatable = false;
Grants::write($t);
check($r->hGet(Valkey::key('g:' . $h3 . ':Ticket:42'), 'update') === '0', 'grant rewritten, stale flags replaced');

$hidden = new Ticket();
$hidden->fields['id'] = 43;
$hidden->readable = false;
check(!Grants::write($hidden) && $r->exists(Valkey::key('g:' . $h3 . ':Ticket:43')) === 0, 'no grant without READ');

$pc = new Computer();
$pc->fields['id'] = 1;
check(Grants::write($pc), 'assets are enabled by default');
check($r->hGetAll(Valkey::key('g:' . $h3 . ':Computer:1')) === ['read' => '1', 'update' => '1'], 'other items: read, and update for the single editor of their form');
$pc->readable = false;
check(!Grants::write($pc), 'and checked by GLPI like the others');
$u = new User();
$u->fields['id'] = 3;
check(!Grants::write($u), 'no grant for item types that are not enabled');

ob_start();
Toolbox::$logs = [];
Grants::onPostItemForm(['item' => $t, 'options' => []]);
$html = ob_get_clean();
check(str_contains($html, 'data-glpi-realtime-room="Ticket:42"'), 'room marker printed in the form');
// No database here: the unread markers and the notifications' read state both fail, each on
// its own (one failing never skips the other), and each says so in the plugin's log.
$logged = implode("\n", array_map(static fn($l) => $l[1], array_filter(Toolbox::$logs, static fn($l) => $l[0] === 'realtime')));
check(str_contains($logged, 'unread markers skipped') && str_contains($logged, 'notifications not marked read'), 'form: each step tried and logged on its own');
Toolbox::$logs = [];
ob_start();
Grants::onPostItemForm(['item' => new Ticket(), 'options' => []]);
check(ob_get_clean() === '', 'nothing printed on the creation form');

// --- Anonymized support agents -----------------------------------------------------
$k = SessionToken::sessionKey($h3);
$defaultAnon = json_decode((string) $r->hGet($k, 'anon'), true);
check(
    ($defaultAnon['name'] ?? '') === 'Helpdesk user' && $r->hGet($k, 'anon_view') === '0',
    'central session always carries safe fallback anon even when active entity disables anonymization'
);
Entity::$anonymize = Entity::ANONYMIZE_USE_GENERIC;
SessionToken::ensure(9);
$anon = json_decode((string) $r->hGet($k, 'anon'), true);
check(($anon['name'] ?? '') === 'Helpdesk user' && $anon['avatar']['picture'] === '' && $anon['avatar']['initials'] === 'HE', 'technician: generic name, no picture');
Session::$interface = 'helpdesk';
SessionToken::ensure(9);
check($r->hGet($k, 'anon_view') === '1' && $r->hGet($k, 'anon') === '', 'self-service session: sees agents anonymized, is not anonymized itself');
Entity::$anonymize = Entity::ANONYMIZE_DISABLED;
Entity::$anonymizeByEntity = [0 => Entity::ANONYMIZE_DISABLED, 2 => Entity::ANONYMIZE_USE_GENERIC];
$_SESSION['glpiactiveentities'] = [0, 2];
SessionToken::ensure(9);
check($r->hGet($k, 'anon_view') === '1', 'self-service session with recursive sub-entity anonymization gets anon_view=1');
Entity::$anonymizeByEntity = [];
unset($_SESSION['glpiactiveentities']);
Session::$interface = 'central';
Entity::$anonymize = Entity::ANONYMIZE_DISABLED;
SessionToken::ensure(9);

// GLPI 12: onPostItemForm re-syncs session facts (e.g. groups loaded by SessionVariables after InitializePlugins).
$_SESSION['glpigroups'] = [11, 22];
ob_start();
Grants::onPostItemForm(['item' => new Ticket(['id' => 42]), 'options' => []]);
ob_end_clean();
Toolbox::$logs = [];
check($r->hGet($k, 'groups') === '[11,22]', 'onPostItemForm re-syncs SessionToken facts into Valkey');

// Switching active profile or active entities revokes stale room grants (rt:g:{hash}:*) immediately.
$_SESSION['glpiactiveprofile'] = ['id' => 4];
$_SESSION['glpiactiveentities'] = [0];
SessionToken::ensure(9);
Grants::write(new Ticket(['id' => 42]));
check($r->exists(Valkey::key('g:' . $h3 . ':Ticket:42')) === 1, 'grant exists before profile switch');
$_SESSION['glpiactiveprofile'] = ['id' => 5];
SessionToken::ensure(9);
check(
    $r->exists(Valkey::key('g:' . $h3 . ':Ticket:42')) === 0 && $r->exists(Valkey::key('gs:' . $h3)) === 0,
    'switching active profile revokes stale Valkey room grants'
);
Grants::write(new Ticket(['id' => 42]));
$_SESSION['glpiactiveentities'] = [2];
SessionToken::ensure(9);
check(
    $r->exists(Valkey::key('g:' . $h3 . ':Ticket:42')) === 0 && $r->exists(Valkey::key('gs:' . $h3)) === 0,
    'switching active entities revokes stale Valkey room grants'
);
// syncFacts() also revokes stale grants on glpiactive_entity-only switch (when glpiactiveentities is absent).
unset($_SESSION['glpiactiveentities']);
$_SESSION['glpiactive_entity'] = 3;
SessionToken::syncFacts(9);
Grants::write(new Ticket(['id' => 42]));
$_SESSION['glpiactive_entity'] = 4;
SessionToken::syncFacts(9);
check(
    $r->exists(Valkey::key('g:' . $h3 . ':Ticket:42')) === 0 && $r->exists(Valkey::key('gs:' . $h3)) === 0,
    'syncFacts revokes stale grants on glpiactive_entity-only switch'
);
unset($_SESSION['glpiactive_entity']);
$_SESSION['glpiactiveprofile'] = ['id' => 4];
SessionToken::ensure(9);
$setupSrc = (string) file_get_contents(dirname(__DIR__) . '/setup.php');
check(
    str_contains($setupSrc, 'Hooks::CHANGE_PROFILE') && str_contains($setupSrc, 'Hooks::CHANGE_ENTITY'),
    'setup.php registers CHANGE_PROFILE and CHANGE_ENTITY hooks for immediate scope revocation'
);

// --- Request::inModal detection -----------------------------------------------------
check(GlpiPlugin\Realtime\Request::inModal(['_in_modal' => '1']) === true, 'Request::inModal accepts string "1"');
check(GlpiPlugin\Realtime\Request::inModal(['_in_modal' => 1]) === true, 'Request::inModal accepts integer 1');
check(GlpiPlugin\Realtime\Request::inModal(['_in_modal' => true]) === true, 'Request::inModal accepts bool true');
check(GlpiPlugin\Realtime\Request::inModal(['_in_modal' => 'true']) === true, 'Request::inModal accepts string "true"');
check(GlpiPlugin\Realtime\Request::inModal(['_in_modal' => '0']) === false, 'Request::inModal rejects string "0"');
check(GlpiPlugin\Realtime\Request::inModal(['_in_modal' => 0]) === false, 'Request::inModal rejects integer 0');
check(GlpiPlugin\Realtime\Request::inModal(['_in_modal' => false]) === false, 'Request::inModal rejects bool false');
check(GlpiPlugin\Realtime\Request::inModal(['_in_modal' => 'false']) === false, 'Request::inModal rejects string "false"');
check(GlpiPlugin\Realtime\Request::inModal(['_in_modal' => '']) === false, 'Request::inModal rejects empty string');
check(GlpiPlugin\Realtime\Request::inModal(['_in_modal' => ['1']]) === false, 'Request::inModal ignores non-scalar arrays');
check(GlpiPlugin\Realtime\Request::inModal([]) === false, 'Request::inModal defaults to false when absent');

// --- Request::jsonBody bounded reader ----------------------------------------------
check(GlpiPlugin\Realtime\Request::jsonBody(64, '{"a":1}') === ['ok' => true, 'status' => 200, 'data' => ['a' => 1]], 'Request::jsonBody parses valid JSON object');
check(GlpiPlugin\Realtime\Request::jsonBody(64, '') === ['ok' => true, 'status' => 200, 'data' => []], 'Request::jsonBody accepts empty body');
check(GlpiPlugin\Realtime\Request::jsonBody(64, '123') === ['ok' => false, 'status' => 400, 'data' => []], 'Request::jsonBody rejects JSON scalar with 400');
check(GlpiPlugin\Realtime\Request::jsonBody(64, '[1,2,3]') === ['ok' => false, 'status' => 400, 'data' => []], 'Request::jsonBody rejects JSON list with 400');
check(GlpiPlugin\Realtime\Request::jsonBody(64, '{bad') === ['ok' => false, 'status' => 400, 'data' => []], 'Request::jsonBody rejects malformed JSON with 400');
check(GlpiPlugin\Realtime\Request::jsonBody(8, '{"long":"value"}') === ['ok' => false, 'status' => 413, 'data' => []], 'Request::jsonBody rejects oversized body with 413');

// --- Logout ------------------------------------------------------------------------
Grants::write(new Ticket(['id' => 42]));
SessionToken::revoke();
check(
    $r->exists(SessionToken::sessionKey($h3)) === 0
        && $r->sIsMember(Valkey::key('us:9'), $h3) === false
        && $r->exists(Valkey::key('g:' . $h3 . ':Ticket:42')) === 0
        && $r->exists(Valkey::key('gs:' . $h3)) === 0
        && SessionToken::currentHash() === null,
    'logout revokes token, removes hash from us:{uid}, and cleans session grants'
);

// --- valkey_socket: a socket path or host[:port] -----------------------------------
check(Valkey::target('/run/valkey/valkey.sock') === ['/run/valkey/valkey.sock', 0], 'unix socket');
check(Valkey::target('valkey:6380') === ['valkey', 6380] && Valkey::target('127.0.0.1') === ['127.0.0.1', 6379], 'host:port, default port');
check(Valkey::target('redis://valkey:6379') === ['valkey', 6379] && Valkey::target('[::1]:6390') === ['::1', 6390], 'URL scheme and IPv6');

// --- Valkey down: fail open ---------------------------------------------------------
Valkey::$override = null;
Config::$values = ['valkey_socket' => '/nonexistent/valkey.sock', 'valkey_timeout' => '0.05'];
Settings::reset();
Valkey::reset();
$start = microtime(true);
SessionToken::ensure(7);
Grants::write($t);
SessionToken::ensure(7);
$elapsed = microtime(true) - $start;
check(SessionToken::currentHash() === null, 'no token when Valkey is down');
check($elapsed < 0.5, sprintf('Valkey down costs %.0f ms for the whole request', $elapsed * 1000));
check(count(Toolbox::$logs) <= 1, 'failure logged at most once');

exit($GLOBALS['failures'] === 0 ? 0 : 1);
