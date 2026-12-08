<?php

/**
 * @license GPL-3.0-or-later
 */

namespace GlpiPlugin\Realtime;

use CommonITILActor;

/**
 * Notifications nobody's action triggers, found by the "slaalert" automatic action:
 * times to resolve, planning reminders of tasks, approvals still waiting.
 */
final class InboxAlerts
{
    /** The longest `sla_alert` choice, in seconds: how far ahead tickets are looked at. */
    private const SLA_HORIZON = 240 * 60;

    /**
     * Assigned technicians (direct, or through an assigned group) of tickets nearing their
     * time to resolve (within their `sla_alert` preference) or past it (within a day: an
     * old backlog is not announced at once), once per ticket, event and time to resolve
     * (a new one after a change of SLA warns again). Returns the notifications added.
     */
    public static function slaAlerts(int $now): int
    {
        $added = 0;
        foreach (Inbox::dir()->dueTickets($now - DAY_TIMESTAMP, $now + self::SLA_HORIZON) as $id => $ttr) {
            $event = $ttr <= $now ? Inbox::TTR_LATE : Inbox::TTR_SOON;
            $detail = ['ttr' => $ttr];
            $done = array_flip(Inbox::dir()->notified('Ticket', $id, $event, (string) json_encode($detail)));
            $actors = Inbox::dir()->actors('Ticket', $id);
            $assignUids = [];
            foreach ($actors as $uid => $a) {
                if (in_array(CommonITILActor::ASSIGN, $a['types'], true) && !isset($done[$uid])) {
                    $assignUids[] = $uid;
                }
            }
            $prefs = $assignUids !== [] ? InboxPreferences::getMany($assignUids) : [];
            foreach ($assignUids as $uid) {
                $minutes = (int) ($prefs[$uid]['sla_alert'] ?? 0);
                if ($minutes <= 0 || ($event === Inbox::TTR_SOON && $ttr - $now > $minutes * 60)) {
                    continue;
                }
                InboxBuffer::add($uid, 'Ticket', $id, $event, $actors[$uid]['channel'], $detail, [], system: true);
                $added++;
            }
        }
        return $added;
    }

    /**
     * GLPI's planning reminders of tasks (ITIL tasks: on their ticket, change or problem;
     * project tasks), to the user who set them, once their time came (within a day: an old
     * backlog is not announced at once), once per reminder time. GLPI mails them only when
     * its own notifications are on: the bell does not depend on that.
     */
    public static function planningRecalls(int $now): int
    {
        $added = 0;
        foreach (Inbox::dir()->dueRecalls($now - DAY_TIMESTAMP, $now) as $r) {
            $detail = ['when' => $r['when'], 'task' => $r['task']];
            if (in_array($r['users_id'], Inbox::dir()->notified($r['itemtype'], $r['items_id'], Inbox::PLANNING_RECALL, (string) json_encode($detail)), true)) {
                continue;
            }
            InboxBuffer::add($r['users_id'], $r['itemtype'], $r['items_id'], Inbox::PLANNING_RECALL, 'direct', $detail, [], system: true);
            $added++;
        }
        return $added;
    }

    /**
     * Approvals still waiting after their entity's reminder interval (GLPI's "Approval
     * reminder", per entity): their approver (user, or members of the group) is reminded
     * once per interval elapsed, within a day of it (no backlog at once). Like GLPI's own
     * reminder, but whether or not GLPI's notifications are on.
     */
    public static function validationReminders(int $now): int
    {
        $added = 0;
        foreach (Inbox::dir()->waitingValidations() as $v) {
            $interval = $v['interval'];
            $elapsed = $now - $v['submitted'];
            $n = $interval > 0 ? intdiv($elapsed, $interval) : 0;
            if ($n < 1 || $elapsed - $n * $interval > DAY_TIMESTAMP) {
                continue;
            }
            $detail = ['validation' => $v['id'], 'n' => $n];
            $done = array_flip(Inbox::dir()->notified($v['itemtype'], $v['items_id'], Inbox::VALIDATION_REMINDER, (string) json_encode($detail)));
            $group = $v['target_type'] === 'Group';
            foreach ($group ? Inbox::dir()->groupMembers($v['target_id']) : [$v['target_id']] as $uid) {
                if ($uid > 0 && !isset($done[$uid])) {
                    InboxBuffer::add($uid, $v['itemtype'], $v['items_id'], Inbox::VALIDATION_REMINDER, $group ? 'group' : 'direct', $detail, [], system: true);
                    $added++;
                }
            }
        }
        return $added;
    }
}
