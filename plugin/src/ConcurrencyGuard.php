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
 *
 * Updates that do not come from that form (followups, API, rules, mail collector) carry
 * no such field and are not affected.
 */
final class ConcurrencyGuard
{
    public const FIELD = '_glpi_rt_date_mod';
    public const STATE_FIELD = '_glpi_rt_state';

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
     * @internal tests: override actor lookup when no GLPI database is present.
     * @var (Closure(string, int): list<array{string, int, int}>)|null
     */
    public static ?Closure $actorReader = null;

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
     * Read the canonical DB row during showForm() so mutations applied by GLPI's form
     * rendering (e.g. restoreSavedValues(), `_olas_id`) never diverge from the fresh
     * getFromDB() row seen later in pre_item_update. Falls back to `$item->fields`.
     *
     * @return array<string, mixed>
     */
    private static function canonicalFields(CommonDBTM $item): array
    {
        global $DB;
        $id = $item->getID();
        if (!$DB instanceof DBmysql || $id <= 0) {
            return $item->fields;
        }
        $row = $DB->request([
            'FROM'  => $item::getTable(),
            'WHERE' => [$item::getIndexName() => $id],
            'LIMIT' => 1,
        ])->current();
        return is_array($row) ? $row : $item->fields;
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
        if (!$item instanceof CommonDBTM || !is_array($item->input) || !array_key_exists(self::FIELD, $item->input)) {
            return;
        }
        $seen = (string) $item->input[self::FIELD];
        $seenState = array_key_exists(self::STATE_FIELD, $item->input) ? (string) $item->input[self::STATE_FIELD] : '';
        unset($item->input[self::FIELD], $item->input[self::STATE_FIELD]);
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
        $by = (int) ($item->fields['users_id_lastupdater'] ?? 0);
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
