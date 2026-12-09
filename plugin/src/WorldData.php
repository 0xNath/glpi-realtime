<?php

/**
 * @license GPL-3.0-or-later
 */

namespace GlpiPlugin\Realtime;

use Change;
use CommonDBTM;
use CommonITILActor;
use CommonITILObject;
use Computer;
use Monitor;
use NetworkEquipment;
use Phone;
use Printer;
use Problem;
use Project;
use Session;
use Ticket;

/**
 * Real GLPI data provider for the 3D GLPI Tech Hub / Datacenter easter egg (central
 * technicians only). Every returned object is filtered by GLPI's own `can($id, READ)` and
 * active entity scope (`Session::haveAccessToEntity()`), excluding deleted items and
 * templates, with bounded SQL `LIMIT`s and batched assignment lookups (zero N+1).
 *
 * @phpstan-type WorldTicket array{
 *     id: int,
 *     name: string,
 *     status: int,
 *     status_label: string,
 *     priority: int,
 *     priority_label: string,
 *     urgency: int,
 *     unassigned: bool,
 *     date_mod: string,
 *     url: string,
 * }
 * @phpstan-type WorldAsset array{
 *     itemtype: string,
 *     id: int,
 *     name: string,
 *     serial: string,
 *     comment: string,
 *     url: string,
 * }
 * @phpstan-type WorldItil array{
 *     id: int,
 *     name: string,
 *     status: int,
 *     status_label: string,
 *     priority: int,
 *     priority_label: string,
 *     url: string,
 * }
 * @phpstan-type WorldProject array{
 *     id: int,
 *     name: string,
 *     percent_done: int,
 *     url: string,
 * }
 * @phpstan-type WorldStats array{
 *     open_tickets: int,
 *     urgent_tickets: int,
 *     unassigned_tickets: int,
 *     computers: int,
 *     network: int,
 *     printers: int,
 *     changes: int,
 *     problems: int,
 *     projects: int,
 * }
 */
final class WorldData
{
    public const MAX_TICKETS = 16;
    public const MAX_ASSETS = 24;
    public const MAX_CHANGES = 8;
    public const MAX_PROBLEMS = 8;
    public const MAX_PROJECTS = 8;

    /** @var list<class-string<CommonDBTM>> */
    public const ASSET_TYPES = [
        Computer::class,
        NetworkEquipment::class,
        Printer::class,
        Monitor::class,
        Phone::class,
    ];

    private const TICKET_OPEN_LIMIT = 48;
    private const TICKET_RECENT_LIMIT = 32;
    private const ASSET_CANDIDATE_LIMIT = 32;
    private const ITIL_OPEN_LIMIT = 24;
    private const ITIL_RECENT_LIMIT = 16;
    private const PROJECT_CANDIDATE_LIMIT = 24;
    private const URGENT_THRESHOLD = 5;
    private const MAX_COMMENT_LEN = 160;
    private const MAX_SERIAL_LEN = 80;

    /** @internal tests: override GLPI's `$CFG_GLPI['root_doc']` */
    public static ?string $rootDocOverride = null;

    /** @internal tests: (\Closure(class-string<CommonDBTM>): bool)|null */
    public static ?\Closure $canViewOverride = null;

    /** @internal tests: (\Closure(class-string<CommonDBTM>): CommonDBTM)|null */
    public static ?\Closure $itemFactory = null;

    /** @internal tests: (\Closure(class-string<CommonITILObject>, int): string)|null */
    public static ?\Closure $statusLabelOverride = null;

    /** @internal tests: (\Closure(int): string)|null */
    public static ?\Closure $priorityLabelOverride = null;

    /** @internal tests: clear all test doubles */
    public static function reset(): void
    {
        self::$rootDocOverride = null;
        self::$canViewOverride = null;
        self::$itemFactory = null;
        self::$statusLabelOverride = null;
        self::$priorityLabelOverride = null;
    }

    /**
     * Collects the complete, permission-filtered 3D World payload for the current central session.
     *
     * @return array{
     *     user: array{id: int, name: string, initials: string, color: string},
     *     ws_path: string,
     *     root_doc: string,
     *     stats: WorldStats,
     *     tickets: list<WorldTicket>,
     *     assets: list<WorldAsset>,
     *     changes: list<WorldItil>,
     *     problems: list<WorldItil>,
     *     projects: list<WorldProject>,
     * }
     */
    public static function collect(): array
    {
        if (Session::getCurrentInterface() !== 'central') {
            throw new \Glpi\Exception\Http\AccessDeniedHttpException('Central interface required');
        }

        $tickets = self::tickets();
        $assets = self::assets();
        $changes = self::itilItems(Change::class, self::MAX_CHANGES);
        $problems = self::itilItems(Problem::class, self::MAX_PROBLEMS);
        $projects = self::projects();

        return [
            'user'     => self::currentUser(),
            'ws_path'  => Settings::get('ws_path'),
            'root_doc' => self::rootDoc(),
            'stats'    => self::stats($tickets, $changes, $problems, $projects),
            'tickets'  => $tickets,
            'assets'   => $assets,
            'changes'  => $changes,
            'problems' => $problems,
            'projects' => $projects,
        ];
    }

    public static function rootDoc(): string
    {
        if (self::$rootDocOverride !== null) {
            return rtrim(self::$rootDocOverride, '/');
        }
        global $CFG_GLPI;
        return rtrim((string) ($CFG_GLPI['root_doc'] ?? ''), '/');
    }

    /** @return array{id: int, name: string, initials: string, color: string} */
    private static function currentUser(): array
    {
        $rawUid = Session::getLoginUserID();
        $uid = is_numeric($rawUid) ? (int) $rawUid : 0;
        $name = trim((string) ($_SESSION['glpifriendlyname'] ?? $_SESSION['glpiname'] ?? ''));
        if ($name === '' && $uid > 0) {
            $name = trim(getUserName($uid));
        }
        if ($name === '' && $uid > 0) {
            $name = '#' . $uid;
        }
        $avatar = $uid > 0 ? SessionToken::avatar($uid) : [];
        $initials = isset($avatar['initials']) && $avatar['initials'] !== ''
            ? $avatar['initials']
            : self::fallbackInitials($name);
        $color = isset($avatar['color']) && $avatar['color'] !== ''
            ? $avatar['color']
            : '#4c7ef3';

        return [
            'id'       => $uid,
            'name'     => $name,
            'initials' => $initials,
            'color'    => $color,
        ];
    }

    private static function fallbackInitials(string $name): string
    {
        $parts = preg_split('/\s+/u', trim($name), -1, PREG_SPLIT_NO_EMPTY);
        if (is_array($parts) && count($parts) >= 2) {
            return mb_strtoupper(mb_substr($parts[0], 0, 1) . mb_substr($parts[count($parts) - 1], 0, 1));
        }
        $trimmed = trim($name);
        return $trimmed !== '' ? mb_strtoupper(mb_substr($trimmed, 0, 2)) : '?';
    }

    /** @return list<WorldTicket> */
    private static function tickets(): array
    {
        global $DB;
        if (!isset($DB) || !self::canView(Ticket::class)) {
            return [];
        }

        $table = Ticket::getTable();
        $closed = self::closedStatuses(Ticket::class);
        $baseWhere = self::baseWhere($table, isRecursive: false);

        $openWhere = $baseWhere;
        if ($closed !== []) {
            $openWhere['NOT'] = ["{$table}.status" => $closed];
        }
        $openIds = self::fetchCandidateIds(
            $table,
            $openWhere,
            ["{$table}.priority DESC", "{$table}.date_mod DESC", "{$table}.id DESC"],
            self::TICKET_OPEN_LIMIT
        );

        /** @var array<int, CommonDBTM> $accepted */
        $accepted = [];
        foreach ($openIds as $id) {
            if (isset($accepted[$id])) {
                continue;
            }
            $item = self::loadAuthorized(Ticket::class, $id);
            if ($item !== null) {
                $accepted[$id] = $item;
                if (count($accepted) >= self::MAX_TICKETS) {
                    break;
                }
            }
        }

        if (count($accepted) < self::MAX_TICKETS && $closed !== []) {
            $recentIds = self::fetchCandidateIds(
                $table,
                $baseWhere + ["{$table}.status" => $closed],
                ["{$table}.date_mod DESC", "{$table}.id DESC"],
                self::TICKET_RECENT_LIMIT
            );
            foreach ($recentIds as $id) {
                if (isset($accepted[$id])) {
                    continue;
                }
                $item = self::loadAuthorized(Ticket::class, $id);
                if ($item !== null) {
                    $accepted[$id] = $item;
                    if (count($accepted) >= self::MAX_TICKETS) {
                        break;
                    }
                }
            }
        }

        if ($accepted === []) {
            return [];
        }

        $assigned = self::assignedTicketIds(array_keys($accepted));
        $out = [];
        foreach ($accepted as $id => $item) {
            $f = $item->fields;
            $status = (int) ($f['status'] ?? 0);
            $priority = (int) ($f['priority'] ?? 0);
            $urgency = (int) ($f['urgency'] ?? 0);
            $name = trim((string) ($f['name'] ?? ''));
            $out[] = [
                'id'             => $id,
                'name'           => $name !== '' ? $name : '#' . $id,
                'status'         => $status,
                'status_label'   => self::statusLabel(Ticket::class, $status),
                'priority'       => $priority,
                'priority_label' => self::priorityLabel($priority),
                'urgency'        => $urgency,
                'unassigned'     => !isset($assigned[$id]),
                'date_mod'       => (string) ($f['date_mod'] ?? ''),
                'url'            => $item->getLinkURL(),
            ];
        }
        return $out;
    }

    /**
     * Batched lookup (2 indexed queries total) returning ticket IDs that have at least
     * one assigned user or group (`CommonITILActor::ASSIGN`).
     *
     * @param list<int> $ids
     * @return array<int, true>
     */
    private static function assignedTicketIds(array $ids): array
    {
        global $DB;
        if ($ids === [] || !isset($DB)) {
            return [];
        }
        $assigned = [];
        foreach ([\Ticket_User::getTable(), \Group_Ticket::getTable()] as $linkTable) {
            foreach ($DB->request([
                'SELECT'   => ['tickets_id'],
                'DISTINCT' => true,
                'FROM'     => $linkTable,
                'WHERE'    => [
                    'tickets_id' => $ids,
                    'type'       => CommonITILActor::ASSIGN,
                ],
            ]) as $row) {
                $tid = (int) ($row['tickets_id'] ?? 0);
                if ($tid > 0) {
                    $assigned[$tid] = true;
                }
            }
        }
        return $assigned;
    }

    /**
     * Fetches up to `MAX_ASSETS` real GLPI assets balanced via round-robin across all
     * readable asset types so large Computer inventories never crowd out network gear,
     * printers, monitors, or phones.
     *
     * @return list<WorldAsset>
     */
    private static function assets(): array
    {
        global $DB;
        if (!isset($DB)) {
            return [];
        }

        /** @var array<class-string<CommonDBTM>, list<int>> $queues */
        $queues = [];
        /** @var array<class-string<CommonDBTM>, int> $cursors */
        $cursors = [];
        foreach (self::ASSET_TYPES as $type) {
            if (!self::canView($type)) {
                continue;
            }
            $table = $type::getTable();
            $isRec = $DB->fieldExists($table, 'is_recursive');
            $ids = self::fetchCandidateIds(
                $table,
                self::baseWhere($table, isRecursive: $isRec),
                ["{$table}.date_mod DESC", "{$table}.id DESC"],
                self::ASSET_CANDIDATE_LIMIT
            );
            if ($ids !== []) {
                $queues[$type] = $ids;
                $cursors[$type] = 0;
            }
        }

        $out = [];
        while (count($out) < self::MAX_ASSETS && $queues !== []) {
            $progressed = false;
            foreach ($queues as $type => $ids) {
                $len = count($ids);
                while ($cursors[$type] < $len) {
                    $id = $ids[$cursors[$type]++];
                    $item = self::loadAuthorized($type, $id);
                    if ($item === null) {
                        continue;
                    }
                    $f = $item->fields;
                    $name = trim((string) ($f['name'] ?? ''));
                    $out[] = [
                        'itemtype' => $type,
                        'id'       => $id,
                        'name'     => $name !== '' ? $name : '#' . $id,
                        'serial'   => self::cleanText((string) ($f['serial'] ?? ''), self::MAX_SERIAL_LEN),
                        'comment'  => self::cleanText((string) ($f['comment'] ?? ''), self::MAX_COMMENT_LEN),
                        'url'      => $item->getLinkURL(),
                    ];
                    $progressed = true;
                    break;
                }
                if ($cursors[$type] >= $len) {
                    unset($queues[$type]);
                }
                if (count($out) >= self::MAX_ASSETS) {
                    break;
                }
            }
            if (!$progressed) {
                break;
            }
        }
        return $out;
    }

    /**
     * Fetches open/recent Changes or Problems, prioritized by open + priority.
     *
     * @param class-string<CommonITILObject> $type
     * @return list<WorldItil>
     */
    private static function itilItems(string $type, int $limit): array
    {
        global $DB;
        if (!isset($DB) || !self::canView($type)) {
            return [];
        }

        $table = $type::getTable();
        $closed = self::closedStatuses($type);
        $baseWhere = self::baseWhere($table, isRecursive: false);

        $openWhere = $baseWhere;
        if ($closed !== []) {
            $openWhere['NOT'] = ["{$table}.status" => $closed];
        }
        $openIds = self::fetchCandidateIds(
            $table,
            $openWhere,
            ["{$table}.priority DESC", "{$table}.date_mod DESC", "{$table}.id DESC"],
            self::ITIL_OPEN_LIMIT
        );

        /** @var array<int, CommonDBTM> $accepted */
        $accepted = [];
        foreach ($openIds as $id) {
            if (isset($accepted[$id])) {
                continue;
            }
            $item = self::loadAuthorized($type, $id);
            if ($item !== null) {
                $accepted[$id] = $item;
                if (count($accepted) >= $limit) {
                    break;
                }
            }
        }

        if (count($accepted) < $limit && $closed !== []) {
            $recentIds = self::fetchCandidateIds(
                $table,
                $baseWhere + ["{$table}.status" => $closed],
                ["{$table}.date_mod DESC", "{$table}.id DESC"],
                self::ITIL_RECENT_LIMIT
            );
            foreach ($recentIds as $id) {
                if (isset($accepted[$id])) {
                    continue;
                }
                $item = self::loadAuthorized($type, $id);
                if ($item !== null) {
                    $accepted[$id] = $item;
                    if (count($accepted) >= $limit) {
                        break;
                    }
                }
            }
        }

        $out = [];
        foreach ($accepted as $id => $item) {
            $f = $item->fields;
            $status = (int) ($f['status'] ?? 0);
            $priority = (int) ($f['priority'] ?? 0);
            $name = trim((string) ($f['name'] ?? ''));
            $out[] = [
                'id'             => $id,
                'name'           => $name !== '' ? $name : '#' . $id,
                'status'         => $status,
                'status_label'   => self::statusLabel($type, $status),
                'priority'       => $priority,
                'priority_label' => self::priorityLabel($priority),
                'url'            => $item->getLinkURL(),
            ];
        }
        return $out;
    }

    /** @return list<WorldProject> */
    private static function projects(): array
    {
        global $DB;
        if (!isset($DB) || !self::canView(Project::class)) {
            return [];
        }

        $table = Project::getTable();
        $isRec = $DB->fieldExists($table, 'is_recursive');
        $where = self::baseWhere($table, isRecursive: $isRec);
        $where[] = ['OR' => [['ps.is_finished' => 0], ['ps.is_finished' => null]]];

        $ids = [];
        foreach ($DB->request([
            'SELECT'    => ["{$table}.id"],
            'FROM'      => $table,
            'LEFT JOIN' => [
                'glpi_projectstates AS ps' => [
                    'ON' => ['ps' => 'id', $table => 'projectstates_id'],
                ],
            ],
            'WHERE'     => $where,
            'ORDER'     => ["{$table}.date_mod DESC", "{$table}.id DESC"],
            'LIMIT'     => self::PROJECT_CANDIDATE_LIMIT,
        ]) as $row) {
            $id = (int) ($row['id'] ?? 0);
            if ($id > 0) {
                $ids[] = $id;
            }
        }

        $out = [];
        $seen = [];
        foreach ($ids as $id) {
            if (isset($seen[$id])) {
                continue;
            }
            $seen[$id] = true;
            $item = self::loadAuthorized(Project::class, $id);
            if ($item === null) {
                continue;
            }
            $f = $item->fields;
            $name = trim((string) ($f['name'] ?? ''));
            $out[] = [
                'id'           => $id,
                'name'         => $name !== '' ? $name : '#' . $id,
                'percent_done' => max(0, min(100, (int) ($f['percent_done'] ?? 0))),
                'url'          => $item->getLinkURL(),
            ];
            if (count($out) >= self::MAX_PROJECTS) {
                break;
            }
        }
        return $out;
    }

    /**
     * Aggregate counts strictly scoped to the user's rights and active entities.
     * For itemtypes with actor-only rights (`Ticket`, `Change`, `Problem`, `Project`),
     * table-wide entity counts are queried only when the session holds `READALL`;
     * otherwise counts derive solely from already `can(READ)`-authorized items.
     *
     * @param list<WorldTicket> $tickets
     * @param list<WorldItil> $changes
     * @param list<WorldItil> $problems
     * @param list<WorldProject> $projects
     * @return WorldStats
     */
    private static function stats(array $tickets, array $changes, array $problems, array $projects): array
    {
        global $DB;
        $hasDb = isset($DB);

        // Tickets
        $openTickets = 0;
        $urgentTickets = 0;
        $unassignedTickets = 0;
        if (self::canView(Ticket::class)) {
            $closed = self::closedStatuses(Ticket::class);
            if ($hasDb && (bool) Session::haveRight('ticket', CommonITILObject::READALL)) {
                $table = Ticket::getTable();
                $openWhere = self::baseWhere($table, isRecursive: false);
                if ($closed !== []) {
                    $openWhere['NOT'] = ["{$table}.status" => $closed];
                }
                $openTickets = self::countRows($table, $openWhere);
                $urgentWhere = $openWhere;
                $urgentWhere[] = [
                    'OR' => [
                        ["{$table}.priority" => ['>=', self::URGENT_THRESHOLD]],
                        ["{$table}.urgency" => ['>=', self::URGENT_THRESHOLD]],
                    ],
                ];
                $urgentTickets = self::countRows($table, $urgentWhere);

                $unassignedRow = $DB->request([
                    'COUNT'     => 'cpt',
                    'FROM'      => $table,
                    'LEFT JOIN' => [
                        \Ticket_User::getTable() . ' AS tu' => [
                            'ON' => [
                                'tu'   => 'tickets_id',
                                $table => 'id',
                                ['AND' => ['tu.type' => CommonITILActor::ASSIGN]],
                            ],
                        ],
                        \Group_Ticket::getTable() . ' AS gt' => [
                            'ON' => [
                                'gt'   => 'tickets_id',
                                $table => 'id',
                                ['AND' => ['gt.type' => CommonITILActor::ASSIGN]],
                            ],
                        ],
                    ],
                    'WHERE'     => $openWhere + ['tu.id' => null, 'gt.id' => null],
                ])->current();
                $unassignedTickets = (int) ($unassignedRow['cpt'] ?? 0);
            } else {
                foreach ($tickets as $t) {
                    if (in_array($t['status'], $closed, true)) {
                        continue;
                    }
                    $openTickets++;
                    if ($t['priority'] >= self::URGENT_THRESHOLD || $t['urgency'] >= self::URGENT_THRESHOLD) {
                        $urgentTickets++;
                    }
                    if ($t['unassigned']) {
                        $unassignedTickets++;
                    }
                }
            }
        }

        // Changes
        $changeCount = 0;
        if (self::canView(Change::class)) {
            $closed = self::closedStatuses(Change::class);
            if ($hasDb && (bool) Session::haveRight('change', CommonITILObject::READALL)) {
                $table = Change::getTable();
                $where = self::baseWhere($table, isRecursive: false);
                if ($closed !== []) {
                    $where['NOT'] = ["{$table}.status" => $closed];
                }
                $changeCount = self::countRows($table, $where);
            } else {
                foreach ($changes as $c) {
                    if (!in_array($c['status'], $closed, true)) {
                        $changeCount++;
                    }
                }
            }
        }

        // Problems
        $problemCount = 0;
        if (self::canView(Problem::class)) {
            $closed = self::closedStatuses(Problem::class);
            if ($hasDb && (bool) Session::haveRight('problem', CommonITILObject::READALL)) {
                $table = Problem::getTable();
                $where = self::baseWhere($table, isRecursive: false);
                if ($closed !== []) {
                    $where['NOT'] = ["{$table}.status" => $closed];
                }
                $problemCount = self::countRows($table, $where);
            } else {
                foreach ($problems as $p) {
                    if (!in_array($p['status'], $closed, true)) {
                        $problemCount++;
                    }
                }
            }
        }

        // Active projects
        $projectCount = 0;
        if (self::canView(Project::class)) {
            if ($hasDb && (bool) Session::haveRight('project', Project::READALL)) {
                $table = Project::getTable();
                $isRec = $DB->fieldExists($table, 'is_recursive');
                $where = self::baseWhere($table, isRecursive: $isRec);
                $where[] = ['OR' => [['ps.is_finished' => 0], ['ps.is_finished' => null]]];
                $row = $DB->request([
                    'COUNT'     => 'cpt',
                    'FROM'      => $table,
                    'LEFT JOIN' => [
                        'glpi_projectstates AS ps' => [
                            'ON' => ['ps' => 'id', $table => 'projectstates_id'],
                        ],
                    ],
                    'WHERE'     => $where,
                ])->current();
                $projectCount = (int) ($row['cpt'] ?? 0);
            } else {
                $projectCount = count($projects);
            }
        }

        return [
            'open_tickets'       => $openTickets,
            'urgent_tickets'     => $urgentTickets,
            'unassigned_tickets' => $unassignedTickets,
            'computers'          => self::countAsset(Computer::class),
            'network'            => self::countAsset(NetworkEquipment::class),
            'printers'           => self::countAsset(Printer::class),
            'changes'            => $changeCount,
            'problems'           => $problemCount,
            'projects'           => $projectCount,
        ];
    }

    /** @param class-string<CommonDBTM> $type */
    private static function countAsset(string $type): int
    {
        global $DB;
        if (!isset($DB) || !self::canView($type)) {
            return 0;
        }
        $table = $type::getTable();
        $isRec = $DB->fieldExists($table, 'is_recursive');
        return self::countRows($table, self::baseWhere($table, isRecursive: $isRec));
    }

    /** @param array<mixed> $where */
    private static function countRows(string $table, array $where): int
    {
        global $DB;
        if (!isset($DB)) {
            return 0;
        }
        $row = $DB->request([
            'COUNT' => 'cpt',
            'FROM'  => $table,
            'WHERE' => $where,
        ])->current();
        return (int) ($row['cpt'] ?? 0);
    }

    /**
     * @param array<mixed> $where
     * @param list<string> $order
     * @return list<int>
     */
    private static function fetchCandidateIds(string $table, array $where, array $order, int $limit): array
    {
        global $DB;
        if (!isset($DB)) {
            return [];
        }
        $ids = [];
        foreach ($DB->request([
            'SELECT' => ["{$table}.id"],
            'FROM'   => $table,
            'WHERE'  => $where,
            'ORDER'  => $order,
            'LIMIT'  => $limit,
        ]) as $row) {
            $id = (int) ($row['id'] ?? 0);
            if ($id > 0) {
                $ids[] = $id;
            }
        }
        return $ids;
    }

    /**
     * Base SQL WHERE clauses for a GLPI table: non-deleted, non-template (when the column
     * exists on the table), and active entity restriction.
     *
     * @return array<mixed>
     */
    private static function baseWhere(string $table, bool $isRecursive): array
    {
        global $DB;
        $where = [];
        if (isset($DB) && $DB->fieldExists($table, 'is_deleted')) {
            $where["{$table}.is_deleted"] = 0;
        }
        if (isset($DB) && $DB->fieldExists($table, 'is_template')) {
            $where["{$table}.is_template"] = 0;
        }
        return $where + getEntitiesRestrictCriteria($table, '', '', $isRecursive);
    }

    /**
     * Loads and authorizes a single GLPI object via GLPI's own `can($id, READ)` and
     * active entity scope, rejecting deleted items and templates.
     *
     * @param class-string<CommonDBTM> $type
     */
    private static function loadAuthorized(string $type, int $id): ?CommonDBTM
    {
        if ($id <= 0) {
            return null;
        }
        $item = self::newItem($type);
        if (!$item->can($id, READ)) {
            return null;
        }
        if (!empty($item->fields['is_deleted']) || !empty($item->fields['is_template'])) {
            return null;
        }
        $entityId = $item->getEntityID();
        $isRecursive = !empty($item->fields['is_recursive']);
        if (!Session::haveAccessToEntity($entityId, $isRecursive)) {
            return null;
        }
        return $item;
    }

    /** @param class-string<CommonDBTM> $type */
    private static function canView(string $type): bool
    {
        if (self::$canViewOverride !== null) {
            return (bool) (self::$canViewOverride)($type);
        }
        return $type::canView();
    }

    /** @param class-string<CommonDBTM> $type */
    private static function newItem(string $type): CommonDBTM
    {
        if (self::$itemFactory !== null) {
            $created = (self::$itemFactory)($type);
            if ($created instanceof CommonDBTM) {
                return $created;
            }
        }
        return new $type();
    }

    /**
     * @param class-string<CommonITILObject> $type
     * @return list<int>
     */
    private static function closedStatuses(string $type): array
    {
        $raw = [...$type::getSolvedStatusArray(), ...$type::getClosedStatusArray()];
        $out = [];
        foreach ($raw as $s) {
            $v = (int) $s;
            $out[$v] = $v;
        }
        return array_values($out);
    }

    /** @param class-string<CommonITILObject> $type */
    private static function statusLabel(string $type, int $status): string
    {
        if (self::$statusLabelOverride !== null) {
            return (string) (self::$statusLabelOverride)($type, $status);
        }
        return (string) $type::getStatus($status);
    }

    private static function priorityLabel(int $priority): string
    {
        if (self::$priorityLabelOverride !== null) {
            return (string) (self::$priorityLabelOverride)($priority);
        }
        return (string) CommonITILObject::getPriorityName($priority);
    }

    private static function cleanText(string $raw, int $maxLen): string
    {
        $normalized = preg_replace('/\s+/u', ' ', $raw);
        $clean = trim($normalized ?? (preg_replace('/\s+/', ' ', $raw) ?? $raw));
        if ($clean === '') {
            return '';
        }
        if (mb_strlen($clean) > $maxLen) {
            return rtrim(mb_substr($clean, 0, $maxLen - 1)) . '…';
        }
        return $clean;
    }
}
