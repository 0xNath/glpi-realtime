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
            try {
                // What others added since the user's last visit (before the visit is recorded
                // and the notifications are read: a first visit starts at the oldest unread).
                echo Reads::onForm((int) $uid, $item::class, $item->getID());
            } catch (\Throwable $e) {
                \Toolbox::logInFile('realtime', 'unread markers skipped: ' . $e->getMessage() . "\n");
            }
            try {
                InboxStore::markItemRead((int) $uid, $item::class, $item->getID());
            } catch (\Throwable $e) {
                \Toolbox::logInFile('realtime', 'notifications not marked read: ' . $e->getMessage() . "\n");
            }
        }
        // Inside the fields form: GLPI refuses to save it if the item changed meanwhile.
        echo ConcurrencyGuard::field($item);
        if (self::write($item)) {
            // Rooms the client should join on this page.
            echo sprintf(
                '<span hidden data-glpi-realtime-room="%s"></span>',
                htmlescape(self::room($item))
            );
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
        if (!$item->can($item->getID(), READ)) {
            // Rights lost (e.g. after a `regrant`): make sure no stale grant survives.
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
            $r->multi(Redis::PIPELINE)
                ->del($key)
                ->hMSet($key, $flags)
                ->expire($key, $ttl)
                ->sAdd($index, $hash)
                ->expire($index, Settings::sessionTtl())
                ->sAdd($mine, $room)
                ->expire($mine, $ttl)
                ->exec();
            return true;
        }, false);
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
