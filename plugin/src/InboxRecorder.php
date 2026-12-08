<?php

/**
 * @license GPL-3.0-or-later
 */

namespace GlpiPlugin\Realtime;

use CommonDBTM;
use CommonITILActor;
use CommonITILValidation;

/**
 * Who is told what, from GLPI's item hooks: recipients chosen among the item's actors
 * (direct, group, technicians of the entity for unassigned items, and "others" who asked
 * for it), as the Notifier+ plugin does. What it finds goes to InboxBuffer, written at
 * the end of the request.
 */
final class InboxRecorder
{
    /** Task fields whose change is announced (`task_updated`). */
    private const TASK_FIELDS = ['content', 'state', 'begin', 'end', 'actiontime'];

    private const TASKS = ['TicketTask' => 'Ticket', 'ChangeTask' => 'Change', 'ProblemTask' => 'Problem'];
    private const VALIDATIONS = ['TicketValidation' => 'Ticket', 'ChangeValidation' => 'Change'];
    private const USER_LINKS = ['Ticket_User' => 'Ticket', 'Change_User' => 'Change', 'Problem_User' => 'Problem'];
    private const GROUP_LINKS = ['Group_Ticket' => 'Ticket', 'Change_Group' => 'Change', 'Group_Problem' => 'Problem'];

    public static function record(CommonDBTM $item, string $action): void
    {
        self::onMentions($item, $action);
        $class = $item::class;
        $f = $item->fields;
        $updates = $item->updates;

        if (in_array($class, Inbox::ITIL, true)) {
            self::onItil($item, $action);
        } elseif ($class === 'ITILFollowup') {
            self::onFollowup($f, $action, $updates);
        } elseif (isset(self::TASKS[$class])) {
            self::onTask(self::TASKS[$class], $f, $action, $updates);
        } elseif ($class === 'ITILSolution') {
            self::onSolution($f, $action, $updates);
        } elseif (isset(self::VALIDATIONS[$class])) {
            self::onValidation(self::VALIDATIONS[$class], $f, $action, $updates);
        } elseif (isset(self::USER_LINKS[$class]) || isset(self::GROUP_LINKS[$class])) {
            self::onActor($class, $f, $action, $updates);
        } elseif ($class === 'ProjectTask') {
            self::onProjectTask($f, $action, $updates);
        } elseif ($class === 'ProjectTaskTeam') {
            self::onProjectTaskTeam($f, $action);
        } elseif ($class === 'Document_Item') {
            self::onDocument($f, $action);
        } elseif ($class === 'PendingReason_Item') {
            self::onPendingReason($f, $action, $updates);
        }
    }

    /**
     * Users newly mentioned ("@name", GLPI's rich text mentions) in what was added or
     * changed: told directly, whatever their role on the item. GLPI makes them observers
     * and mails them; the bell tells them at once.
     */
    private static function onMentions(CommonDBTM $item, string $action): void
    {
        if ($action !== 'add' && $action !== 'update') {
            return;
        }
        $class = $item::class;
        $f = $item->fields;
        $fields = ['content'];
        if (in_array($class, Inbox::ITIL, true)) {
            [$type, $id, $where] = [$class, (int) ($f['id'] ?? 0), 'description'];
        } elseif ($class === 'ITILFollowup' || $class === 'ITILSolution') {
            [$type, $id, $where] = [(string) ($f['itemtype'] ?? ''), (int) ($f['items_id'] ?? 0), $class === 'ITILFollowup' ? 'followup' : 'solution'];
        } elseif (isset(self::TASKS[$class])) {
            $type = self::TASKS[$class];
            [$id, $where] = [(int) ($f[GlpiDirectory::LINKS[$type][2]] ?? 0), 'task'];
        } elseif (isset(self::VALIDATIONS[$class])) {
            $type = self::VALIDATIONS[$class];
            [$id, $where] = [(int) ($f[GlpiDirectory::LINKS[$type][2]] ?? 0), 'validation'];
            $fields = ['comment_submission', 'comment_validation'];
        } else {
            return;
        }
        if ($id <= 0 || !in_array($type, Inbox::ITIL, true)) {
            return;
        }
        $now = [];
        $before = [];
        foreach ($fields as $field) {
            $value = (string) ($f[$field] ?? '');
            $now = [...$now, ...self::mentions($value)];
            if ($action === 'update') {
                // Unchanged field: whoever it mentions was already told.
                $old = array_key_exists($field, $item->oldvalues) ? (string) $item->oldvalues[$field] : $value;
                $before = [...$before, ...self::mentions($old)];
            }
        }
        $mentioned = array_values(array_diff(array_unique($now), $before));
        if ($mentioned === []) {
            return;
        }
        // Private followup/task mentions & validation mentions: only notify users who can
        // actually view that private entry or GLPI approval (never plain requesters/observers
        // or technicians who lack SEEPRIVATE / validation rights).
        $private = ($where === 'followup' || $where === 'task') && !empty($f['is_private']);
        if ($private || $where === 'validation') {
            $allowed = [];
            $entity = Inbox::dir()->entityOf($type, $id);
            if ($private) {
                if ($where === 'task') {
                    $tech = (int) ($f['users_id_tech'] ?? 0);
                    if ($tech > 0) {
                        $allowed[$tech] = true;
                    }
                    $groupTech = (int) ($f['groups_id_tech'] ?? 0);
                    if ($groupTech > 0 && $entity >= 0) {
                        $groupViewers = array_flip(Inbox::dir()->privateViewers('task_groups', $entity));
                        foreach (Inbox::dir()->groupMembers($groupTech) as $guid) {
                            if (isset($groupViewers[$guid])) {
                                $allowed[$guid] = true;
                            }
                        }
                    }
                }
            } else {
                // Validation requester and target approver(s) can always see their approval.
                foreach ([(int) ($f['users_id'] ?? 0), (int) ($f['users_id_validate'] ?? 0)] as $vuid) {
                    if ($vuid > 0) {
                        $allowed[$vuid] = true;
                    }
                }
                $target = (int) ($f['items_id_target'] ?? 0);
                if ($target > 0) {
                    $targetType = (string) ($f['itemtype_target'] ?? 'User');
                    if ($targetType === 'Group') {
                        foreach (Inbox::dir()->groupMembers($target) as $guid) {
                            $allowed[$guid] = true;
                        }
                    } elseif ($targetType === 'User') {
                        $allowed[$target] = true;
                    }
                }
            }
            if ($entity >= 0) {
                $viewerKey = $where === 'validation' ? 'validation:' . $type : $where;
                foreach (Inbox::dir()->privateViewers($viewerKey, $entity) as $tuid) {
                    $allowed[$tuid] = true;
                }
            }
            $mentioned = array_values(array_filter($mentioned, static fn(int $u): bool => isset($allowed[$u])));
        }
        foreach ($mentioned as $uid) {
            InboxBuffer::add($uid, $type, $id, Inbox::MENTIONED, 'direct', ['in' => $where], $f);
        }
    }

    /**
     * Ids of the users mentioned in rich text: GLPI writes
     * `<span data-user-mention="true" data-user-id="5">@Name</span>`.
     *
     * @return list<int>
     */
    public static function mentions(string $html): array
    {
        if (!str_contains($html, 'data-user-mention')) {
            return [];
        }
        if (!str_contains($html, '<') && str_contains($html, '&lt;')) {
            $html = html_entity_decode($html, ENT_QUOTES | ENT_HTML5); // stored encoded (older GLPI)
        }
        $ids = [];
        preg_match_all('/<[a-z][^>]*\bdata-user-mention\s*=\s*["\']true["\'][^>]*>/i', $html, $tags);
        foreach ($tags[0] as $tag) {
            if (preg_match('/\bdata-user-id\s*=\s*["\']?(\d+)/i', $tag, $m) && (int) $m[1] > 0) {
                $ids[] = (int) $m[1];
            }
        }
        return array_values(array_unique($ids));
    }

    private static function onItil(CommonDBTM $item, string $action): void
    {
        $type = $item::class;
        $f = $item->fields;
        $id = (int) ($f['id'] ?? 0);
        $updates = $item->updates;
        if ($action === 'purge' || ($action === 'delete') || ($action === 'update' && in_array('is_deleted', $updates, true) && !empty($f['is_deleted']))) {
            InboxBuffer::cleanup("$type:$id"); // trash or purge: off every bell
            return;
        }
        if ($action === 'add') {
            if (!Inbox::dir()->hasAssignee($type, $id)) {
                InboxBuffer::broadcast($type, $id, Inbox::CREATED, Inbox::dir()->technicians((int) ($f['entities_id'] ?? 0)), $f);
            } else {
                self::toActors($type, $id, Inbox::CREATED, [], $f, others: false);
            }
            return;
        }
        if ($action !== 'update') {
            return;
        }
        if (in_array('entities_id', $updates, true)) {
            // Users in the previous entity may have lost READ access to this item: drop cached inboxes.
            InboxBuffer::invalidateAllCaches();
            $entity = (int) ($f['entities_id'] ?? 0);
            if (!Inbox::dir()->hasAssignee($type, $id)) {
                InboxBuffer::broadcast($type, $id, Inbox::TRANSFERRED, Inbox::dir()->technicians($entity), $f);
            } else {
                self::toActors($type, $id, Inbox::TRANSFERRED, [], $f, entity: $entity);
            }
            return;
        }
        if (in_array('status', $updates, true)) {
            // `from`: the status before, so that a change and its undoing cancel out (InboxMerge).
            $from = array_key_exists('status', $item->oldvalues) ? ['from' => (int) $item->oldvalues['status']] : [];
            self::toActors($type, $id, Inbox::STATUS_CHANGED, ['status' => (int) ($f['status'] ?? 0)] + $from, $f);
            return;
        }
        $fields = array_values(array_intersect(Inbox::WATCHED_FIELDS, $updates));
        if ($fields !== []) {
            self::toActors($type, $id, Inbox::UPDATED, ['fields' => $fields], $f);
        }
    }

    private static function onFollowup(array $f, string $action, array $updates): void
    {
        $type = (string) ($f['itemtype'] ?? '');
        $id = (int) ($f['items_id'] ?? 0);
        if (!in_array($type, Inbox::ITIL, true)) {
            return;
        }
        $event = match (true) {
            $action === 'add' => Inbox::COMMENTED,
            $action === 'update' && array_intersect(['content', 'is_private'], $updates) !== [] => Inbox::FOLLOWUP_UPDATED,
            $action === 'purge' => Inbox::FOLLOWUP_DELETED,
            default => null,
        };
        if ($event === null) {
            return;
        }
        // Private: assigned technicians holding followup::SEEPRIVATE (plus the author on edits/deletions).
        $private = !empty($f['is_private']);
        $allowUids = null;
        if ($private) {
            $entity = Inbox::dir()->entityOf($type, $id);
            $allowUids = $entity >= 0 ? array_flip(Inbox::dir()->privateViewers('followup', $entity)) : [];
            $author = (int) ($f['users_id'] ?? 0);
            if ($author > 0) {
                $allowUids[$author] = true;
            }
        }
        self::toActors($type, $id, $event, [], $f, assigneesOnly: $private, others: !$private, allowUids: $allowUids);
    }

    private static function onTask(string $type, array $f, string $action, array $updates): void
    {
        $fk = GlpiDirectory::LINKS[$type][2];
        $id = (int) ($f[$fk] ?? 0);
        $tech = (int) ($f['users_id_tech'] ?? 0);
        $private = !empty($f['is_private']);
        $allowUids = null;
        if ($private) {
            $entity = Inbox::dir()->entityOf($type, $id);
            $allowUids = $entity >= 0 ? array_flip(Inbox::dir()->privateViewers('task', $entity)) : [];
            $author = (int) ($f['users_id'] ?? 0);
            if ($author > 0) {
                $allowUids[$author] = true;
            }
            if ($tech > 0) {
                $allowUids[$tech] = true;
            }
            $groupTech = (int) ($f['groups_id_tech'] ?? 0);
            if ($groupTech > 0 && $entity >= 0) {
                $groupViewers = array_flip(Inbox::dir()->privateViewers('task_groups', $entity));
                foreach (Inbox::dir()->groupMembers($groupTech) as $guid) {
                    if (isset($groupViewers[$guid])) {
                        $allowUids[$guid] = true;
                    }
                }
            }
        }
        if ($action === 'add') {
            self::toActors($type, $id, Inbox::TASK_ADDED, [], $f, assigneesOnly: $private, others: !$private, allowUids: $allowUids);
        } elseif ($action === 'update' && array_intersect([...self::TASK_FIELDS, 'is_private'], $updates) !== []) {
            self::toActors($type, $id, Inbox::TASK_UPDATED, [], $f, assigneesOnly: $private, others: !$private, allowUids: $allowUids);
        } elseif ($action === 'purge') {
            self::toActors($type, $id, Inbox::TASK_DELETED, [], $f, assigneesOnly: $private, others: !$private, allowUids: $allowUids);
        }
        // The technician of the task is always told, directly.
        if ($tech > 0 && ($action === 'add' || ($action === 'update' && in_array('users_id_tech', $updates, true)))) {
            InboxBuffer::add($tech, $type, $id, Inbox::TASK_ADDED, 'direct', [], $f);
        }
    }

    private static function onSolution(array $f, string $action, array $updates): void
    {
        $type = (string) ($f['itemtype'] ?? '');
        $id = (int) ($f['items_id'] ?? 0);
        if (!in_array($type, Inbox::ITIL, true)) {
            return;
        }
        if ($action === 'add') {
            self::toActors($type, $id, Inbox::SOLUTION, [], $f);
        } elseif ($action === 'update' && in_array('status', $updates, true) && (int) ($f['status'] ?? 0) === CommonITILValidation::REFUSED) {
            // The requester refused it: technicians must act. Supersedes the status change.
            self::toActors($type, $id, Inbox::SOLUTION_REFUSED, [], $f, assigneesOnly: true, others: false);
        }
    }

    private static function onValidation(string $type, array $f, string $action, array $updates): void
    {
        $fk = GlpiDirectory::LINKS[$type][2];
        $id = (int) ($f[$fk] ?? 0);
        $status = (int) ($f['status'] ?? 0);
        if ($action === 'add') {
            $target = (int) ($f['items_id_target'] ?? $f['users_id_validate'] ?? 0);
            if (($f['itemtype_target'] ?? 'User') === 'Group') {
                foreach (Inbox::dir()->groupMembers($target) as $uid) {
                    InboxBuffer::add($uid, $type, $id, Inbox::VALIDATION_ASKED, 'group', [], $f);
                }
            } else {
                InboxBuffer::add($target, $type, $id, Inbox::VALIDATION_ASKED, 'direct', [], $f);
            }
        } elseif ($action === 'update' && in_array('status', $updates, true)
            && in_array($status, [CommonITILValidation::ACCEPTED, CommonITILValidation::REFUSED], true)) {
            // Approvals are internal: notify assigned technicians holding validation rights and
            // the validation requester, never plain requesters/observers or techs without approval rights.
            $entity = Inbox::dir()->entityOf($type, $id);
            $allowUids = $entity >= 0 ? array_flip(Inbox::dir()->privateViewers('validation:' . $type, $entity)) : [];
            self::toActors($type, $id, Inbox::VALIDATION_DONE, ['status' => $status], $f, assigneesOnly: true, others: false, allowUids: $allowUids);
            $requester = (int) ($f['users_id'] ?? 0);
            if ($requester > 0) {
                InboxBuffer::add($requester, $type, $id, Inbox::VALIDATION_DONE, 'direct', ['status' => $status], $f);
            }
        }
    }

    private static function onActor(string $class, array $f, string $action, array $updates): void
    {
        $type = self::USER_LINKS[$class] ?? self::GROUP_LINKS[$class];
        $id = (int) ($f[GlpiDirectory::LINKS[$type][2]] ?? 0);
        $isUser = isset(self::USER_LINKS[$class]);
        $members = $isUser ? [(int) ($f['users_id'] ?? 0)] : Inbox::dir()->groupMembers((int) ($f['groups_id'] ?? 0));

        if ($action === 'purge') {
            // No longer an actor (by any other way): their notifications on it go.
            $still = Inbox::dir()->actors($type, $id);
            $gone = array_values(array_filter($members, static fn(int $u) => $u > 0 && !isset($still[$u])));
            if ($gone !== []) {
                InboxBuffer::cleanup("$type:$id", $gone);
            }
            if ((int) ($f['type'] ?? 0) === CommonITILActor::ASSIGN && !Inbox::dir()->hasAssignee($type, $id)) {
                // Removing the last assignee puts the item back into every technician's "New" queue.
                InboxBuffer::invalidateAllCaches();
            }
            return;
        }
        if ($action !== 'add' && !($action === 'update' && in_array('type', $updates, true))) {
            return;
        }
        $role = (int) ($f['type'] ?? 0);
        $channel = $isUser ? 'direct' : 'group';
        if ($role === CommonITILActor::ASSIGN) {
            // Assigning an item can remove it from every technician's "New" (unassigned) queue,
            // and the acting user is skipped by InboxBuffer::add(): invalidate cached bell lists.
            InboxBuffer::invalidateAllCaches();
            foreach ($members as $uid) {
                InboxBuffer::add($uid, $type, $id, Inbox::ASSIGNED, $channel, [], $f);
            }
        } elseif ($role === CommonITILActor::REQUESTER || $role === CommonITILActor::OBSERVER) {
            $detail = ['role' => $role === CommonITILActor::REQUESTER ? 'requester' : 'observer'];
            foreach ($members as $uid) {
                InboxBuffer::add($uid, $type, $id, Inbox::ACTOR_ADDED, $channel, $detail, $f);
            }
        }
    }

    /** A document linked to the item itself; private (GLPI 12): assigned technicians holding document::SEEPRIVATE only. */
    private static function onDocument(array $f, string $action): void
    {
        $type = (string) ($f['itemtype'] ?? '');
        if ($action !== 'add' || !in_array($type, Inbox::ITIL, true)) {
            return;
        }
        $id = (int) ($f['items_id'] ?? 0);
        $private = !empty($f['is_private']);
        if ($private) {
            $entity = Inbox::dir()->entityOf($type, $id);
            $allowed = $entity >= 0 ? array_flip(Inbox::dir()->privateViewers('document', $entity)) : [];
            self::toActors($type, $id, Inbox::DOCUMENT_ADDED, [], $f, assigneesOnly: true, others: false, allowUids: $allowed);
            return;
        }
        self::toActors($type, $id, Inbox::DOCUMENT_ADDED, [], $f, assigneesOnly: false, others: true);
    }

    /**
     * A pending reason set on the item (added, or changed in place: GLPI updates it when a
     * followup changes the reason), or lifted.
     */
    private static function onPendingReason(array $f, string $action, array $updates): void
    {
        $type = (string) ($f['itemtype'] ?? '');
        $id = (int) ($f['items_id'] ?? 0);
        if (!in_array($type, Inbox::ITIL, true)) {
            return;
        }
        if ($action === 'add' || ($action === 'update' && in_array('pendingreasons_id', $updates, true))) {
            $reason = Inbox::dir()->pendingReasonName((int) ($f['pendingreasons_id'] ?? 0));
            self::toActors($type, $id, Inbox::PENDING_ADDED, $reason === '' ? [] : ['reason' => $reason], $f);
        } elseif ($action === 'purge') {
            self::toActors($type, $id, Inbox::PENDING_REMOVED, [], $f);
        }
    }

    private static function onProjectTask(array $f, string $action, array $updates): void
    {
        $id = (int) ($f['id'] ?? 0);
        if ($action === 'purge' || $action === 'delete') {
            InboxBuffer::cleanup("ProjectTask:$id");
            return;
        }
        if ($action === 'add') {
            $event = Inbox::CREATED;
            $detail = [];
        } elseif ($action === 'update' && array_intersect(['projectstates_id', 'percent_done'], $updates) !== []) {
            $event = Inbox::STATUS_CHANGED;
            $detail = [];
        } elseif ($action === 'update' && ($fields = array_values(array_intersect(['name', 'content', 'plan_start_date', 'plan_end_date'], $updates))) !== []) {
            $event = Inbox::UPDATED;
            $detail = ['fields' => $fields];
        } else {
            return;
        }
        foreach (Inbox::dir()->projectTaskMembers($id) as $uid => $channel) {
            InboxBuffer::add($uid, 'ProjectTask', $id, $event, $channel, $detail, $f);
        }
    }

    private static function onProjectTaskTeam(array $f, string $action): void
    {
        $task = (int) ($f['projecttasks_id'] ?? 0);
        $member = (int) ($f['items_id'] ?? 0);
        $itemtype = (string) ($f['itemtype'] ?? '');
        if ($task <= 0 || $member <= 0) {
            return;
        }
        if ($action === 'purge') {
            $members = match ($itemtype) {
                'User'  => [$member],
                'Group' => Inbox::dir()->groupMembers($member),
                default => [],
            };
            if ($members === []) {
                return;
            }
            $still = Inbox::dir()->projectTaskMembers($task);
            $gone = array_values(array_filter($members, static fn(int $u): bool => $u > 0 && !isset($still[$u])));
            if ($gone !== []) {
                InboxBuffer::cleanup("ProjectTask:$task", $gone);
            }
            return;
        }
        if ($action !== 'add') {
            return;
        }
        if ($itemtype === 'User') {
            InboxBuffer::add($member, 'ProjectTask', $task, Inbox::ASSIGNED, 'direct', [], $f);
        } elseif ($itemtype === 'Group') {
            foreach (Inbox::dir()->groupMembers($member) as $uid) {
                InboxBuffer::add($uid, 'ProjectTask', $task, Inbox::ASSIGNED, 'group', [], $f);
            }
        }
    }

    /**
     * Every actor of the item (or its assignees), then "others" who asked for it.
     *
     * @param array<int, mixed>|null $allowUids When non-null, restricts actor recipients to keys present in this set.
     */
    private static function toActors(
        string $type,
        int $id,
        string $event,
        array $detail,
        array $f,
        bool $assigneesOnly = false,
        bool $others = true,
        ?int $entity = null,
        ?array $allowUids = null,
    ): void {
        if ($id <= 0) {
            return;
        }
        $actors = Inbox::dir()->actors($type, $id);
        $hasDirectAssignee = false;
        foreach ($actors as $a) {
            if ($a['channel'] === 'direct' && in_array(CommonITILActor::ASSIGN, $a['types'], true)) {
                $hasDirectAssignee = true;
                break;
            }
        }
        $alwaysNotifyGroup = in_array($event, [Inbox::CREATED, Inbox::ASSIGNED, Inbox::TRANSFERRED], true);
        $groupPrefUids = [];
        if ($hasDirectAssignee && !$alwaysNotifyGroup) {
            foreach ($actors as $uid => $a) {
                if ($a['channel'] === 'group' && (!$assigneesOnly || in_array(CommonITILActor::ASSIGN, $a['types'], true))) {
                    $groupPrefUids[] = $uid;
                }
            }
        }
        $groupPrefs = $groupPrefUids !== [] ? InboxPreferences::getMany($groupPrefUids) : [];
        foreach ($actors as $uid => $a) {
            if ($allowUids !== null && !isset($allowUids[$uid])) {
                continue;
            }
            if ($assigneesOnly && !in_array(CommonITILActor::ASSIGN, $a['types'], true)) {
                continue;
            }
            if (
                $hasDirectAssignee
                && $a['channel'] === 'group'
                && !$alwaysNotifyGroup
                && !(bool) ($groupPrefs[$uid]['notify_group_assigned'] ?? false)
            ) {
                continue;
            }
            InboxBuffer::add($uid, $type, $id, $event, $a['channel'], $detail, $f);
        }
        if ($others) {
            $entity ??= Inbox::dir()->entityOf($type, $id);
            foreach (Inbox::dir()->others($type, $entity) as $uid) {
                if (!isset($actors[$uid])) {
                    InboxBuffer::add($uid, $type, $id, $event, 'other', $detail, $f);
                }
            }
        }
    }
}
