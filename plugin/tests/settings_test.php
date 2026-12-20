<?php

/**
 * Validation of the settings form of the configuration page.
 * php plugin/tests/settings_test.php
 */

declare(strict_types=1);

require __DIR__ . '/bootstrap.php';

use Glpi\Plugin\Hooks;
use GlpiPlugin\Realtime\Access;
use GlpiPlugin\Realtime\Settings;
use GlpiPlugin\Realtime\SettingsForm;

// Defaults.
Config::$values = [];
Settings::reset();
check(Settings::get('draft_ttl_minutes') === '1440', 'default draft_ttl_minutes is 1440 (24h)');
check(Settings::draftTtlMinutes() === 1440, 'draftTtlMinutes() default is 1440');
foreach (Settings::FEATURES as $short => $key) {
    check(Settings::get($key) === '1', "default $key is 1");
    check(Settings::featureEnabled($short) === true, "featureEnabled('$short') default is true");
    check(Settings::featureEnabled($key) === true, "featureEnabled('$key') default is true");
}
check(Settings::featureEnabled('unknown') === false, 'unknown feature is false');
check(Settings::enabledFeatures() === ['presence', 'locks', 'timeline', 'drafts', 'bell'], 'enabledFeatures() default lists all 5 modules');

Config::$values = ['feature_locks' => '0', 'feature_drafts' => '0'];
Settings::reset();
check(Settings::featureEnabled('locks') === false, 'feature_locks=0 disables locks');
check(Settings::featureEnabled('drafts') === false, 'feature_drafts=0 disables drafts');
check(Settings::featureEnabled('presence') === true, 'other features remain enabled');
check(Settings::enabledFeatures() === ['presence', 'timeline', 'bell'], 'enabledFeatures() excludes disabled modules');

Config::$values = [
    'feature_presence' => '0',
    'feature_locks'    => '0',
    'feature_timeline' => '0',
    'feature_drafts'   => '0',
    'feature_bell'     => '0',
];
Settings::reset();
check(Settings::enabledFeatures() === [], 'enabledFeatures() is empty when all disabled');

Config::$values = ['draft_ttl_minutes' => '0'];
Settings::reset();
check(Settings::draftTtlMinutes() === 0, 'draftTtlMinutes() returns 0 when disabled');

Config::$values = [];
Settings::reset();

$candidates = ['Ticket', 'Change', 'Problem', 'Computer', 'Glpi\\CustomAsset\\ServerAsset'];
$ok = [
    'itemtypes' => ['Ticket', 'Computer', 'Glpi\\CustomAsset\\ServerAsset'],
    'valkey_socket' => '/run/valkey/valkey.sock', 'valkey_db' => '6', 'valkey_username' => 'glpi-rt',
    'valkey_password' => '', 'key_prefix' => 'rt:', 'cookie_name' => 'glpi_rt', 'ws_path' => '/ws',
    'draft_ttl_minutes' => '1440',
    'feature_presence' => '1', 'feature_locks' => '1', 'feature_timeline' => '1',
    'feature_drafts' => '1', 'feature_bell' => '1',
];

$r = SettingsForm::validate($ok, $candidates);
check($r['errors'] === [], 'valid settings');
check($r['values']['enabled_itemtypes'] === '["Ticket","Computer","Glpi\\\\CustomAsset\\\\ServerAsset"]', 'item types in the order offered, custom assets included');
check(!array_key_exists('valkey_password', $r['values']), 'empty password field: the stored one is kept');
foreach (Settings::FEATURES as $key) {
    check($r['values'][$key] === '1', "$key=1 stored when checked");
}

$unchecked = $ok;
unset($unchecked['feature_locks'], $unchecked['feature_bell']);
$ru = SettingsForm::validate($unchecked, $candidates);
check($ru['errors'] === [], 'unchecked feature checkboxes are valid');
check($ru['values']['feature_locks'] === '0' && $ru['values']['feature_bell'] === '0', 'unchecked features stored as 0');
check($ru['values']['feature_presence'] === '1' && $ru['values']['feature_timeline'] === '1' && $ru['values']['feature_drafts'] === '1', 'checked features remain 1');

check(SettingsForm::validate(['valkey_password' => 's3cret'] + $ok, $candidates)['values']['valkey_password'] === 's3cret', 'a new password is stored (GLPI encrypts it)');
check(SettingsForm::validate(['valkey_password_remove' => '1'] + $ok, $candidates)['values']['valkey_password'] === '', 'or removed when asked');
check(SettingsForm::validate(['itemtypes' => []] + $ok, $candidates)['values']['enabled_itemtypes'] === '[]', 'no item type at all is allowed');

foreach (['valkey:6379', '127.0.0.1', '[::1]:6380', '/var/run/redis.sock'] as $socket) {
    check(SettingsForm::validate(['valkey_socket' => $socket] + $ok, $candidates)['errors'] === [], "Valkey at $socket");
}
foreach (['0', '5', '1440', '43200'] as $ttl) {
    $res = SettingsForm::validate(['draft_ttl_minutes' => $ttl] + $ok, $candidates);
    check($res['errors'] === [] && $res['values']['draft_ttl_minutes'] === $ttl, "draft_ttl_minutes=$ttl accepted");
}
$bad = [
    ['itemtypes' => ['User']], ['valkey_socket' => 'valkey 6379'], ['valkey_socket' => ''], ['valkey_db' => '16'],
    ['valkey_db' => 'x'], ['valkey_username' => 'a b'], ['key_prefix' => ''], ['key_prefix' => 'rt "x"'],
    ['cookie_name' => 'glpi rt'], ['ws_path' => 'ws'], ['ws_path' => '/ws?x'],
    ['ws_path' => '//evil.test/ws'], ['valkey_socket' => "/run/valkey\x07.sock"],
    ['valkey_socket' => 'valkey:0'], ['valkey_socket' => 'valkey:70000'], ['valkey_socket' => '[::1]:0'],
    ['draft_ttl_minutes' => ''], ['draft_ttl_minutes' => '-1'], ['draft_ttl_minutes' => '1'],
    ['draft_ttl_minutes' => '4'], ['draft_ttl_minutes' => '43201'], ['draft_ttl_minutes' => 'abc'],
];
foreach ($bad as $change) {
    $r = SettingsForm::validate($change + $ok, $candidates);
    check($r['errors'] !== [] && $r['values'] === [], 'refused: ' . json_encode($change));
}

// --- tribunal_assign: real assignment by the SLA Tribunal, off by default ------------------
Config::$values = [];
Settings::reset();
check(Settings::tribunalAssign() === false, 'tribunalAssign() is off by default');
foreach ([['1', true], ['0', false], ['yes', false], ['2', false]] as [$stored, $expected]) {
    Config::$values = ['tribunal_assign' => $stored];
    Settings::reset();
    check(Settings::tribunalAssign() === $expected, "tribunalAssign() with stored '$stored' is " . json_encode($expected));
}
check(SettingsForm::validate($ok, $candidates)['values']['tribunal_assign'] === '0', 'tribunal_assign unchecked is stored as 0');
check(SettingsForm::validate(['tribunal_assign' => '1'] + $ok, $candidates)['values']['tribunal_assign'] === '1', 'tribunal_assign checked is stored as 1');
Config::$values = [];
Settings::reset();

// --- plugin_init_realtime() respects feature toggles ------------------------------------
require_once dirname(__DIR__) . '/setup.php';
global $PLUGIN_HOOKS;
Session::$uid = 7;
$_SESSION['glpiactiveprofile'] = ['id' => 4];
Access::$lookup = static fn(): int => Access::USE;
Access::reset();

// All enabled (default): emits glpi-realtime-features meta tag and registers both guards.
Config::$values = [];
Settings::reset();
$PLUGIN_HOOKS = [];
plugin_init_realtime();
$tags = $PLUGIN_HOOKS[Hooks::ADD_HEADER_TAG]['realtime'] ?? [];
$featuresTag = null;
$userTag = null;
foreach ($tags as $tag) {
    if (($tag['properties']['name'] ?? '') === 'glpi-realtime-features') {
        $featuresTag = $tag['properties']['content'] ?? null;
    }
    if (($tag['properties']['name'] ?? '') === 'glpi-realtime-user') {
        $userTag = $tag['properties']['content'] ?? null;
    }
}
check($featuresTag === 'presence,locks,timeline,drafts,bell', 'default meta tag lists all 5 features');
check($userTag === 'u7:central:p4', 'default meta tag emits user/interface/profile scope');
check(isset($PLUGIN_HOOKS[Hooks::PRE_ITEM_UPDATE]['realtime']['Ticket']), 'ConcurrencyGuard registered when locks enabled');
check(isset($PLUGIN_HOOKS[Hooks::PRE_ITEM_ADD]['realtime']['Ticket_User']), 'ConcurrencyGuard actor baseline hook registered when locks enabled');
check(isset($PLUGIN_HOOKS[Hooks::PRE_ITEM_PURGE]['realtime']['Group_Ticket']), 'ConcurrencyGuard actor purge baseline hook registered when locks enabled');
check(isset($PLUGIN_HOOKS[Hooks::PRE_ITEM_ADD]['realtime']['ITILSolution']), 'SolutionGuard registered when timeline and locks enabled');

// Locks disabled: neither ConcurrencyGuard nor SolutionGuard registered, meta omits locks.
Config::$values = ['feature_locks' => '0'];
Settings::reset();
$PLUGIN_HOOKS = [];
plugin_init_realtime();
$featuresTag = null;
foreach ($PLUGIN_HOOKS[Hooks::ADD_HEADER_TAG]['realtime'] ?? [] as $tag) {
    if (($tag['properties']['name'] ?? '') === 'glpi-realtime-features') {
        $featuresTag = $tag['properties']['content'] ?? null;
    }
}
check($featuresTag === 'presence,timeline,drafts,bell', 'meta tag omits locks when feature_locks=0');
check(!isset($PLUGIN_HOOKS[Hooks::PRE_ITEM_UPDATE]['realtime']), 'ConcurrencyGuard not registered when feature_locks=0');
check(!isset($PLUGIN_HOOKS[Hooks::PRE_ITEM_ADD]['realtime']), 'neither SolutionGuard nor actor baseline hooks registered when feature_locks=0');
check(!isset($PLUGIN_HOOKS[Hooks::PRE_ITEM_DELETE]['realtime']), 'actor delete baseline hooks not registered when feature_locks=0');
check(!isset($PLUGIN_HOOKS[Hooks::PRE_ITEM_PURGE]['realtime']), 'actor purge baseline hooks not registered when feature_locks=0');

// Timeline disabled, locks enabled: ConcurrencyGuard registered, SolutionGuard not registered.
Config::$values = ['feature_timeline' => '0'];
Settings::reset();
$PLUGIN_HOOKS = [];
plugin_init_realtime();
check(isset($PLUGIN_HOOKS[Hooks::PRE_ITEM_UPDATE]['realtime']['Ticket']), 'ConcurrencyGuard stays registered when only timeline is disabled');
check(isset($PLUGIN_HOOKS[Hooks::PRE_ITEM_ADD]['realtime']['Ticket_User']), 'ConcurrencyGuard actor baseline hooks stay registered when only timeline is disabled');
check(!isset($PLUGIN_HOOKS[Hooks::PRE_ITEM_ADD]['realtime']['ITILSolution']), 'SolutionGuard not registered when feature_timeline=0');

// GLPI modal requests (`_in_modal=1`): no client JS/CSS/header tags, server-side guards stay active.
Config::$values = [];
Settings::reset();
$_REQUEST['_in_modal'] = '1';
$PLUGIN_HOOKS = [];
plugin_init_realtime();
check(!isset($PLUGIN_HOOKS[Hooks::ADD_JAVASCRIPT]['realtime']), 'no client JS enqueued in _in_modal=1 requests');
check(!isset($PLUGIN_HOOKS[Hooks::ADD_CSS]['realtime']), 'no client CSS enqueued in _in_modal=1 requests');
check(!isset($PLUGIN_HOOKS[Hooks::ADD_HEADER_TAG]['realtime']), 'no realtime header tags emitted in _in_modal=1 requests');
check(isset($PLUGIN_HOOKS[Hooks::PRE_ITEM_UPDATE]['realtime']['Ticket']), 'ConcurrencyGuard stays active in _in_modal=1 requests');
$_REQUEST['_in_modal'] = '0';
$PLUGIN_HOOKS = [];
plugin_init_realtime();
check(isset($PLUGIN_HOOKS[Hooks::ADD_JAVASCRIPT]['realtime']), 'client JS still enqueued when _in_modal=0');
unset($_REQUEST['_in_modal']);

// --- allowed_groups setting and form validation ---------------------------------------
Config::$values = [];
Settings::reset();
check(Settings::allowedGroups() === [], 'allowed_groups defaults to empty list (no group filter)');

Config::$values = ['allowed_groups' => '[12, "5", 12, 0, -3, "bad"]'];
Settings::reset();
check(Settings::allowedGroups() === [12, 5], 'allowedGroups keeps unique positive integers only');

$basePost = [
    'itemtypes'         => ['Ticket'],
    'valkey_socket'     => '/run/valkey/valkey.sock',
    'valkey_db'         => '6',
    'valkey_username'   => '',
    'valkey_password'   => '',
    'key_prefix'        => 'rt:',
    'cookie_name'       => 'glpi_rt',
    'ws_path'           => '/ws',
    'draft_ttl_minutes' => '1440',
    'allowed_groups'    => ['5', '12', '5'],
];
$okGroups = SettingsForm::validate($basePost, ['Ticket'], [5, 12, 20]);
check($okGroups['errors'] === [] && $okGroups['values']['allowed_groups'] === '[5,12]', 'valid allowed_groups accepted and deduplicated');

$badGroups = SettingsForm::validate(['allowed_groups' => ['5', '999']] + $basePost, ['Ticket'], [5, 12]);
check($badGroups['errors'] !== [], 'unknown group ID rejected when candidates are supplied');

exit($GLOBALS['failures'] === 0 ? 0 : 1);
