<?php

/**
 * @license GPL-3.0-or-later
 */

namespace GlpiPlugin\Realtime;

use Closure;
use CommonDBTM;
use CommonITILObject;
use DBmysql;
use Session;

/**
 * Refuses, in GLPI, to save an item's form whose values are older than the database
 * (optimistic concurrency), for every enabled item type with a `date_mod`: the browsers'
 * single-editor lock is advisory, this is not.
 *
 * - `post_item_form` puts the item's `date_mod` and a fingerprint of its editable fields
 *   (and actors for ITIL objects) in its form (`form#itil-form` for tickets, changes and
 *   problems, the main form otherwise).
 * - `pre_item_update` compares `date_mod` with the current one: if it advanced, it checks
 *   the fingerprint so timeline side effects that only bump `date_mod` / statistics (such
 *   as ticking a task checkbox via AJAX) do not block saving the form; if any editable
 *   field or actor changed, the update is cancelled and the user told to refresh.
 * - Mutations performed earlier in the **same PHP request** (for example plugins such as
 *   `escalade` adding the current user as an observer before calling `Ticket::update()`
 *   with the serialized `#itil-form` fields) snapshot the parent item's pre-mutation DB
 *   state once so the guard compares the submitted form against the state that existed
 *   when the request started rather than self-conflicting.
 *
 * Updates that do not come from that form (followups, API, rules, mail collector) carry
 * no such field and are not affected.
 */
final class ConcurrencyGuard
{
    public const FIELD = '_glpi_rt_date_mod';
    public const STATE_FIELD = '_glpi_rt_state';

    /** Cap per-request baseline snapshots so bulk operations (massive actions) stay bounded. */
    private const MAX_BASELINES = 64;

    /**
     * ITIL object => [foreign key, [kind => [link class, actor id column]]].
     *
     * @var array<string, array{string, array<string, array{class-string<CommonDBTM>, string}>}>
     */
    private const ACTOR_LINKS = [
        'Ticket' => ['tickets_id', [
            'user'     => [\Ticket_User::class, 'users_id'],
            'group'    => [\Group_Ticket::class, 'groups_id'],
            'supplier' => [\Supplier_Ticket::class, 'suppliers_id'],
        ]],
        'Change' => ['changes_id', [
            'user'     => [\Change_User::class, 'users_id'],
            'group'    => [\Change_Group::class, 'groups_id'],
            'supplier' => [\Change_Supplier::class, 'suppliers_id'],
        ]],
        'Problem' => ['problems_id', [
            'user'     => [\Problem_User::class, 'users_id'],
            'group'    => [\Group_Problem::class, 'groups_id'],
            'supplier' => [\Problem_Supplier::class, 'suppliers_id'],
        ]],
    ];

    /**
     * Actor link class => [parent ITIL class, foreign key column].
     *
     * @var array<class-string<CommonDBTM>, array{class-string<CommonITILObject>, string}>
     */
    private const ACTOR_PARENTS = [
        \Ticket_User::class      => [\Ticket::class, 'tickets_id'],
        \Group_Ticket::class     => [\Ticket::class, 'tickets_id'],
        \Supplier_Ticket::class  => [\Ticket::class, 'tickets_id'],
        \Change_User::class      => [\Change::class, 'changes_id'],
        \Change_Group::class     => [\Change::class, 'changes_id'],
        \Change_Supplier::class  => [\Change::class, 'changes_id'],
        \Problem_User::class     => [\Problem::class, 'problems_id'],
        \Group_Problem::class    => [\Problem::class, 'problems_id'],
        \Problem_Supplier::class => [\Problem::class, 'problems_id'],
    ];

    /**
     * @internal tests: override actor lookup when no GLPI database is present.
     * @var (Closure(string, int): list<array{string, int, int}>)|null
     */
    public static ?Closure $actorReader = null;

    /**
     * @internal tests: override canonical DB row lookup when no GLPI database is present.
     * @var (Closure(string, int): ?array<string, mixed>)|null
     */
    public static ?Closure $rowReader = null;

    /**
     * Pre-mutation DB state captured once per `(itemtype, id)` during the current request.
     *
     * @var array<string, array{date_mod: string, state: string, by: int}>
     */
    private static array $baseline = [];

    /** Memoized check of whether the current non-empty `$_POST` carries `self::FIELD`. */
    private static ?bool $postCarriesGuard = null;

    /** Actor link classes whose pre-mutation hooks snapshot their parent item.
     *
     * @return list<class-string<CommonDBTM>>
     */
    public static function actorLinkClasses(): array
    {
        return array_keys(self::ACTOR_PARENTS);
    }

    /** Clears per-request baselines (called by RequestState::reset()). */
    public static function reset(): void
    {
        self::$baseline = [];
        self::$postCarriesGuard = null;
    }

    /** Whether a logged-in user is active and lacks plugin access (`Access::allowed()`). */
    private static function userDenied(): bool
    {
        $uid = Session::getLoginUserID();
        return is_numeric($uid) && (int) $uid > 0 && !Access::allowed();
    }

    /**
     * Returns true only when the current request may subsequently invoke `onPreUpdate()`
     * with `_glpi_rt_date_mod`, avoiding unnecessary DB reads on CLI/cron, GET requests,
     * users without plugin access, and non-form POSTs (followups, tasks, actors, etc.).
     */
    private static function shouldCaptureBaseline(): bool
    {
        if (self::userDenied()) {
            return false;
        }
        $method = is_string($_SERVER['REQUEST_METHOD'] ?? null)
            ? strtoupper($_SERVER['REQUEST_METHOD'])
            : '';
        if ($method !== '' && in_array($method, ['GET', 'HEAD', 'OPTIONS'], true)) {
            return false;
        }
        // In production (no test reader overrides), CLI/cron/mail-collector and
        // unauthenticated requests never submit an authenticated browser form.
        if (self::$rowReader === null && self::$actorReader === null) {
            $uid = Session::getLoginUserID();
            if (PHP_SAPI === 'cli' || !is_numeric($uid) || (int) $uid <= 0) {
                return false;
            }
        }
        // For form-encoded POSTs ($_POST non-empty), snapshot only if the payload carries
        // the guard field (directly or inside a serialized parameter like escalade's
        // `ticket_details`). Empty $_POST on a web POST (e.g. JSON body) stays eligible.
        if ($_POST !== []) {
            if (self::$postCarriesGuard === null) {
                self::$postCarriesGuard = self::arrayContainsField($_POST);
            }
            return self::$postCarriesGuard;
        }
        return true;
    }

    /** @param array<mixed> $data */
    private static function arrayContainsField(array $data, int $depth = 0): bool
    {
        if ($depth > 4) {
            return true;
        }
        foreach ($data as $key => $value) {
            if ($key === self::FIELD) {
                return true;
            }
            if (is_string($value) && str_contains($value, self::FIELD)) {
                return true;
            }
            if (is_array($value) && self::arrayContainsField($value, $depth + 1)) {
                return true;
            }
        }
        return false;
    }

    /** Hidden fields for the form of an enabled item. */
    public static function field(CommonDBTM $item): string
    {
        if ($item->isNewItem() || !in_array($item::class, Settings::enabledItemtypes(), true) || !array_key_exists('date_mod', $item->fields)) {
            return '';
        }
        try {
            $fields = self::canonicalFields($item);
            return sprintf(
                '<input type="hidden" name="%s" value="%s" /><input type="hidden" name="%s" value="%s" />',
                self::FIELD,
                htmlescape((string) ($fields['date_mod'] ?? '')),
                self::STATE_FIELD,
                htmlescape(self::fingerprint($item, $fields))
            );
        } catch (\Throwable $e) {
            \Toolbox::logInFile('realtime', 'concurrency guard skipped on form: ' . $e->getMessage() . "\n");
            return '';
        }
    }

    /**
     * Deterministic SHA-256 fingerprint of an item's editable fields and (for ITIL objects)
     * its actors, excluding non-editable metadata, timeline side-effect columns, and
     * virtual `_`-prefixed keys attached by GLPI's showForm() (such as `_olas_id`).
     *
     * @param array<string, mixed>|null $sourceFields Optional canonical DB row override.
     */
    public static function fingerprint(CommonDBTM $item, ?array $sourceFields = null): string
    {
        $fields = [];
        foreach (($sourceFields ?? $item->fields) as $key => $value) {
            $k = (string) $key;
            if (str_starts_with($k, '_') || in_array($k, Events::NOISE, true)) {
                continue;
            }
            if ($value === null) {
                $fields[$k] = null;
            } elseif (is_scalar($value)) {
                $fields[$k] = (string) $value;
            } else {
                $fields[$k] = json_encode($value, JSON_INVALID_UTF8_SUBSTITUTE);
            }
        }
        ksort($fields);
        $payload = json_encode(
            ['fields' => $fields, 'actors' => self::actors($item)],
            JSON_INVALID_UTF8_SUBSTITUTE
        );
        return hash('sha256', (string) $payload);
    }

    /**
     * Read the canonical DB row when available, or null when no database / row exists.
     *
     * @return array<string, mixed>|null
     */
    private static function readCanonicalRow(CommonDBTM $item): ?array
    {
        $id = $item->getID();
        if ($id <= 0) {
            return null;
        }
        if (self::$rowReader !== null) {
            return (self::$rowReader)($item::class, $id);
        }
        global $DB;
        if (!$DB instanceof DBmysql) {
            return null;
        }
        $row = $DB->request([
            'FROM'  => $item::getTable(),
            'WHERE' => [$item::getIndexName() => $id],
            'LIMIT' => 1,
        ])->current();
        return is_array($row) ? $row : null;
    }

    /**
     * Read the canonical DB row during showForm() so mutations applied by GLPI's form
     * rendering (e.g. restoreSavedValues(), `_olas_id`) never diverge from the fresh
     * getFromDB() row seen later in pre_item_update. Falls back to `$item->fields`.
     *
     * @return array<string, mixed>
     */
    private static function canonicalFields(CommonDBTM $item): array
    {
        return self::readCanonicalRow($item) ?? $item->fields;
    }

    /**
     * Hooks pre_item_add / pre_item_update / pre_item_delete / pre_item_purge on ITIL
     * actor link classes: captures the parent item's pre-mutation DB state once per
     * request before the actor link mutates it.
     */
    public static function onPreActorMutation(mixed $actor): void
    {
        if (!$actor instanceof CommonDBTM || !is_array($actor->input) || !self::shouldCaptureBaseline()) {
            return;
        }
        $meta = self::ACTOR_PARENTS[$actor::class] ?? null;
        if ($meta === null) {
            return;
        }
        [$parentClass, $fk] = $meta;
        if (!in_array($parentClass, Settings::enabledItemtypes(), true)) {
            return;
        }
        $fromInput = (int) ($actor->input[$fk] ?? 0);
        $parentId = $fromInput > 0 ? $fromInput : (int) ($actor->fields[$fk] ?? 0);
        if ($parentId <= 0) {
            return;
        }
        self::captureBaselineById($parentClass, $parentId);
    }

    /**
     * Captures the canonical pre-mutation DB state of an ITIL parent item once per request.
     *
     * @param class-string<CommonITILObject> $parentClass
     */
    private static function captureBaselineById(string $parentClass, int $parentId): void
    {
        $key = $parentClass . ':' . $parentId;
        if (isset(self::$baseline[$key]) || count(self::$baseline) >= self::MAX_BASELINES) {
            return;
        }
        $parent = match ($parentClass) {
            \Ticket::class  => new \Ticket(),
            \Change::class  => new \Change(),
            \Problem::class => new \Problem(),
            default         => null,
        };
        if ($parent === null) {
            return;
        }
        $parent->fields[$parent::getIndexName()] = $parentId;
        try {
            $row = self::readCanonicalRow($parent);
            if ($row === null || !array_key_exists('date_mod', $row)) {
                return;
            }
            self::$baseline[$key] = [
                'date_mod' => (string) ($row['date_mod'] ?? ''),
                'state'    => self::fingerprint($parent, $row),
                'by'       => (int) ($row['users_id_lastupdater'] ?? 0),
            ];
        } catch (\Throwable $e) {
            \Toolbox::logInFile('realtime', 'concurrency guard baseline skipped: ' . $e->getMessage() . "\n");
        }
    }

    /** Captures the pre-mutation state of an enabled item before an internal update. */
    private static function captureBaselineFromItem(CommonDBTM $item): void
    {
        $id = $item->getID();
        if ($id <= 0 || !array_key_exists('date_mod', $item->fields)) {
            return;
        }
        $key = $item::class . ':' . $id;
        if (isset(self::$baseline[$key]) || count(self::$baseline) >= self::MAX_BASELINES) {
            return;
        }
        try {
            $fields = self::canonicalFields($item);
            self::$baseline[$key] = [
                'date_mod' => (string) ($fields['date_mod'] ?? ''),
                'state'    => self::fingerprint($item, $fields),
                'by'       => (int) ($fields['users_id_lastupdater'] ?? 0),
            ];
        } catch (\Throwable $e) {
            \Toolbox::logInFile('realtime', 'concurrency guard baseline skipped: ' . $e->getMessage() . "\n");
        }
    }

    /**
     * Sorted actor rows `(kind, type, id)` for ITIL objects so concurrent actor changes
     * invalidate the form fingerprint. Returns an empty list when no database is available.
     *
     * @return list<array{string, int, int}>
     */
    private static function actors(CommonDBTM $item): array
    {
        $id = $item->getID();
        if (!$item instanceof CommonITILObject || $id <= 0) {
            return [];
        }
        if (self::$actorReader !== null) {
            $rows = (self::$actorReader)($item::class, $id);
            sort($rows);
            return $rows;
        }
        $spec = self::ACTOR_LINKS[$item::class] ?? null;
        if ($spec === null) {
            return [];
        }
        global $DB;
        if (!$DB instanceof DBmysql) {
            return [];
        }
        [$fk, $links] = $spec;
        $rows = [];
        foreach ($links as $kind => [$linkClass, $col]) {
            foreach ($DB->request(['SELECT' => [$col, 'type'], 'FROM' => $linkClass::getTable(), 'WHERE' => [$fk => $id]]) as $row) {
                $rows[] = [$kind, (int) ($row['type'] ?? 0), (int) ($row[$col] ?? 0)];
            }
        }
        sort($rows);
        return $rows;
    }

    /** Hook pre_item_update on the enabled item types. */
    public static function onPreUpdate(mixed $item): void
    {
        if (!$item instanceof CommonDBTM || !is_array($item->input)) {
            return;
        }
        if (!array_key_exists(self::FIELD, $item->input)) {
            // Programmatic / plugin update earlier in the same request: snapshot the
            // pre-mutation DB state once so a subsequent form update in this request
            // compares against the state that existed before this request started.
            if (self::shouldCaptureBaseline()) {
                self::captureBaselineFromItem($item);
            }
            return;
        }
        $seen = (string) $item->input[self::FIELD];
        $seenState = array_key_exists(self::STATE_FIELD, $item->input) ? (string) $item->input[self::STATE_FIELD] : '';
        unset($item->input[self::FIELD], $item->input[self::STATE_FIELD]);
        if (self::userDenied()) {
            return;
        }
        $current = (string) ($item->fields['date_mod'] ?? '');
        if ($seen === '' || $current === '' || $seen === $current) {
            return;
        }
        try {
            if ($seenState !== '' && hash_equals(self::fingerprint($item), $seenState)) {
                return;
            }
        } catch (\Throwable $e) {
            \Toolbox::logInFile('realtime', 'concurrency guard skipped on update: ' . $e->getMessage() . "\n");
            return;
        }
        $key = $item::class . ':' . $item->getID();
        $baseline = self::$baseline[$key] ?? null;
        if ($baseline !== null) {
            $matched = $seenState !== ''
                ? hash_equals($baseline['state'], $seenState)
                : ($baseline['date_mod'] !== '' && $baseline['date_mod'] === $seen);
            if ($matched) {
                return;
            }
        }
        $by = $baseline !== null ? $baseline['by'] : (int) ($item->fields['users_id_lastupdater'] ?? 0);
        $name = $by > 0 ? (string) getUserName($by) : 'GLPI';
        Session::addMessageAfterRedirect(
            htmlescape(sprintf(
                // TRANS: %s is the name of who changed the item
                __('%s changed this item while you were editing it: your changes were not saved. Refresh the page and try again.', 'realtime'),
                $name
            )),
            false,
            ERROR
        );
        $item->input = false; // GLPI cancels the update
    }
}
