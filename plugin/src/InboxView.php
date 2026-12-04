<?php

/**
 * @license GPL-3.0-or-later
 */

namespace GlpiPlugin\Realtime;

use CommonITILObject;

/** Pure rules of the bell: preference filter, queues, counters. */
final class InboxView
{
    public const QUEUES = ['new', 'mine', 'team', 'observed', 'requested', 'other', 'resolved', 'closed'];

    public const TABS = ['all', 'new', 'mine', 'team', 'observed', 'requested', 'other', 'resolved', 'closed', 'ended'];

    /** Rows hidden by the user's "which notifications" preferences. */
    public static function wanted(array $row, array $prefs): bool
    {
        if (($row['event'] ?? '') === Inbox::MENTIONED) {
            return (bool) ($prefs['notify_mentions'] ?? true);
        }
        if (in_array($row['event'] ?? '', Inbox::EDITS, true) && !($prefs['notify_edits'] ?? true)) {
            return false;
        }
        $slug = strtolower((string) $row['itemtype']);
        $channel = (string) $row['channel'];
        if (in_array($channel, ['direct', 'group'], true)) {
            return (bool) ($prefs["notify_{$slug}_{$channel}"] ?? true);
        }
        if ($channel === 'other') {
            return (bool) $prefs['notify_others'];
        }
        return true; // broadcast / seen
    }

    /**
     * Observer / requester roles of the user (directly or via a group) on an ITIL item.
     *
     * @param array{
     *     observer_users?: list<int>,
     *     observer_groups?: list<int>,
     *     requester_users?: list<int>,
     *     requester_groups?: list<int>,
     * } $object
     * @param list<int> $myGroups
     * @return list<'observer'|'requester'>
     */
    public static function roles(string $itemtype, array $object, int $uid, array $myGroups): array
    {
        if (!in_array($itemtype, Inbox::ITIL, true)) {
            return [];
        }
        $roles = [];
        $obsUsers = $object['observer_users'] ?? [];
        $obsGroups = $object['observer_groups'] ?? [];
        if (in_array($uid, $obsUsers, true) || array_intersect($obsGroups, $myGroups) !== []) {
            $roles[] = 'observer';
        }
        $reqUsers = $object['requester_users'] ?? [];
        $reqGroups = $object['requester_groups'] ?? [];
        if (in_array($uid, $reqUsers, true) || array_intersect($reqGroups, $myGroups) !== []) {
            $roles[] = 'requester';
        }
        return $roles;
    }

    /**
     * Queue of an item for the user.
     *
     * @param array{
     *     status?: int,
     *     assigned_users?: list<int>,
     *     assigned_groups?: list<int>,
     *     observer_users?: list<int>,
     *     observer_groups?: list<int>,
     *     requester_users?: list<int>,
     *     requester_groups?: list<int>,
     * } $object
     * @param list<int> $myGroups
     */
    public static function queue(string $itemtype, array $object, string $channel, int $uid, array $myGroups): string
    {
        if (!in_array($itemtype, Inbox::ITIL, true)) {
            return match ($channel) {
                'direct' => 'mine',
                'group'  => 'team',
                default  => 'other',
            };
        }
        $status = (int) ($object['status'] ?? 0);
        if ($status === CommonITILObject::CLOSED) {
            return 'closed';
        }
        if ($status === CommonITILObject::SOLVED) {
            return 'resolved';
        }
        $users = $object['assigned_users'] ?? [];
        $groups = $object['assigned_groups'] ?? [];
        if ($users === [] && $groups === []) {
            return 'new';
        }
        if (in_array($uid, $users, true)) {
            return 'mine';
        }
        if (array_intersect($groups, $myGroups) !== []) {
            return 'team';
        }
        $roles = self::roles($itemtype, $object, $uid, $myGroups);
        if (in_array('observer', $roles, true)) {
            return 'observed';
        }
        if (in_array('requester', $roles, true)) {
            return 'requested';
        }
        return 'other';
    }

    /**
     * Unread items (not notifications) per tab, and in total, after the display
     * preferences (resolved/closed shown or not).
     *
     * @param list<array{key: string, queue: string, is_read: bool, roles?: list<'observer'|'requester'>}> $items
     * @param array<string, mixed> $prefs
     * @return array<string, int>
     */
    public static function counts(array $items, array $prefs): array
    {
        $seen = [];
        foreach (self::TABS as $tab) {
            $seen[$tab] = [];
        }
        foreach ($items as $i) {
            if ($i['is_read'] || !self::visible($i['queue'], $prefs)) {
                continue;
            }
            $roles = $i['roles'] ?? [];
            foreach (self::TABS as $tab) {
                if (self::inTab($i['queue'], $tab, $roles)) {
                    $seen[$tab][$i['key']] = true;
                }
            }
        }
        $out = [];
        foreach (self::TABS as $tab) {
            $out[$tab] = count($seen[$tab]);
        }
        return $out;
    }

    public static function visible(string $queue, array $prefs): bool
    {
        return match ($queue) {
            'resolved' => (bool) $prefs['show_resolved'],
            'closed'   => (bool) $prefs['show_closed'],
            default    => true,
        };
    }

    /**
     * Items of a tab ("ended" is resolved + closed; "observed" and "requested" also match
     * active items where the user holds that role alongside another queue).
     *
     * @param list<'observer'|'requester'> $roles
     */
    public static function inTab(string $queue, string $tab, array $roles = []): bool
    {
        if ($tab === 'all') {
            return true;
        }
        if ($tab === 'ended') {
            return in_array($queue, ['resolved', 'closed'], true);
        }
        if ($tab === 'observed') {
            return $queue === 'observed' || (in_array('observer', $roles, true) && !in_array($queue, ['resolved', 'closed'], true));
        }
        if ($tab === 'requested') {
            return $queue === 'requested' || (in_array('requester', $roles, true) && !in_array($queue, ['resolved', 'closed'], true));
        }
        return $queue === $tab;
    }
}
