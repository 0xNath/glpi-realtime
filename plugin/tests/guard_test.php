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

// Synthetic/virtual keys added by GLPI's Ticket::showForm() (e.g. `_olas_id`) are not
// present on the fresh getFromDB() row during pre_item_update and must not break the
// fingerprint when a timeline-only action (such as checking a task) bumps date_mod.
Session::$messages = [];
$tShowForm = new Ticket([
    'id'                   => 6,
    'status'               => 2,
    'itilcategories_id'    => 0,
    'date_mod'             => '2026-12-05 16:04:06',
    'users_id_lastupdater' => 7,
    '_olas_id'             => [],
]);
$sfHtml = ConcurrencyGuard::field($tShowForm);
preg_match('/<input type="hidden" name="_glpi_rt_state" value="([0-9a-f]{64})" \/>/', $sfHtml, $sfm);
$sfState = $sfm[1] ?? '';

// Simulate pre_item_update after ticking a task checkbox: fresh DB row has no `_olas_id`
// and an advanced `date_mod`.
$tDb = new Ticket([
    'id'                   => 6,
    'status'               => 2,
    'itilcategories_id'    => 0,
    'date_mod'             => '2026-12-05 16:05:10',
    'users_id_lastupdater' => 7,
]);
$tDb->input = [
    'id'                => 6,
    'itilcategories_id' => 12,
    '_glpi_rt_date_mod' => '2026-12-05 16:04:06',
    '_glpi_rt_state'    => $sfState,
];
ConcurrencyGuard::onPreUpdate($tDb);
check($tDb->input === ['id' => 6, 'itilcategories_id' => 12], 'virtual _olas_id from showForm does not cause false conflict after task check');
check(Session::$messages === [], 'no error message when only _olas_id differed');

// Updates that do not come from the form (followups, API, rules) are not affected.
$t->input = ['id' => 5, 'status' => 4];
ConcurrencyGuard::onPreUpdate($t);
check($t->input === ['id' => 5, 'status' => 4], 'other updates untouched');

// --- Same-request mutations before saving the serialized form (e.g. plugin "escalade") ---
// Reproduces escalade's timelineClimbAction(): climb.js copies #itil-form (including
// _glpi_rt_date_mod and _glpi_rt_state) into ticket_details; when "Assign me as observer"
// is checked, Ticket_User::add() runs first in the same PHP request (adding the observer
// and bumping date_mod / users_id_lastupdater to user X), then Ticket::update() runs with
// ticket_details. Without a pre-mutation baseline, ConcurrencyGuard rejects user X's own
// update and prevents the escalation task from being added.
User::$db[7] = ['name' => 'alice', 'picture' => null];
$dbRow = [
    'id'                   => 42,
    'status'               => 2,
    'priority'             => 3,
    'date_mod'             => '2026-12-08 19:00:00',
    'users_id_lastupdater' => 7,
];
$dbActors = [['user', CommonITILActor::REQUESTER, 11], ['user', CommonITILActor::ASSIGN, 7]];
ConcurrencyGuard::$actorReader = static function (string $itemtype, int $id) use (&$dbActors): array {
    return $dbActors;
};
ConcurrencyGuard::$rowReader = static function (string $itemtype, int $id) use (&$dbRow): ?array {
    return $itemtype === 'Ticket' && $id === 42 ? $dbRow : null;
};

$tEsc = new Ticket($dbRow);
$escHtml = ConcurrencyGuard::field($tEsc);
preg_match('/<input type="hidden" name="_glpi_rt_state" value="([0-9a-f]{64})" \/>/', $escHtml, $em);
$escState = $em[1] ?? '';

// 1. Happy path: no concurrent edit before this request; Ticket_User::add(OBSERVER) runs
//    first in the same request, bumps date_mod & adds observer, then Ticket::update runs.
Session::$messages = [];
$observer = new Ticket_User();
$observer->input = ['tickets_id' => 42, 'users_id' => 7, 'type' => CommonITILActor::OBSERVER];
ConcurrencyGuard::onPreActorMutation($observer);
// Simulate Ticket_User::add() committing to DB and bumping date_mod / lastupdater.
$dbActors[] = ['user', CommonITILActor::OBSERVER, 7];
$dbRow['date_mod'] = '2026-12-08 19:05:00';
$dbRow['users_id_lastupdater'] = 7;

$tAfterObs = new Ticket($dbRow);
$tAfterObs->input = [
    'id'                => 42,
    'groups_id'         => 3,
    '_glpi_rt_date_mod' => '2026-12-08 19:00:00',
    '_glpi_rt_state'    => $escState,
];
ConcurrencyGuard::onPreUpdate($tAfterObs);
check($tAfterObs->input === ['id' => 42, 'groups_id' => 3], 'escalade same-request observer add + Ticket::update is allowed');
check(Session::$messages === [], 'escalade same-request observer add emits no false conflict error');

// 2. Real concurrent conflict before escalade request: Bob changed priority before user X
//    submitted escalade with observer checkbox. Must still refuse AND name Bob (not Alice).
ConcurrencyGuard::reset();
Session::$messages = [];
$dbRow = [
    'id'                   => 42,
    'status'               => 2,
    'priority'             => 5, // Bob changed priority from 3 -> 5 before this request
    'date_mod'             => '2026-12-08 19:03:00',
    'users_id_lastupdater' => 9, // bob
];
$dbActors = [['user', CommonITILActor::REQUESTER, 11], ['user', CommonITILActor::ASSIGN, 7]];
$observer2 = new Ticket_User();
$observer2->input = ['tickets_id' => 42, 'users_id' => 7, 'type' => CommonITILActor::OBSERVER];
ConcurrencyGuard::onPreActorMutation($observer2);
// Observer add bumps date_mod and overwrites users_id_lastupdater to Alice (7).
$dbActors[] = ['user', CommonITILActor::OBSERVER, 7];
$dbRow['date_mod'] = '2026-12-08 19:05:00';
$dbRow['users_id_lastupdater'] = 7;

$tConflict = new Ticket($dbRow);
$tConflict->input = [
    'id'                => 42,
    'priority'          => 3,
    '_glpi_rt_date_mod' => '2026-12-08 19:00:00',
    '_glpi_rt_state'    => $escState,
];
ConcurrencyGuard::onPreUpdate($tConflict);
check($tConflict->input === false, 'escalade with prior concurrent field edit by Bob is still refused');
check(str_contains(Session::$messages[0][0] ?? '', 'bob') && Session::$messages[0][1] === ERROR, 'conflict blames concurrent editor Bob, not Alice from same-request observer add');

// 2b. Concurrent edit by GLPI/cron (users_id_lastupdater = 0) before observer add blames GLPI, not Alice.
ConcurrencyGuard::reset();
Session::$messages = [];
$dbRow = [
    'id'                   => 42,
    'status'               => 2,
    'priority'             => 5,
    'date_mod'             => '2026-12-08 19:03:00',
    'users_id_lastupdater' => 0,
];
$dbActors = [['user', CommonITILActor::REQUESTER, 11], ['user', CommonITILActor::ASSIGN, 7]];
ConcurrencyGuard::onPreActorMutation($observer2);
$dbActors[] = ['user', CommonITILActor::OBSERVER, 7];
$dbRow['date_mod'] = '2026-12-08 19:05:00';
$dbRow['users_id_lastupdater'] = 7;
$tCronConflict = new Ticket($dbRow);
$tCronConflict->input = [
    'id'                => 42,
    'priority'          => 3,
    '_glpi_rt_date_mod' => '2026-12-08 19:00:00',
    '_glpi_rt_state'    => $escState,
];
ConcurrencyGuard::onPreUpdate($tCronConflict);
check($tCronConflict->input === false, 'concurrent cron edit before same-request observer add is refused');
check(str_contains(Session::$messages[0][0] ?? '', 'GLPI') && !str_contains(Session::$messages[0][0] ?? '', 'alice'), 'concurrent cron edit blames GLPI, not Alice');

// 3. Timeline-only side effect before request + observer add in escalade request: allowed!
ConcurrencyGuard::reset();
Session::$messages = [];
$dbRow = [
    'id'                   => 42,
    'status'               => 2,
    'priority'             => 3,
    'date_mod'             => '2026-12-08 19:02:00', // task checkbox bumped date_mod
    'users_id_lastupdater' => 9,
];
$dbActors = [['user', CommonITILActor::REQUESTER, 11], ['user', CommonITILActor::ASSIGN, 7]];
ConcurrencyGuard::onPreActorMutation($observer2);
$dbActors[] = ['user', CommonITILActor::OBSERVER, 7];
$dbRow['date_mod'] = '2026-12-08 19:06:00';
$dbRow['users_id_lastupdater'] = 7;

$tNoiseThenObs = new Ticket($dbRow);
$tNoiseThenObs->input = [
    'id'                => 42,
    'groups_id'         => 3,
    '_glpi_rt_date_mod' => '2026-12-08 19:00:00',
    '_glpi_rt_state'    => $escState,
];
ConcurrencyGuard::onPreUpdate($tNoiseThenObs);
check($tNoiseThenObs->input === ['id' => 42, 'groups_id' => 3], 'timeline noise before request + same-request observer add is allowed');

// 4. Same-second concurrent edit by Bob (date_mod stayed 19:00:00, priority changed) + observer add: refused!
ConcurrencyGuard::reset();
Session::$messages = [];
$dbRow = [
    'id'                   => 42,
    'status'               => 2,
    'priority'             => 5,
    'date_mod'             => '2026-12-08 19:00:00', // same second!
    'users_id_lastupdater' => 9,
];
$dbActors = [['user', CommonITILActor::REQUESTER, 11], ['user', CommonITILActor::ASSIGN, 7]];
ConcurrencyGuard::onPreActorMutation($observer2);
$dbActors[] = ['user', CommonITILActor::OBSERVER, 7];
$dbRow['date_mod'] = '2026-12-08 19:07:00';
$dbRow['users_id_lastupdater'] = 7;

$tSameSec = new Ticket($dbRow);
$tSameSec->input = [
    'id'                => 42,
    'priority'          => 3,
    '_glpi_rt_date_mod' => '2026-12-08 19:00:00',
    '_glpi_rt_state'    => $escState,
];
ConcurrencyGuard::onPreUpdate($tSameSec);
check($tSameSec->input === false, 'same-second concurrent edit before same-request observer add is still refused');

// 5. Same-request actor delete/purge (parent id in $actor->fields only) + reused actor object: allowed!
ConcurrencyGuard::reset();
Session::$messages = [];
$dbRow = [
    'id'                   => 42,
    'status'               => 2,
    'priority'             => 3,
    'date_mod'             => '2026-12-08 19:00:00',
    'users_id_lastupdater' => 7,
];
$dbActors = [['user', CommonITILActor::REQUESTER, 11], ['user', CommonITILActor::ASSIGN, 7]];
$delActor = new Group_Ticket(['id' => 99, 'tickets_id' => 42, 'groups_id' => 1, 'type' => CommonITILActor::ASSIGN]);
$delActor->input = ['id' => 99]; // delete() passes only id in input; tickets_id lives in fields
ConcurrencyGuard::onPreActorMutation($delActor);
$dbActors = [['user', CommonITILActor::REQUESTER, 11]];
$dbRow['date_mod'] = '2026-12-08 19:07:30';
$tAfterDel = new Ticket($dbRow);
$tAfterDel->input = [
    'id'                => 42,
    'groups_id'         => 3,
    '_glpi_rt_date_mod' => '2026-12-08 19:00:00',
    '_glpi_rt_state'    => $escState,
];
ConcurrencyGuard::onPreUpdate($tAfterDel);
check($tAfterDel->input === ['id' => 42, 'groups_id' => 3], 'same-request actor delete (parent id in fields) before Ticket::update is allowed');

// Reused actor instance: stale tickets_id in fields must yield to new tickets_id in input.
ConcurrencyGuard::reset();
Session::$messages = [];
$dbRow = [
    'id'                   => 42,
    'status'               => 2,
    'priority'             => 3,
    'date_mod'             => '2026-12-08 19:00:00',
    'users_id_lastupdater' => 7,
];
$dbActors = [['user', CommonITILActor::REQUESTER, 11], ['user', CommonITILActor::ASSIGN, 7]];
$reused = new Ticket_User(['tickets_id' => 999]);
$reused->input = ['tickets_id' => 42, 'users_id' => 7, 'type' => CommonITILActor::OBSERVER];
ConcurrencyGuard::onPreActorMutation($reused);
$dbActors[] = ['user', CommonITILActor::OBSERVER, 7];
$dbRow['date_mod'] = '2026-12-08 19:07:45';
$tReused = new Ticket($dbRow);
$tReused->input = [
    'id'                => 42,
    'groups_id'         => 3,
    '_glpi_rt_date_mod' => '2026-12-08 19:00:00',
    '_glpi_rt_state'    => $escState,
];
ConcurrencyGuard::onPreUpdate($tReused);
check($tReused->input === ['id' => 42, 'groups_id' => 3], 'reused actor object uses input tickets_id over stale fields tickets_id');

// 6. Same-request programmatic Ticket::update() (no guard field) followed by form update:
//    allowed when clean before request, still refused (blaming Bob) if modified concurrently.
ConcurrencyGuard::reset();
Session::$messages = [];
$dbRow = [
    'id'                   => 42,
    'status'               => 2,
    'priority'             => 3,
    'date_mod'             => '2026-12-08 19:00:00',
    'users_id_lastupdater' => 7,
];
$dbActors = [['user', CommonITILActor::REQUESTER, 11], ['user', CommonITILActor::ASSIGN, 7]];
$tProg = new Ticket($dbRow);
$tProg->input = ['id' => 42, 'status' => 4]; // no _glpi_rt_date_mod
ConcurrencyGuard::onPreUpdate($tProg);
$dbRow['status'] = 4;
$dbRow['date_mod'] = '2026-12-08 19:08:00';
$tForm2 = new Ticket($dbRow);
$tForm2->input = [
    'id'                => 42,
    'groups_id'         => 3,
    '_glpi_rt_date_mod' => '2026-12-08 19:00:00',
    '_glpi_rt_state'    => $escState,
];
ConcurrencyGuard::onPreUpdate($tForm2);
check($tForm2->input === ['id' => 42, 'groups_id' => 3], 'same-request programmatic update before form update is allowed');

ConcurrencyGuard::reset();
Session::$messages = [];
$dbRow = [
    'id'                   => 42,
    'status'               => 2,
    'priority'             => 5, // Bob edited before this request
    'date_mod'             => '2026-12-08 19:03:00',
    'users_id_lastupdater' => 9,
];
$dbActors = [['user', CommonITILActor::REQUESTER, 11], ['user', CommonITILActor::ASSIGN, 7]];
$tProgConflict = new Ticket($dbRow);
$tProgConflict->input = ['id' => 42, 'status' => 4];
ConcurrencyGuard::onPreUpdate($tProgConflict);
$dbRow['status'] = 4;
$dbRow['date_mod'] = '2026-12-08 19:08:30';
$dbRow['users_id_lastupdater'] = 7;
$tFormConflict = new Ticket($dbRow);
$tFormConflict->input = [
    'id'                => 42,
    'priority'          => 3,
    '_glpi_rt_date_mod' => '2026-12-08 19:00:00',
    '_glpi_rt_state'    => $escState,
];
ConcurrencyGuard::onPreUpdate($tFormConflict);
check($tFormConflict->input === false, 'concurrent edit before same-request programmatic update is still refused');
check(str_contains(Session::$messages[0][0] ?? '', 'bob'), 'programmatic-update conflict blames Bob, not Alice');

// 7. Legacy form (no _glpi_rt_state) + same-request actor mutation: allowed when clean, refused when stale.
ConcurrencyGuard::reset();
Session::$messages = [];
$dbRow = [
    'id'                   => 42,
    'status'               => 2,
    'priority'             => 3,
    'date_mod'             => '2026-12-08 19:00:00',
    'users_id_lastupdater' => 7,
];
$dbActors = [['user', CommonITILActor::REQUESTER, 11], ['user', CommonITILActor::ASSIGN, 7]];
ConcurrencyGuard::onPreActorMutation($observer2);
$dbActors[] = ['user', CommonITILActor::OBSERVER, 7];
$dbRow['date_mod'] = '2026-12-08 19:09:00';
$tLegacyOk = new Ticket($dbRow);
$tLegacyOk->input = ['id' => 42, 'groups_id' => 3, '_glpi_rt_date_mod' => '2026-12-08 19:00:00'];
ConcurrencyGuard::onPreUpdate($tLegacyOk);
check($tLegacyOk->input === ['id' => 42, 'groups_id' => 3], 'legacy form without state + clean same-request observer add is allowed');

ConcurrencyGuard::reset();
Session::$messages = [];
$dbRow = [
    'id'                   => 42,
    'status'               => 2,
    'priority'             => 5,
    'date_mod'             => '2026-12-08 19:03:00',
    'users_id_lastupdater' => 9,
];
$dbActors = [['user', CommonITILActor::REQUESTER, 11], ['user', CommonITILActor::ASSIGN, 7]];
ConcurrencyGuard::onPreActorMutation($observer2);
$dbActors[] = ['user', CommonITILActor::OBSERVER, 7];
$dbRow['date_mod'] = '2026-12-08 19:09:30';
$dbRow['users_id_lastupdater'] = 7;
$tLegacyBad = new Ticket($dbRow);
$tLegacyBad->input = ['id' => 42, 'priority' => 3, '_glpi_rt_date_mod' => '2026-12-08 19:00:00'];
ConcurrencyGuard::onPreUpdate($tLegacyBad);
check($tLegacyBad->input === false, 'legacy form without state + prior concurrent edit is refused');
check(str_contains(Session::$messages[0][0] ?? '', 'bob'), 'legacy form conflict blames Bob');

// 8. Multiple same-request actor mutations keep the initial write-once baseline.
ConcurrencyGuard::reset();
Session::$messages = [];
$dbRow = [
    'id'                   => 42,
    'status'               => 2,
    'priority'             => 3,
    'date_mod'             => '2026-12-08 19:00:00',
    'users_id_lastupdater' => 7,
];
$dbActors = [['user', CommonITILActor::REQUESTER, 11], ['user', CommonITILActor::ASSIGN, 7]];
ConcurrencyGuard::onPreActorMutation($observer2); // captures initial baseline (2 actors)
$dbActors[] = ['user', CommonITILActor::OBSERVER, 7];
$dbRow['date_mod'] = '2026-12-08 19:10:00';
ConcurrencyGuard::onPreActorMutation($delActor); // must NOT overwrite baseline with post-add state
$dbActors = [['user', CommonITILActor::REQUESTER, 11], ['user', CommonITILActor::OBSERVER, 7]];
$dbRow['date_mod'] = '2026-12-08 19:10:01';
$tMulti = new Ticket($dbRow);
$tMulti->input = [
    'id'                => 42,
    'groups_id'         => 3,
    '_glpi_rt_date_mod' => '2026-12-08 19:00:00',
    '_glpi_rt_state'    => $escState,
];
ConcurrencyGuard::onPreUpdate($tMulti);
check($tMulti->input === ['id' => 42, 'groups_id' => 3], 'multiple same-request actor mutations preserve initial write-once baseline');

// 9. Fail-closed when readCanonicalRow() returns null during onPreActorMutation.
ConcurrencyGuard::reset();
Session::$messages = [];
ConcurrencyGuard::$rowReader = static fn(): ?array => null;
ConcurrencyGuard::onPreActorMutation($observer2);
$tNullRow = new Ticket([
    'id'                   => 42,
    'status'               => 2,
    'priority'             => 5,
    'date_mod'             => '2026-12-08 19:11:00',
    'users_id_lastupdater' => 9,
]);
$tNullRow->input = [
    'id'                => 42,
    'priority'          => 3,
    '_glpi_rt_date_mod' => '2026-12-08 19:00:00',
    '_glpi_rt_state'    => $escState,
];
ConcurrencyGuard::onPreUpdate($tNullRow);
check($tNullRow->input === false, 'missing canonical row during actor pre-hook fails closed on stale form');

// 10. Aborted actor mutation ($actor->input === false) and disabled parent itemtype skip DB lookups.
ConcurrencyGuard::reset();
$rowReads = 0;
ConcurrencyGuard::$rowReader = static function () use (&$rowReads): ?array {
    $rowReads++;
    return null;
};
$aborted = new Ticket_User(['tickets_id' => 42]);
$aborted->input = false;
ConcurrencyGuard::onPreActorMutation($aborted);
check($rowReads === 0, 'aborted actor mutation ($input === false) skips baseline lookup');

Config::$values = ['enabled_itemtypes' => '["Change"]'];
\GlpiPlugin\Realtime\Settings::reset();
ConcurrencyGuard::onPreActorMutation($observer2);
check($rowReads === 0, 'disabled parent itemtype skips baseline lookup');
Config::$values = [];
\GlpiPlugin\Realtime\Settings::reset();

// 11. Cross-request (second tab) after RequestState::reset(): still refused!
\GlpiPlugin\Realtime\RequestState::reset();
Session::$messages = [];
$dbRow['date_mod'] = '2026-12-08 19:12:00';
$dbRow['priority'] = 5;
$tStaleTab = new Ticket($dbRow);
$tStaleTab->input = [
    'id'                => 42,
    'priority'          => 3,
    '_glpi_rt_date_mod' => '2026-12-08 19:00:00',
    '_glpi_rt_state'    => $escState,
];
ConcurrencyGuard::onPreUpdate($tStaleTab);
check($tStaleTab->input === false, 'subsequent request after RequestState::reset() still refuses stale form');

ConcurrencyGuard::$actorReader = null;
ConcurrencyGuard::$rowReader = null;

// --- Hot-path SQL elimination & Access::allowed() alignment -----------------------------
// 12. Normal web POST without _glpi_rt_date_mod (e.g. followup/task/actor add) skips baseline DB queries.
ConcurrencyGuard::reset();
$reads = 0;
ConcurrencyGuard::$rowReader = static function () use (&$reads, &$dbRow): ?array {
    $reads++;
    return $dbRow;
};
ConcurrencyGuard::$actorReader = static function () use (&$reads, &$dbActors): array {
    $reads++;
    return $dbActors;
};
$savedPost = $_POST;
$savedMethod = $_SERVER['REQUEST_METHOD'] ?? null;
$_SERVER['REQUEST_METHOD'] = 'POST';
$_POST = ['add' => '1', 'tickets_id' => '42', 'content' => 'New followup'];
$obsHot = new Ticket_User();
$obsHot->input = ['tickets_id' => 42, 'users_id' => 7, 'type' => CommonITILActor::OBSERVER];
ConcurrencyGuard::onPreActorMutation($obsHot);
$tProgHot = new Ticket($dbRow);
$tProgHot->input = ['id' => 42, 'status' => 4];
ConcurrencyGuard::onPreUpdate($tProgHot);
check($reads === 0, 'non-form POST without _glpi_rt_date_mod skips baseline lookups (0 SQL)');

// 13. Serialized plugin POST (e.g. escalade ticket_details containing _glpi_rt_date_mod) DOES capture baseline.
ConcurrencyGuard::reset();
$reads = 0;
$_POST = ['ticket_details' => 'id=42&_glpi_rt_date_mod=2026-12-08+19%3A00%3A00&_glpi_rt_state=' . $escState];
ConcurrencyGuard::onPreActorMutation($obsHot);
check($reads === 2, 'POST carrying _glpi_rt_date_mod in serialized payload captures baseline');

// 14. Non-POST HTTP methods (GET, PUT, PATCH, DELETE — e.g. GLPI REST API) skip baseline capture even when $_POST is empty.
foreach (['GET', 'HEAD', 'OPTIONS', 'PUT', 'PATCH', 'DELETE'] as $httpMethod) {
    ConcurrencyGuard::reset();
    $reads = 0;
    $_POST = [];
    $_SERVER['REQUEST_METHOD'] = $httpMethod;
    ConcurrencyGuard::onPreActorMutation($obsHot);
    ConcurrencyGuard::onPreUpdate($tProgHot);
    check($reads === 0, "HTTP {$httpMethod} skips baseline lookups");
}
$_POST = $savedPost;
if ($savedMethod === null) {
    unset($_SERVER['REQUEST_METHOD']);
} else {
    $_SERVER['REQUEST_METHOD'] = $savedMethod;
}

// 15. User without Access::allowed() skips baseline capture and concurrency refusal.
ConcurrencyGuard::reset();
$reads = 0;
$savedUid = Session::$uid;
$savedProfile = $_SESSION['glpiactiveprofile'] ?? null;
$savedLookup = \GlpiPlugin\Realtime\Access::$lookup;
Session::$uid = 7;
$_SESSION['glpiactiveprofile'] = ['id' => 5];
\GlpiPlugin\Realtime\Access::$lookup = static fn(): int => 0;
\GlpiPlugin\Realtime\Access::reset();
ConcurrencyGuard::onPreActorMutation($obsHot);
check($reads === 0, 'user without plugin access skips baseline lookup');
Session::$messages = [];
$tNoAccess = new Ticket([
    'id'                   => 42,
    'status'               => 2,
    'priority'             => 5,
    'date_mod'             => '2026-12-08 19:20:00',
    'users_id_lastupdater' => 9,
]);
$tNoAccess->input = [
    'id'                => 42,
    'priority'          => 3,
    '_glpi_rt_date_mod' => '2026-12-08 19:00:00',
    '_glpi_rt_state'    => $escState,
];
ConcurrencyGuard::onPreUpdate($tNoAccess);
check($tNoAccess->input === ['id' => 42, 'priority' => 3], 'user without plugin access is not blocked by concurrency guard');
Session::$uid = $savedUid;
if ($savedProfile === null) {
    unset($_SESSION['glpiactiveprofile']);
} else {
    $_SESSION['glpiactiveprofile'] = $savedProfile;
}
\GlpiPlugin\Realtime\Access::$lookup = $savedLookup;
\GlpiPlugin\Realtime\Access::reset();

// 16. Real runtime on CLI/cron (no test overrides, real DBmysql double) skips baseline SQL.
if (!class_exists('DBmysql')) {
    class DBmysql {}
}
ConcurrencyGuard::reset();
ConcurrencyGuard::$actorReader = null;
ConcurrencyGuard::$rowReader = null;
$cliDbQueries = 0;
$GLOBALS['DB'] = new class ($cliDbQueries) extends DBmysql {
    public function __construct(private int &$queries)
    {
    }

    public function request(array $criteria): object
    {
        $this->queries++;
        return new class {
            public function current(): ?array
            {
                return ['id' => 42, 'date_mod' => '2026-12-08 19:00:00'];
            }
        };
    }
};
ConcurrencyGuard::onPreActorMutation($obsHot);
ConcurrencyGuard::onPreUpdate($tProgHot);
unset($GLOBALS['DB']);
check($cliDbQueries === 0, 'CLI/cron runtime executes 0 baseline SQL queries');

exit($GLOBALS['failures'] === 0 ? 0 : 1);
