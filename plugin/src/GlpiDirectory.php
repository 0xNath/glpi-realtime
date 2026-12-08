<?php

/**
 * @license GPL-3.0-or-later
 */

namespace GlpiPlugin\Realtime;

use CommonITILActor;

/** Directory backed by GLPI's database. Every query is bounded (MAX users). */
final class GlpiDirectory implements Directory
{
    /** Recipients per lookup: protects GLPI from fan-outs to whole directories. */
    public const MAX = 1000;

    /** ITIL object => [user link class, group link class, foreign key]. */
    public const LINKS = [
        'Ticket'  => ['Ticket_User', 'Group_Ticket', 'tickets_id'],
        'Change'  => ['Change_User', 'Change_Group', 'changes_id'],
        'Problem' => ['Problem_User', 'Group_Problem', 'problems_id'],
    ];

    /** Item type => [profile right name, bit] for "see items I am not an actor of". */
    private const RIGHTS = [
        'Ticket'  => ['ticket', \Ticket::STEAL],
        'Change'  => ['change', \CommonITILObject::READALL],
        'Problem' => ['problem', \CommonITILObject::READALL],
    ];

    public function actors(string $itemtype, int $id): array
    {
        global $DB;
        if (!isset(self::LINKS[$itemtype]) || $id <= 0) {
            return [];
        }
        [$userLink, $groupLink, $fk] = self::LINKS[$itemtype];
        $out = [];
        foreach ($DB->request(['SELECT' => ['users_id', 'type'], 'FROM' => $userLink::getTable(), 'WHERE' => [$fk => $id]]) as $row) {
            $uid = (int) $row['users_id'];
            if ($uid > 0) {
                $out[$uid]['channel'] = 'direct';
                $out[$uid]['types'][] = (int) $row['type'];
            }
        }
        $groupsByType = [];
        foreach ($DB->request(['SELECT' => ['groups_id', 'type'], 'FROM' => $groupLink::getTable(), 'WHERE' => [$fk => $id]]) as $row) {
            $groupsByType[(int) $row['type']][] = (int) $row['groups_id'];
        }
        foreach ($groupsByType as $type => $groups) {
            foreach ($this->members($groups) as $uid) {
                if (($out[$uid]['channel'] ?? null) !== 'direct') {
                    $out[$uid]['channel'] = 'group';
                }
                $out[$uid]['types'][] = $type;
            }
        }
        foreach ($out as &$a) {
            $a['types'] = array_values(array_unique($a['types']));
        }
        return $out;
    }

    public function hasAssignee(string $itemtype, int $id): bool
    {
        global $DB;
        if (!isset(self::LINKS[$itemtype])) {
            return false;
        }
        [$userLink, $groupLink, $fk] = self::LINKS[$itemtype];
        foreach ([$userLink, $groupLink] as $link) {
            $n = $DB->request(['COUNT' => 'cpt', 'FROM' => $link::getTable(), 'WHERE' => [$fk => $id, 'type' => CommonITILActor::ASSIGN]])->current();
            if ((int) ($n['cpt'] ?? 0) > 0) {
                return true;
            }
        }
        return false;
    }

    public function groupMembers(int $groups_id): array
    {
        return $groups_id > 0 ? $this->members([$groups_id]) : [];
    }

    /** @param list<int> $groups @return list<int> */
    private function members(array $groups): array
    {
        global $DB;
        $groups = $this->withSubgroups(array_values(array_filter($groups, static fn(int $g) => $g > 0)));
        if ($groups === []) {
            return [];
        }
        $out = [];
        foreach ($DB->request([
            'SELECT'     => ['gu.users_id'],
            'DISTINCT'   => true,
            'FROM'       => 'glpi_groups_users AS gu',
            'INNER JOIN' => ['glpi_users AS u' => ['ON' => ['u' => 'id', 'gu' => 'users_id']]],
            'WHERE'      => ['gu.groups_id' => $groups, 'u.is_active' => 1, 'u.is_deleted' => 0],
            'LIMIT'      => self::MAX,
        ]) as $row) {
            $out[] = (int) $row['users_id'];
        }
        return $out;
    }

    /** Groups with recursive membership include the members of their subgroups. */
    private function withSubgroups(array $groups): array
    {
        global $DB;
        if ($groups === []) {
            return [];
        }
        $all = $groups;
        foreach ($DB->request(['SELECT' => ['id', 'recursive_membership'], 'FROM' => 'glpi_groups', 'WHERE' => ['id' => $groups]]) as $row) {
            if ($row['recursive_membership']) {
                $all = [...$all, ...array_map('intval', array_keys(getSonsOf('glpi_groups', (int) $row['id'])))];
            }
        }
        return array_values(array_unique($all));
    }

    /** Profiles covering an entity: on it, or recursive on an ancestor. */
    private function coveringCriteria(int $entities_id): array
    {
        $ancestors = $entities_id > 0 ? array_map('intval', array_keys(getAncestorsOf('glpi_entities', $entities_id))) : [];
        return ['OR' => [
            ['pu.entities_id' => $entities_id],
            ['pu.is_recursive' => 1, 'pu.entities_id' => [...$ancestors, $entities_id]],
        ]];
    }

    public function withAccess(array $uids): array
    {
        global $DB;
        $uids = array_values(array_filter($uids, static fn(int $u) => $u > 0));
        if ($uids === []) {
            return [];
        }
        $exists = $DB->request(['COUNT' => 'cpt', 'FROM' => 'glpi_profilerights', 'WHERE' => ['name' => Access::RIGHT]])->current();
        if ((int) ($exists['cpt'] ?? 0) === 0) {
            return $uids; // plugin not upgraded yet: as before the right existed
        }
        $out = [];
        foreach ($DB->request([
            'SELECT'     => ['pu.users_id'],
            'DISTINCT'   => true,
            'FROM'       => 'glpi_profiles_users AS pu',
            'INNER JOIN' => ['glpi_profilerights AS pr' => ['ON' => ['pr' => 'profiles_id', 'pu' => 'profiles_id']]],
            'WHERE'      => [
                'pu.users_id' => $uids,
                'pr.name'     => Access::RIGHT,
                new \Glpi\DBAL\QueryExpression('(' . $DB::quoteName('pr.rights') . ' & ' . Access::USE . ') = ' . Access::USE),
            ],
        ]) as $row) {
            $out[] = (int) $row['users_id'];
        }
        $allowedGroups = Settings::allowedGroups();
        if ($out === [] || $allowedGroups === []) {
            return $out;
        }
        $expanded = $this->withSubgroups($allowedGroups);
        $grouped = [];
        foreach ($DB->request([
            'SELECT'   => ['users_id'],
            'DISTINCT' => true,
            'FROM'     => 'glpi_groups_users',
            'WHERE'    => ['users_id' => $out, 'groups_id' => $expanded],
        ]) as $row) {
            $grouped[] = (int) $row['users_id'];
        }
        return $grouped;
    }

    public function technicians(int $entities_id): array
    {
        return $this->centralUsers($entities_id);
    }

    public function privateViewers(string $where, int $entities_id): array
    {
        $docPrivate = Compat::documentSeePrivateRight();
        return match ($where) {
            'followup'          => $this->centralUsers($entities_id, \ITILFollowup::$rightname, \ITILFollowup::SEEPRIVATE),
            'task'              => $this->centralUsers($entities_id, \CommonITILTask::$rightname, \CommonITILTask::SEEPRIVATE),
            'task_groups'       => $this->centralUsers($entities_id, \CommonITILTask::$rightname, \CommonITILTask::SEEPRIVATEGROUPS),
            'document'          => $docPrivate !== null ? $this->centralUsers($entities_id, 'document', $docPrivate) : [],
            'validation:Ticket' => $this->centralUsers($entities_id, \TicketValidation::$rightname, 0),
            'validation:Change' => $this->centralUsers($entities_id, \ChangeValidation::$rightname, 0),
            default             => [],
        };
    }

    public function others(string $itemtype, int $entities_id): array
    {
        $spec = self::RIGHTS[$itemtype] ?? null;
        if ($spec === null) {
            return [];
        }
        [$right, $bit] = $spec;
        $candidates = $this->centralUsers($entities_id, $right, $bit);
        $prefs = InboxPreferences::getMany($candidates);
        return array_values(array_filter($candidates, static fn(int $uid) => (bool) ($prefs[$uid]['notify_others'] ?? false)));
    }

    /**
     * When `$right` is set and `$bit > 0`, requires `(pr.rights & $bit) = $bit`.
     * When `$right` is set and `$bit === 0`, requires any non-zero right bit (`pr.rights > 0`).
     *
     * @return list<int>
     */
    private function centralUsers(int $entities_id, ?string $right = null, int $bit = 0): array
    {
        global $DB;
        if ($entities_id < 0) {
            return [];
        }
        $join = [
            'glpi_profiles AS p' => ['ON' => ['p' => 'id', 'pu' => 'profiles_id']],
            'glpi_users AS u'    => ['ON' => ['u' => 'id', 'pu' => 'users_id']],
        ];
        $where = ['p.interface' => 'central', 'u.is_active' => 1, 'u.is_deleted' => 0, $this->coveringCriteria($entities_id)];
        if ($right !== null) {
            $join['glpi_profilerights AS pr'] = ['ON' => ['pr' => 'profiles_id', 'p' => 'id']];
            $where['pr.name'] = $right;
            if ($bit > 0) {
                $where[] = new \Glpi\DBAL\QueryExpression('(' . $DB::quoteName('pr.rights') . ' & ' . (int) $bit . ') = ' . (int) $bit);
            } else {
                $where['pr.rights'] = ['>', 0];
            }
        }
        $out = [];
        foreach ($DB->request([
            'SELECT'     => ['pu.users_id'],
            'DISTINCT'   => true,
            'FROM'       => 'glpi_profiles_users AS pu',
            'INNER JOIN' => $join,
            'WHERE'      => $where,
            'LIMIT'      => self::MAX,
        ]) as $row) {
            $out[] = (int) $row['users_id'];
        }
        return $out;
    }

    public function projectTaskMembers(int $projecttasks_id): array
    {
        global $DB;
        $out = [];
        foreach ($DB->request(['SELECT' => ['itemtype', 'items_id'], 'FROM' => 'glpi_projecttaskteams', 'WHERE' => ['projecttasks_id' => $projecttasks_id]]) as $row) {
            if ($row['itemtype'] === 'User') {
                $out[(int) $row['items_id']] = 'direct';
            } elseif ($row['itemtype'] === 'Group') {
                foreach ($this->groupMembers((int) $row['items_id']) as $uid) {
                    $out[$uid] ??= 'group';
                }
            }
        }
        unset($out[0]);
        return $out;
    }

    public function entityOf(string $itemtype, int $id): int
    {
        if (!is_a($itemtype, \CommonDBTM::class, true) || $id <= 0) {
            return -1;
        }
        $item = new $itemtype();
        return $item->getFromDB($id) ? (int) ($item->fields['entities_id'] ?? 0) : -1;
    }

    public function dueTickets(int $from, int $to): array
    {
        $out = [];
        $rows = $this->paged([
            'SELECT' => ['id', 'time_to_resolve'],
            'FROM'   => \Ticket::getTable(),
            'WHERE'  => [
                'is_deleted' => 0,
                'NOT'        => ['status' => [\CommonITILObject::SOLVED, \CommonITILObject::CLOSED]],
                'AND'        => [
                    ['time_to_resolve' => ['>=', date('Y-m-d H:i:s', $from)]],
                    ['time_to_resolve' => ['<=', date('Y-m-d H:i:s', $to)]],
                ],
            ],
        ], 'id');
        foreach ($rows as $row) {
            $ttr = strtotime((string) $row['time_to_resolve']);
            if ($ttr !== false) {
                $out[(int) $row['id']] = $ttr;
            }
        }
        return $out;
    }

    /** Rows read per query by the reminders (paged by id, so that none is starved). */
    public static int $page = 500;
    /** Rows the reminders look at per run at most (logged when reached). */
    public const MAX_SCAN = 20000;

    /**
     * Every row of a request, paged by id (ascending): the caller filters what is due or
     * already told, so a fixed LIMIT would read the same first rows forever.
     *
     * @param array<string, mixed> $request without ORDER nor LIMIT; `$id` names its id column
     * @return \Generator<int, array<string, mixed>>
     */
    private function paged(array $request, string $id): \Generator
    {
        global $DB;
        $last = 0;
        $seen = 0;
        while ($seen < self::MAX_SCAN) {
            $rows = iterator_to_array($DB->request(['WHERE' => array_merge($request['WHERE'], [[$id => ['>', $last]]])] + $request + ['ORDER' => [$id], 'LIMIT' => self::$page]), false);
            foreach ($rows as $row) {
                yield $row;
                $last = (int) $row[str_contains($id, '.') ? substr($id, strpos($id, '.') + 1) : $id];
            }
            $seen += count($rows);
            if (count($rows) < self::$page) {
                return;
            }
        }
        \Toolbox::logInFile('realtime', "reminders: more than " . self::MAX_SCAN . " rows to look at, the rest is left for later\n");
    }

    /** Task type => [table, parent type]. */
    private const TASKS = [
        'TicketTask'  => ['glpi_tickettasks', 'Ticket'],
        'ChangeTask'  => ['glpi_changetasks', 'Change'],
        'ProblemTask' => ['glpi_problemtasks', 'Problem'],
    ];

    public function dueRecalls(int $from, int $to): array
    {
        global $DB;
        $rows = $this->paged([
            'SELECT' => ['id', 'itemtype', 'items_id', 'users_id', 'when'],
            'FROM'   => 'glpi_planningrecalls',
            'WHERE'  => [
                'itemtype' => [...array_keys(self::TASKS), 'ProjectTask'],
                'users_id' => ['>', 0],
                'AND'      => [
                    ['when' => ['>=', date('Y-m-d H:i:s', $from)]],
                    ['when' => ['<=', date('Y-m-d H:i:s', $to)]],
                ],
            ],
        ], 'id');
        $candidates = [];
        foreach ($rows as $row) {
            $when = strtotime((string) $row['when']);
            $taskType = (string) $row['itemtype'];
            $taskId = (int) $row['items_id'];
            if ($when === false || $taskId <= 0) {
                continue;
            }
            $candidates[] = ['users_id' => (int) $row['users_id'], 'task_type' => $taskType, 'task_id' => $taskId, 'when' => $when];
        }
        if ($candidates === []) {
            return [];
        }
        $out = [];
        $parentTables = [
            'Ticket'  => \Ticket::getTable(),
            'Change'  => \Change::getTable(),
            'Problem' => \Problem::getTable(),
        ];
        foreach (array_chunk($candidates, 200) as $chunk) {
            $projectIds = [];
            /** @var array<string, list<int>> $taskIdsByType */
            $taskIdsByType = [];
            foreach ($chunk as $c) {
                if ($c['task_type'] === 'ProjectTask') {
                    $projectIds[$c['task_id']] = $c['task_id'];
                } elseif (isset(self::TASKS[$c['task_type']])) {
                    $taskIdsByType[$c['task_type']][] = $c['task_id'];
                }
            }
            /** @var array<int, true> $aliveProjectTasks */
            $aliveProjectTasks = [];
            if ($projectIds !== []) {
                foreach ($DB->request(['SELECT' => ['id'], 'FROM' => 'glpi_projecttasks', 'WHERE' => ['id' => array_values($projectIds)]]) as $r) {
                    $aliveProjectTasks[(int) $r['id']] = true;
                }
            }
            /** @var array<string, array<int, int>> $taskToParent */
            $taskToParent = [];
            /** @var array<string, list<int>> $parentIdsByType */
            $parentIdsByType = [];
            foreach (self::TASKS as $taskType => [$table, $parentType]) {
                $ids = $taskIdsByType[$taskType] ?? [];
                if ($ids === []) {
                    continue;
                }
                $fk = self::LINKS[$parentType][2];
                foreach ($DB->request(['SELECT' => ['id', $fk], 'FROM' => $table, 'WHERE' => ['id' => array_values(array_unique($ids))]]) as $r) {
                    $pid = (int) ($r[$fk] ?? 0);
                    if ($pid > 0) {
                        $taskToParent[$taskType][(int) $r['id']] = $pid;
                        $parentIdsByType[$parentType][] = $pid;
                    }
                }
            }
            /** @var array<string, array<int, true>> $openParents */
            $openParents = [];
            foreach ($parentTables as $parentType => $parentTable) {
                $pids = $parentIdsByType[$parentType] ?? [];
                if ($pids === []) {
                    continue;
                }
                foreach ($DB->request([
                    'SELECT' => ['id'],
                    'FROM'   => $parentTable,
                    'WHERE'  => [
                        'id'         => array_values(array_unique($pids)),
                        'is_deleted' => 0,
                        'NOT'        => ['status' => [\CommonITILObject::SOLVED, \CommonITILObject::CLOSED]],
                    ],
                ]) as $r) {
                    $openParents[$parentType][(int) $r['id']] = true;
                }
            }
            foreach ($chunk as $c) {
                $taskType = $c['task_type'];
                $taskId = $c['task_id'];
                if ($taskType === 'ProjectTask') {
                    if (!isset($aliveProjectTasks[$taskId])) {
                        continue;
                    }
                    $type = 'ProjectTask';
                    $id = $taskId;
                } elseif (isset(self::TASKS[$taskType])) {
                    $parentType = self::TASKS[$taskType][1];
                    $pid = $taskToParent[$taskType][$taskId] ?? 0;
                    if ($pid <= 0 || !isset($openParents[$parentType][$pid])) {
                        continue;
                    }
                    $type = $parentType;
                    $id = $pid;
                } else {
                    continue;
                }
                $out[] = ['users_id' => $c['users_id'], 'itemtype' => $type, 'items_id' => $id, 'when' => $c['when'], 'task' => "$taskType:$taskId"];
            }
        }
        return $out;
    }

    public function waitingValidations(): array
    {
        global $DB;
        $out = [];
        $intervals = \Entity::getEntitiesToNotify('approval_reminder_repeat_interval');
        if ($intervals === []) {
            return [];
        }
        foreach (['TicketValidation' => 'Ticket', 'ChangeValidation' => 'Change'] as $class => $type) {
            $fk = self::LINKS[$type][2];
            $rows = $this->paged([
                'SELECT'     => ['v.id', 'v.entities_id', "v.$fk", 'v.submission_date', 'v.itemtype_target', 'v.items_id_target', 'v.users_id_validate'],
                'FROM'       => $class::getTable() . ' AS v',
                'INNER JOIN' => [$type::getTable() . ' AS i' => ['ON' => ['i' => 'id', 'v' => $fk]]],
                'WHERE'      => [
                    'v.status'        => \CommonITILValidation::WAITING,
                    'v.entities_id'   => array_keys($intervals),
                    'i.is_deleted'    => 0,
                    ['NOT' => ['v.submission_date' => null]],
                    ['NOT' => ['i.status' => [\CommonITILObject::SOLVED, \CommonITILObject::CLOSED]]],
                ],
            ], 'v.id');
            foreach ($rows as $row) {
                $submitted = strtotime((string) $row['submission_date']);
                if ($submitted === false) {
                    continue;
                }
                $targetType = (string) ($row['itemtype_target'] ?: 'User');
                $out[] = [
                    'id'          => (int) $row['id'],
                    'itemtype'    => $type,
                    'items_id'    => (int) $row[$fk],
                    'submitted'   => $submitted,
                    'interval'    => (int) $intervals[(int) $row['entities_id']],
                    'target_type' => $targetType === 'Group' ? 'Group' : 'User',
                    'target_id'   => (int) ($row['items_id_target'] ?: $row['users_id_validate']),
                ];
            }
        }
        return $out;
    }

    public function pendingReasonName(int $id): string
    {
        global $DB;
        if ($id <= 0) {
            return '';
        }
        $row = $DB->request(['SELECT' => ['name'], 'FROM' => 'glpi_pendingreasons', 'WHERE' => ['id' => $id]])->current();
        return (string) ($row['name'] ?? '');
    }

    public function notified(string $itemtype, int $id, string $event, string $detail): array
    {
        $key = "$itemtype|$id|$event|$detail";
        return $this->notifiedBatch([[$itemtype, $id, $event, $detail]])[$key] ?? [];
    }

    public function notifiedBatch(array $queries): array
    {
        global $DB;
        if ($queries === []) {
            return [];
        }
        /** @var array<string, true> $wanted */
        $wanted = [];
        /** @var array<string, array{itemtype: string, event: string, by_id: array<int, list<string>>}> $groups */
        $groups = [];
        foreach ($queries as [$itemtype, $id, $event, $detail]) {
            if ($id <= 0) {
                continue;
            }
            $wanted["$itemtype|$id|$event|$detail"] = true;
            $gk = "$itemtype|$event";
            if (!isset($groups[$gk])) {
                $groups[$gk] = ['itemtype' => $itemtype, 'event' => $event, 'by_id' => []];
            }
            $groups[$gk]['by_id'][$id][] = $detail;
        }
        $out = [];
        foreach ($groups as $g) {
            foreach (array_chunk($g['by_id'], 200, true) as $idToDetails) {
                $idChunk = array_keys($idToDetails);
                $chunkDetails = [];
                foreach ($idToDetails as $details) {
                    foreach ($details as $d) {
                        $chunkDetails[$d] = $d;
                    }
                }
                foreach (array_chunk(array_values($chunkDetails), 200) as $detailChunk) {
                    $rows = $DB->request([
                        'SELECT' => ['items_id', 'detail', 'users_id'],
                        'FROM'   => Inbox::TABLE,
                        'WHERE'  => [
                            'itemtype' => $g['itemtype'],
                            'items_id' => $idChunk,
                            'event'    => $g['event'],
                            'detail'   => $detailChunk,
                        ],
                    ]);
                    foreach ($rows as $row) {
                        $k = $g['itemtype'] . '|' . (int) $row['items_id'] . '|' . $g['event'] . '|' . (string) $row['detail'];
                        if (isset($wanted[$k])) {
                            $out[$k][] = (int) $row['users_id'];
                        }
                    }
                }
            }
        }
        return $out;
    }
}
