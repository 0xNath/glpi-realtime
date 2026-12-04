<?php

/**
 * @license GPL-3.0-or-later
 */

namespace GlpiPlugin\Realtime;

use Redis;

/**
 * Public PHP API for other GLPI plugins wishing to send notifications into
 * glpi-realtime's bell without touching Valkey or the internal wire protocol.
 *
 * Every method fails open: invalid arguments, a disabled bell feature, or an
 * unreachable Valkey/database return false / 0 without throwing. GLPI's own
 * READ check still applies when each recipient loads their inbox.
 */
final class Api
{
    private const VALID_ITEMTYPE  = '/^[A-Za-z_\\\\]{1,64}$/';
    private const VALID_EVENT     = '/^[a-z0-9_]{1,40}$/';
    private const VALID_CHANNELS  = ['direct' => true, 'group' => true, 'other' => true];
    private const MAX_MESSAGE_LEN = 240;

    /**
     * True when the bell feature is enabled and Valkey responds to PING.
     */
    public static function isAvailable(): bool
    {
        if (!Settings::featureEnabled('bell')) {
            return false;
        }
        return (bool) Valkey::run(static function (Redis $r): bool {
            return $r->ping() !== false;
        }, false);
    }

    /**
     * Queue a bell notification (database row + live WebSocket alert) for one or more users.
     *
     * @param string    $itemtype GLPI item class (e.g. 'Ticket', 'Change', 'Problem', 'Document').
     * @param int       $itemsId  Positive item ID.
     * @param string    $event    Lowercase slug (built-in Inbox::* constant or custom plugin slug).
     * @param list<int> $userIds  Recipient GLPI user IDs.
     * @param array{
     *   channel?: string,
     *   message?: string,
     *   detail?: array<string, mixed>,
     *   system?: bool,
     *   flush?: bool,
     * } $options Optional settings:
     *   - channel: 'direct' (default), 'group', or 'other'.
     *   - message: short plain-text summary shown in the bell for custom events (<= 240 chars).
     *   - detail: extra JSON-serializable metadata merged into the row's detail payload.
     *   - system: true for system/cron alerts with no human author (not suppressed for current user).
     *   - flush: true to flush rows and live pushes immediately (useful inside CLI / cron tasks).
     * @return int Number of distinct valid recipients queued.
     */
    public static function notify(
        string $itemtype,
        int $itemsId,
        string $event,
        array $userIds,
        array $options = [],
    ): int {
        if (
            !Settings::featureEnabled('bell')
            || $itemsId <= 0
            || preg_match(self::VALID_ITEMTYPE, $itemtype) !== 1
            || preg_match(self::VALID_EVENT, $event) !== 1
        ) {
            return 0;
        }

        $channel = isset($options['channel']) && is_string($options['channel']) ? $options['channel'] : 'direct';
        if (!isset(self::VALID_CHANNELS[$channel])) {
            $channel = 'direct';
        }

        $detail = isset($options['detail']) && is_array($options['detail']) ? $options['detail'] : [];
        if (isset($options['message']) && is_string($options['message'])) {
            $msg = trim($options['message']);
            if ($msg !== '') {
                $detail['message'] = mb_substr($msg, 0, self::MAX_MESSAGE_LEN);
            }
        }

        $system = !empty($options['system']);
        $queued = [];
        foreach ($userIds as $rawUid) {
            $uid = (int) $rawUid;
            if ($uid <= 0 || isset($queued[$uid])) {
                continue;
            }
            $queued[$uid] = true;
            InboxBuffer::add($uid, $itemtype, $itemsId, $event, $channel, $detail, [], $system);
        }

        if ($queued !== [] && !empty($options['flush'])) {
            Events::flush();
        }

        return count($queued);
    }
}
