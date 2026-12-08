<?php

/**
 * @license GPL-3.0-or-later
 */

namespace GlpiPlugin\Realtime;

use CommonDBTM;
use CommonITILActor;
use CommonITILObject;
use Session;

/**
 * Inbox rows in GLPI's database, and the list shown by the bell.
 *
 * `list()` runs in the recipient's session: each item is loaded and GLPI checks READ
 * before anything about it (title, status, requester) is returned. Items the user cannot
 * read any more (entity transfer, actor removed, profile changed) simply disappear.
 */
final class InboxStore
{
    /** Notifications read per call, and items checked. */
    private const MAX_ROWS = 500;
    private const MAX_ITEMS = 100;
    /** Unassigned tickets are offered to technicians for this long. */
    private const NEW_DAYS = 7;

    /**
     * Writes the request's rows, each folded into the user's unread row of its family on
     * the same item when there is one (InboxMerge). That row then carries the latest date
     * (`date_creation`: when the bell last had news of it, which orders the bell).
     *
     * @param list<array<string, mixed>> $rows
     * @param array<string, ?list<int>> $cleanups
     * @return list<int> indexes of $rows that cancelled an unread row (nothing new to tell)
     */
    public static function write(array $rows, array $cleanups): array
    {
        global $DB;
        foreach ($cleanups as $item => $uids) {
            if (is_array($uids) && $uids === []) {
                continue;
            }
            [$type, $id] = explode(':', $item);
            $where = ['itemtype' => $type, 'items_id' => (int) $id];
            if (is_array($uids)) {
                $where['users_id'] = $uids;
            }
            $DB->delete(Inbox::TABLE, $where);
        }
        $now = date('Y-m-d H:i:s');
        $actor = self::actor();

        // Pre-fetch existing unread rows grouped by (itemtype, items_id, family) in chunks of
        // 200 users instead of running one SELECT per recipient row.
        /** @var array<string, array{itemtype: string, items_id: int, family: list<string>, uids: array<int, true>}> $batches */
        $batches = [];
        foreach ($rows as $r) {
            $family = InboxMerge::family((string) $r['event']);
            if ($family === []) {
                continue;
            }
            $type = (string) $r['itemtype'];
            $itemId = (int) $r['items_id'];
            $uid = (int) $r['users_id'];
            $batchKey = $type . '|' . $itemId . '|' . implode(',', $family);
            if (!isset($batches[$batchKey])) {
                $batches[$batchKey] = ['itemtype' => $type, 'items_id' => $itemId, 'family' => $family, 'uids' => []];
            }
            $batches[$batchKey]['uids'][$uid] = true;
        }
        /** @var array<string, array{id: int, event: string, channel: string, detail: string, actor_users_id: int}> $existing */
        $existing = [];
        foreach ($batches as $batchKey => $batch) {
            foreach (array_chunk(array_keys($batch['uids']), 200) as $uidChunk) {
                foreach ($DB->request([
                    'SELECT' => ['id', 'users_id', 'event', 'channel', 'detail', 'actor_users_id'],
                    'FROM'   => Inbox::TABLE,
                    'WHERE'  => [
                        'itemtype' => $batch['itemtype'],
                        'items_id' => $batch['items_id'],
                        'users_id' => $uidChunk,
                        'is_read'  => 0,
                        'event'    => $batch['family'],
                    ],
                    'ORDER'  => ['id DESC'],
                ]) as $row) {
                    $lk = ((int) $row['users_id']) . '|' . $batchKey;
                    if (!isset($existing[$lk])) {
                        $existing[$lk] = [
                            'id'             => (int) $row['id'],
                            'event'          => (string) $row['event'],
                            'channel'        => (string) $row['channel'],
                            'detail'         => (string) $row['detail'],
                            'actor_users_id' => (int) $row['actor_users_id'],
                        ];
                    }
                }
            }
        }

        $cancelled = [];
        foreach ($rows as $i => $r) {
            $family = InboxMerge::family((string) $r['event']);
            $lk = $family === [] ? '' : ((int) $r['users_id']) . '|' . ((string) $r['itemtype']) . '|' . ((int) $r['items_id']) . '|' . implode(',', $family);
            $old = $lk === '' ? null : ($existing[$lk] ?? null);
            $new = [
                'event'          => (string) $r['event'],
                'channel'        => (string) $r['channel'],
                'detail'         => (string) $r['detail'],
                'actor_users_id' => (int) ($r['actor_users_id'] ?? $actor),
            ];
            $decision = $old !== null ? InboxMerge::merge($old, $new) : ['insert'];
            if ($decision[0] === 'update' && $old !== null) {
                $DB->update(Inbox::TABLE, $decision[1] + ['date_creation' => $now, 'date_mod' => $now], ['id' => $old['id']]);
                $existing[$lk] = [
                    'id'             => $old['id'],
                    'event'          => (string) $decision[1]['event'],
                    'channel'        => (string) $decision[1]['channel'],
                    'detail'         => (string) $decision[1]['detail'],
                    'actor_users_id' => (int) $decision[1]['actor_users_id'],
                ];
            } elseif ($decision[0] === 'delete' && $old !== null) {
                $DB->delete(Inbox::TABLE, ['id' => $old['id']]);
                unset($existing[$lk]);
                $cancelled[] = $i;
            } else {
                $inserted = $r + [
                    'actor_users_id' => $actor,
                    'is_read'        => 0,
                    'date_creation'  => $now,
                    'date_mod'       => $now,
                ];
                $ok = $DB->insert(Inbox::TABLE, $inserted);
                if ($ok && $lk !== '') {
                    $newId = (int) $DB->insertId();
                    if ($newId > 0) {
                        $existing[$lk] = [
                            'id'             => $newId,
                            'event'          => (string) $inserted['event'],
                            'channel'        => (string) $inserted['channel'],
                            'detail'         => (string) $inserted['detail'],
                            'actor_users_id' => (int) $inserted['actor_users_id'],
                        ];
                    }
                }
            }
        }
        return $cancelled;
    }

    private static function actor(): int
    {
        $uid = Session::getLoginUserID();
        return is_numeric($uid) ? (int) $uid : 0;
    }

    /**
     * The bell: notifications (unread, or all with $withRead) and the unassigned tickets
     * offered to technicians, grouped by item, with what GLPI lets this user see of them.
     *
     * @return array<string, mixed>
     */
    public static function list(int $uid, bool $withRead = false, bool $full = false): array
    {
        $ctx = InboxCache::contextHash($withRead, $full);
        $cached = InboxCache::get($uid, $ctx);
        if ($cached !== null) {
            return $cached;
        }
        // Snapshot the cache generation observed BEFORE querying the DB so a concurrent
        // `invalidateAll()` during DB queries is never overwritten by stale results.
        $genBeforeQuery = InboxCache::$lastGen;

        global $DB;
        $prefs = InboxPreferences::get($uid);
        $unreadRows = [];
        foreach ($DB->request([
            'FROM'  => Inbox::TABLE,
            'WHERE' => ['users_id' => $uid, 'is_read' => 0],
            'ORDER' => ['date_creation DESC', 'id DESC'],
            'LIMIT' => self::MAX_ROWS,
        ]) as $r) {
            if (InboxView::wanted($r, $prefs)) {
                $unreadRows[] = $r;
            }
        }
        $readRows = [];
        if ($withRead) {
            foreach ($DB->request([
                'FROM'  => Inbox::TABLE,
                'WHERE' => ['users_id' => $uid, 'is_read' => 1],
                'ORDER' => ['date_creation DESC', 'id DESC'],
                'LIMIT' => self::MAX_ROWS,
            ]) as $r) {
                if (InboxView::wanted($r, $prefs)) {
                    $readRows[] = $r;
                }
            }
        }

        // Collect unique (itemtype, id) candidates up to MAX_ITEMS: prioritize unread rows
        // and unassigned tickets before read history so read items never crowd out unread
        // notifications, while both queries leverage KEY user_unread without filesort.
        /** @var array<string, array{0: string, 1: int}> $candidates */
        $candidates = [];
        /** @var array<string, list<int>> $byType */
        $byType = [];
        /** @var list<array<string, mixed>> $rows */
        $rows = [];
        foreach ($unreadRows as $r) {
            $type = (string) $r['itemtype'];
            $id = (int) $r['items_id'];
            $key = $type . ':' . $id;
            if (!isset($candidates[$key])) {
                if (count($candidates) >= self::MAX_ITEMS) {
                    continue;
                }
                $candidates[$key] = [$type, $id];
                $byType[$type][] = $id;
            }
            $rows[] = $r;
        }
        foreach (self::unassigned($uid) as $t) {
            $id = $t['id'];
            $key = 'Ticket:' . $id;
            if (isset($candidates[$key]) || count($candidates) >= self::MAX_ITEMS) {
                continue;
            }
            $candidates[$key] = ['Ticket', $id];
            $byType['Ticket'][] = $id;
            $rows[] = [
                'id' => 0, 'itemtype' => 'Ticket', 'items_id' => $id, 'event' => Inbox::CREATED,
                'channel' => 'broadcast', 'detail' => '', 'is_read' => 0, 'actor_users_id' => 0,
                'date_creation' => $t['date_creation'],
            ];
        }
        foreach ($readRows as $r) {
            $type = (string) $r['itemtype'];
            $id = (int) $r['items_id'];
            $key = $type . ':' . $id;
            if (!isset($candidates[$key])) {
                if (count($candidates) >= self::MAX_ITEMS) {
                    continue;
                }
                $candidates[$key] = [$type, $id];
                $byType[$type][] = $id;
            }
            $rows[] = $r;
        }
        $alive = self::existingIds($byType);
        $entityNames = [];
        $objects = [];
        foreach ($candidates as $key => [$type, $id]) {
            if (!isset($alive[$type][$id])) {
                continue;
            }
            $described = self::describe($type, $id, $full, $entityNames);
            if ($described !== null) {
                $objects[$key] = $described;
            }
        }
        self::addAssignments($objects);

        $myGroups = array_values(array_map('intval', (array) ($_SESSION['glpigroups'] ?? [])));
        $items = [];
        $actors = [];
        /** @var array<int, list<int>> $userEntities */
        $userEntities = [];
        foreach ($rows as $r) {
            $key = $r['itemtype'] . ':' . $r['items_id'];
            if (!isset($objects[$key])) {
                continue; // not readable any more, or beyond the limit
            }
            $roles = InboxView::roles((string) $r['itemtype'], $objects[$key], $uid, $myGroups);
            $queue = InboxView::queue((string) $r['itemtype'], $objects[$key], (string) $r['channel'], $uid, $myGroups);
            if (!InboxView::visible($queue, $prefs)) {
                continue;
            }
            $itemEntity = isset($objects[$key]['_entity']) ? (int) $objects[$key]['_entity'] : (int) Session::getActiveEntity();
            $actor = (int) $r['actor_users_id'];
            $actors[$actor] = true;
            if ($actor > 0) {
                $userEntities[$actor][] = $itemEntity;
            }
            $detail = $r['detail'] !== '' ? json_decode((string) $r['detail'], true) : null;
            foreach ((array) ($detail['actors'] ?? []) as $a) {
                $aid = (int) $a;
                $actors[$aid] = true; // folded notifications: every author is named
                if ($aid > 0) {
                    $userEntities[$aid][] = $itemEntity;
                }
            }
            $items[] = [
                'id'      => (int) $r['id'],
                'key'     => $key,
                'event'   => (string) $r['event'],
                'channel' => (string) $r['channel'],
                'detail'  => $detail,
                'is_read' => (bool) $r['is_read'],
                'actor'   => $actor,
                'date'    => (string) $r['date_creation'],
                // The instant, unambiguous: `date` is in GLPI's timezone, without the zone.
                'ts'      => (int) strtotime((string) $r['date_creation']),
                'queue'   => $queue,
                'roles'   => $roles,
            ];
        }
        if ($withRead && count($items) > 1) {
            usort($items, static fn(array $a, array $b): int => ($b['ts'] <=> $a['ts']) ?: ($b['id'] <=> $a['id']));
        }
        $requesterIds = [];
        if ($full) {
            foreach ($objects as $o) {
                $itemEntity = isset($o['_entity']) ? (int) $o['_entity'] : (int) Session::getActiveEntity();
                if (isset($o['requester_users']) && is_array($o['requester_users'])) {
                    foreach ($o['requester_users'] as $rid) {
                        $rid = (int) $rid;
                        $requesterIds[$rid] = true;
                        if ($rid > 0) {
                            $userEntities[$rid][] = $itemEntity;
                        }
                    }
                }
            }
        }
        $allNames = self::names(array_keys($actors + $requesterIds), $userEntities);
        $users = [];
        foreach (array_keys($actors) as $aid) {
            $users[$aid] = $allNames[$aid] ?? '';
        }
        foreach ($objects as &$o) {
            if ($full && in_array($o['type'], Inbox::ITIL, true)) {
                $reqNames = [];
                foreach ((array) ($o['requester_users'] ?? []) as $rid) {
                    $reqNames[] = $allNames[(int) $rid] ?? '';
                }
                $o['requesters'] = $reqNames;
            }
            unset(
                $o['_entity'],
                $o['assigned_users'],
                $o['assigned_groups'],
                $o['observer_users'],
                $o['observer_groups'],
                $o['requester_users'],
                $o['requester_groups'],
            );
        }
        unset($o);

        $result = [
            'items'          => $items,
            'objects'        => $objects,
            'users'          => $users,
            'counts'         => InboxView::counts($items, $prefs),
            'preferences'    => $prefs,
            'can_see_others' => self::canSeeOthers(),
        ];
        if ($genBeforeQuery !== null) {
            InboxCache::set($uid, $ctx, $result, $genBeforeQuery);
        }
        return $result;
    }

    /** Whether the session can see items it is not an actor of (matches GlpiDirectory::others). */
    public static function canSeeOthers(): bool
    {
        return Session::haveRight('ticket', \Ticket::STEAL)
            || Session::haveRight('change', CommonITILObject::READALL)
            || Session::haveRight('problem', CommonITILObject::READALL);
    }

    /**
     * Batch-checks which candidate IDs exist and are not deleted, skipping entire item types
     * the session cannot view (`canView()`). One query per itemtype instead of one per item.
     *
     * @param array<string, list<int>> $byType
     * @return array<string, array<int, true>>
     */
    private static function existingIds(array $byType): array
    {
        global $DB;
        $alive = [];
        foreach ($byType as $type => $ids) {
            if ($ids === [] || !is_a($type, CommonDBTM::class, true) || !$type::canView()) {
                continue;
            }
            $table = $type::getTable();
            $where = ['id' => array_values(array_unique($ids))];
            if ($DB->fieldExists($table, 'is_deleted')) {
                $where['is_deleted'] = 0;
            }
            foreach ($DB->request(['SELECT' => ['id'], 'FROM' => $table, 'WHERE' => $where]) as $row) {
                $alive[$type][(int) $row['id']] = true;
            }
        }
        return $alive;
    }

    /**
     * What the bell shows of an item, or null when GLPI refuses READ.
     * Uses `can($id, READ)` directly (which loads the row once) instead of `getFromDB()` + `can()`.
     *
     * @param array<int, string> $entityNames memoized entity dropdown labels for `$full`
     * @return array<string, mixed>|null
     */
    private static function describe(string $type, int $id, bool $full, array &$entityNames = []): ?array
    {
        if (!is_a($type, CommonDBTM::class, true)) {
            return null;
        }
        $item = new $type();
        if (!$item->can($id, READ) || !empty($item->fields['is_deleted'])) {
            return null;
        }
        $f = $item->fields;
        $o = [
            'type'    => $type,
            'id'      => $id,
            'title'   => (string) ($f['name'] ?? '') !== '' ? (string) $f['name'] : '#' . $id,
            'url'     => $item->getLinkURL(),
            'status'  => (int) ($f['status'] ?? $f['projectstates_id'] ?? 0),
            '_entity' => (int) ($f['entities_id'] ?? Session::getActiveEntity()),
        ];
        if ($item instanceof CommonITILObject) {
            $o['status_label'] = $item::getStatus($o['status']);
            $o['priority'] = (int) ($f['priority'] ?? 0);
            $o['can_assign'] = $item->canAssignToMe() && Session::haveAccessToEntity($item->getEntityID());
            if ($full) {
                $o['priority_label'] = CommonITILObject::getPriorityName($o['priority']);
                $eid = (int) ($f['entities_id'] ?? 0);
                $entityNames[$eid] ??= \Dropdown::getDropdownName('glpi_entities', $eid);
                $o['entity'] = $entityNames[$eid];
                $o['type_label'] = $item instanceof \Ticket ? \Ticket::getTicketTypeName((int) $f['type']) : $type::getTypeName(1);
            }
        }
        return $o;
    }

    /** Actors (assigned, observers, requesters) for the queues and role filters: two queries per item type. */
    private static function addAssignments(array &$objects): void
    {
        global $DB;
        $ids = [];
        foreach ($objects as $o) {
            if (in_array($o['type'], Inbox::ITIL, true)) {
                $ids[$o['type']][] = $o['id'];
            }
        }
        $userFields = [
            CommonITILActor::ASSIGN    => 'assigned_users',
            CommonITILActor::OBSERVER  => 'observer_users',
            CommonITILActor::REQUESTER => 'requester_users',
        ];
        $groupFields = [
            CommonITILActor::ASSIGN    => 'assigned_groups',
            CommonITILActor::OBSERVER  => 'observer_groups',
            CommonITILActor::REQUESTER => 'requester_groups',
        ];
        foreach ($ids as $type => $list) {
            [$userLink, $groupLink, $fk] = GlpiDirectory::LINKS[$type];
            foreach ($list as $id) {
                $objects["$type:$id"]['assigned_users'] = [];
                $objects["$type:$id"]['assigned_groups'] = [];
                $objects["$type:$id"]['observer_users'] = [];
                $objects["$type:$id"]['observer_groups'] = [];
                $objects["$type:$id"]['requester_users'] = [];
                $objects["$type:$id"]['requester_groups'] = [];
            }
            foreach ([[$userLink, 'users_id', $userFields], [$groupLink, 'groups_id', $groupFields]] as [$link, $col, $fields]) {
                foreach ($DB->request(['SELECT' => [$fk, $col, 'type'], 'FROM' => $link::getTable(), 'WHERE' => [$fk => $list]]) as $row) {
                    $field = $fields[(int) $row['type']] ?? null;
                    if ($field !== null) {
                        $objects["$type:{$row[$fk]}"][$field][] = (int) $row[$col];
                    }
                }
            }
        }
    }

    /**
     * Recent unassigned tickets in the user's active entities that they have not
     * looked at yet (the "New" queue), for technicians only.
     *
     * @return list<array{id: int, date_creation: string}>
     */
    private static function unassigned(int $uid, ?int $onlyId = null): array
    {
        global $DB;
        if (Session::getCurrentInterface() !== 'central' || !\Ticket::canView()) {
            return [];
        }
        $where = [
            'glpi_tickets.is_deleted'    => 0,
            'glpi_tickets.status'        => ['<', CommonITILObject::SOLVED],
            'glpi_tickets.date_creation' => ['>', date('Y-m-d H:i:s', time() - self::NEW_DAYS * DAY_TIMESTAMP)],
            'tu.id'                      => null,
            'gt.id'                      => null,
            'rti.id'                     => null,
        ] + getEntitiesRestrictCriteria('glpi_tickets');
        if ($onlyId !== null) {
            $where['glpi_tickets.id'] = $onlyId;
        }
        $out = [];
        // LEFT JOIN anti-joins leverage covering indexes on glpi_tickets_users,
        // glpi_groups_tickets, and Inbox::TABLE (`item` = itemtype, items_id, users_id)
        // instead of materializing three NOT IN subqueries on large GLPI databases.
        foreach ($DB->request([
            'SELECT'    => ['glpi_tickets.id', 'glpi_tickets.date_creation'],
            'FROM'      => 'glpi_tickets',
            'LEFT JOIN' => [
                'glpi_tickets_users AS tu' => [
                    'ON' => [
                        'tu'           => 'tickets_id',
                        'glpi_tickets' => 'id',
                        ['AND' => ['tu.type' => CommonITILActor::ASSIGN]],
                    ],
                ],
                'glpi_groups_tickets AS gt' => [
                    'ON' => [
                        'gt'           => 'tickets_id',
                        'glpi_tickets' => 'id',
                        ['AND' => ['gt.type' => CommonITILActor::ASSIGN]],
                    ],
                ],
                Inbox::TABLE . ' AS rti' => [
                    'ON' => [
                        'rti'          => 'items_id',
                        'glpi_tickets' => 'id',
                        ['AND' => ['rti.itemtype' => 'Ticket', 'rti.users_id' => $uid]],
                    ],
                ],
            ],
            'WHERE'     => $where,
            'ORDER'     => 'glpi_tickets.date_creation DESC',
            'LIMIT'     => $onlyId !== null ? 1 : 50,
        ]) as $row) {
            $out[] = ['id' => (int) $row['id'], 'date_creation' => (string) $row['date_creation']];
        }
        return $out;
    }

    /**
     * @param list<int> $uids
     * @param array<int, list<int>> $userEntities Optional per-user item entity IDs for multi-entity helpdesk anonymization.
     * @return array<int, string>
     */
    public static function names(array $uids, array $userEntities = []): array
    {
        global $DB;
        $out = [];
        $positive = [];
        foreach ($uids as $u) {
            if ($u > 0) {
                $positive[$u] = $u;
            } else {
                $out[$u] = '';
            }
        }
        if ($positive === []) {
            return $out;
        }
        // In self-service (helpdesk), evaluate per-item entity `anonymize_support_agents`
        // settings via User::getAnonymizedNameForUser() so an agent from an anonymizing
        // sub-entity never leaks their real name when the viewer's active entity disables it.
        if (Session::getCurrentInterface() === 'helpdesk') {
            $selfUid = (int) Session::getLoginUserID();
            $activeEntity = (int) Session::getActiveEntity();
            foreach ($positive as $u) {
                if ($u === $selfUid) {
                    $out[$u] = getUserName($u);
                    continue;
                }
                $entities = array_values(array_unique(($userEntities[$u] ?? []) ?: [$activeEntity]));
                $anon = null;
                foreach ($entities as $eid) {
                    try {
                        $candidate = \User::getAnonymizedNameForUser($u, $eid);
                    } catch (\Throwable) {
                        $candidate = null;
                    }
                    if ($candidate !== null) {
                        $anon = $candidate !== '' ? $candidate : __('Helpdesk user');
                        break;
                    }
                }
                $out[$u] = $anon ?? getUserName($u);
            }
            return $out;
        }
        if (isset($DB)) {
            foreach ($DB->request([
                'SELECT' => ['id', 'name', 'realname', 'firstname'],
                'FROM'   => 'glpi_users',
                'WHERE'  => ['id' => array_values($positive)],
            ]) as $row) {
                $id = (int) $row['id'];
                $out[$id] = formatUserName(
                    $id,
                    (string) ($row['name'] ?? ''),
                    (string) ($row['realname'] ?? ''),
                    (string) ($row['firstname'] ?? ''),
                );
                unset($positive[$id]);
            }
        }
        foreach ($positive as $u) {
            $out[$u] = getUserName($u);
        }
        return $out;
    }

    // ------------------------------------------------------------------ read state

    public static function markRead(int $uid, int $id, bool $read = true): void
    {
        global $DB;
        $res = $DB->update(Inbox::TABLE, ['is_read' => (int) $read, 'date_mod' => date('Y-m-d H:i:s')], ['id' => $id, 'users_id' => $uid, 'is_read' => (int) !$read]);
        $changed = $res && Compat::affectedRows($DB) > 0;
        InboxCache::invalidateUsers([$uid]);
        InboxBuffer::sync($uid);
        // Shared only when it was unread and the caller still holds READ access on the item.
        $row = $read && $changed ? $DB->request(['SELECT' => ['itemtype', 'items_id', 'event'], 'FROM' => Inbox::TABLE, 'WHERE' => ['id' => $id, 'users_id' => $uid]])->current() : null;
        if ($row && self::canReadItem((string) $row['itemtype'], (int) $row['items_id'])) {
            self::share($uid, (string) $row['itemtype'], (int) $row['items_id'], [(string) $row['event']]);
        }
    }

    /**
     * Shared reading (SharedRead); never breaks reading one's own notifications.
     *
     * @param list<string> $events
     * @return list<int>
     */
    private static function share(int $uid, string $type, int $id, array $events, bool $offered = false, bool $deferCache = false): array
    {
        try {
            return SharedRead::propagate($uid, $type, $id, $events, $offered, $deferCache);
        } catch (\Throwable $e) {
            \Toolbox::logInFile('realtime', 'shared reading skipped: ' . $e->getMessage() . "\n");
            return [];
        }
    }

    /**
     * Everything about one item read (opened, or clicked in the bell). An unassigned
     * ticket gets a "seen" row so that it leaves the New queue.
     */
    public static function markItemRead(int $uid, string $type, int $id, bool $deferSync = false, bool $allowShare = true): void
    {
        self::markItemReadInternal($uid, $type, $id, $deferSync, $allowShare, deferCache: false);
    }

    /** @return list<int> teammate user IDs touched by shared reading (for coalesced cache invalidation) */
    private static function markItemReadInternal(int $uid, string $type, int $id, bool $deferSync = false, bool $allowShare = true, bool $deferCache = false): array
    {
        global $DB;
        // What the user is reading now: shared with their team (SharedRead).
        $events = [];
        foreach ($DB->request(['SELECT' => ['event'], 'DISTINCT' => true, 'FROM' => Inbox::TABLE, 'WHERE' => ['users_id' => $uid, 'itemtype' => $type, 'items_id' => $id, 'is_read' => 0]]) as $row) {
            $events[] = (string) $row['event'];
        }
        $offered = false;
        $res = $DB->update(
            Inbox::TABLE,
            ['is_read' => 1, 'date_mod' => date('Y-m-d H:i:s')],
            ['users_id' => $uid, 'itemtype' => $type, 'items_id' => $id, 'is_read' => 0]
        );
        $changed = $res && Compat::affectedRows($DB) > 0;
        if ($type === 'Ticket' && !$changed && $allowShare && self::isOffered($uid, $id)) {
            $now = date('Y-m-d H:i:s');
            $DB->insert(Inbox::TABLE, [
                'users_id' => $uid, 'actor_users_id' => 0, 'itemtype' => 'Ticket', 'items_id' => $id,
                'event' => Inbox::CREATED, 'channel' => 'seen', 'detail' => '', 'is_read' => 1,
                'date_creation' => $now, 'date_mod' => $now,
            ]);
            $changed = $offered = true;
        }
        if ($changed && !$deferSync) {
            InboxCache::invalidateUsers([$uid]);
            InboxBuffer::sync($uid);
        }
        if ($allowShare) {
            return self::share($uid, $type, $id, $events, $offered, $deferCache);
        }
        return [];
    }

    /** Whether the current session may READ this GLPI item (guards untrusted AJAX calls). */
    public static function canReadItem(string $type, int $id): bool
    {
        if ($id <= 0 || !is_a($type, CommonDBTM::class, true)) {
            return false;
        }
        $rc = new \ReflectionClass($type);
        $ctor = $rc->getConstructor();
        if (!$rc->isInstantiable() || ($ctor !== null && $ctor->getNumberOfRequiredParameters() > 0)) {
            return false;
        }
        $item = new $type();
        return $item->can($id, READ) && empty($item->fields['is_deleted']);
    }

    /** Whether the ticket is currently in the user's New queue (unassigned, unseen). */
    private static function isOffered(int $uid, int $id): bool
    {
        return self::unassigned($uid, $id) !== [];
    }

    /** Marks every unread item of a tab as read. */
    public static function markTabRead(int $uid, string $tab): void
    {
        $list = self::list($uid);
        $done = [];
        /** @var array<int, true> $invalidate */
        $invalidate = [$uid => true];
        try {
            foreach ($list['items'] as $i) {
                if ($i['is_read'] || !InboxView::inTab($i['queue'], $tab, $i['roles'] ?? []) || isset($done[$i['key']])) {
                    continue;
                }
                $done[$i['key']] = true;
                $pos = strrpos($i['key'], ':');
                if ($pos === false) {
                    continue;
                }
                $type = substr($i['key'], 0, $pos);
                $id = (int) substr($i['key'], $pos + 1);
                foreach (self::markItemReadInternal($uid, $type, $id, deferSync: true, deferCache: true) as $sharedUid) {
                    $invalidate[$sharedUid] = true;
                }
            }
        } finally {
            InboxCache::invalidateUsers(array_keys($invalidate));
            InboxBuffer::sync($uid);
        }
    }

    /** Read notifications older than $days, and those of inactive or deleted users. */
    public static function purge(int $days): int
    {
        global $DB;
        $DB->delete(Inbox::TABLE, ['is_read' => 1, 'date_mod' => ['<', date('Y-m-d H:i:s', time() - $days * DAY_TIMESTAMP)]]);
        $n = Compat::affectedRows($DB);
        $DB->delete(Inbox::TABLE, ['users_id' => new \Glpi\DBAL\QuerySubQuery([
            'SELECT' => 'id', 'FROM' => 'glpi_users', 'WHERE' => ['OR' => ['is_active' => 0, 'is_deleted' => 1]],
        ])]);
        $n += Compat::affectedRows($DB);
        // Unread ones of users who never come back: bounded too.
        $DB->delete(Inbox::TABLE, ['date_creation' => ['<', date('Y-m-d H:i:s', time() - 6 * $days * DAY_TIMESTAMP)]]);
        $total = $n + Compat::affectedRows($DB);
        if ($total > 0) {
            InboxCache::invalidateAll();
        }
        return $total;
    }
}
