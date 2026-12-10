<?php

/**
 * @license GPL-3.0-or-later
 */

declare(strict_types=1);

namespace GlpiPlugin\Realtime;

/**
 * Who is concerned by an item: GLPI database lookups used to choose the recipients of a
 * notification. Behind an interface so that the recording rules can be tested without
 * a database.
 */
interface Directory
{
    /**
     * User actors of an ITIL object: direct ones, and members of actor groups
     * (with subgroups when the group has recursive membership). Direct wins over group.
     *
     * @return array<int, array{channel: 'direct'|'group', types: list<int>}> uid => how
     */
    public function actors(string $itemtype, int $id): array;

    /**
     * Batched `actors()` lookup for multiple items of the same ITIL type.
     *
     * @param list<int> $ids
     * @return array<int, array<int, array{channel: 'direct'|'group', types: list<int>}>> item id => actors
     */
    public function actorsBatch(string $itemtype, array $ids): array;

    /** Whether a user or a group is assigned (CommonITILActor::ASSIGN). */
    public function hasAssignee(string $itemtype, int $id): bool;

    /**
     * Active members of a group, subgroups included when membership is recursive.
     *
     * @return list<int>
     */
    public function groupMembers(int $groups_id): array;

    /**
     * Active users with a central (technician) profile covering the entity: on the entity
     * itself, or recursive on one of its ancestors.
     *
     * @return list<int>
     */
    public function technicians(int $entities_id): array;

    /**
     * Technicians covering the entity who may see private followups (`where = 'followup'`)
     * or private tasks (`where = 'task'`).
     *
     * @return list<int>
     */
    public function privateViewers(string $where, int $entities_id): array;

    /**
     * Technicians covering the entity who may see items they are not actors of (`Ticket::STEAL`
     * on Ticket, `CommonITILObject::READALL` on Change/Problem) and asked to be told
     * (`notify_others` preference).
     *
     * @return list<int>
     */
    public function others(string $itemtype, int $entities_id): array;

    /** Team of a project task. @return array<int, 'direct'|'group'> */
    public function projectTaskMembers(int $projecttasks_id): array;

    /** Entity of an item, -1 when it does not exist. */
    public function entityOf(string $itemtype, int $id): int;

    /**
     * Open tickets (not solved, closed or deleted) whose time to resolve is between $from
     * and $to (Unix seconds).
     *
     * @return array<int, int> id => time to resolve (Unix seconds)
     */
    public function dueTickets(int $from, int $to): array;

    /**
     * GLPI planning reminders whose time is between $from and $to (Unix seconds), of tasks
     * of open, not deleted tickets, changes and problems (on the parent item), and of
     * project tasks.
     *
     * @return list<array{users_id: int, itemtype: string, items_id: int, when: int, task: string}>
     *         `task`: "TicketTask:12", the task the reminder is about
     */
    public function dueRecalls(int $from, int $to): array;

    /**
     * Approvals waiting on open, not deleted tickets and changes of entities with an
     * approval reminder interval.
     *
     * @return list<array{id: int, itemtype: string, items_id: int, submitted: int, interval: int, target_type: string, target_id: int}>
     *         `submitted`: Unix seconds; `interval`: seconds; `target_type`: 'User' or 'Group'
     */
    public function waitingValidations(): array;

    /** Name of a pending reason ('' when unknown). */
    public function pendingReasonName(int $id): string;

    /**
     * Of these users, those who may use the plugin: one of their profiles has the right
     * (Access), whatever the entity. All of them when the right does not exist yet.
     *
     * @param list<int> $uids
     * @return list<int>
     */
    public function withAccess(array $uids): array;

    /** Users who already have this notification (same item, event and detail). @return list<int> */
    public function notified(string $itemtype, int $id, string $event, string $detail): array;

    /**
     * Batched `notified()` lookup for multiple `(itemtype, id, event, detail)` tuples.
     * Returns `array<string, list<int>>` keyed by `"$itemtype|$id|$event|$detail"`.
     *
     * @param list<array{0: string, 1: int, 2: string, 3: string}> $queries
     * @return array<string, list<int>>
     */
    public function notifiedBatch(array $queries): array;
}
