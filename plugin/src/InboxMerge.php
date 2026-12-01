<?php

/**
 * @license GPL-3.0-or-later
 */

namespace GlpiPlugin\Realtime;

/**
 * Folds a new notification into the user's unread one of the same kind on the same item
 * ("since you last looked"): two followups are "2 new followups", a status changed and
 * changed back is nothing new. Read notifications are never touched: what comes after
 * reading is a new row. Pure rules; InboxStore applies them to the database.
 */
final class InboxMerge
{
    /** Event => family: an unread row of the family takes in the new event. */
    private const FAMILIES = [
        Inbox::COMMENTED        => 'followup',
        Inbox::FOLLOWUP_UPDATED => 'followup',
        Inbox::TASK_ADDED       => 'task',
        Inbox::TASK_UPDATED     => 'task',
        Inbox::FOLLOWUP_DELETED => 'followup_deleted',
        Inbox::TASK_DELETED     => 'task_deleted',
        Inbox::UPDATED          => 'updated',
        Inbox::DOCUMENT_ADDED   => 'document',
        Inbox::STATUS_CHANGED   => 'status',
        Inbox::PENDING_ADDED    => 'pending',
        Inbox::PENDING_REMOVED  => 'pending',
        Inbox::ACTOR_ADDED      => 'actor',
    ];
    /** Within a family, what a new one says more than an edit. */
    private const STRONGER = [Inbox::COMMENTED, Inbox::TASK_ADDED];
    /** Authors kept on a folded row (the latest ones). */
    private const MAX_ACTORS = 5;

    /**
     * Events an unread row must have to take in $event; [] when it is never folded
     * (approvals, assignments, mentions, solutions, reminders: each asks for something).
     *
     * @return list<string>
     */
    public static function family(string $event): array
    {
        $family = self::FAMILIES[$event] ?? null;
        return $family === null ? [] : array_keys(array_filter(self::FAMILIES, static fn(string $f) => $f === $family));
    }

    /**
     * What to do with $new given the user's latest unread row $old of its family:
     * ['insert'] (a row of its own), ['update', fields of $old to set], or ['delete']
     * ($old goes and nothing is added: back to what the user knew).
     *
     * @param array{event: string, channel: string, detail: string, actor_users_id: int} $old
     * @param array{event: string, channel: string, detail: string, actor_users_id: int} $new
     * @return array{0: 'insert'}|array{0: 'delete'}|array{0: 'update', 1: array<string, mixed>}
     */
    public static function merge(array $old, array $new): array
    {
        if (!in_array($old['event'], self::family($new['event']), true)) {
            return ['insert'];
        }
        $o = self::detail($old['detail']);
        $n = self::detail($new['detail']);
        $event = $new['event'];
        $detail = [];

        switch (self::FAMILIES[$event]) {
            case 'actor':
                if (($o['role'] ?? null) !== ($n['role'] ?? null)) {
                    return ['insert']; // requester and observer: two different news
                }
                $detail = ['role' => $n['role'] ?? null];
                break;
            case 'pending':
                if ($old['event'] !== $event) {
                    return ['delete']; // put on hold and lifted (or the reverse) before reading
                }
                $detail = $n; // the latest reason
                break;
            case 'status':
                $from = $o['from'] ?? null;
                if ($from !== null && ($n['status'] ?? null) === $from) {
                    return ['delete']; // changed, then back to what the user knew
                }
                $detail = ['status' => $n['status'] ?? null] + ($from !== null ? ['from' => $from] : []);
                break;
            case 'updated':
                $detail = ['fields' => array_values(array_unique([...($o['fields'] ?? []), ...($n['fields'] ?? [])]))];
                break;
            default:
                // Followups, tasks, deletions, documents: counted. A new one says more than
                // an edit; an edit of an unread new one adds nothing to count.
                if (in_array($old['event'], self::STRONGER, true) || in_array($event, self::STRONGER, true)) {
                    $event = in_array($old['event'], self::STRONGER, true) ? $old['event'] : $event;
                }
                $count = ($old['event'] === $event ? (int) ($o['count'] ?? 1) : 0) + ($new['event'] === $event ? 1 : 0);
                if ($count > 1) {
                    $detail['count'] = $count;
                }
        }

        // Authors in the order they last acted: one acting again moves last.
        $latest = (int) $new['actor_users_id'];
        $actors = array_values(array_filter(array_unique([...($o['actors'] ?? [(int) $old['actor_users_id']])]), static fn(int $a) => $a > 0 && $a !== $latest));
        if ($latest > 0) {
            $actors[] = $latest;
        }
        if (count($actors) > 1) {
            $detail['actors'] = array_slice($actors, -self::MAX_ACTORS);
        }
        $detail = array_filter($detail, static fn($v) => $v !== null);
        $rank = ['direct' => 3, 'group' => 2, 'other' => 1];
        return ['update', [
            'event'          => $event,
            'channel'        => ($rank[$new['channel']] ?? 0) > ($rank[$old['channel']] ?? 0) ? $new['channel'] : $old['channel'],
            'detail'         => $detail === [] ? '' : (string) json_encode($detail),
            'actor_users_id' => (int) $new['actor_users_id'],
        ]];
    }

    /** @return array<string, mixed> */
    private static function detail(string $json): array
    {
        $d = $json === '' ? [] : json_decode($json, true);
        return is_array($d) ? $d : [];
    }
}
