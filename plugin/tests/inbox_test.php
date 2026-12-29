<?php

/**
 * Who gets a notification (rules ported from Notifier+), and the bell's queues.
 * php -d extension=igbinary -d extension=redis plugin/tests/inbox_test.php
 */

declare(strict_types=1);

require __DIR__ . '/bootstrap.php';

use GlpiPlugin\Realtime\Events;
use GlpiPlugin\Realtime\Inbox;
use GlpiPlugin\Realtime\InboxBuffer;
use GlpiPlugin\Realtime\InboxMerge;
use GlpiPlugin\Realtime\InboxPreferences;
use GlpiPlugin\Realtime\InboxRecorder;
use GlpiPlugin\Realtime\InboxView;
use GlpiPlugin\Realtime\SharedRead as SR;

Events::$autoFlush = false;
Session::$uid = 7; // the author of every change below
$dir = new FakeDirectory();
Inbox::$directory = $dir;
$written = [];
InboxBuffer::$writer = static function (array $rows, array $cleanups) use (&$written): void {
    $written = ['rows' => $rows, 'cleanups' => $cleanups];
};

const R = CommonITILActor::REQUESTER;
const A = CommonITILActor::ASSIGN;
const O = CommonITILActor::OBSERVER;

$dir->actors['Ticket:5'] = [
    7  => ['channel' => 'direct', 'types' => [A]],  // the author
    11 => ['channel' => 'direct', 'types' => [R]],
    12 => ['channel' => 'direct', 'types' => [O]],
    13 => ['channel' => 'direct', 'types' => [A]],
    21 => ['channel' => 'group', 'types' => [A]],   // assigned group
    22 => ['channel' => 'group', 'types' => [A]],
    23 => ['channel' => 'group', 'types' => [R]],   // requester group
];
$dir->others[0] = [30, 13];
$dir->privateViewers['followup:0'] = [13, 21];
$dir->privateViewers['task:0'] = [13, 21];
$dir->privateViewers['validation:Ticket:0'] = [13, 21];

/** Runs one "request": the hooks, then the end-of-request flush. Returns [rows, pushes]. */
function request(callable $hooks): array
{
    global $written;
    $written = ['rows' => [], 'cleanups' => []];
    $hooks();
    $pushes = InboxBuffer::flush();
    return [$written['rows'], $pushes, $written['cleanups']];
}

/** "uid:event:channel" for each row, sorted. */
function summary(array $rows): array
{
    $out = array_map(fn($r) => "{$r['users_id']}:{$r['event']}:{$r['channel']}", $rows);
    sort($out);
    return $out;
}

// --- Followups --------------------------------------------------------------------------
// Ticket:5 has direct technician 13 assigned: by default (notify_group_assigned = false),
// group-only members (21, 22, 23) stop receiving ordinary activity once a technician took it.
[$rows, $pushes] = request(fn() => Events::onAdd(new ITILFollowup(['id' => 1, 'itemtype' => 'Ticket', 'items_id' => 5, 'is_private' => 0])));
check(summary($rows) === [
    '11:commented:direct', '12:commented:direct', '13:commented:direct', '30:commented:other',
], 'public followup on assigned ticket: direct actors + others, group members silenced by default');
check($pushes === [['Ticket:5', 'commented', [11, 12, 13, 30], false]], 'one live push per item and event');

[$rows] = request(fn() => Events::onAdd(new ITILFollowup(['id' => 2, 'itemtype' => 'Ticket', 'items_id' => 5, 'is_private' => 1])));
check(summary($rows) === ['13:commented:direct'], 'private followup on assigned ticket: direct assigned technician only by default');

// Group-only ticket (no direct technician assigned yet): group members still receive updates.
$dir->actors['Ticket:55'] = [
    11 => ['channel' => 'direct', 'types' => [R]],
    21 => ['channel' => 'group', 'types' => [A]],
    22 => ['channel' => 'group', 'types' => [A]],
];
[$rows] = request(fn() => Events::onAdd(new ITILFollowup(['id' => 3, 'itemtype' => 'Ticket', 'items_id' => 55, 'is_private' => 0])));
check(summary($rows) === ['11:commented:direct', '13:commented:other', '21:commented:group', '22:commented:group', '30:commented:other'], 'group-only ticket: group members receive followups until a technician takes it');

// Opt-in notify_group_assigned = true: user 21 keeps receiving group activity even when 13 is assigned.
InboxPreferences::$reader = static fn(int $u): array => $u === 21 ? ['notify_group_assigned' => true] : [];
InboxPreferences::reset();
[$rows] = request(fn() => Events::onAdd(new ITILFollowup(['id' => 4, 'itemtype' => 'Ticket', 'items_id' => 5, 'is_private' => 1])));
check(summary($rows) === ['13:commented:direct', '21:commented:group'], 'opt-in notify_group_assigned=true restores group notifications after assignment');
InboxPreferences::$reader = null;
InboxPreferences::reset();

// Preferences validation for notify_group_assigned and alert_level.
$cleaned = InboxPreferences::clean(['notify_group_assigned' => '1', 'alert_level' => 'important']);
check($cleaned['notify_group_assigned'] === true && $cleaned['alert_level'] === 'important', 'notify_group_assigned and alert_level validated');
check(InboxPreferences::clean(['alert_level' => 'invalid'])['alert_level'] === 'all', 'unknown alert_level falls back to all');

// --- Creation -------------------------------------------------------------------------------
$dir->technicians[3] = [40, 41, 7];
[$rows, $pushes] = request(fn() => Events::onAdd(new Ticket(['id' => 6, 'entities_id' => 3])));
check($rows === [], 'unassigned ticket: no row per technician (listed when the bell is read)');
check($pushes === [['Ticket:6', 'created', [40, 41], false]], 'but every technician of the entity is told live');

$dir->actors['Ticket:8'] = [11 => ['channel' => 'direct', 'types' => [R]], 13 => ['channel' => 'direct', 'types' => [A]]];
[$rows] = request(function () {
    Events::onAdd(new Ticket_User(['tickets_id' => 8, 'users_id' => 13, 'type' => A]));
    Events::onAdd(new Ticket(['id' => 8, 'entities_id' => 0]));
});
check(summary($rows) === ['11:created:direct', '13:assigned:direct'], 'created with an assignee: "assigned" supersedes "created"');

// --- Ticket updates ---------------------------------------------------------------------------
[$rows] = request(fn() => Events::onUpdate(new Ticket(['id' => 5, 'status' => 4], ['status', 'date_mod'])));
check(count($rows) === 4 && $rows[0]['event'] === 'status_changed' && $rows[0]['detail'] === '{"status":4}', 'status change with the new status');
[$rows] = request(fn() => Events::onUpdate(new Ticket(['id' => 5], ['priority', 'date_mod', 'urgency'])));
check($rows[0]['event'] === 'updated' && json_decode($rows[0]['detail'], true) === ['fields' => ['priority', 'urgency']], 'watched fields only');
[$rows] = request(fn() => Events::onUpdate(new Ticket(['id' => 5], ['date_mod', 'actiontime'])));
check($rows === [], 'nothing worth telling');
$dir->technicians[9] = [60];
[$rows, $pushes] = request(fn() => Events::onUpdate(new Ticket(['id' => 6, 'entities_id' => 9], ['entities_id'])));
check($pushes === [['Ticket:6', 'transferred', [60], false]], 'unassigned ticket moved: technicians of the new entity');
[$rows] = request(fn() => Events::onUpdate(new Ticket(['id' => 5, 'entities_id' => 9], ['entities_id'])));
check(in_array('13:transferred:direct', summary($rows), true), 'assigned ticket moved: its actors');

// --- Solutions ---------------------------------------------------------------------------------
[$rows] = request(fn() => Events::onAdd(new ITILSolution(['id' => 3, 'itemtype' => 'Ticket', 'items_id' => 5])));
check(count($rows) === 4 && $rows[0]['event'] === 'solution', 'solution: direct actors and others');
[$rows] = request(function () {
    Events::onUpdate(new ITILSolution(['id' => 3, 'itemtype' => 'Ticket', 'items_id' => 5, 'status' => CommonITILValidation::REFUSED], ['status']));
    Events::onUpdate(new Ticket(['id' => 5, 'status' => 2], ['status']));
});
$s = summary($rows);
check(in_array('13:solution_refused:direct', $s, true) && !in_array('13:status_changed:direct', $s, true), 'refused solution: technicians, instead of the status change');
check(in_array('11:status_changed:direct', $s, true), 'the requester still sees the status change');

// --- Validations -------------------------------------------------------------------------------
$dir->groups[9] = [70, 71, 7];
[$rows] = request(fn() => Events::onAdd(new TicketValidation(['id' => 4, 'tickets_id' => 5, 'itemtype_target' => 'Group', 'items_id_target' => 9, 'status' => 2])));
check(summary($rows) === ['70:validation_asked:group', '71:validation_asked:group'], 'approval asked to a group');
[$rows] = request(fn() => Events::onAdd(new TicketValidation(['id' => 5, 'tickets_id' => 5, 'itemtype_target' => 'User', 'items_id_target' => 72])));
check(summary($rows) === ['72:validation_asked:direct'], 'approval asked to a user');
[$rows] = request(fn() => Events::onUpdate(new TicketValidation(['id' => 4, 'tickets_id' => 5, 'users_id' => 14, 'status' => CommonITILValidation::ACCEPTED], ['status'])));
check(
    summary($rows) === ['13:validation_done:direct', '14:validation_done:direct'] && $rows[0]['detail'] === '{"status":3}',
    'approval answered: assigned technicians and validation requester only (never self-service requester/observer)'
);
[$rows] = request(fn() => Events::onUpdate(new TicketValidation(['id' => 4, 'tickets_id' => 5, 'status' => CommonITILValidation::WAITING], ['comment_validation'])));
check($rows === [], 'other approval edits: nothing');

// --- Tasks ----------------------------------------------------------------------------------------
[$rows] = request(fn() => Events::onAdd(new TicketTask(['id' => 6, 'tickets_id' => 5, 'is_private' => 1, 'users_id_tech' => 50])));
check(summary($rows) === ['13:task_added:direct', '50:task_added:direct'], 'private task: direct assignee and task technician');
[$rows] = request(fn() => Events::onUpdate(new TicketTask(['id' => 6, 'tickets_id' => 5, 'users_id_tech' => 51], ['users_id_tech'])));
check(summary($rows) === ['51:task_added:direct'], 'task given to another technician');

// --- Actors ---------------------------------------------------------------------------------------------
$dir->groups[4] = [80, 81];
[$rows] = request(fn() => Events::onAdd(new Group_Ticket(['tickets_id' => 5, 'groups_id' => 4, 'type' => A])));
check(summary($rows) === ['80:assigned:group', '81:assigned:group'], 'group assigned: its members');
[$rows] = request(fn() => Events::onAdd(new Ticket_User(['tickets_id' => 5, 'users_id' => 82, 'type' => O])));
check(summary($rows) === ['82:actor_added:direct'] && $rows[0]['detail'] === '{"role":"observer"}', 'observer added: told, with the role');
[$rows] = request(fn() => Events::onAdd(new Group_Ticket(['tickets_id' => 5, 'groups_id' => 4, 'type' => R])));
check(summary($rows) === ['80:actor_added:group', '81:actor_added:group'] && $rows[0]['detail'] === '{"role":"requester"}', 'requester group added: its members');
[$rows] = request(fn() => Events::onAdd(new Ticket_User(['tickets_id' => 5, 'users_id' => 7, 'type' => R])));
check($rows === [], 'adding oneself: nothing');
[$rows] = request(fn() => Events::onUpdate(new Ticket_User(['tickets_id' => 5, 'users_id' => 82, 'type' => O], ['use_notification'])));
check($rows === [], 'actor link edited (not its role): nothing');
$dir->actors['Ticket:10'] = [83 => ['channel' => 'direct', 'types' => [O]], 13 => ['channel' => 'direct', 'types' => [A]]];
[$rows] = request(function () {
    Events::onAdd(new Ticket(['id' => 10, 'entities_id' => 0]));
    Events::onAdd(new Ticket_User(['tickets_id' => 10, 'users_id' => 83, 'type' => O]));
});
check(!in_array('83:actor_added:direct', summary($rows), true) && in_array('83:created:direct', summary($rows), true), 'observer of a new ticket: "created" says it');
$m = '<span data-user-mention="true" data-user-id="84">@Eve</span>';
[$rows] = request(function () use ($m) {
    Events::onAdd(new ITILFollowup(['id' => 9, 'itemtype' => 'Ticket', 'items_id' => 5, 'is_private' => 0, 'content' => $m]));
    Events::onAdd(new Ticket_User(['tickets_id' => 5, 'users_id' => 84, 'type' => O])); // GLPI makes the mentioned an observer
});
check(in_array('84:mentioned:direct', summary($rows), true) && !in_array('84:actor_added:direct', summary($rows), true), 'mentioned, hence observer: the mention says it');
[$rows, $pushes, $cleanups] = request(fn() => Events::onPurge(new Ticket_User(['tickets_id' => 5, 'users_id' => 90, 'type' => A])));
check($cleanups === ['Ticket:5' => [90]] && $pushes === [['', 'inbox', [90], true]], 'actor removed: their notifications on it go, their bell refreshes');
[$rows, $pushes, $cleanups] = request(fn() => Events::onPurge(new Ticket_User(['tickets_id' => 5, 'users_id' => 13, 'type' => A])));
check($cleanups === [], 'still an actor another way: kept');
[, , $cleanups] = request(fn() => Events::onUpdate(new Ticket(['id' => 5, 'is_deleted' => 1], ['is_deleted'])));
check($cleanups === ['Ticket:5' => null], 'ticket in the trash: off every bell');
[, , $cleanups] = request(function () {
    Events::onUpdate(new Ticket(['id' => 5, 'is_deleted' => 1], ['is_deleted']));
    Events::onPurge(new Ticket_User(['tickets_id' => 5, 'users_id' => 90, 'type' => A]));
});
check($cleanups === ['Ticket:5' => null], 'trashed, then an actor removed: still off every bell');
[, , $cleanups] = request(function () {
    Events::onPurge(new Ticket_User(['tickets_id' => 5, 'users_id' => 90, 'type' => A]));
    Events::onUpdate(new Ticket(['id' => 5, 'is_deleted' => 1], ['is_deleted']));
});
check($cleanups === ['Ticket:5' => null], 'an actor removed, then trashed: off every bell');

// --- Project tasks -------------------------------------------------------------------------------------
$dir->teams[3] = [91 => 'direct', 92 => 'group', 7 => 'direct'];
[$rows] = request(fn() => Events::onUpdate(new ProjectTask(['id' => 3], ['percent_done'])));
check(summary($rows) === ['91:status_changed:direct', '92:status_changed:group'], 'project task progress: its team');
[$rows] = request(fn() => Events::onAdd(new ProjectTaskTeam(['projecttasks_id' => 3, 'itemtype' => 'Group', 'items_id' => 4])));
check(summary($rows) === ['80:assigned:group', '81:assigned:group'], 'group added to a project task team');
[$rows] = request(fn() => Events::onAdd(new ProjectTask(['id' => 3])));
check(summary($rows) === ['91:created:direct', '92:created:group'], 'project task created: its team, not its author');
[$rows] = request(fn() => Events::onUpdate(new ProjectTask(['id' => 3], ['name', 'plan_end_date', 'date_mod'])));
check(summary($rows) === ['91:updated:direct', '92:updated:group'] && $rows[0]['detail'] !== null && str_contains((string) $rows[0]['detail'], 'plan_end_date'), 'project task edited: which fields');
[$rows] = request(fn() => Events::onUpdate(new ProjectTask(['id' => 3], ['date_mod'])));
check($rows === [], 'project task: other changes are not announced');
[$rows, , $cleanups] = request(fn() => Events::onPurge(new ProjectTask(['id' => 3])));
check($rows === [] && $cleanups === ['ProjectTask:3' => null], 'project task deleted: off every bell');
[$rows] = request(fn() => Events::onAdd(new ProjectTaskTeam(['projecttasks_id' => 3, 'itemtype' => 'User', 'items_id' => 93])));
check(summary($rows) === ['93:assigned:direct'], 'user added to a project task team');
[$rows, , $cleanups] = request(fn() => Events::onPurge(new ProjectTaskTeam(['projecttasks_id' => 3, 'itemtype' => 'User', 'items_id' => 93])));
check($rows === [] && $cleanups === ['ProjectTask:3' => [93]], 'removed from the team: nothing announced, stale notifications cleaned up');
$dir->groups[77] = [94, 95];
$dir->teams[3] = [94 => 'direct'];
[$rows, , $cleanups] = request(fn() => Events::onPurge(new ProjectTaskTeam(['projecttasks_id' => 3, 'itemtype' => 'Group', 'items_id' => 77])));
check($rows === [] && $cleanups === ['ProjectTask:3' => [95]], 'group removed from project task team: cleans only members no longer on the task');
$dir->teams[3] = [91 => 'direct', 92 => 'group', 7 => 'direct'];

// --- Documents -----------------------------------------------------------------------------------------------
$dir->privateViewers['document:0'] = [13];
[$rows] = request(fn() => Events::onAdd(new Document_Item(['documents_id' => 1, 'itemtype' => 'Ticket', 'items_id' => 5])));
check(count($rows) === 4 && $rows[0]['event'] === 'document_added', 'document on the ticket: direct actors and others');
[$rows] = request(fn() => Events::onAdd(new Document_Item(['documents_id' => 2, 'itemtype' => 'Ticket', 'items_id' => 5, 'is_private' => 1])));
check(summary($rows) === ['13:document_added:direct'], 'private document (GLPI 12): direct assigned technician only by default');
[$rows] = request(fn() => Events::onAdd(new Document_Item(['documents_id' => 3, 'itemtype' => 'ITILFollowup', 'items_id' => 1])));
check($rows === [], 'document of a followup: the followup says it');
[$rows] = request(fn() => Events::onAdd(new Document_Item(['documents_id' => 3, 'itemtype' => 'Computer', 'items_id' => 1])));
check($rows === [], 'document of an asset: not a bell matter');
[$rows] = request(function () {
    Events::onAdd(new ITILSolution(['id' => 8, 'itemtype' => 'Ticket', 'items_id' => 5]));
    Events::onAdd(new Document_Item(['documents_id' => 4, 'itemtype' => 'Ticket', 'items_id' => 5]));
});
check(array_unique(array_column($rows, 'event')) === ['solution'], 'document added with something else: that one says it');
[$rows] = request(fn() => Events::onPurge(new Document_Item(['documents_id' => 1, 'itemtype' => 'Ticket', 'items_id' => 5])));
check($rows === [], 'document removed: nothing');

// --- Pending reasons ----------------------------------------------------------------------------------------
$dir->pendingReasons[2] = 'Waiting for the supplier';
[$rows] = request(function () {
    Events::onAdd(new PendingReason_Item(['pendingreasons_id' => 2, 'itemtype' => 'Ticket', 'items_id' => 5]));
    Events::onAdd(new PendingReason_Item(['pendingreasons_id' => 2, 'itemtype' => 'ITILFollowup', 'items_id' => 9]));
    Events::onUpdate(new Ticket(['id' => 5, 'status' => 4], ['status']));
});
check(array_unique(array_column($rows, 'event')) === ['pending_added'] && count($rows) === 4, 'put on hold: the reason, instead of the status change (once, on the ticket)');
check($rows[0]['detail'] === '{"reason":"Waiting for the supplier"}', 'with the reason\'s name');
[$rows] = request(function () {
    Events::onPurge(new PendingReason_Item(['pendingreasons_id' => 2, 'itemtype' => 'Ticket', 'items_id' => 5]));
    Events::onAdd(new PendingReason_Item(['pendingreasons_id' => 3, 'itemtype' => 'Ticket', 'items_id' => 5]));
});
check(array_unique(array_column($rows, 'event')) === ['pending_added'] && $rows[0]['detail'] === '', 'reason replaced (GLPI deletes, then adds): one "on hold", unknown reason without a name');
[$rows] = request(function () {
    Events::onPurge(new PendingReason_Item(['pendingreasons_id' => 2, 'itemtype' => 'Ticket', 'items_id' => 5]));
    Events::onUpdate(new Ticket(['id' => 5, 'status' => 2], ['status']));
});
check(array_unique(array_column($rows, 'event')) === ['pending_removed'], 'back from hold: "pending lifted", instead of the status change');
[$rows] = request(function () {
    Events::onAdd(new ITILSolution(['id' => 9, 'itemtype' => 'Ticket', 'items_id' => 5]));
    Events::onPurge(new PendingReason_Item(['pendingreasons_id' => 2, 'itemtype' => 'Ticket', 'items_id' => 5]));
});
check(!in_array('pending_removed', array_column($rows, 'event'), true), 'solved while on hold (GLPI\'s automatic resolution): the solution says it');

[$rows] = request(fn() => Events::onUpdate(new PendingReason_Item(['pendingreasons_id' => 3, 'itemtype' => 'Ticket', 'items_id' => 5], ['pendingreasons_id'])));
$dir->pendingReasons[3] = 'Waiting for the customer';
[$rows] = request(fn() => Events::onUpdate(new PendingReason_Item(['pendingreasons_id' => 3, 'itemtype' => 'Ticket', 'items_id' => 5], ['pendingreasons_id'])));
check(array_unique(array_column($rows, 'event')) === ['pending_added'] && $rows[0]['detail'] === '{"reason":"Waiting for the customer"}', 'reason changed in place (GLPI updates it): "on hold", with the new reason');
[$rows] = request(fn() => Events::onUpdate(new PendingReason_Item(['pendingreasons_id' => 3, 'itemtype' => 'Ticket', 'items_id' => 5], ['bump_count', 'last_bump_date'])));
check($rows === [], 'its automatic followups counted: nothing');

// --- Followups and tasks edited or deleted ----------------------------------------------------------------------
[$rows] = request(fn() => Events::onUpdate(new ITILFollowup(['id' => 1, 'itemtype' => 'Ticket', 'items_id' => 5, 'is_private' => 0], ['content', 'date_mod'])));
check(count($rows) === 4 && $rows[0]['event'] === 'followup_updated', 'public followup edited: like a new one');
[$rows] = request(fn() => Events::onUpdate(new ITILFollowup(['id' => 2, 'itemtype' => 'Ticket', 'items_id' => 5, 'is_private' => 1], ['content'])));
check(summary($rows) === ['13:followup_updated:direct'], 'private followup edited: direct assigned technician only by default');
[$rows] = request(fn() => Events::onUpdate(new ITILFollowup(['id' => 1, 'itemtype' => 'Ticket', 'items_id' => 5], ['date_mod', 'timeline_position'])));
check($rows === [], 'followup touched without a change of content: nothing');
[$rows] = request(fn() => Events::onPurge(new ITILFollowup(['id' => 1, 'itemtype' => 'Ticket', 'items_id' => 5, 'is_private' => 0])));
check(count($rows) === 4 && $rows[0]['event'] === 'followup_deleted', 'followup deleted');
[$rows] = request(fn() => Events::onUpdate(new TicketTask(['id' => 6, 'tickets_id' => 5, 'is_private' => 0, 'users_id_tech' => 13], ['state'])));
check(count($rows) === 4 && $rows[0]['event'] === 'task_updated', 'task done (state): direct actors and others');
[$rows] = request(fn() => Events::onUpdate(new TicketTask(['id' => 6, 'tickets_id' => 5, 'is_private' => 0, 'users_id_tech' => 51], ['users_id_tech', 'content'])));
check(summary($rows) !== [] && in_array('51:task_added:direct', summary($rows), true) && !in_array('51:task_updated:direct', summary($rows), true), 'task given to someone and edited: "given to you" for them');
[$rows] = request(fn() => Events::onUpdate(new TicketTask(['id' => 6, 'tickets_id' => 5], ['date_mod'])));
check($rows === [], 'task touched without a change: nothing');
[$rows] = request(fn() => Events::onPurge(new TicketTask(['id' => 6, 'tickets_id' => 5, 'is_private' => 1])));
check(summary($rows) === ['13:task_deleted:direct'], 'private task deleted: direct assigned technician only by default');
[$rows, , $cleanups] = request(function () {
    Events::onPurge(new ITILFollowup(['id' => 1, 'itemtype' => 'Ticket', 'items_id' => 5]));
    Events::onPurge(new TicketTask(['id' => 6, 'tickets_id' => 5]));
    Events::onPurge(new Ticket(['id' => 5]));
});
check($rows === [] && $cleanups === ['Ticket:5' => null], 'ticket purged with its followups and tasks: no "deleted" notifications');

$edit = ['itemtype' => 'Ticket', 'channel' => 'direct', 'event' => 'task_updated'];
check(InboxView::wanted($edit, InboxPreferences::DEFAULTS), 'edits shown by default (GLPI mails them by default too)');
check(!InboxView::wanted($edit, ['notify_edits' => false] + InboxPreferences::DEFAULTS), 'unless the user turned them off');
check(InboxView::wanted(['event' => 'commented'] + $edit, ['notify_edits' => false] + InboxPreferences::DEFAULTS), 'new followups are not edits');
check(!InboxView::wanted($edit, ['notify_edits' => true, 'notify_ticket_direct' => false] + InboxPreferences::DEFAULTS), 'and the per-type choice still applies');

// --- Folding into the unread notification of the same kind (InboxMerge) ---------------------------------------
$n = static fn(string $event, array $detail = [], int $actor = 7, string $channel = 'direct') => [
    'event' => $event, 'channel' => $channel, 'detail' => $detail === [] ? '' : json_encode($detail), 'actor_users_id' => $actor,
];
$merged = static function (array $old, array $new): array {
    $d = InboxMerge::merge($old, $new);
    return $d[0] === 'update' ? ['update', $d[1]['event'], $d[1]['detail'] === '' ? [] : json_decode($d[1]['detail'], true), $d[1]['channel'], $d[1]['actor_users_id']] : $d;
};
check($merged($n('commented', [], 11), $n('commented', [], 11)) === ['update', 'commented', ['count' => 2], 'direct', 11], 'two followups of the requester: "2 new followups", one row');
check($merged($n('commented', ['count' => 2], 11), $n('commented', [], 12))[2] === ['count' => 3, 'actors' => [11, 12]], 'a third by someone else: counted, both authors named');
check($merged($n('commented', [], 11), $n('followup_updated', [], 11))[1] === 'commented' && $merged($n('commented', [], 11), $n('followup_updated', [], 11))[2] === [], 'an unread new followup edited: still one new followup');
check($merged($n('followup_updated'), $n('commented'))[1] === 'commented' && $merged($n('followup_updated'), $n('commented'))[2] === [], 'an edit, then a new one: "new followup"');
check($merged($n('task_added'), $n('task_updated'))[1] === 'task_added', 'tasks alike');
check($merged($n('task_updated'), $n('task_updated'))[2] === ['count' => 2], 'two edits: counted');
check($merged($n('updated', ['fields' => ['priority']]), $n('updated', ['fields' => ['name', 'priority']]))[2] === ['fields' => ['priority', 'name']], 'field changes: every field changed since');
check($merged($n('document_added'), $n('document_added'))[2] === ['count' => 2], 'documents: counted');
check($merged($n('status_changed', ['status' => 4, 'from' => 2]), $n('status_changed', ['status' => 2, 'from' => 4])) === ['delete'], 'status changed, then back: nothing new, the notification goes');
check($merged($n('status_changed', ['status' => 4, 'from' => 2]), $n('status_changed', ['status' => 3, 'from' => 4]))[2] === ['status' => 3, 'from' => 2], 'changed twice: the latest status, from the one the user knew');
check($merged($n('status_changed', ['status' => 4]), $n('status_changed', ['status' => 2, 'from' => 4]))[2] === ['status' => 2], 'older rows without "from": the latest status');
check($merged($n('pending_added', ['reason' => 'Supplier']), $n('pending_removed')) === ['delete'], 'put on hold and lifted before reading: nothing new');
check($merged($n('pending_removed'), $n('pending_added')) === ['delete'], 'and the reverse');
check($merged($n('pending_added', ['reason' => 'A']), $n('pending_added', ['reason' => 'B']))[2] === ['reason' => 'B'], 'another reason: the latest');
check($merged($n('actor_added', ['role' => 'observer']), $n('actor_added', ['role' => 'requester'])) === ['insert'], 'observer, then requester: two news');
check($merged($n('commented', [], 11, 'other'), $n('commented', [], 11, 'direct'))[3] === 'direct', 'the most personal channel');
check($merged($n('commented'), $n('task_added')) === ['insert'], 'different families: separate');
check($merged($n('commented', ['count' => 5, 'actors' => [2, 3, 4, 5, 6]]), $n('commented', [], 2))[2]['actors'] === [3, 4, 5, 6, 2], 'an author acting again moves last');
$five = $merged($n('commented', ['count' => 6, 'actors' => [3, 4, 5, 6, 2]]), $n('commented', [], 7))[2]['actors'];
check($five === [4, 5, 6, 2, 7], 'the latest five authors, the most recent kept');
foreach (['validation_asked', 'assigned', 'mentioned', 'solution', 'solution_refused', 'ttr_soon', 'planning_recall', 'validation_reminder', 'created', 'transferred'] as $e) {
    check(InboxMerge::family($e) === [], "$e: never folded (each asks for something, or comes once)");
}
check(InboxMerge::family('commented') === ['commented', 'followup_updated'], 'the rows a followup folds into');
check($merged($n('ttr_soon'), $n('ttr_soon')) === ['insert'], 'not folded, whatever the old row');

// A change undone: the writer cancels it; the user's bell refreshes without a ring.
$t = new Ticket(['id' => 5, 'status' => 2], ['status']);
$t->oldvalues = ['status' => 4];
Inbox::reset();
Events::onUpdate($t);
$pushes = InboxBuffer::flush(static fn(array $rows) => array_keys(array_filter($rows, static fn($r) => $r['users_id'] === 11)));
check(in_array(['', 'inbox', [11], true], $pushes, true), 'cancelled for one user: a silent refresh of their bell');
check(!in_array(11, $pushes[0][2], true) && $pushes[0][1] === 'status_changed' && in_array(13, $pushes[0][2], true), 'no alert for them, the others are told');
[$rows] = request(fn() => Events::onUpdate($t));
check($rows[0]['detail'] === '{"status":2,"from":4}', 'a status change says which status it left');

// --- Shared reading: the entity's mode, inherited; the user's choice where it leaves one ---------------------


check(SR::resolve([], [5, 2, 0]) === SR::USER, 'nothing set anywhere: each user chooses');
check(SR::resolve([0 => SR::SHARED], [5, 2, 0]) === SR::SHARED, 'set on the root: inherited by every entity');
check(SR::resolve([0 => SR::SHARED, 2 => SR::PERSONAL], [5, 2, 0]) === SR::PERSONAL, 'the nearest ancestor that sets it wins');
check(SR::resolve([0 => SR::SHARED, 2 => SR::PERSONAL, 5 => SR::USER], [5, 2, 0]) === SR::USER, 'the entity itself first');
check(SR::resolve([5 => SR::INHERIT, 2 => SR::SHARED], [5, 2, 0]) === SR::SHARED, 'explicitly inherited: the parent');
check(SR::shared(SR::SHARED, false) && SR::shared(SR::USER, true), 'shared when the entity says so, or when it leaves the choice and the user chose it');
check(!SR::shared(SR::PERSONAL, true) && !SR::shared(SR::USER, false), 'per user when the entity says so, or by default');
check(InboxPreferences::DEFAULTS['shared_read'] === false, 'the user\'s choice: per user unless they chose otherwise');
check(array_intersect(SR::PERSONAL_EVENTS, ['mentioned', 'validation_asked', 'validation_reminder', 'planning_recall']) === SR::PERSONAL_EVENTS && count(SR::PERSONAL_EVENTS) === 4, 'addressed to one person: never shared');

// --- Read state in another tab -------------------------------------------------------------------------------
InboxBuffer::sync(7);
[$rows, $pushes] = request(fn() => null);
check($pushes === [['', 'inbox', [7], true]], 'read elsewhere: silent refresh of the user\'s tabs');

// --- Preferences ------------------------------------------------------------------------------------------------
$p = InboxPreferences::clean(['sound_new' => '0', 'sound_observed' => '0', 'sound_requested' => false, 'update_message_style' => 'combined', 'resolved_closed_style' => 'nope', 'evil' => 1]);
check($p['sound_new'] === false && $p['sound_observed'] === false && $p['sound_requested'] === false && $p['update_message_style'] === 'combined' && $p['resolved_closed_style'] === 'separate' && !isset($p['evil']), 'preferences: typed, known values only');
check(InboxPreferences::DEFAULTS['sound_observed'] === true && InboxPreferences::DEFAULTS['sound_requested'] === true, 'observer/requester sounds on by default');
check(InboxPreferences::clean([]) === InboxPreferences::DEFAULTS, 'no row: defaults');

$prefs = InboxPreferences::DEFAULTS;
check(InboxView::wanted(['itemtype' => 'Ticket', 'channel' => 'group'], $prefs), 'group notifications on by default');
check(!InboxView::wanted(['itemtype' => 'Ticket', 'channel' => 'group'], ['notify_ticket_group' => false] + $prefs), 'opted out of group ones');
check(InboxView::wanted(['itemtype' => 'Ticket', 'channel' => 'direct'], ['notify_ticket_group' => false] + $prefs), 'direct ones still on');
check(!InboxView::wanted(['itemtype' => 'Ticket', 'channel' => 'other'], $prefs), '"others" off by default');

// --- Queues, roles & tabs ---------------------------------------------------------------------------------------
$q = fn(array $o, string $ch = 'direct') => InboxView::queue('Ticket', $o, $ch, 7, [4]);
$r = fn(array $o) => InboxView::roles('Ticket', $o, 7, [4]);
check($r(['observer_users' => [7]]) === ['observer'], 'direct observer role');
check($r(['observer_groups' => [4]]) === ['observer'], 'group observer role');
check($r(['requester_users' => [7]]) === ['requester'], 'direct requester role');
check($r(['requester_groups' => [4]]) === ['requester'], 'group requester role');
check($r(['observer_users' => [7], 'requester_groups' => [4]]) === ['observer', 'requester'], 'both observer and requester roles');
check(InboxView::roles('ProjectTask', ['observer_users' => [7]], 7, [4]) === [], 'non-ITIL has no observer/requester roles');

check($q(['status' => 1]) === 'new', 'nobody assigned: New');
check($q(['status' => 1, 'requester_users' => [7]]) === 'new', 'unassigned requested ticket: primary queue stays New');
check($q(['status' => 2, 'assigned_users' => [7]]) === 'mine', 'assigned to me: Mine');
check($q(['status' => 2, 'assigned_users' => [9], 'assigned_groups' => [4]]) === 'team', 'my group: Team');
check($q(['status' => 2, 'assigned_users' => [9], 'observer_users' => [7]]) === 'observed', 'assigned elsewhere, I observe: Observed');
check($q(['status' => 2, 'assigned_users' => [9], 'observer_groups' => [4]]) === 'observed', 'assigned elsewhere, my group observes: Observed');
check($q(['status' => 2, 'assigned_users' => [9], 'requester_users' => [7]]) === 'requested', 'assigned elsewhere, I requested: Requested');
check($q(['status' => 2, 'assigned_users' => [9], 'requester_groups' => [4]]) === 'requested', 'assigned elsewhere, my group requested: Requested');
check($q(['status' => 2, 'assigned_users' => [9], 'observer_users' => [7], 'requester_users' => [7]]) === 'observed', 'both observer and requester: primary queue Observed');
check($q(['status' => 2, 'assigned_users' => [9]]) === 'other', 'someone else: Others');
check($q(['status' => 5, 'assigned_users' => [7], 'observer_users' => [7]]) === 'resolved' && $q(['status' => 6, 'requester_users' => [7]]) === 'closed', 'Resolved, Closed');
check(InboxView::queue('ProjectTask', [], 'group', 7, []) === 'team', 'project tasks: by channel');

$items = [
    ['key' => 'Ticket:1', 'queue' => 'mine', 'is_read' => false, 'roles' => []],
    ['key' => 'Ticket:1', 'queue' => 'mine', 'is_read' => false, 'roles' => []],
    ['key' => 'Ticket:2', 'queue' => 'new', 'is_read' => false, 'roles' => ['requester']],
    ['key' => 'Ticket:3', 'queue' => 'closed', 'is_read' => false, 'roles' => ['observer']],
    ['key' => 'Ticket:4', 'queue' => 'team', 'is_read' => true, 'roles' => ['observer']],
    ['key' => 'Ticket:5', 'queue' => 'team', 'is_read' => false, 'roles' => ['observer']],
    ['key' => 'Ticket:6', 'queue' => 'observed', 'is_read' => false, 'roles' => ['observer', 'requester']],
    ['key' => 'Ticket:7', 'queue' => 'requested', 'is_read' => false, 'roles' => ['requester']],
];
$c = InboxView::counts($items, $prefs);
check(
    $c['all'] === 6
    && $c['mine'] === 1
    && $c['new'] === 1
    && $c['team'] === 1
    && $c['observed'] === 2
    && $c['requested'] === 3
    && $c['closed'] === 1
    && $c['ended'] === 1,
    'counters count unique unread items per tab with role overlap and zero double-counting in all',
);
check(InboxView::counts($items, ['show_closed' => false] + $prefs)['all'] === 5, 'hidden queues are not counted');
check(InboxView::inTab('closed', 'ended') && InboxView::inTab('new', 'all') && !InboxView::inTab('new', 'mine'), 'tabs');
check(InboxView::inTab('team', 'observed', ['observer']) && InboxView::inTab('new', 'requested', ['requester']), 'active items with observer/requester roles appear in Observed/Requested tabs');
check(InboxView::inTab('observed', 'requested', ['observer', 'requester']), 'item with both roles appears in Requested tab too');
check(!InboxView::inTab('resolved', 'observed', ['observer']) && !InboxView::inTab('closed', 'requested', ['requester']), 'resolved/closed stay out of active Observed/Requested tabs');
check(in_array('observed', InboxView::TABS, true) && in_array('requested', InboxView::TABS, true), 'TABS whitelist includes observed and requested');

// --- Mentions ("@name", GLPI's rich text) ------------------------------------------------
$mention = static fn(int $uid, string $name) => sprintf('<span data-user-mention="true" data-user-id="%d">@%s</span>', $uid, $name);
check(InboxRecorder::mentions('<p>Hello ' . $mention(30, 'Ann') . ' and ' . $mention(41, 'Bob') . $mention(30, 'Ann') . '</p>') === [30, 41], 'mentioned users, once each');
check(InboxRecorder::mentions(htmlspecialchars('<p>' . $mention(42, 'Cy') . '</p>')) === [42], 'content stored encoded (older GLPI)');
check(InboxRecorder::mentions('<p>data-user-id="9" in text, no mention</p>') === [], 'only GLPI\'s mention markup counts');

[$rows] = request(fn() => Events::onAdd(new ITILFollowup(['id' => 3, 'itemtype' => 'Ticket', 'items_id' => 5, 'is_private' => 0,
    'content' => '<p>' . $mention(40, 'Dee') . ' ' . $mention(7, 'Me') . ' ' . $mention(11, 'Req') . '</p>'])));
$mentioned = array_values(array_filter(summary($rows), fn($r) => str_contains($r, 'mentioned')));
check($mentioned === ['11:mentioned:direct', '40:mentioned:direct'], 'followup: mentioned users told directly (actors or not), never the author');
$detail = array_values(array_filter($rows, fn($r) => $r['event'] === 'mentioned'))[0]['detail'] ?? '';
check($detail === '{"in":"followup"}', 'where the mention is');

$t = new Ticket(['id' => 5, 'entities_id' => 0, 'content' => '<p>' . $mention(30, 'Ann') . ' ' . $mention(41, 'Bob') . '</p>'], ['content']);
$t->oldvalues = ['content' => '<p>' . $mention(30, 'Ann') . '</p>'];
[$rows] = request(fn() => Events::onUpdate($t));
check(in_array('41:mentioned:direct', summary($rows), true) && !in_array('30:mentioned:direct', summary($rows), true), 'description edited: only the newly mentioned');

$t = new Ticket(['id' => 5, 'entities_id' => 0, 'priority' => 5, 'content' => '<p>' . $mention(30, 'Ann') . '</p>'], ['priority']);
[$rows] = request(fn() => Events::onUpdate($t));
check(!in_array('30:mentioned:direct', summary($rows), true), 'another field changed: mentions already there are not told again');

$row = ['itemtype' => 'Ticket', 'channel' => 'direct', 'event' => 'mentioned'];
check(InboxView::wanted($row, InboxPreferences::DEFAULTS) === true, 'mentions shown by default');
check(InboxView::wanted($row, ['notify_mentions' => false, 'notify_ticket_direct' => true] + InboxPreferences::DEFAULTS) === false, 'unless the user turned them off');

// Private followup/task mention must NOT notify requester (11) or observer (12), only technician/assignee (13).
[$rows] = request(fn() => Events::onAdd(new ITILFollowup(['id' => 4, 'itemtype' => 'Ticket', 'items_id' => 5, 'is_private' => 1,
    'content' => '<p>' . $mention(11, 'Req') . ' ' . $mention(12, 'Obs') . ' ' . $mention(13, 'Tech') . '</p>'])));
$privMentioned = array_values(array_filter(summary($rows), fn($r) => str_contains($r, 'mentioned')));
check($privMentioned === ['13:mentioned:direct'], 'private followup mention notifies technician/assignee only, never requester or observer');

// Validation @mentions must NOT notify plain requester (11) or observer (12); only validation requester, target, or validation viewers.
$dir->privateViewers['validation:Ticket:0'] = [13, 45];
[$rows] = request(fn() => Events::onAdd(new TicketValidation([
    'id' => 19, 'tickets_id' => 5, 'users_id' => 14, 'itemtype_target' => 'User', 'items_id_target' => 72,
    'comment_submission' => '<p>' . $mention(11, 'Req') . ' ' . $mention(12, 'Obs') . ' ' . $mention(13, 'Tech') . ' ' . $mention(45, 'ValViewer') . '</p>',
])));
$valMentioned = array_values(array_filter(summary($rows), fn($r) => str_contains($r, 'mentioned')));
check(
    $valMentioned === ['13:mentioned:direct', '45:mentioned:direct'],
    'validation mention notifies only authorized users, never requester/observer'
);

// Private document bell notification respects document::SEEPRIVATE (assigned tech 14 without SEEPRIVATE is excluded).
$dir->actors['Ticket:5'][14] = ['channel' => 'direct', 'types' => [A]];
$dir->privateViewers['document:0'] = [13];
[$rows] = request(fn() => Events::onAdd(new Document_Item(['documents_id' => 20, 'itemtype' => 'Ticket', 'items_id' => 5, 'is_private' => 1])));
check(
    summary($rows) === ['13:document_added:direct'],
    'private document bell notification excludes assigned tech without document::SEEPRIVATE'
);
unset($dir->actors['Ticket:5'][14]);

// InboxStore::names() in helpdesk uses item entity anonymization even when active entity disables anonymization.
Session::$interface = 'helpdesk';
$_SESSION['glpiactive_entity'] = 0;
Entity::$anonymize = Entity::ANONYMIZE_DISABLED;
Entity::$anonymizeByEntity = [0 => Entity::ANONYMIZE_DISABLED, 2 => Entity::ANONYMIZE_USE_GENERIC];
User::$db = [13 => ['name' => 'Secret Tech', 'picture' => null], 7 => ['name' => 'Self User', 'picture' => null]];
$helpdeskNames = GlpiPlugin\Realtime\InboxStore::names([13, 7], [13 => [2], 7 => [2]]);
check(
    ($helpdeskNames[13] ?? '') === 'Helpdesk user' && ($helpdeskNames[7] ?? '') === 'Self User',
    'helpdesk InboxStore::names anonymizes agent per item entity without anonymizing self'
);
Session::$interface = 'central';
Entity::$anonymizeByEntity = [];

// InboxStore::canReadItem rejects trashed item even if can(READ) returns true.
final class TrashedStub extends CommonDBTM
{
    public function can($id, $right): bool
    {
        $this->fields = ['id' => $id, 'is_deleted' => 1];
        return true;
    }
}
check(
    GlpiPlugin\Realtime\InboxStore::canReadItem(TrashedStub::class, 5) === false,
    'InboxStore::canReadItem rejects trashed item'
);

// InboxPreferences::getMany() batches preference loads cleanly.
InboxPreferences::reset();
$manyCalls = 0;
InboxPreferences::$reader = static function (int $u) use (&$manyCalls): array {
    $manyCalls++;
    return ['notify_others' => $u === 20];
};
$batch = InboxPreferences::getMany([20, 21, 20]);
check(($batch[20]['notify_others'] ?? false) === true && ($batch[21]['notify_others'] ?? true) === false && $manyCalls === 2, 'InboxPreferences::getMany loads unique users once and caches them');
InboxPreferences::get(20);
check($manyCalls === 2, 'subsequent InboxPreferences::get hits request cache');
InboxPreferences::$reader = null;
InboxPreferences::reset();

// Detail JSON uses JSON_UNESCAPED_UNICODE and stays <= 255 UTF-8 characters (VARCHAR(255) safe).
$longReason = str_repeat('En attente de réponse client — ', 12);
$dir->pendingReasons[99] = $longReason;
[$rows] = request(fn() => Events::onAdd(new PendingReason_Item(['pendingreasons_id' => 99, 'itemtype' => 'Ticket', 'items_id' => 5])));
$detailJson = (string) ($rows[0]['detail'] ?? '');
$decodedDetail = json_decode($detailJson, true);
check(
    is_array($decodedDetail) && mb_strlen($detailJson, 'UTF-8') <= 255 && str_contains($detailJson, 'réponse'),
    'InboxBuffer detail preserves UTF-8 unescaped and fits in VARCHAR(255) (' . mb_strlen($detailJson, 'UTF-8') . ' chars)'
);
$mergedLong = InboxMerge::merge(
    ['event' => Inbox::PENDING_ADDED, 'channel' => 'direct', 'detail' => $detailJson, 'actor_users_id' => 11],
    ['event' => Inbox::PENDING_ADDED, 'channel' => 'direct', 'detail' => (string) json_encode(['reason' => $longReason], JSON_UNESCAPED_UNICODE), 'actor_users_id' => 12]
);
$mergedDetail = (string) ($mergedLong[1]['detail'] ?? '');
check(
    $mergedLong[0] === 'update' && is_array(json_decode($mergedDetail, true)) && mb_strlen($mergedDetail, 'UTF-8') <= 255,
    'InboxMerge detail stays valid JSON <= 255 chars even when actors + long UTF-8 reason combine'
);

// Disabling feature_bell short-circuits InboxRecorder completely.
Config::$values = ['feature_bell' => '0'];
GlpiPlugin\Realtime\Settings::reset();
[$bellOffRows] = request(fn() => Events::onAdd(new ITILFollowup(['id' => 99, 'itemtype' => 'Ticket', 'items_id' => 5, 'is_private' => 0])));
check($bellOffRows === [], 'feature_bell=0 short-circuits InboxRecorder::record()');
Config::$values = [];
GlpiPlugin\Realtime\Settings::reset();

// --- Pass 3: Assigned technicians lacking SEEPRIVATE/validation rights must not receive private/validation bell notifications ---
$dir->actors['Ticket:5'][14] = ['channel' => 'direct', 'types' => [A]]; // assigned tech WITHOUT SEEPRIVATE / validation rights
$dir->privateViewers['followup:0'] = [13, 21];
$dir->privateViewers['task:0'] = [13, 21];
$dir->privateViewers['validation:Ticket:0'] = [13, 45];
[$rows] = request(fn() => Events::onAdd(new ITILFollowup(['id' => 201, 'itemtype' => 'Ticket', 'items_id' => 5, 'is_private' => 1])));
check(summary($rows) === ['13:commented:direct'], 'private followup excludes assigned tech without followup:SEEPRIVATE');
[$rows] = request(fn() => Events::onAdd(new TicketTask(['id' => 202, 'tickets_id' => 5, 'is_private' => 1, 'users_id_tech' => 50])));
check(summary($rows) === ['13:task_added:direct', '50:task_added:direct'], 'private task excludes assigned tech without task:SEEPRIVATE while keeping task technician');
// Private task groups_id_tech mention requires task_groups (SEEPRIVATEGROUPS) — never notifies plain group member (14).
$dir->groups[33] = [14, 55];
$dir->privateViewers['task_groups:0'] = [55];
[$rows] = request(fn() => Events::onAdd(new TicketTask(['id' => 206, 'tickets_id' => 5, 'is_private' => 1, 'groups_id_tech' => 33,
    'content' => '<p>' . $mention(14, 'NoGrpPriv') . ' ' . $mention(55, 'GrpPriv') . '</p>'])));
$taskGrpMentioned = array_values(array_filter(summary($rows), fn($r) => str_contains($r, 'mentioned')));
check($taskGrpMentioned === ['55:mentioned:direct'], 'private task groups_id_tech mention requires SEEPRIVATEGROUPS (task_groups)');
unset($dir->groups[33], $dir->privateViewers['task_groups:0']);
[$rows] = request(fn() => Events::onUpdate(new TicketValidation(['id' => 203, 'tickets_id' => 5, 'users_id' => 16, 'status' => CommonITILValidation::ACCEPTED], ['status'])));
check(summary($rows) === ['13:validation_done:direct', '16:validation_done:direct'], 'validation_done excludes assigned tech without validation right while keeping validation requester');
[$rows] = request(fn() => Events::onAdd(new ITILFollowup(['id' => 204, 'itemtype' => 'Ticket', 'items_id' => 5, 'is_private' => 1,
    'content' => '<p>' . $mention(14, 'NoPrivTech') . ' ' . $mention(13, 'PrivTech') . '</p>'])));
$privMentioned2 = array_values(array_filter(summary($rows), fn($r) => str_contains($r, 'mentioned')));
check($privMentioned2 === ['13:mentioned:direct'], 'private followup mention excludes assigned tech without followup:SEEPRIVATE');
[$rows] = request(fn() => Events::onAdd(new TicketValidation([
    'id' => 205, 'tickets_id' => 5, 'users_id' => 16, 'itemtype_target' => 'User', 'items_id_target' => 72,
    'comment_submission' => '<p>' . $mention(14, 'NoValTech') . ' ' . $mention(45, 'ValViewer') . '</p>',
])));
$valMentioned2 = array_values(array_filter(summary($rows), fn($r) => str_contains($r, 'mentioned')));
check($valMentioned2 === ['45:mentioned:direct'], 'validation mention excludes assigned tech without validation right');
unset($dir->actors['Ticket:5'][14]);

// --- Pass 3: ajax/assign.php & bell endpoints enforce entity write access & feature_bell ---
$assignSrc = (string) file_get_contents(dirname(__DIR__) . '/ajax/assign.php');
$inboxAjaxSrc = (string) file_get_contents(dirname(__DIR__) . '/ajax/inbox.php');
$prefsAjaxSrc = (string) file_get_contents(dirname(__DIR__) . '/ajax/preferences.php');
$notifFrontSrc = (string) file_get_contents(dirname(__DIR__) . '/front/notifications.php');
check(str_contains($assignSrc, 'Session::haveAccessToEntity($item->getEntityID())'), 'ajax/assign.php checks Session::haveAccessToEntity before assigning');
check(str_contains($inboxAjaxSrc, "Settings::featureEnabled('bell')"), 'ajax/inbox.php enforces feature_bell');
check(str_contains($prefsAjaxSrc, "Settings::featureEnabled('bell')"), 'ajax/preferences.php enforces feature_bell');
check(str_contains($notifFrontSrc, "Settings::featureEnabled('bell')"), 'front/notifications.php enforces feature_bell');

// --- Pass 3 PR 2: InboxBuffer::cleanup() ignores empty uid arrays ---
[, , $emptyCleanups] = request(static fn() => InboxBuffer::cleanup('Ticket:5', []));
check($emptyCleanups === [], 'InboxBuffer::cleanup with empty uid list is a no-op');

// --- Regression: InboxStore::markTabRead() marks ALL unread notifications in a tab (>100 items, >500 rows, >50 unassigned) ---
final class MarkTabIterator implements IteratorAggregate
{
    /** @param list<array<string, mixed>> $rows */
    public function __construct(private readonly array $rows) {}

    public function getIterator(): Traversable
    {
        return new ArrayIterator($this->rows);
    }

    /** @return array<string, mixed>|null */
    public function current(): ?array
    {
        return $this->rows[0] ?? null;
    }
}

if (!class_exists('DBmysql', false)) {
    class DBmysql {}
}

final class MarkTabDB extends DBmysql
{
    /** @var array<string, list<array<string, mixed>>> */
    public array $tables = [];
    public int $nextId = 1;
    public int $affected = 0;

    public function affectedRows(): int
    {
        return $this->affected;
    }

    public function fieldExists(string $table, string $field): bool
    {
        return $field === 'is_deleted' && $table === 'glpi_tickets';
    }

    /**
     * @param array<string, mixed> $row
     * @param array<string, mixed> $where
     */
    private function matches(array $row, array $where): bool
    {
        foreach ($where as $k => $v) {
            if (is_int($k) && is_array($v)) {
                if (!$this->matches($row, $v)) {
                    return false;
                }
                continue;
            }
            $col = str_contains((string) $k, '.') ? substr((string) $k, strpos((string) $k, '.') + 1) : (string) $k;
            $val = $row[$col] ?? null;
            if (is_array($v) && count($v) === 2 && in_array($v[0], ['<', '<=', '>', '>='], true)) {
                $ok = match ($v[0]) {
                    '<'  => $val < $v[1],
                    '<=' => $val <= $v[1],
                    '>'  => $val > $v[1],
                    '>=' => $val >= $v[1],
                };
                if (!$ok) {
                    return false;
                }
            } elseif (is_array($v)) {
                if (!in_array($val, $v, false)) {
                    return false;
                }
            } elseif ($v === null) {
                if ($val !== null) {
                    return false;
                }
            } elseif ($val != $v) {
                return false;
            }
        }
        return true;
    }

    /** @param array<string, mixed> $req */
    public function request(array $req): MarkTabIterator
    {
        $from = (string) ($req['FROM'] ?? '');
        $where = (array) ($req['WHERE'] ?? []);
        $rows = $this->tables[$from] ?? [];
        if ($from === 'glpi_tickets' && isset($req['LEFT JOIN'])) {
            $tuAssigned = [];
            foreach ($this->tables['glpi_tickets_users'] ?? [] as $r) {
                if ((int) ($r['type'] ?? 0) === CommonITILActor::ASSIGN) {
                    $tuAssigned[(int) $r['tickets_id']] = true;
                }
            }
            $gtAssigned = [];
            foreach ($this->tables['glpi_groups_tickets'] ?? [] as $r) {
                if ((int) ($r['type'] ?? 0) === CommonITILActor::ASSIGN) {
                    $gtAssigned[(int) $r['tickets_id']] = true;
                }
            }
            $rtiSeen = [];
            $rtiJoin = $req['LEFT JOIN'][Inbox::TABLE . ' AS rti']['ON'] ?? [];
            $uidFilter = null;
            foreach ($rtiJoin as $entry) {
                if (is_array($entry) && isset($entry['AND']['rti.users_id'])) {
                    $uidFilter = (int) $entry['AND']['rti.users_id'];
                }
            }
            foreach ($this->tables[Inbox::TABLE] ?? [] as $r) {
                if (($r['itemtype'] ?? '') === 'Ticket' && ($uidFilter === null || (int) $r['users_id'] === $uidFilter)) {
                    $rtiSeen[(int) $r['items_id']] = true;
                }
            }
            $joined = [];
            foreach ($rows as $t) {
                $tid = (int) $t['id'];
                if (array_key_exists('tu.id', $where) && $where['tu.id'] === null && isset($tuAssigned[$tid])) {
                    continue;
                }
                if (array_key_exists('gt.id', $where) && $where['gt.id'] === null && isset($gtAssigned[$tid])) {
                    continue;
                }
                if (array_key_exists('rti.id', $where) && $where['rti.id'] === null && isset($rtiSeen[$tid])) {
                    continue;
                }
                $joined[] = $t;
            }
            $rows = $joined;
            unset($where['tu.id'], $where['gt.id'], $where['rti.id']);
        }
        $matched = [];
        foreach ($rows as $row) {
            if ($this->matches($row, $where)) {
                $matched[] = $row;
            }
        }
        $order = $req['ORDER'] ?? null;
        if ($order === ['id DESC'] || $order === 'id DESC' || $order === ['glpi_tickets.id DESC'] || $order === 'glpi_tickets.id DESC') {
            usort($matched, static fn(array $a, array $b): int => ((int) ($b['id'] ?? 0)) <=> ((int) ($a['id'] ?? 0)));
        } elseif ($order === ['date_creation DESC', 'id DESC']) {
            usort($matched, static fn(array $a, array $b): int => strcmp((string) ($b['date_creation'] ?? ''), (string) ($a['date_creation'] ?? '')) ?: (((int) ($b['id'] ?? 0)) <=> ((int) ($a['id'] ?? 0))));
        } elseif ($order === 'glpi_tickets.date_creation DESC') {
            usort($matched, static fn(array $a, array $b): int => strcmp((string) ($b['date_creation'] ?? ''), (string) ($a['date_creation'] ?? '')) ?: (((int) ($b['id'] ?? 0)) <=> ((int) ($a['id'] ?? 0))));
        }
        if (isset($req['LIMIT'])) {
            $matched = array_slice($matched, 0, (int) $req['LIMIT']);
        }
        if (!empty($req['DISTINCT']) && ($req['SELECT'] ?? null) === ['event']) {
            $seen = [];
            $uniq = [];
            foreach ($matched as $row) {
                $ev = (string) ($row['event'] ?? '');
                if (!isset($seen[$ev])) {
                    $seen[$ev] = true;
                    $uniq[] = ['event' => $ev];
                }
            }
            $matched = $uniq;
        }
        return new MarkTabIterator($matched);
    }

    /** @param array<string, mixed> $params */
    public function insert(string $table, array $params): bool
    {
        $id = $this->nextId++;
        $this->tables[$table][] = ['id' => $id] + $params;
        $this->affected = 1;
        return true;
    }

    /**
     * @param array<string, mixed> $params
     * @param array<string, mixed> $where
     */
    public function update(string $table, array $params, array $where): bool
    {
        $n = 0;
        foreach ($this->tables[$table] ?? [] as $i => $row) {
            if ($this->matches($row, $where)) {
                $this->tables[$table][$i] = array_merge($row, $params);
                $n++;
            }
        }
        $this->affected = $n;
        return true;
    }
}

$prevDb = $GLOBALS['DB'] ?? null;
$prevGroups = $_SESSION['glpigroups'] ?? null;
$prevStatuses = CommonITILObject::$statuses;
$prevReadable = Ticket::$readableById;

$markDb = new MarkTabDB();
$GLOBALS['DB'] = $markDb;
Session::$uid = 7;
Session::$interface = 'central';
$_SESSION['glpigroups'] = [42];
InboxPreferences::reset();
InboxPreferences::$reader = static fn(int $u): array => ['show_resolved' => false, 'show_closed' => false, 'shared_read' => false];
$nowStr = date('Y-m-d H:i:s');

// 135 unread tickets in "team" (group 42) + 20 newer unread tickets in "mine" (user 7)
// + 1 unreadable team ticket (#9001) + 1 hidden resolved team ticket (#9002).
for ($tid = 1001; $tid <= 1135; $tid++) {
    CommonITILObject::$statuses[Ticket::class][$tid] = CommonITILObject::ASSIGNED;
    $markDb->tables['glpi_tickets'][] = ['id' => $tid, 'is_deleted' => 0, 'status' => CommonITILObject::ASSIGNED, 'date_creation' => $nowStr];
    $markDb->tables['glpi_groups_tickets'][] = ['tickets_id' => $tid, 'groups_id' => 42, 'type' => CommonITILActor::ASSIGN];
    $markDb->insert(Inbox::TABLE, [
        'users_id' => 7, 'actor_users_id' => 11, 'itemtype' => 'Ticket', 'items_id' => $tid,
        'event' => Inbox::COMMENTED, 'channel' => 'group', 'detail' => '', 'is_read' => 0,
        'date_creation' => date('Y-m-d H:i:s', time() - (2000 - $tid)), 'date_mod' => $nowStr,
    ]);
}
for ($tid = 2001; $tid <= 2020; $tid++) {
    CommonITILObject::$statuses[Ticket::class][$tid] = CommonITILObject::ASSIGNED;
    $markDb->tables['glpi_tickets'][] = ['id' => $tid, 'is_deleted' => 0, 'status' => CommonITILObject::ASSIGNED, 'date_creation' => $nowStr];
    $markDb->tables['glpi_tickets_users'][] = ['tickets_id' => $tid, 'users_id' => 7, 'type' => CommonITILActor::ASSIGN];
    $markDb->insert(Inbox::TABLE, [
        'users_id' => 7, 'actor_users_id' => 11, 'itemtype' => 'Ticket', 'items_id' => $tid,
        'event' => Inbox::COMMENTED, 'channel' => 'direct', 'detail' => '', 'is_read' => 0,
        'date_creation' => date('Y-m-d H:i:s', time() - (20 - ($tid - 2000))), 'date_mod' => $nowStr,
    ]);
}
// Unreadable ticket in team must remain unread and not stall pagination.
CommonITILObject::$statuses[Ticket::class][9001] = CommonITILObject::ASSIGNED;
Ticket::$readableById[9001] = false;
$markDb->tables['glpi_tickets'][] = ['id' => 9001, 'is_deleted' => 0, 'status' => CommonITILObject::ASSIGNED, 'date_creation' => $nowStr];
$markDb->tables['glpi_groups_tickets'][] = ['tickets_id' => 9001, 'groups_id' => 42, 'type' => CommonITILActor::ASSIGN];
$markDb->insert(Inbox::TABLE, [
    'users_id' => 7, 'actor_users_id' => 11, 'itemtype' => 'Ticket', 'items_id' => 9001,
    'event' => Inbox::COMMENTED, 'channel' => 'group', 'detail' => '', 'is_read' => 0,
    'date_creation' => $nowStr, 'date_mod' => $nowStr,
]);
// Hidden resolved ticket (show_resolved=false) must NOT be marked read by markTabRead('all').
CommonITILObject::$statuses[Ticket::class][9002] = CommonITILObject::SOLVED;
$markDb->tables['glpi_tickets'][] = ['id' => 9002, 'is_deleted' => 0, 'status' => CommonITILObject::SOLVED, 'date_creation' => $nowStr];
$markDb->tables['glpi_groups_tickets'][] = ['tickets_id' => 9002, 'groups_id' => 42, 'type' => CommonITILActor::ASSIGN];
$markDb->insert(Inbox::TABLE, [
    'users_id' => 7, 'actor_users_id' => 11, 'itemtype' => 'Ticket', 'items_id' => 9002,
    'event' => Inbox::COMMENTED, 'channel' => 'group', 'detail' => '', 'is_read' => 0,
    'date_creation' => $nowStr, 'date_mod' => $nowStr,
]);

GlpiPlugin\Realtime\InboxStore::markTabRead(7, 'team');

$remainingTeam = array_values(array_filter(
    $markDb->tables[Inbox::TABLE],
    static fn(array $r): bool => (int) $r['is_read'] === 0 && (int) $r['items_id'] >= 1001 && (int) $r['items_id'] <= 1135
));
$remainingMine = array_values(array_filter(
    $markDb->tables[Inbox::TABLE],
    static fn(array $r): bool => (int) $r['is_read'] === 0 && (int) $r['items_id'] >= 2001 && (int) $r['items_id'] <= 2020
));
$unreadableUnread = array_values(array_filter(
    $markDb->tables[Inbox::TABLE],
    static fn(array $r): bool => (int) $r['is_read'] === 0 && (int) $r['items_id'] === 9001
));
check(count($remainingTeam) === 0, 'markTabRead(team) marks all 135 team notifications read in one click (remaining=' . count($remainingTeam) . ')');
check(count($remainingMine) === 20, 'markTabRead(team) leaves all 20 mine notifications untouched (remaining=' . count($remainingMine) . ')');
check(count($unreadableUnread) === 1, 'markTabRead(team) skips unreadable ticket #9001');

// >500 unread rows across 120 team tickets (600 rows total, exceeding MAX_ROWS = 500).
$markDb->tables[Inbox::TABLE] = [];
$events5 = [Inbox::COMMENTED, Inbox::TASK_ADDED, Inbox::DOCUMENT_ADDED, Inbox::UPDATED, Inbox::STATUS_CHANGED];
for ($tid = 1001; $tid <= 1120; $tid++) {
    foreach ($events5 as $ev) {
        $markDb->insert(Inbox::TABLE, [
            'users_id' => 7, 'actor_users_id' => 11, 'itemtype' => 'Ticket', 'items_id' => $tid,
            'event' => $ev, 'channel' => 'group', 'detail' => '', 'is_read' => 0,
            'date_creation' => $nowStr, 'date_mod' => $nowStr,
        ]);
    }
}
GlpiPlugin\Realtime\InboxStore::markTabRead(7, 'team');
$remaining600 = array_values(array_filter($markDb->tables[Inbox::TABLE], static fn(array $r): bool => (int) $r['is_read'] === 0));
check(count($remaining600) === 0, 'markTabRead(team) marks all 600 unread rows (> MAX_ROWS=500) read in one click (remaining=' . count($remaining600) . ')');

// 125 unassigned tickets in "new" (exceeding both the old LIMIT 50 and a single MAX_ITEMS=100 keyset page).
$markDb->tables[Inbox::TABLE] = [];
$markDb->tables['glpi_tickets'] = [];
$markDb->tables['glpi_tickets_users'] = [];
$markDb->tables['glpi_groups_tickets'] = [];
for ($tid = 3001; $tid <= 3125; $tid++) {
    CommonITILObject::$statuses[Ticket::class][$tid] = CommonITILObject::INCOMING;
    $markDb->tables['glpi_tickets'][] = ['id' => $tid, 'is_deleted' => 0, 'status' => CommonITILObject::INCOMING, 'date_creation' => $nowStr];
}
// Also include hidden resolved ticket #9002 to verify markTabRead('all') respects visibility.
$markDb->tables['glpi_tickets'][] = ['id' => 9002, 'is_deleted' => 0, 'status' => CommonITILObject::SOLVED, 'date_creation' => $nowStr];
$markDb->insert(Inbox::TABLE, [
    'users_id' => 7, 'actor_users_id' => 11, 'itemtype' => 'Ticket', 'items_id' => 9002,
    'event' => Inbox::COMMENTED, 'channel' => 'group', 'detail' => '', 'is_read' => 0,
    'date_creation' => $nowStr, 'date_mod' => $nowStr,
]);
GlpiPlugin\Realtime\InboxStore::markTabRead(7, 'new');
$seenNew = array_values(array_filter(
    $markDb->tables[Inbox::TABLE],
    static fn(array $r): bool => (int) $r['is_read'] === 1 && $r['channel'] === 'seen' && (int) $r['items_id'] >= 3001 && (int) $r['items_id'] <= 3125
));
check(count($seenNew) === 125, 'markTabRead(new) marks all 125 unassigned tickets (> LIMIT 50 & multi-page) seen in one click (seen=' . count($seenNew) . ')');

GlpiPlugin\Realtime\InboxStore::markTabRead(7, 'all');
$resolvedStillUnread = array_values(array_filter(
    $markDb->tables[Inbox::TABLE],
    static fn(array $r): bool => (int) $r['is_read'] === 0 && (int) $r['items_id'] === 9002
));
check(count($resolvedStillUnread) === 1, 'markTabRead(all) leaves hidden resolved ticket #9002 unread when show_resolved=false');

$GLOBALS['DB'] = $prevDb;
$_SESSION['glpigroups'] = $prevGroups;
CommonITILObject::$statuses = $prevStatuses;
Ticket::$readableById = $prevReadable;
InboxPreferences::$reader = null;
InboxPreferences::reset();

exit($GLOBALS['failures'] === 0 ? 0 : 1);
