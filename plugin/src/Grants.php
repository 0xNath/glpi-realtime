<?php

/**
 * @license GPL-3.0-or-later
 */

declare(strict_types=1);

namespace GlpiPlugin\Realtime;

use Change;
use ChangeValidation;
use CommonDBTM;
use CommonITILObject;
use CommonITILTask;
use ITILFollowup;
use Redis;
use Session;
use Ticket;
use TicketValidation;

/**
 * Per-item rights, computed by GLPI and written to Valkey for the Rust server:
 * `rt:g:{token_hash}:{Itemtype}:{id}` => flags ("0"/"1").
 *
 * The server lets a connection subscribe to a room only if this key exists with read=1,
 * and filters the item's events with the other flags. The key lives as long as the
 * session token. `rt:gi:{Itemtype}:{id}` indexes the sessions holding a grant on the
 * item, so that every grant can be revoked when rights on it change (see Events).
 */
final class Grants
{
    public const WORLD_ROOM = 'World:0';

    /** Hook post_item_form: ['item' => CommonDBTM, 'options' => array]. */
    public static function onPostItemForm(mixed $params): void
    {
        $item = is_array($params) ? ($params['item'] ?? null) : null;
        if (!$item instanceof CommonDBTM || $item->isNewItem() || !Access::allowed()) {
            return;
        }
        // Opening an item reads its notifications (the user's other tabs refresh).
        $uid = Session::getLoginUserID();
        if (in_array($item::class, ['Ticket', 'Change', 'Problem', 'ProjectTask'], true) && is_numeric($uid)) {
            // Each on its own, never breaking the form (tables missing: plugin not updated
            // yet), and said in the plugin's log.
            if (Settings::featureEnabled('timeline')) {
                try {
                    // What others added since the user's last visit (before the visit is recorded
                    // and the notifications are read: a first visit starts at the oldest unread).
                    echo Reads::onForm((int) $uid, $item::class, $item->getID());
                } catch (\Throwable $e) {
                    \Toolbox::logInFile('realtime', 'unread markers skipped: ' . $e->getMessage() . "\n");
                }
            }
            if (Settings::featureEnabled('bell')) {
                try {
                    InboxStore::markItemRead((int) $uid, $item::class, $item->getID());
                } catch (\Throwable $e) {
                    \Toolbox::logInFile('realtime', 'notifications not marked read: ' . $e->getMessage() . "\n");
                }
            }
        }
        // Inside the fields form: GLPI refuses to save it if the item changed meanwhile.
        if (Settings::featureEnabled('locks')) {
            echo ConcurrencyGuard::field($item);
        }
        // Re-sync session facts after GLPI 12's SessionVariables middleware has populated
        // $_SESSION['glpigroups'] / active entity / interface (InitializePlugins runs earlier).
        // Uses syncFacts() (never issues a new cookie after HTML headers were already sent).
        try {
            if (is_numeric($uid) && (int) $uid > 0) {
                SessionToken::syncFacts((int) $uid);
            }
            if (self::write($item)) {
                // Rooms the client should join on this page.
                echo sprintf(
                    '<span hidden data-glpi-realtime-room="%s"></span>',
                    htmlescape(self::room($item))
                );
            }
        } catch (\Throwable $e) {
            \Toolbox::logInFile('realtime', 'room grant skipped: ' . $e->getMessage() . "\n");
        }
    }

    /**
     * Computes and stores the grant of the current session on $item.
     * Returns false if the item is not enabled, not readable, or Valkey is unavailable.
     */
    public static function write(CommonDBTM $item): bool
    {
        if (!in_array($item::class, Settings::enabledItemtypes(), true)) {
            return false;
        }
        $hash = SessionToken::currentHash();
        if ($hash === null) {
            return false;
        }
        $room = self::room($item);
        $key = Valkey::key('g:' . $hash . ':' . $room);
        $index = Valkey::key('gi:' . $room);
        if (!$item->can($item->getID(), READ) || !empty($item->fields['is_deleted'])) {
            // Rights lost or item trashed: make sure no stale grant survives.
            Valkey::run(fn(Redis $r) => $r->multi(Redis::PIPELINE)->del($key)->sRem($index, $hash)->exec());
            return false;
        }
        $flags = array_map(static fn(bool $b) => $b ? '1' : '0', self::flags($item));
        $sessionKey = SessionToken::sessionKey($hash);

        $room = self::room($item);
        return Valkey::run(function (Redis $r) use ($key, $index, $hash, $flags, $sessionKey, $room) {
            $ttl = $r->ttl($sessionKey);
            if (!is_int($ttl) || $ttl <= 0) {
                return false; // no live session token: nothing to grant
            }
            $mine = Valkey::key('gs:' . $hash); // rooms of this session (rights changes)
            $res = $r->multi(Redis::PIPELINE)
                ->del($key)
                ->hMSet($key, $flags)
                ->expire($key, $ttl)
                ->sAdd($index, $hash)
                ->expire($index, Settings::sessionTtl())
                ->sAdd($mine, $room)
                ->expire($mine, $ttl)
                ->exec();
            return is_array($res) && !in_array(false, $res, true);
        }, false);
    }

    /**
     * Grants a central-interface session read access to the 3D World room (`World:0`).
     * Registers `World:0` in `gs:{hash}` so logout, profile switch, and rights revocation
     * immediately clear it. Fails open when Valkey is unavailable and uses only existing
     * `rt-glpi` Valkey ACL commands (`TTL`/`HSET`/`EXPIRE`/`SADD`).
     */
    public static function writeWorld(?string $hash = null): void
    {
        if (Session::getCurrentInterface() !== 'central') {
            return;
        }
        $explicit = $hash !== null;
        $hash ??= SessionToken::currentHash();
        if ($hash === null || $hash === '') {
            return;
        }
        $room = self::WORLD_ROOM;
        $key = Valkey::key('g:' . $hash . ':' . $room);
        $mine = Valkey::key('gs:' . $hash);
        $sessionKey = SessionToken::sessionKey($hash);

        Valkey::run(static function (Redis $r) use ($key, $mine, $room, $sessionKey, $explicit): void {
            $ttl = $r->ttl($sessionKey);
            if (!is_int($ttl) || $ttl <= 0) {
                if (!$explicit) {
                    return; // no live session token: nothing to grant
                }
                $ttl = Settings::sessionTtl();
            }
            $r->multi(Redis::PIPELINE)
                ->hSet($key, 'read', '1')
                ->expire($key, $ttl)
                ->sAdd($mine, $room)
                ->expire($mine, $ttl)
                ->exec();
        });
    }

    /**
     * Batch-checks and writes grants for a list page (`ajax/grants.php`, up to 200 rooms).
     *
     * - Checks already-granted rooms in one `EXISTS` pipeline (permitted by the `rt-glpi` ACL,
     *   unlike `HGET` which is absent from `valkey.conf.example`).
     * - Batch-filters missing/deleted rows per itemtype before checking `$item->can($id, READ)`
     *   once per remaining item (no redundant `getFromDB()`).
     * - Writes all newly granted rooms in a single Valkey pipeline with one `TTL` lookup.
     *
     * @param list<mixed> $rawRooms
     * @return list<string>
     */
    public static function grantRooms(array $rawRooms, int $limit = 200): array
    {
        $enabled = Settings::enabledItemtypes();
        /** @var array<string, array{0: class-string<CommonDBTM>, 1: int}> $parsed */
        $parsed = [];
        foreach ($rawRooms as $raw) {
            if (!is_string($raw) || isset($parsed[$raw])) {
                continue;
            }
            if (preg_match('/^([A-Za-z_][A-Za-z0-9_\\\\]*):([1-9][0-9]*)$/', $raw, $m) !== 1) {
                continue;
            }
            $type = $m[1];
            $id = (int) $m[2];
            if (!in_array($type, $enabled, true) || !is_a($type, CommonDBTM::class, true)) {
                continue;
            }
            $parsed[$raw] = [$type, $id];
            if (count($parsed) >= $limit) {
                break;
            }
        }
        if ($parsed === []) {
            return [];
        }

        $hash = SessionToken::currentHash();
        if ($hash === null) {
            return [];
        }

        $keys = array_keys($parsed);
        // Already granted to this session (one EXISTS pipeline, zero SQL).
        // Returns null when Valkey is down so we skip all DB checks immediately (fail-open).
        /** @var list<bool>|null $have */
        $have = Valkey::run(static function (Redis $r) use ($hash, $keys): ?array {
            $pipe = $r->multi(Redis::PIPELINE);
            foreach ($keys as $room) {
                $pipe->exists(Valkey::key('g:' . $hash . ':' . $room));
            }
            $res = $pipe->exec();
            if (!is_array($res)) {
                return null;
            }
            return array_map(static fn(mixed $v): bool => is_int($v) ? $v > 0 : (bool) $v, $res);
        }, null);
        if ($have === null) {
            return [];
        }

        $rooms = [];
        /** @var array<string, array{0: class-string<CommonDBTM>, 1: int}> $missing */
        $missing = [];
        /** @var array<class-string<CommonDBTM>, list<int>> $byType */
        $byType = [];
        foreach ($keys as $i => $room) {
            if ($have[$i] ?? false) {
                $rooms[] = $room;
                continue;
            }
            $missing[$room] = $parsed[$room];
            $byType[$parsed[$room][0]][] = $parsed[$room][1];
        }
        if ($missing === []) {
            return $rooms;
        }

        // Batch-filter missing/deleted rows and types without canView() when $DB is available.
        $alive = self::existingIds($byType);

        /** @var array<string, array<string, string>> $toWrite */
        $toWrite = [];
        /** @var list<string> $toDelete */
        $toDelete = [];
        foreach ($missing as $room => [$type, $id]) {
            if ($alive !== null && !isset($alive[$type][$id])) {
                $toDelete[] = $room;
                continue;
            }
            $item = new $type();
            if (!$item->can($id, READ) || !empty($item->fields['is_deleted'])) {
                $toDelete[] = $room;
                continue;
            }
            $toWrite[$room] = array_map(static fn(bool $b): string => $b ? '1' : '0', self::flags($item));
        }

        if ($toWrite === [] && $toDelete === []) {
            return $rooms;
        }

        $sessionKey = SessionToken::sessionKey($hash);
        $written = Valkey::run(static function (Redis $r) use ($hash, $sessionKey, $toWrite, $toDelete): bool {
            $ttl = $toWrite !== [] ? $r->ttl($sessionKey) : 0;
            $canWrite = $toWrite !== [] && is_int($ttl) && $ttl > 0;
            if (!$canWrite && $toDelete === []) {
                return false;
            }
            $mine = Valkey::key('gs:' . $hash);
            $sessionTtl = Settings::sessionTtl();
            $pipe = $r->multi(Redis::PIPELINE);
            foreach ($toDelete as $room) {
                $pipe->del(Valkey::key('g:' . $hash . ':' . $room))
                    ->sRem(Valkey::key('gi:' . $room), $hash);
            }
            if ($canWrite) {
                foreach ($toWrite as $room => $flags) {
                    $key = Valkey::key('g:' . $hash . ':' . $room);
                    $index = Valkey::key('gi:' . $room);
                    $pipe->del($key)
                        ->hMSet($key, $flags)
                        ->expire($key, $ttl)
                        ->sAdd($index, $hash)
                        ->expire($index, $sessionTtl)
                        ->sAdd($mine, $room);
                }
                $pipe->expire($mine, $ttl);
            }
            $res = $pipe->exec();
            return $canWrite && is_array($res) && !in_array(false, $res, true);
        }, false);

        if ($written) {
            foreach (array_keys($toWrite) as $room) {
                $rooms[] = $room;
            }
        }
        return $rooms;
    }

    /**
     * Batch-checks which candidate IDs exist and are not deleted, skipping types without `canView()`.
     * Returns null when `$DB` is not initialized (standalone unit tests without a DB stub).
     *
     * @param array<string, list<int>> $byType
     * @return array<string, array<int, true>>|null
     */
    public static function existingIds(array $byType): ?array
    {
        global $DB;
        if (!$DB instanceof \DBmysql) {
            return null;
        }
        $alive = [];
        foreach ($byType as $type => $ids) {
            if ($ids === [] || !is_a($type, CommonDBTM::class, true) || !$type::canView()) {
                continue;
            }
            $table = $type::getTable();
            $hasDeleted = $DB->fieldExists($table, 'is_deleted');
            foreach (array_chunk(array_values(array_unique($ids)), 500) as $chunk) {
                $where = ['id' => $chunk];
                if ($hasDeleted) {
                    $where['is_deleted'] = 0;
                }
                foreach ($DB->request(['SELECT' => ['id'], 'FROM' => $table, 'WHERE' => $where]) as $row) {
                    if (is_array($row) && is_numeric($row['id'] ?? null)) {
                        $alive[$type][(int) $row['id']] = true;
                    }
                }
            }
        }
        return $alive;
    }

    /**
     * Deletes every grant of one session (its user's rights changed). Returns the rooms.
     *
     * @return list<string>
     */
    public static function revokeSession(Redis $r, string $hash): array
    {
        $mine = Valkey::key('gs:' . $hash);
        $rooms = $r->sMembers($mine);
        if (!is_array($rooms) || $rooms === []) {
            return [];
        }
        $pipe = $r->multi(Redis::PIPELINE);
        foreach ($rooms as $room) {
            $pipe->del(Valkey::key('g:' . $hash . ':' . $room))->sRem(Valkey::key('gi:' . $room), $hash);
        }
        $pipe->del($mine)->exec();
        return $rooms;
    }

    /**
     * Deletes every session's grant on $room: rights on the item may have changed.
     * Sessions that can still read it get a new grant from ajax/grant.php or the next display.
     */
    public static function revokeAll(Redis $r, string $room): void
    {
        $index = Valkey::key('gi:' . $room);
        $hashes = $r->sMembers($index);
        if (!is_array($hashes) || $hashes === []) {
            return;
        }
        foreach (array_chunk($hashes, 500) as $chunk) {
            $keys = array_map(static fn(string $h) => Valkey::key('g:' . $h . ':' . $room), $chunk);
            // Only the members read here: a grant written meanwhile stays indexed.
            $r->multi(Redis::PIPELINE)->del($keys)->sRem($index, ...$chunk)->exec();
        }
    }

    /** @return array<string, bool> */
    public static function flags(CommonDBTM $item): array
    {
        $flags = ['read' => true];
        if (!$item instanceof CommonITILObject) {
            // Other items: presence, and the single editor of their form.
            return $flags + ['update' => $item->can($item->getID(), UPDATE)];
        }
        $docPrivateRight = Compat::documentSeePrivateRight();
        $flags += [
            'update'                  => $item->canUpdateItem(),
            'see_public_followup'     => self::haveRight(ITILFollowup::$rightname, ITILFollowup::SEEPUBLIC),
            'see_public_task'         => self::haveRight(CommonITILTask::$rightname, CommonITILTask::SEEPUBLIC),
            'add_followup'            => $item->canAddFollowups(),
            'add_task'                => $item->canAddTasks(),
            'solve'                   => $item->canSolve(),
            'see_private_followup'    => self::haveRight(ITILFollowup::$rightname, ITILFollowup::SEEPRIVATE),
            'see_private_followup_groups' => self::haveRight(ITILFollowup::$rightname, ITILFollowup::SEEPRIVATEGROUPS),
            'see_private_task'        => self::haveRight(CommonITILTask::$rightname, CommonITILTask::SEEPRIVATE),
            'see_private_task_groups' => self::haveRight(CommonITILTask::$rightname, CommonITILTask::SEEPRIVATEGROUPS),
            'see_private_document'    => $docPrivateRight !== null && self::haveRight('document', $docPrivateRight),
            'see_validation'          => match ($item::class) {
                Ticket::class => TicketValidation::canView(),
                Change::class => ChangeValidation::canView(),
                default       => false,
            },
        ];
        return $flags;
    }

    // GLPI 11 returns the profile's bits for the right (int), GLPI 12 a bool: grants hold booleans.
    private static function haveRight(string $module, int $right): bool
    {
        return (bool) Session::haveRight($module, $right);
    }

    public static function room(CommonDBTM $item): string
    {
        return $item::class . ':' . $item->getID();
    }
}
