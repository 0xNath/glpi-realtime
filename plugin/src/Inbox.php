<?php

/**
 * @license GPL-3.0-or-later
 */

namespace GlpiPlugin\Realtime;

/**
 * Personal notifications ("bell"), stored in GLPI's database and pushed live.
 *
 * This class holds what the other Inbox* classes share (tables, events, item types) and
 * GLPI's entry points that name it (automatic actions are registered on Inbox::class):
 * - InboxRecorder: item hooks choose the recipients;
 * - InboxBuffer: rows buffered during the request, de-duplicated, written at its end,
 *   and the live pushes (no content, see Events);
 * - InboxAlerts: alerts of the "slaalert" automatic action (no author);
 * - InboxPreferences: each user's settings;
 * - InboxStore, InboxMerge, InboxView: rows in the database, folding, the bell's list.
 *
 * Reading (InboxStore) happens in the recipient's own GLPI session: GLPI checks READ on
 * every item before its title is shown, so rights and entities always apply.
 */
final class Inbox
{
    public const TABLE = 'glpi_plugin_realtime_notifications';
    public const PREFS_TABLE = 'glpi_plugin_realtime_preferences';

    // Events (also the `kind` of the live notification).
    public const CREATED = 'created';
    public const ASSIGNED = 'assigned';
    public const COMMENTED = 'commented';
    public const TASK_ADDED = 'task_added';
    public const SOLUTION = 'solution';
    public const SOLUTION_REFUSED = 'solution_refused';
    public const STATUS_CHANGED = 'status_changed';
    public const UPDATED = 'updated';
    public const VALIDATION_ASKED = 'validation_asked';
    public const VALIDATION_DONE = 'validation_done';
    public const TRANSFERRED = 'transferred';
    /** Someone wrote "@user" (GLPI's mentions) in a description, followup, task, solution or approval. */
    public const MENTIONED = 'mentioned';
    /** A ticket assigned to the user nears its time to resolve (`sla_alert` minutes before). */
    public const TTR_SOON = 'ttr_soon';
    /** ...or passed it. */
    public const TTR_LATE = 'ttr_late';
    /** Added as a requester or an observer (`detail.role`). */
    public const ACTOR_ADDED = 'actor_added';
    /** A document attached to the item itself (not to a followup: that one is `commented`). */
    public const DOCUMENT_ADDED = 'document_added';
    /** Put on hold with a pending reason (`detail.reason`), or the reason lifted. */
    public const PENDING_ADDED = 'pending_added';
    public const PENDING_REMOVED = 'pending_removed';
    /** Followups and tasks edited or deleted (the `notify_edits` preference). */
    public const FOLLOWUP_UPDATED = 'followup_updated';
    public const FOLLOWUP_DELETED = 'followup_deleted';
    public const TASK_UPDATED = 'task_updated';
    public const TASK_DELETED = 'task_deleted';
    public const EDITS = [self::FOLLOWUP_UPDATED, self::FOLLOWUP_DELETED, self::TASK_UPDATED, self::TASK_DELETED];
    /** GLPI's planning reminder of a task, to its user (`detail.when`, `detail.task`). */
    public const PLANNING_RECALL = 'planning_recall';
    /** An approval still waiting after the entity's reminder interval (`detail.n`: which one). */
    public const VALIDATION_REMINDER = 'validation_reminder';
    /** The SLA Tribunal of the 3D hub sentenced a group member to an overdue ticket (detail: loser). */
    public const TRIBUNAL = 'sla_tribunal';

    /** Updated fields worth a notification ("updated" event). */
    public const WATCHED_FIELDS = ['name', 'content', 'priority', 'urgency', 'impact', 'itilcategories_id', 'type', 'time_to_resolve'];

    public const ITIL = ['Ticket', 'Change', 'Problem'];

    /** Item classes whose hooks feed the inbox. */
    public const CLASSES = [
        'Ticket', 'Change', 'Problem', 'ProjectTask', 'ProjectTaskTeam', 'ITILFollowup', 'ITILSolution',
        'TicketTask', 'ChangeTask', 'ProblemTask', 'TicketValidation', 'ChangeValidation',
        'Ticket_User', 'Change_User', 'Problem_User', 'Group_Ticket', 'Change_Group', 'Group_Problem',
        'Document_Item', 'PendingReason_Item',
    ];

    public static ?Directory $directory = null;

    /** Where actors, groups and technicians come from (GLPI's database, or a test double). */
    public static function dir(): Directory
    {
        return self::$directory ??= new GlpiDirectory();
    }

    // ------------------------------------------------------------------ cron

    /** @return array{description: string, parameter?: string} */
    public static function cronInfo(string $name): array
    {
        if ($name === 'slaalert') {
            return ['description' => 'Bell alerts: time to resolve of assigned tickets, planning reminders of tasks, approval reminders'];
        }
        return [
            'description' => 'Purge read notifications, those of inactive users, and visits older than 180 days',
            'parameter'   => 'Days a read notification is kept',
        ];
    }

    public static function cronSlaalert(\CronTask $task): int
    {
        if (!Settings::featureEnabled('bell')) {
            return 0;
        }
        $now = time();
        $task->addVolume(InboxAlerts::slaAlerts($now) + InboxAlerts::planningRecalls($now) + InboxAlerts::validationReminders($now));
        // Written and published now, not only at the end of the process (setup.php registers
        // that flush early, as GLPI's command line exits in its own shutdown handler).
        Events::flush();
        return 1;
    }

    public static function cronInboxpurge(\CronTask $task): int
    {
        $days = max(1, (int) ($task->fields['param'] ?? 30));
        $n = InboxStore::purge($days) + Reads::purge();
        $task->addVolume($n);
        return 1;
    }

    /** @internal tests: forgets everything kept during the request. */
    public static function reset(): void
    {
        InboxBuffer::reset();
        InboxPreferences::reset();
    }
}
