<?php

/**
 * Minimal GLPI doubles so the plugin classes can run against a real Valkey
 * without a GLPI installation. Usage: php -d extension=igbinary -d extension=redis <script> <valkey-port>
 */

declare(strict_types=1);

define('READ', 1);
define('UPDATE', 2);
define('ERROR', 1);
if (!defined('DAY_TIMESTAMP')) {
    define('DAY_TIMESTAMP', 86400);
}

require_once __DIR__ . '/glpi_exceptions.php';
require_once __DIR__ . '/glpi_hooks.php';

final class Plugin
{
    public static function registerClass(string $class, array $params = []): void {}
}

final class Session
{
    public static mixed $uid = false;
    /** @var array<string, int> */
    public static array $rights = [];

    public static function getLoginUserID($force_human = true): mixed
    {
        return self::$uid;
    }

    public static function checkLoginUser(): void
    {
        if (!is_numeric(self::$uid) || (int) self::$uid <= 0) {
            throw new \Glpi\Exception\Http\AccessDeniedHttpException('Not logged in');
        }
    }

    /** GLPI's getters, as GLPI 13 uses them instead of $_SESSION (same values). */
    public static function getActiveEntity(): int
    {
        return (int) ($_SESSION['glpiactive_entity'] ?? 0);
    }

    public static function haveAccessToEntity(int $entities_id, bool $is_recursive = false): bool
    {
        $active = $_SESSION['glpiactiveentities'] ?? null;
        if (is_array($active)) {
            return in_array($entities_id, array_map('intval', $active), true);
        }
        return $entities_id === self::getActiveEntity();
    }

    public static function getLanguage(): ?string
    {
        return $_SESSION['glpilanguage'] ?? null;
    }

    public static string $interface = 'central';

    public static function getCurrentInterface(): string
    {
        return self::$interface;
    }

    /** @var list<array{string, int}> */
    public static array $messages = [];

    public static function addMessageAfterRedirect($msg, $check_once = false, $message_type = 0, $reset = false): void
    {
        self::$messages[] = [$msg, $message_type];
    }

    /** GLPI 11's haveRight(): the profile's bits for the right (an int), not a bool. */
    public static bool $glpi11 = false;

    public static function haveRight(string $module, int $right): bool|int
    {
        if (self::$glpi11) {
            return isset(self::$rights[$module]) ? self::$rights[$module] & $right : false;
        }
        return ((self::$rights[$module] ?? 0) & $right) === $right;
    }
}

final class Config
{
    public static array $values = [];
    /** GLPI not installed yet, or its database gone. */
    public static bool $fail = false;

    public static function getConfigurationValues($context, array $names = []): array
    {
        if (self::$fail) {
            throw new RuntimeException('no database');
        }
        return self::$values;
    }
}

final class Toolbox
{
    public static array $logs = [];

    public static function getFgColor(string $color = "", int $offset = 40, bool $inherit_if_transparent = false): string
    {
        return '#ffffff';
    }

    public static function logInFile($name, $text): void
    {
        self::$logs[] = [$name, $text];
    }
}

function __(string $str, string $domain = 'glpi'): string
{
    return $str;
}

function _n(string $singular, string $plural, int $nb, string $domain = 'glpi'): string
{
    return $nb > 1 ? $plural : $singular;
}

function getUserName(int|string $id, int $link = 0, bool $disable_anon = false): string
{
    return User::$db[(int) $id]['name'] ?? '';
}

function formatUserName(int $id, string $login, string $realname, string $firstname, int $link = 0, int $cut = 0, bool $force_config = false): string
{
    $full = trim($realname . ' ' . $firstname);
    return $full !== '' ? $full : $login;
}

function htmlescape(mixed $str): string
{
    return htmlspecialchars((string) $str, ENT_QUOTES);
}

/** @return array<string, mixed> */
function getEntitiesRestrictCriteria(string $table = '', string $field = '', mixed $value = '', bool $is_recursive = false): array
{
    return [];
}

final class Entity
{
    public const ANONYMIZE_DISABLED = 0;
    public const ANONYMIZE_USE_GENERIC = 1;
    public const ANONYMIZE_USE_NICKNAME = 2;
    public static int $anonymize = self::ANONYMIZE_DISABLED;
    /** @var array<int, int> optional per-entity anonymization override for multi-entity tests */
    public static array $anonymizeByEntity = [];
    public static bool $initials = true;
    public static bool $fail = false;

    public static function getAnonymizeConfig(?int $entities_id = null): int
    {
        if (self::$fail) {
            throw new RuntimeException('entity gone');
        }
        if ($entities_id !== null && array_key_exists($entities_id, self::$anonymizeByEntity)) {
            return self::$anonymizeByEntity[$entities_id];
        }
        return self::$anonymize;
    }

    public static function getUsedConfig($fieldref, $entities_id, $fieldval = '', $default_value = -2)
    {
        return $fieldref === 'display_users_initials' ? self::$initials : null;
    }
}

final class User extends CommonDBTM
{
    /** @var array<int, array{name: string, picture: ?string}> */
    public static array $db = [];
    /** Every lookup throws (database gone). */
    public static bool $fail = false;
    public array $fields = [];

    public function getFromDB($id): bool
    {
        if (self::$fail) {
            throw new RuntimeException('database gone');
        }
        if (!isset(self::$db[$id])) {
            return false;
        }
        $this->fields = self::$db[$id] + ['id' => $id];
        return true;
    }

    public function getThumbnailPicturePath(bool $enable_anonymization = false): ?string
    {
        return $this->fields['picture'] ? '/front/document.send.php?file=_pictures/' . $this->fields['picture'] : null;
    }

    public function getPicturePath(bool $enable_anonymization = false): string
    {
        return '/pics/picture.png';
    }

    public function getUserInitials(bool $enable_anonymization = false): string
    {
        return strtoupper(substr($this->fields['name'], 0, 2));
    }

    public static function getAnonymizedNameForUser(int $users_id, ?int $entities_id = null): ?string
    {
        if (self::$fail) {
            throw new RuntimeException('database gone');
        }
        $mode = Entity::getAnonymizeConfig($entities_id);
        return match ($mode) {
            Entity::ANONYMIZE_DISABLED => null,
            Entity::ANONYMIZE_USE_NICKNAME => self::$db[$users_id]['nickname'] ?? '',
            default => 'Helpdesk user',
        };
    }

    public function getUserInitialsBgColor(bool $enable_anonymization = false): string
    {
        return '#5a7f9e';
    }
}

abstract class CommonDBTM
{
    public array $fields = [];
    public array $updates = [];
    public array $oldvalues = [];
    public mixed $input = [];
    public bool $readable = true;

    public function __construct(array $fields = [], array $updates = [])
    {
        $this->fields = $fields;
        $this->updates = $updates;
    }

    public function getID(): int
    {
        return (int) ($this->fields['id'] ?? 0);
    }

    /** GLPI's CommonGLPI::getType(). */
    public static function getType(): string
    {
        return static::class;
    }

    public static function getIndexName(): string
    {
        return 'id';
    }

    public function getEntityID(): int
    {
        return (int) ($this->fields['entities_id'] ?? 0);
    }

    public function isNewItem(): bool
    {
        return $this->getID() <= 0;
    }

    /** @var array<string, bool> */
    public static array $canViewByClass = [];

    public static function canView(): bool
    {
        return self::$canViewByClass[static::class] ?? true;
    }

    public function can($id, $right): bool
    {
        return $this->readable;
    }

    public function getLinkURL(): string
    {
        return '/front/' . strtolower(static::class) . '.form.php?id=' . $this->getID();
    }

    public static function getTable($classname = null): string
    {
        $cls = $classname ?? static::class;
        return match ($cls) {
            'Ticket_User'   => 'glpi_tickets_users',
            'Group_Ticket'  => 'glpi_groups_tickets',
            'Change_User'   => 'glpi_changes_users',
            'Change_Group'  => 'glpi_changes_groups',
            'Problem_User'  => 'glpi_problems_users',
            'Group_Problem' => 'glpi_groups_problems',
            default         => 'glpi_' . strtolower($cls) . 's',
        };
    }
}

abstract class CommonITILObject extends CommonDBTM
{
    public const INCOMING = 1;
    public const ASSIGNED = 2;
    public const SOLVED = 5;
    public const CLOSED = 6;
    public const READALL = 1024;

    public bool $updatable = false;

    public function canUpdateItem(): bool
    {
        return $this->updatable;
    }

    public function canAddFollowups(): bool
    {
        return true;
    }

    public function canAddTasks(): bool
    {
        return false;
    }

    public function canSolve(): bool
    {
        return false;
    }

    public function canAssignToMe(): bool
    {
        return false;
    }

    public static function getStatus(int $value): string
    {
        return 'Status ' . $value;
    }

    /** @return list<int> */
    public static function getSolvedStatusArray(): array
    {
        return [self::SOLVED];
    }

    /** @return list<int> */
    public static function getClosedStatusArray(): array
    {
        return [self::CLOSED];
    }

    /** @var array<string, array<int, int>> class => id => status */
    public static array $statuses = [];

    public function getFromDB($id): bool
    {
        if (isset(self::$statuses[static::class][(int) $id])) {
            $this->fields = ['id' => (int) $id, 'status' => self::$statuses[static::class][(int) $id]];
            return true;
        }
        return false;
    }
}

final class Ticket extends CommonITILObject
{
    public const STEAL = 16384;

    /** @var array<int, array<int, list<int>>> tickets_id => type => users */
    public static array $actors = [];
    /** @var array<int, bool> optional per-id readability override */
    public static array $readableById = [];

    public function can($id, $right): bool
    {
        $id = (int) $id;
        if (isset(self::$readableById[$id]) && !self::$readableById[$id]) {
            return false;
        }
        if (isset(self::$statuses[self::class][$id])) {
            $this->fields = [
                'id'          => $id,
                'name'        => 'Ticket #' . $id,
                'status'      => self::$statuses[self::class][$id],
                'priority'    => 3,
                'entities_id' => 0,
                'is_deleted'  => 0,
            ];
            return true;
        }
        return parent::can($id, $right);
    }

    public function getFromDB($id): bool
    {
        if (isset(self::$statuses[self::class][(int) $id])) {
            $this->fields = ['id' => (int) $id, 'status' => self::$statuses[self::class][(int) $id]];
            return true;
        }
        if (!isset(self::$actors[$id])) {
            return false;
        }
        $this->fields = ['id' => $id];
        return true;
    }

    public function getUsers($type): array
    {
        return array_map(static fn(int $u) => ['users_id' => $u], self::$actors[$this->getID()][$type] ?? []);
    }
}

final class Change extends CommonITILObject {}

final class Profile_User extends CommonDBTM {}

final class Profile extends CommonDBTM {}

final class ProfileRight extends CommonDBTM {}

final class Problem extends CommonITILObject {}

final class ProjectTask extends CommonDBTM {}

final class ProjectTaskTeam extends CommonDBTM {}

abstract class CommonITILValidation extends CommonDBTM
{
    public const WAITING = 2;
    public const ACCEPTED = 3;
    public const REFUSED = 4;
    public const VALIDATE = 1024;
    public static string $rightname = '';

    public static function canView(): bool
    {
        return (bool) Session::haveRight(static::$rightname, static::VALIDATE);
    }
}

final class ChangeValidation extends CommonITILValidation
{
    public static string $rightname = 'changevalidation';
}

final class ChangeTask extends CommonDBTM {}

final class ProblemTask extends CommonDBTM {}

final class Problem_User extends CommonITILActor {}

final class Group_Problem extends CommonITILActor {}

final class Problem_Supplier extends CommonITILActor {}

abstract class CommonITILActor extends CommonDBTM
{
    public const REQUESTER = 1;
    public const ASSIGN    = 2;
    public const OBSERVER  = 3;

    /** @var list<array{0: string, 1: array<string, mixed>}> links added through add(): class, input */
    public static array $added = [];

    /** @param array<string, mixed> $input */
    public function add(array $input, array $options = [], bool $history = true): int|false
    {
        self::$added[] = [static::class, $input];
        return count(self::$added);
    }

    /**
     * Links added through add() matching every criterion.
     *
     * @param array<string, mixed> $crit
     * @return array<int, array<string, mixed>>
     */
    public function find(array $crit = [], array|string $order = [], ?int $limit = null): array
    {
        $out = [];
        foreach (self::$added as $i => [$class, $input]) {
            if ($class === static::class && array_intersect_key($input, $crit) == $crit) {
                $out[$i + 1] = $input;
            }
        }
        return $out;
    }
}

final class Ticket_User extends CommonITILActor {}

final class Group_Ticket extends CommonITILActor {}

final class Supplier_Ticket extends CommonITILActor {}

final class ITILSolution extends CommonDBTM {}

final class TicketValidation extends CommonITILValidation
{
    public static string $rightname = 'ticketvalidation';
}

final class Change_User extends CommonITILActor {}

final class Change_Group extends CommonITILActor {}

final class Change_Supplier extends CommonITILActor {}

final class Document_Item extends CommonDBTM
{
    public const SEEPRIVATE = 8192;
}

final class PendingReason_Item extends CommonDBTM {}

final class Group_User extends CommonDBTM
{
    /** @var array<int, list<int>> */
    public static array $members = [];

    public static function getGroupUsers($groups_id, $condition = []): array
    {
        return array_map(static fn(int $u) => ['id' => $u], self::$members[$groups_id] ?? []);
    }
}

final class Computer extends CommonDBTM {}

final class ITILFollowup extends CommonDBTM
{
    public const SEEPUBLIC = 1;
    public const SEEPRIVATE = 8192;
    public const SEEPRIVATEGROUPS = 65536;
    public static string $rightname = 'followup';
}

abstract class CommonITILTask extends CommonDBTM
{
    public const SEEPUBLIC = 1;
    public const SEEPRIVATE = 8192;
    public const SEEPRIVATEGROUPS = 65536;
    public static string $rightname = 'task';
}

final class TicketTask extends CommonITILTask {}

require __DIR__ . '/../setup.php';

use GlpiPlugin\Realtime\Access;
use GlpiPlugin\Realtime\Directory;
use GlpiPlugin\Realtime\Valkey;

// Standalone unit tests run without a GLPI database; Access::profileRights() fails closed
// without $DB, so default to granting USE unless a test overrides Access::$lookup.
Access::$lookup = static fn(): int => Access::USE;

/** Directory with canned answers, for the notification rules. */
final class FakeDirectory implements Directory
{
    /** @var array<string, array<int, array{channel: string, types: list<int>}>> "Ticket:5" => actors */
    public array $actors = [];
    /** @var array<int, list<int>> */
    public array $groups = [];
    /** @var array<int, list<int>> entity => technicians */
    public array $technicians = [];
    /** @var array<int, list<int>> entity => others */
    public array $others = [];
    /** @var array<int, array<int, string>> */
    public array $teams = [];
    /** @var array<string, int> */
    public array $entities = [];

    public int $actorsCalls = 0;
    public int $actorsBatchCalls = 0;
    public int $groupMembersCalls = 0;
    public int $techniciansCalls = 0;

    public function actors(string $itemtype, int $id): array
    {
        $this->actorsCalls++;
        return $this->actors["$itemtype:$id"] ?? [];
    }

    public function actorsBatch(string $itemtype, array $ids): array
    {
        $this->actorsBatchCalls++;
        $out = [];
        foreach ($ids as $id) {
            if (isset($this->actors["$itemtype:$id"])) {
                $out[$id] = $this->actors["$itemtype:$id"];
            }
        }
        return $out;
    }

    public function hasAssignee(string $itemtype, int $id): bool
    {
        foreach (($this->actors["$itemtype:$id"] ?? []) as $a) {
            if (in_array(CommonITILActor::ASSIGN, $a['types'], true)) {
                return true;
            }
        }
        return false;
    }

    public function groupMembers(int $groups_id): array
    {
        $this->groupMembersCalls++;
        return $this->groups[$groups_id] ?? [];
    }

    public function technicians(int $entities_id): array
    {
        $this->techniciansCalls++;
        return $this->technicians[$entities_id] ?? [];
    }

    /** @var array<string, list<int>> */
    public array $privateViewers = [];

    public function privateViewers(string $where, int $entities_id): array
    {
        return $this->privateViewers["$where:$entities_id"] ?? ($this->technicians[$entities_id] ?? []);
    }

    public function others(string $itemtype, int $entities_id): array
    {
        return $this->others[$entities_id] ?? [];
    }

    public function projectTaskMembers(int $projecttasks_id): array
    {
        return $this->teams[$projecttasks_id] ?? [];
    }

    public function entityOf(string $itemtype, int $id): int
    {
        return $this->entities["$itemtype:$id"] ?? 0;
    }

    /** @var array<int, int> ticket id => time to resolve (Unix) */
    public array $due = [];
    /** @var list<array{0: string, 1: int, 2: string, 3: string, 4: int}> type, id, event, detail, uid */
    public array $notifiedRows = [];

    public function dueTickets(int $from, int $to): array
    {
        return array_filter($this->due, static fn(int $t) => $t >= $from && $t <= $to);
    }

    /** @var list<array{users_id: int, itemtype: string, items_id: int, when: int, task: string}> */
    public array $recalls = [];
    /** @var list<array{id: int, itemtype: string, items_id: int, submitted: int, interval: int, target_type: string, target_id: int}> */
    public array $validations = [];
    /** @var array<int, string> */
    public array $pendingReasons = [];

    public function dueRecalls(int $from, int $to): array
    {
        return array_values(array_filter($this->recalls, static fn(array $r) => $r['when'] >= $from && $r['when'] <= $to));
    }

    public function waitingValidations(): array
    {
        return $this->validations;
    }

    public function pendingReasonName(int $id): string
    {
        return $this->pendingReasons[$id] ?? '';
    }

    /** @var list<int>|null users with the right (null: everyone) */
    public ?array $access = null;

    public function withAccess(array $uids): array
    {
        return $this->access === null ? $uids : array_values(array_intersect($uids, $this->access));
    }

    public function notified(string $itemtype, int $id, string $event, string $detail): array
    {
        $out = [];
        foreach ($this->notifiedRows as [$t, $i, $e, $d, $u]) {
            if ($t === $itemtype && $i === $id && $e === $event && $d === $detail) {
                $out[] = $u;
            }
        }
        return $out;
    }

    public int $notifiedBatchCalls = 0;

    public function notifiedBatch(array $queries): array
    {
        $this->notifiedBatchCalls++;
        $out = [];
        foreach ($queries as [$t, $i, $e, $d]) {
            $k = "$t|$i|$e|$d";
            $out[$k] = $this->notified($t, $i, $e, $d);
        }
        return $out;
    }
}

/** $target: TCP port on 127.0.0.1, or path of a unix socket. */
function test_valkey(string $target): Redis
{
    $r = new Redis();
    if (str_starts_with($target, '/')) {
        $r->connect($target);
    } else {
        $r->connect('127.0.0.1', (int) $target, 1.0);
    }
    $r->select(6);
    Valkey::$override = $r;
    return $r;
}

$GLOBALS['failures'] = 0;
function check(bool $cond, string $label): void
{
    echo ($cond ? "ok   " : "FAIL ") . $label . "\n";
    if (!$cond) {
        $GLOBALS['failures']++;
    }
}
