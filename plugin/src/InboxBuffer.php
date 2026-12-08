<?php

/**
 * @license GPL-3.0-or-later
 */

namespace GlpiPlugin\Realtime;

use Session;

/**
 * What the request recorded for the bell: rows buffered, de-duplicated, written at the
 * end of the request (InboxStore), and the live pushes that tell the recipients'
 * browsers (no content, see Events).
 */
final class InboxBuffer
{
    /** Column size of `glpi_plugin_realtime_notifications.detail` (`VARCHAR(255)`). */
    public const MAX_DETAIL_CHARS = 255;

    /** @internal tests: receives (rows, cleanups) instead of the database. */
    public static ?\Closure $writer = null;

    /** @var array<string, array{users_id: int, itemtype: string, items_id: int, event: string, channel: string, detail: string}> */
    private static array $rows = [];
    /** Live pushes without rows (unassigned items for every technician): key => [item, event, uids]. */
    private static array $broadcasts = [];
    /** Items whose rows must go: "Ticket:5" => null (all users) or list of uids. */
    private static array $cleanups = [];
    /** Users whose inbox changed without a new notification (read state): uid => true. */
    private static array $syncs = [];
    /**
     * Positive author IDs skipped by add()/broadcast(): they are not notified of their own
     * action, but their cached inbox may still show the old status/title/queue of the item.
     *
     * @var array<int, true>
     */
    private static array $touchedAuthors = [];
    /** When true, `flush()` calls `InboxCache::invalidateAll()` (e.g. entity transfer). */
    private static bool $invalidateAll = false;

    /**
     * One notification for one user, unless they are its author (`system`: GLPI's own
     * alerts, which have none). `f`: the item's fields (who acted, for the mail collector).
     */
    public static function add(int $uid, string $type, int $id, string $event, string $channel, array $detail, array $f, bool $system = false): void
    {
        if ($uid <= 0 || $id <= 0) {
            return;
        }
        if (!$system && $uid === self::author($f)) {
            self::$touchedAuthors[$uid] = true;
            Events::ensureFlush();
            return; // nobody is told about what they did themselves (GLPI's own alerts have no author)
        }
        $key = "$uid|$type|$id|$event";
        // A user reached in several ways keeps the most personal channel.
        $rank = ['direct' => 3, 'group' => 2, 'other' => 1];
        if (isset(self::$rows[$key]) && $rank[self::$rows[$key]['channel']] >= $rank[$channel]) {
            return;
        }
        self::$rows[$key] = [
            'users_id' => $uid,
            'itemtype' => $type,
            'items_id' => $id,
            'event'    => $event,
            'channel'  => $channel,
            'detail'   => self::encodeDetail($detail),
        ] + ($system ? ['actor_users_id' => 0] : []); // GLPI's own alert: whoever's request ran the task
        Events::ensureFlush();
    }

    /**
     * Encodes notification detail JSON for `VARCHAR(255)` storage: preserves unescaped UTF-8,
     * substitutes invalid UTF-8 bytes rather than returning `false`, and progressively trims
     * long `reason` / `fields` values so serialized JSON never overflows 255 characters.
     *
     * @param array<string, mixed> $detail
     */
    public static function encodeDetail(array $detail): string
    {
        if ($detail === []) {
            return '';
        }
        $flags = JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES | JSON_INVALID_UTF8_SUBSTITUTE;
        $json = json_encode($detail, $flags);
        if (!is_string($json)) {
            return '';
        }
        if (mb_strlen($json, 'UTF-8') <= self::MAX_DETAIL_CHARS) {
            return $json;
        }
        // Trim free-text `reason` first while keeping valid JSON and metadata (e.g. `actors`).
        if (isset($detail['reason']) && is_string($detail['reason'])) {
            $reason = $detail['reason'];
            $lo = 1;
            $hi = mb_strlen($reason, 'UTF-8');
            $best = '';
            while ($lo <= $hi) {
                $mid = intdiv($lo + $hi, 2);
                $candidate = $detail;
                $candidate['reason'] = mb_substr($reason, 0, $mid, 'UTF-8') . '…';
                $encoded = json_encode($candidate, $flags);
                if (is_string($encoded) && mb_strlen($encoded, 'UTF-8') <= self::MAX_DETAIL_CHARS) {
                    $best = $encoded;
                    $lo = $mid + 1;
                } else {
                    $hi = $mid - 1;
                }
            }
            if ($best !== '') {
                return $best;
            }
            unset($detail['reason']);
            if ($detail === []) {
                return '';
            }
            $json = json_encode($detail, $flags);
            if (is_string($json) && mb_strlen($json, 'UTF-8') <= self::MAX_DETAIL_CHARS) {
                return $json;
            }
        }
        // Trim `fields` list if accumulated field names grew past the column limit.
        if (isset($detail['fields']) && is_array($detail['fields'])) {
            while (count($detail['fields']) > 1) {
                array_pop($detail['fields']);
                $encoded = json_encode($detail, $flags);
                if (is_string($encoded) && mb_strlen($encoded, 'UTF-8') <= self::MAX_DETAIL_CHARS) {
                    return $encoded;
                }
            }
            unset($detail['fields']);
            if ($detail === []) {
                return '';
            }
            $json = json_encode($detail, $flags);
            if (is_string($json) && mb_strlen($json, 'UTF-8') <= self::MAX_DETAIL_CHARS) {
                return $json;
            }
        }
        // Drop remaining keys from the end until the payload fits.
        while (count($detail) > 1) {
            array_pop($detail);
            $encoded = json_encode($detail, $flags);
            if (is_string($encoded) && mb_strlen($encoded, 'UTF-8') <= self::MAX_DETAIL_CHARS) {
                return $encoded;
            }
        }
        return '';
    }

    /** Unassigned items: no row per technician (thousands), they are listed when read. */
    public static function broadcast(string $type, int $id, string $event, array $uids, array $f): void
    {
        $author = self::author($f);
        if ($author > 0 && in_array($author, $uids, true)) {
            self::$touchedAuthors[$author] = true;
            Events::ensureFlush();
        }
        $uids = array_values(array_filter($uids, static fn(int $u) => $u > 0 && $u !== $author));
        if ($uids !== []) {
            self::$broadcasts["$type:$id:$event"] = ["$type:$id", $event, $uids];
            Events::ensureFlush();
        }
    }

    /**
     * The item's rows must go: for everyone (`null`: trashed or purged), or for these users
     * (no longer actors).
     *
     * @param list<int>|null $uids
     */
    public static function cleanup(string $item, ?array $uids = null): void
    {
        if ($uids === null || (array_key_exists($item, self::$cleanups) && self::$cleanups[$item] === null)) {
            self::$cleanups[$item] = null; // everyone, whatever came before or after
            return;
        }
        $uids = array_values(array_filter(array_map('intval', $uids), static fn(int $u) => $u > 0));
        if ($uids === []) {
            return;
        }
        self::$cleanups[$item] = array_values(array_unique(array_merge(self::$cleanups[$item] ?? [], $uids)));
    }

    private static function author(array $f = []): int
    {
        $uid = Session::getLoginUserID();
        if (is_numeric($uid) && (int) $uid > 0) {
            return (int) $uid;
        }
        // Mail collector, cron: GLPI records who it acted for.
        return (int) ($f['users_id_lastupdater'] ?? 0);
    }

    /** Schedules a global `InboxCache::invalidateAll()` on flush (e.g. entity transfer). */
    public static function invalidateAllCaches(): void
    {
        self::$invalidateAll = true;
        Events::ensureFlush();
    }

    /** The user's inbox changed without a new notification (read, preferences): other tabs refresh. */
    public static function sync(int $users_id): void
    {
        self::$syncs[$users_id] = true;
        Events::ensureFlush();
    }

    /**
     * Rows to insert, after de-duplication within the request.
     *
     * @return list<array<string, mixed>>
     */
    public static function pendingRows(): array
    {
        $rows = self::$rows;
        $byItem = [];
        foreach ($rows as $key => $r) {
            // An item trashed or purged in this request (its followups and tasks go with it).
            if (array_key_exists("{$r['itemtype']}:{$r['items_id']}", self::$cleanups) && self::$cleanups["{$r['itemtype']}:{$r['items_id']}"] === null) {
                unset($rows[$key]);
                continue;
            }
            $byItem["{$r['users_id']}|{$r['itemtype']}|{$r['items_id']}"][$r['event']] = $key;
        }
        $drop = static function (array $events, string $event) use (&$rows): void {
            if (isset($events[$event])) {
                unset($rows[$events[$event]]);
            }
        };
        foreach ($byItem as $events) {
            // "Created" says less than "assigned to you"; a refused solution explains the status change.
            if (isset($events[Inbox::ASSIGNED])) {
                $drop($events, Inbox::CREATED);
            }
            if (isset($events[Inbox::SOLUTION_REFUSED])) {
                $drop($events, Inbox::STATUS_CHANGED);
            }
            // Made requester or observer while the item was created, assigned or mentioning you.
            if (isset($events[Inbox::CREATED]) || isset($events[Inbox::ASSIGNED]) || isset($events[Inbox::MENTIONED])) {
                $drop($events, Inbox::ACTOR_ADDED);
            }
            // A pending reason explains the status change; replaced (removed, then added): added.
            if (isset($events[Inbox::PENDING_ADDED]) || isset($events[Inbox::PENDING_REMOVED])) {
                $drop($events, Inbox::STATUS_CHANGED);
            }
            if (isset($events[Inbox::PENDING_ADDED]) || isset($events[Inbox::SOLUTION])) {
                $drop($events, Inbox::PENDING_REMOVED);
            }
            // Task given to you and edited at once: given to you.
            if (isset($events[Inbox::TASK_ADDED])) {
                $drop($events, Inbox::TASK_UPDATED);
            }
            // Documents come with what is said about them (creation, followup...).
            if (count($events) > 1) {
                $drop($events, Inbox::DOCUMENT_ADDED);
            }
        }
        return array_values($rows);
    }

    /**
     * Writes the request's notifications and returns the live pushes to publish:
     * list of [item, event, uids, sync] (with optional 5th bool `true` for system notifications).
     *
     * @return list<array{0: string, 1: string, 2: list<int>, 3: bool, 4?: bool}>
     */
    public static function flush(?callable $insert = null): array
    {
        $rows = self::pendingRows();
        $broadcasts = self::$broadcasts;
        [$rows, $broadcasts] = self::withAccess($rows, $broadcasts);
        $cleanups = self::$cleanups;
        $syncs = self::$syncs;
        $touchedAuthors = self::$touchedAuthors;
        $invalidateAll = self::$invalidateAll;
        self::$rows = self::$broadcasts = self::$cleanups = self::$syncs = self::$touchedAuthors = [];
        self::$invalidateAll = false;

        $insert ??= self::$writer ?? [InboxStore::class, 'write'];
        $cancelled = array_flip((array) ($insert($rows, $cleanups) ?? []));

        $pushes = [];
        $grouped = [];
        foreach ($rows as $i => $r) {
            if (isset($cancelled[$i])) {
                // Back to what the user knew (InboxMerge): their bell refreshes, silently.
                $syncs[$r['users_id']] = true;
                continue;
            }
            $isSystem = array_key_exists('actor_users_id', $r) && $r['actor_users_id'] === 0;
            $grouped["{$r['itemtype']}:{$r['items_id']}|{$r['event']}|" . ($isSystem ? '1' : '0')][] = $r['users_id'];
            unset($syncs[$r['users_id']]); // told anyway
        }
        foreach ($grouped as $key => $uids) {
            [$item, $event, $sys] = explode('|', $key);
            $pushes[] = $sys === '1' ? [$item, $event, $uids, false, true] : [$item, $event, $uids, false];
        }
        foreach ($broadcasts as [$item, $event, $uids]) {
            $pushes[] = [$item, $event, $uids, false];
        }
        $globalCleanup = $invalidateAll;
        foreach ($cleanups as $item => $uids) {
            // Someone's bell may show an item that left it.
            if (is_array($uids)) {
                foreach ($uids as $u) {
                    $syncs[$u] = true;
                }
            } else {
                $globalCleanup = true;
            }
        }
        if ($syncs !== []) {
            $pushes[] = ['', 'inbox', array_keys($syncs), true];
        }
        if ($globalCleanup) {
            InboxCache::invalidateAll();
        } else {
            $affected = array_keys($touchedAuthors);
            foreach ($pushes as [, , $uids]) {
                foreach ($uids as $u) {
                    $affected[] = (int) $u;
                }
            }
            if ($affected !== []) {
                InboxCache::invalidateUsers($affected);
            }
        }
        return $pushes;
    }

    /**
     * Only users who may use the plugin are told (Access): one lookup for the request.
     *
     * @param list<array<string, mixed>> $rows
     * @param array<string, array{0: string, 1: string, 2: list<int>}> $broadcasts
     * @return array{0: list<array<string, mixed>>, 1: array<string, array{0: string, 1: string, 2: list<int>}>}
     */
    private static function withAccess(array $rows, array $broadcasts): array
    {
        $uids = array_column($rows, 'users_id');
        foreach ($broadcasts as [, , $list]) {
            $uids = [...$uids, ...$list];
        }
        if ($uids === []) {
            return [$rows, $broadcasts];
        }
        $allowed = array_flip(Inbox::dir()->withAccess(array_values(array_unique(array_map('intval', $uids)))));
        $rows = array_values(array_filter($rows, static fn(array $r) => isset($allowed[(int) $r['users_id']])));
        foreach ($broadcasts as $key => [$item, $event, $list]) {
            $list = array_values(array_filter($list, static fn(int $u) => isset($allowed[$u])));
            if ($list === []) {
                unset($broadcasts[$key]);
            } else {
                $broadcasts[$key] = [$item, $event, $list];
            }
        }
        return [$rows, $broadcasts];
    }

    /** @internal tests */
    public static function reset(): void
    {
        self::$rows = self::$broadcasts = self::$cleanups = self::$syncs = self::$touchedAuthors = [];
        self::$invalidateAll = false;
    }
}
