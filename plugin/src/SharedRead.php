<?php

/**
 * @license GPL-3.0-or-later
 */

namespace GlpiPlugin\Realtime;

use Session;

/**
 * Shared reading: what a technician reads is read for the other technicians in shared
 * mode (a team inbox). Per entity (Administration > Entities > Realtime): shared,
 * per user, the user's choice (their "shared reading" preference), or inherited from
 * the parent entity; the root entity, when not set, leaves the choice to each user. The
 * item's entity decides.
 *
 * Never shared: what is addressed to one person (mentions, approvals asked of them and
 * their reminders, planning reminders), self-service users' notifications, and the
 * timeline's "new since your last visit" (Reads).
 */
final class SharedRead
{
    public const TABLE = 'glpi_plugin_realtime_entities';

    public const INHERIT = -2;
    public const USER = 0;
    public const SHARED = 1;
    public const PERSONAL = 2;

    /** Events addressed to one person: their reading is theirs alone (and "assigned" when direct). */
    public const PERSONAL_EVENTS = [Inbox::MENTIONED, Inbox::VALIDATION_ASKED, Inbox::VALIDATION_REMINDER, Inbox::PLANNING_RECALL];

    public const ITEMTYPES = ['Ticket', 'Change', 'Problem'];

    /** @var array<int, int> */
    private static array $cache = [];
    /** @var array<int, list<int>> Per-request memoized technicians with plugin access per entity */
    private static array $techniciansCache = [];

    /**
     * The mode of an entity: its own value, else its parent's, up to the root (whose
     * default is the user's choice).
     *
     * @param array<int, int> $values entity => stored value (missing: not set)
     * @param list<int> $chain the entity, its parent, ..., the root entity (0)
     */
    public static function resolve(array $values, array $chain): int
    {
        foreach ($chain as $entity) {
            $v = $values[$entity] ?? self::INHERIT;
            if ($v !== self::INHERIT) {
                return $v;
            }
        }
        return self::USER;
    }

    /** Whether a user reads in shared mode, given the entity's mode and their preference. */
    public static function shared(int $mode, bool $preference): bool
    {
        return $mode === self::SHARED || ($mode === self::USER && $preference);
    }

    public static function modeOf(int $entities_id): int
    {
        global $DB;
        if (isset(self::$cache[$entities_id])) {
            return self::$cache[$entities_id];
        }
        $chain = [$entities_id];
        $parents = getAncestorsOf('glpi_entities', $entities_id); // id => id, root first
        foreach (array_reverse(array_values($parents)) as $p) {
            $chain[] = (int) $p;
        }
        $values = [];
        foreach ($DB->request(['SELECT' => ['entities_id', 'unread_mode'], 'FROM' => self::TABLE, 'WHERE' => ['entities_id' => $chain]]) as $row) {
            $values[(int) $row['entities_id']] = (int) $row['unread_mode'];
        }
        return self::$cache[$entities_id] = self::resolve($values, $chain);
    }

    /** The stored value of an entity (INHERIT when not set; USER for the root). */
    public static function stored(int $entities_id): int
    {
        global $DB;
        $row = $DB->request(['SELECT' => ['unread_mode'], 'FROM' => self::TABLE, 'WHERE' => ['entities_id' => $entities_id]])->current();
        return $row ? (int) $row['unread_mode'] : ($entities_id === 0 ? self::USER : self::INHERIT);
    }

    public static function store(int $entities_id, int $mode): void
    {
        global $DB;
        if (!in_array($mode, [self::INHERIT, self::USER, self::SHARED, self::PERSONAL], true) || ($entities_id === 0 && $mode === self::INHERIT)) {
            return;
        }
        $DB->updateOrInsert(self::TABLE, ['unread_mode' => $mode], ['entities_id' => $entities_id]);
        self::$cache = [];
        InboxCache::invalidateAll();
    }

    /**
     * $uid read the $events notifications they had on $type:$id (and, $offered, the
     * unassigned ticket that was in their "New" queue): in shared mode, the other
     * technicians in shared mode have the same notifications read too, and the ticket
     * leaves their "New" queue. Only what the reader had: the author of a change, who has
     * no notification of it, reads nothing for the others by displaying the item again.
     * Their bells refresh. Returns the users concerned.
     *
     * @param list<string> $events
     * @return list<int>
     */
    public static function propagate(int $uid, string $type, int $id, array $events, bool $offered = false, bool $deferCache = false): array
    {
        global $DB;
        $events = array_values(array_diff($events, self::PERSONAL_EVENTS));
        if (!in_array($type, self::ITEMTYPES, true) || ($events === [] && !$offered) || Session::getCurrentInterface() !== 'central') {
            return [];
        }
        $dir = Inbox::dir();
        $entity = $dir->entityOf($type, $id);
        if ($entity < 0) {
            return [];
        }
        $mode = self::modeOf($entity);
        if ($mode === self::PERSONAL || ($mode !== self::SHARED && !self::shared($mode, (bool) InboxPreferences::get($uid)['shared_read']))) {
            return [];
        }
        $techs = self::$techniciansCache[$entity] ??= $dir->withAccess($dir->technicians($entity));
        $candidates = array_values(array_filter($techs, static fn(int $v) => $v !== $uid));
        if ($mode === self::SHARED) {
            $team = $candidates;
        } else {
            $prefs = InboxPreferences::getMany($candidates);
            $team = array_values(array_filter(
                $candidates,
                static fn(int $v) => self::shared($mode, (bool) ($prefs[$v]['shared_read'] ?? false))
            ));
        }
        if ($team === []) {
            return [];
        }
        $now = date('Y-m-d H:i:s');
        $told = [];
        if ($events !== []) {
            $where = [
                'itemtype' => $type, 'items_id' => $id, 'users_id' => $team, 'is_read' => 0, 'event' => $events,
                // "Assigned to you" is addressed to one person (a group's assignment is the team's).
                ['NOT' => ['event' => Inbox::ASSIGNED, 'channel' => 'direct']],
            ];
            foreach ($DB->request(['SELECT' => ['users_id'], 'DISTINCT' => true, 'FROM' => Inbox::TABLE, 'WHERE' => $where]) as $row) {
                $told[] = (int) $row['users_id'];
            }
            if ($told !== []) {
                $DB->update(Inbox::TABLE, ['is_read' => 1, 'date_mod' => $now], $where);
            }
        }
        // An unassigned ticket opened by one of the team: off everyone's "New" queue
        // (as the reader's: a "seen" row, InboxStore::markItemRead).
        if ($type === 'Ticket' && $offered && !$dir->hasAssignee($type, $id)) {
            $seen = [];
            foreach ($DB->request(['SELECT' => ['users_id'], 'FROM' => Inbox::TABLE, 'WHERE' => ['itemtype' => 'Ticket', 'items_id' => $id, 'users_id' => $team]]) as $row) {
                $seen[(int) $row['users_id']] = true;
            }
            $toInsert = [];
            foreach ($team as $v) {
                if (!isset($seen[$v])) {
                    $seen[$v] = true;
                    $toInsert[] = $v;
                    $told[] = $v;
                }
            }
            if ($toInsert !== []) {
                $table = $DB::quoteName(Inbox::TABLE);
                $created = $DB->escape(Inbox::CREATED);
                $escapedNow = $DB->escape($now);
                foreach (array_chunk($toInsert, 200) as $chunk) {
                    $values = [];
                    foreach ($chunk as $v) {
                        $values[] = sprintf(
                            "(%d, 0, 'Ticket', %d, '%s', 'seen', '', 1, '%s', '%s')",
                            (int) $v,
                            $id,
                            $created,
                            $escapedNow,
                            $escapedNow,
                        );
                    }
                    $DB->doQuery(
                        "INSERT INTO $table (`users_id`, `actor_users_id`, `itemtype`, `items_id`, `event`, `channel`, `detail`, `is_read`, `date_creation`, `date_mod`) VALUES "
                        . implode(', ', $values)
                    );
                }
            }
        }
        $told = array_values(array_unique($told));
        if ($told !== [] && !$deferCache) {
            InboxCache::invalidateUsers($told);
        }
        foreach ($told as $v) {
            InboxBuffer::sync($v);
        }
        return $told;
    }

    /** @internal tests */
    public static function reset(): void
    {
        self::$cache = [];
        self::$techniciansCache = [];
    }
}
