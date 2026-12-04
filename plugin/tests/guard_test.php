<?php

/**
 * GLPI refuses to save a fields form older than the database (optimistic concurrency).
 * php -d extension=igbinary -d extension=redis plugin/tests/guard_test.php
 */

declare(strict_types=1);

require __DIR__ . '/bootstrap.php';

use GlpiPlugin\Realtime\ConcurrencyGuard;

User::$db = [9 => ['name' => 'bob', 'picture' => null]];

$t = new Ticket([
    'id'                         => 5,
    'status'                     => 2,
    'priority'                   => 3,
    'content'                    => 'Printer jammed',
    'date_mod'                   => '2026-11-24 10:00:00',
    'users_id_lastupdater'       => 7,
    'actiontime'                 => 0,
    'takeintoaccountdate'        => null,
    'takeintoaccount_delay_stat' => 0,
]);
$html = ConcurrencyGuard::field($t);
check(str_contains($html, '<input type="hidden" name="_glpi_rt_date_mod" value="2026-11-24 10:00:00" />'), 'date_mod put in the fields form');
$hasState = preg_match('/<input type="hidden" name="_glpi_rt_state" value="([0-9a-f]{64})" \/>/', $html, $m) === 1;
$state = $hasState ? $m[1] : '';
check($hasState, 'state fingerprint put in the fields form');
check(ConcurrencyGuard::field(new Ticket()) === '' && ConcurrencyGuard::field(new Computer(['id' => 1])) === '', 'not on creation forms nor other items');
check(ConcurrencyGuard::field(new Change(['id' => 3, 'date_mod' => 'x'])) !== '', 'changes and problems too');

// Saved from an up-to-date form: accepted, both hidden fields are stripped.
$t->input = ['id' => 5, 'urgency' => 4, '_glpi_rt_date_mod' => '2026-11-24 10:00:00', '_glpi_rt_state' => $state];
ConcurrencyGuard::onPreUpdate($t);
check($t->input === ['id' => 5, 'urgency' => 4], 'up to date: saved');

// Backwards compatibility: older form without _glpi_rt_state and mismatched date_mod is still refused.
Session::$messages = [];
$t->fields['date_mod'] = '2026-11-24 10:03:12';
$t->fields['users_id_lastupdater'] = 9;
$t->input = ['id' => 5, 'urgency' => 2, '_glpi_rt_date_mod' => '2026-11-24 10:00:00'];
ConcurrencyGuard::onPreUpdate($t);
check($t->input === false, 'older form without state: refused');
check(str_contains(Session::$messages[0][0] ?? '', 'bob') && Session::$messages[0][1] === ERROR, 'the user is told who changed it');

// Timeline side effect (e.g. checking a task checkbox): date_mod, lastupdater, actiontime,
// and takeintoaccount stats advance while editable fields & actors are unchanged -> save succeeds!
Session::$messages = [];
$t->fields['date_mod'] = '2026-11-24 10:05:00';
$t->fields['users_id_lastupdater'] = 9;
$t->fields['actiontime'] = 600;
$t->fields['takeintoaccountdate'] = '2026-11-24 10:05:00';
$t->fields['takeintoaccount_delay_stat'] = 300;
$t->fields['waiting_duration'] = 120;
$t->fields['close_delay_stat'] = 0;
$t->fields['solve_delay_stat'] = 0;
$t->input = ['id' => 5, 'status' => 4, '_glpi_rt_date_mod' => '2026-11-24 10:00:00', '_glpi_rt_state' => $state];
ConcurrencyGuard::onPreUpdate($t);
check($t->input === ['id' => 5, 'status' => 4], 'timeline side effect only: save allowed');
check(Session::$messages === [], 'no error message when save is allowed');

// Another user changes a real field (priority) -> date_mod and fingerprint both change -> refused!
Session::$messages = [];
$t->fields['priority'] = 5;
$t->fields['date_mod'] = '2026-11-24 10:06:00';
$t->fields['users_id_lastupdater'] = 9;
$t->input = ['id' => 5, 'status' => 4, '_glpi_rt_date_mod' => '2026-11-24 10:00:00', '_glpi_rt_state' => $state];
ConcurrencyGuard::onPreUpdate($t);
check($t->input === false, 'real field changed concurrently: refused');
check(str_contains(Session::$messages[0][0] ?? '', 'bob') && Session::$messages[0][1] === ERROR, 'error message on real field conflict');

// Another user adds or removes an actor (Ticket_User) -> date_mod and actor fingerprint change -> refused!
$actors = [['user', CommonITILActor::REQUESTER, 11], ['user', CommonITILActor::ASSIGN, 7]];
ConcurrencyGuard::$actorReader = static function (string $itemtype, int $id) use (&$actors): array {
    return $actors;
};
$tActor = new Ticket(['id' => 5, 'status' => 2, 'date_mod' => '2026-11-24 10:00:00']);
$actorHtml = ConcurrencyGuard::field($tActor);
preg_match('/<input type="hidden" name="_glpi_rt_state" value="([0-9a-f]{64})" \/>/', $actorHtml, $am);
$actorState = $am[1] ?? '';

// Same actors in different order + timeline date_mod bump -> still allowed (deterministic sort).
Session::$messages = [];
$actors = [['user', CommonITILActor::ASSIGN, 7], ['user', CommonITILActor::REQUESTER, 11]];
$tActor->fields['date_mod'] = '2026-11-24 10:02:00';
$tActor->input = ['id' => 5, 'status' => 3, '_glpi_rt_date_mod' => '2026-11-24 10:00:00', '_glpi_rt_state' => $actorState];
ConcurrencyGuard::onPreUpdate($tActor);
check($tActor->input === ['id' => 5, 'status' => 3], 'same actors in different order: allowed');

// Actor added concurrently -> refused!
Session::$messages = [];
$actors[] = ['user', CommonITILActor::ASSIGN, 9];
$tActor->fields['date_mod'] = '2026-11-24 10:04:00';
$tActor->fields['users_id_lastupdater'] = 9;
$tActor->input = ['id' => 5, 'status' => 3, '_glpi_rt_date_mod' => '2026-11-24 10:00:00', '_glpi_rt_state' => $actorState];
ConcurrencyGuard::onPreUpdate($tActor);
check($tActor->input === false, 'actor added concurrently: refused');
check(str_contains(Session::$messages[0][0] ?? '', 'bob') && Session::$messages[0][1] === ERROR, 'error message on actor conflict');

ConcurrencyGuard::$actorReader = null;

// Updates that do not come from the form (followups, API, rules) are not affected.
$t->input = ['id' => 5, 'status' => 4];
ConcurrencyGuard::onPreUpdate($t);
check($t->input === ['id' => 5, 'status' => 4], 'other updates untouched');

exit($GLOBALS['failures'] === 0 ? 0 : 1);
