<?php

/**
 * Alerts of tickets nearing or past their time to resolve (InboxAlerts::slaAlerts, the
 * "slaalert" cron task): who, when, once.
 * php -d extension=igbinary -d extension=redis plugin/tests/sla_test.php
 */

declare(strict_types=1);

require __DIR__ . '/bootstrap.php';

use GlpiPlugin\Realtime\Events;
use GlpiPlugin\Realtime\Inbox;
use GlpiPlugin\Realtime\InboxAlerts;
use GlpiPlugin\Realtime\InboxBuffer;
use GlpiPlugin\Realtime\InboxPreferences;
use GlpiPlugin\Realtime\Settings;

if (!class_exists('CronTask')) {
    final class CronTask
    {
        public int $volume = 0;

        public function addVolume(int $volume): void
        {
            $this->volume += $volume;
        }
    }
}

if (!defined('DAY_TIMESTAMP')) {
    define('DAY_TIMESTAMP', 86400);
}
Events::$autoFlush = false;
Session::$uid = 7; // a cron run inside someone's web request: they are warned too
$dir = new FakeDirectory();
Inbox::$directory = $dir;
$prefs = [];
InboxPreferences::$reader = static function (int $uid) use (&$prefs): array {
    return $prefs[$uid] ?? [];
};
const A = CommonITILActor::ASSIGN;
const R = CommonITILActor::REQUESTER;
$now = 1_800_000_000;

/** One cron run: the notifications it adds, as "uid ticket event channel". */
$run = static function () use ($now, &$prefs): array {
    Inbox::reset();
    InboxAlerts::slaAlerts($now);
    $out = [];
    foreach (InboxBuffer::pendingRows() as $r) {
        $out[] = "{$r['users_id']} {$r['itemtype']}:{$r['items_id']} {$r['event']} {$r['channel']}";
    }
    sort($out);
    Inbox::reset();
    return $out;
};

$dir->actors['Ticket:1'] = [
    7  => ['channel' => 'direct', 'types' => [A]],   // assigned (and the session's user)
    11 => ['channel' => 'direct', 'types' => [R]],   // requester: never
    21 => ['channel' => 'group', 'types' => [A]],    // assigned group
];
$dir->actors['Ticket:2'] = [13 => ['channel' => 'direct', 'types' => [A]]];
$dir->actors['Ticket:3'] = [13 => ['channel' => 'direct', 'types' => [A]]];
$dir->actors['Ticket:4'] = [13 => ['channel' => 'direct', 'types' => [A]]];
$dir->due = [
    1 => $now + 45 * 60,          // in 45 min: within the default hour
    2 => $now + 3 * 3600,         // in 3 h: only for whoever chose 4 h
    3 => $now - 600,              // 10 min late
    4 => $now - 2 * DAY_TIMESTAMP, // late for days: an old backlog, not announced
];

check($run() === [
    '13 Ticket:3 ttr_late direct',
    '21 Ticket:1 ttr_soon group',
    '7 Ticket:1 ttr_soon direct',
], 'assignees only (direct and group), within an hour by default; late tickets; not the old backlog');

$prefs[13] = ['sla_alert' => '240'];
check(in_array('13 Ticket:2 ttr_soon direct', $run(), true), '4 h before when chosen');
$prefs[21] = ['sla_alert' => '0'];
check(!in_array('21 Ticket:1 ttr_soon group', $run(), true), 'never when turned off');
$prefs[7] = ['sla_alert' => '30'];
check(!in_array('7 Ticket:1 ttr_soon direct', $run(), true), 'not yet with 30 min');
$prefs = [];

// Once: a notification already there (same event and time to resolve) is not repeated.
$detail = json_encode(['ttr' => $dir->due[1]]);
$dir->notifiedRows = [['Ticket', 1, 'ttr_soon', $detail, 7]];
$res = $run();
check(!in_array('7 Ticket:1 ttr_soon direct', $res, true) && in_array('21 Ticket:1 ttr_soon group', $res, true), 'once per user');
// A new time to resolve (the SLA changed) warns again.
$dir->due[1] = $now + 50 * 60;
check(in_array('7 Ticket:1 ttr_soon direct', $run(), true), 'again after a new time to resolve');
$dir->notifiedRows = [];

// The rows carry the time to resolve; nothing is announced for tickets not due.
Inbox::reset();
InboxAlerts::slaAlerts($now);
$rows = InboxBuffer::pendingRows();
check(json_decode((string) $rows[0]['detail'], true) === ['ttr' => $dir->due[(int) $rows[0]['items_id']]], 'detail: the time to resolve');
Inbox::reset();
$dir->due = [];
check($run() === [], 'no ticket due: nothing');

// Published without author: the server withholds a notification from its author, and
// the cron task may run inside rt-7's own request.
$msgs = array_map(fn($m) => json_decode($m, true), Events::notices(['id' => 7, 'name' => 'Seven'], [
    ['Ticket:1', 'ttr_soon', [7, 21], false],
    ['Ticket:5', 'assigned', [7, 13], false],
]));
$byKind = [];
foreach ($msgs as $m) {
    foreach ($m['notify'] as $n) {
        $byKind[$n['kind']] = $m['by']['id'];
    }
}
check($byKind === ['ttr_soon' => 0, 'assigned' => 7], 'alerts published by GLPI (id 0), other notifications by their author');
$msgs = array_map(fn($m) => json_decode($m, true), Events::notices(['id' => 7, 'name' => 'Seven'], [
    ['Ticket:1', 'planning_recall', [7], false],
    ['Ticket:1', 'validation_reminder', [7], false],
]));
check($msgs !== [] && array_unique(array_map(fn($m) => $m['by']['id'], $msgs)) === [0], 'planning and approval reminders: by GLPI too, the user is told even in their own request');

// --- Planning reminders of tasks (GLPI's "Reminder" on a task) -------------------------------------------------
$rows = static function (callable $fn): array {
    Inbox::reset();
    $fn();
    $out = [];
    foreach (InboxBuffer::pendingRows() as $r) {
        $out[] = "{$r['users_id']} {$r['itemtype']}:{$r['items_id']} {$r['event']} {$r['channel']} {$r['detail']}";
    }
    sort($out);
    Inbox::reset();
    return $out;
};
$dir->recalls = [
    ['users_id' => 7, 'itemtype' => 'Ticket', 'items_id' => 1, 'when' => $now - 120, 'task' => 'TicketTask:3'],
    ['users_id' => 13, 'itemtype' => 'ProjectTask', 'items_id' => 4, 'when' => $now - 60, 'task' => 'ProjectTask:4'],
    ['users_id' => 13, 'itemtype' => 'Ticket', 'items_id' => 2, 'when' => $now + 600, 'task' => 'TicketTask:5'],            // not yet
    ['users_id' => 13, 'itemtype' => 'Ticket', 'items_id' => 2, 'when' => $now - 2 * DAY_TIMESTAMP, 'task' => 'TicketTask:6'], // long gone
];
$r1 = '{"when":' . ($now - 120) . ',"task":"TicketTask:3"}';
check($rows(fn() => InboxAlerts::planningRecalls($now)) === [
    "13 ProjectTask:4 planning_recall direct {\"when\":" . ($now - 60) . ",\"task\":\"ProjectTask:4\"}",
    "7 Ticket:1 planning_recall direct $r1",
], 'reminders whose time came, to whoever set them (even the session\'s user), on the ticket or the project task; not the future, not the old backlog');
$dir->notifiedRows = [['Ticket', 1, 'planning_recall', $r1, 7]];
check(count($rows(fn() => InboxAlerts::planningRecalls($now))) === 1, 'once per reminder');
// GLPI's own alerts: no author, whoever's request ran the task (GLPI's internal mode).
Inbox::reset();
InboxAlerts::planningRecalls($now);
$actors = array_column(InboxBuffer::pendingRows(), 'actor_users_id');
check($actors !== [] && array_unique($actors) === [0] && count($actors) === count(InboxBuffer::pendingRows()), 'reminders have no author: stored as GLPI\'s (0), not the session\'s user');
Inbox::reset();
$dir->notifiedRows = [];
$dir->recalls = [];

// --- Approval reminders (the entity's "Approval reminder" interval) ----------------------------------------------
$dir->groups[9] = [70, 71];
$dir->validations = [
    ['id' => 1, 'itemtype' => 'Ticket', 'items_id' => 1, 'submitted' => $now - 3 * 3600, 'interval' => 7200, 'target_type' => 'User', 'target_id' => 72],
    ['id' => 2, 'itemtype' => 'Change', 'items_id' => 3, 'submitted' => $now - 25 * 3600, 'interval' => 86400, 'target_type' => 'Group', 'target_id' => 9],
    ['id' => 3, 'itemtype' => 'Ticket', 'items_id' => 2, 'submitted' => $now - 3600, 'interval' => 7200, 'target_type' => 'User', 'target_id' => 73],   // not yet
    ['id' => 4, 'itemtype' => 'Ticket', 'items_id' => 2, 'submitted' => $now - 50 * 3600, 'interval' => 7 * 86400, 'target_type' => 'User', 'target_id' => 74], // not yet either
];
check($rows(fn() => InboxAlerts::validationReminders($now)) === [
    '70 Change:3 validation_reminder group {"validation":2,"n":1}',
    '71 Change:3 validation_reminder group {"validation":2,"n":1}',
    '72 Ticket:1 validation_reminder direct {"validation":1,"n":1}',
], 'approvers of approvals waiting longer than the interval (user, or the group\'s members); not before');
$dir->notifiedRows = [['Ticket', 1, 'validation_reminder', '{"validation":1,"n":1}', 72]];
check(!in_array('72 Ticket:1 validation_reminder direct {"validation":1,"n":1}', $rows(fn() => InboxAlerts::validationReminders($now)), true), 'once per interval');
check(in_array('72 Ticket:1 validation_reminder direct {"validation":1,"n":2}', $rows(fn() => InboxAlerts::validationReminders($now + 3600)), true), 'again after another interval');
$dir->validations = [['id' => 5, 'itemtype' => 'Ticket', 'items_id' => 1, 'submitted' => $now - 30 * 86400, 'interval' => 7 * 86400 + 3600, 'target_type' => 'User', 'target_id' => 72]];
check($rows(fn() => InboxAlerts::validationReminders($now)) === [], 'the last interval ended days ago: the backlog is not announced at once');
$dir->validations = [['id' => 6, 'itemtype' => 'Ticket', 'items_id' => 1, 'submitted' => $now - 3 * 3600, 'interval' => 0, 'target_type' => 'User', 'target_id' => 72]];
check($rows(fn() => InboxAlerts::validationReminders($now)) === [], 'no interval: never');
$dir->validations = [];
$dir->notifiedRows = [];

// --- Batched notifiedBatch() & actorsBatch() lookups (zero N+1 queries) ------------------------
$dir->due = [1 => $now + 45 * 60, 3 => $now - 600];
$dir->notifiedBatchCalls = 0;
$dir->actorsCalls = 0;
$dir->actorsBatchCalls = 0;
$run();
check($dir->notifiedBatchCalls === 1, 'slaAlerts batches notified lookup in a single call (' . $dir->notifiedBatchCalls . ')');
check($dir->actorsBatchCalls === 1 && $dir->actorsCalls === 0, 'slaAlerts batches actor lookup via actorsBatch() (batch=' . $dir->actorsBatchCalls . ', single=' . $dir->actorsCalls . ')');
$dir->due = [];

$dir->recalls = [
    ['users_id' => 7, 'itemtype' => 'Ticket', 'items_id' => 1, 'when' => $now - 120, 'task' => 'TicketTask:3'],
    ['users_id' => 13, 'itemtype' => 'ProjectTask', 'items_id' => 4, 'when' => $now - 60, 'task' => 'ProjectTask:4'],
];
$dir->notifiedBatchCalls = 0;
$rows(fn() => InboxAlerts::planningRecalls($now));
check($dir->notifiedBatchCalls === 1, 'planningRecalls batches notified lookup in a single call (' . $dir->notifiedBatchCalls . ')');
$dir->recalls = [];

$dir->validations = [
    ['id' => 1, 'itemtype' => 'Ticket', 'items_id' => 1, 'submitted' => $now - 3 * 3600, 'interval' => 7200, 'target_type' => 'User', 'target_id' => 72],
    ['id' => 2, 'itemtype' => 'Change', 'items_id' => 3, 'submitted' => $now - 25 * 3600, 'interval' => 86400, 'target_type' => 'Group', 'target_id' => 9],
    ['id' => 3, 'itemtype' => 'Change', 'items_id' => 4, 'submitted' => $now - 26 * 3600, 'interval' => 86400, 'target_type' => 'Group', 'target_id' => 9],
];
$dir->notifiedBatchCalls = 0;
$dir->groupMembersCalls = 0;
$rows(fn() => InboxAlerts::validationReminders($now));
check($dir->notifiedBatchCalls === 1, 'validationReminders batches notified lookup in a single call (' . $dir->notifiedBatchCalls . ')');
check($dir->groupMembersCalls === 1, 'validationReminders memoizes repeated groupMembers() calls (' . $dir->groupMembersCalls . ')');

// --- feature_bell=0 short-circuits cronSlaalert ------------------------------------------------
Config::$values = ['feature_bell' => '0'];
Settings::reset();
$dir->due = [1 => $now + 45 * 60];
$dir->notifiedBatchCalls = 0;
$task = new CronTask();
check(Inbox::cronSlaalert($task) === 0, 'cronSlaalert returns 0 when feature_bell is disabled');
check($task->volume === 0 && $dir->notifiedBatchCalls === 0 && InboxBuffer::pendingRows() === [], 'cronSlaalert skips alert queries when feature_bell is disabled');
Config::$values = [];
Settings::reset();
$dir->due = [];
$dir->validations = [];

exit($GLOBALS['failures'] === 0 ? 0 : 1);
