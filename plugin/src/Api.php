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
    private const VALID_ITEMTYPE   = '/^[A-Za-z_][A-Za-z0-9_]*(?:\\\\[A-Za-z_][A-Za-z0-9_]*)*$/';
    private const MAX_ITEMTYPE_LEN = 64;
    private const VALID_EVENT      = '/^[a-z0-9_]{1,32}$/';
    private const VALID_CHANNELS   = ['direct' => true, 'group' => true, 'other' => true];
    private const MAX_DETAIL_BYTES = 255;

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
     * @param string               $itemtype GLPI item class (e.g. 'Ticket', 'Change', 'Problem', 'Document').
     * @param int                  $itemsId  Positive item ID.
     * @param string               $event    Lowercase slug (<= 32 chars; built-in Inbox::* or custom plugin slug).
     * @param list<int>            $userIds  Recipient GLPI user IDs.
     * @param array<string, mixed> $options  Optional settings:
     *   - channel (string): 'direct' (default), 'group', or 'other'.
     *   - message (string): short plain-text summary shown in the bell for custom events
     *     (trimmed to fit the serialized detail payload within 255 bytes).
     *   - detail (array<string, mixed>): extra JSON-serializable metadata merged into detail.
     *   - system (bool): true for system/cron alerts with no human author (not suppressed for current user).
     *   - flush (bool): true to flush rows and live pushes immediately (useful inside CLI / cron tasks).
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
            || strlen($itemtype) > self::MAX_ITEMTYPE_LEN
            || preg_match(self::VALID_ITEMTYPE, $itemtype) !== 1
            || preg_match(self::VALID_EVENT, $event) !== 1
        ) {
            return 0;
        }

        $rawChannel = $options['channel'] ?? 'direct';
        $channel = is_string($rawChannel) && isset(self::VALID_CHANNELS[$rawChannel])
            ? $rawChannel
            : 'direct';

        $rawDetail = isset($options['detail']) && is_array($options['detail']) ? $options['detail'] : [];
        $rawMessage = isset($options['message']) && is_string($options['message']) ? trim($options['message']) : '';
        $detail = self::fitDetail($rawDetail, $rawMessage);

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

    /**
     * Fit the merged detail + message payload into VARCHAR(255) after json_encode().
     *
     * @param array<mixed, mixed> $detail
     * @return array<mixed, mixed>
     */
    private static function fitDetail(array $detail, string $message): array
    {
        $base = [];
        if ($detail !== []) {
            $encoded = json_encode($detail);
            if ($encoded !== false && strlen($encoded) <= self::MAX_DETAIL_BYTES) {
                $base = $detail;
            }
        }

        if ($message === '') {
            return $base;
        }

        $candidate = $base;
        $candidate['message'] = self::trimMessageToFit($candidate, $message);
        if ($candidate['message'] !== '') {
            return $candidate;
        }

        // Extra detail left no room for the message: prioritize the user-visible message.
        $fallback = [];
        $trimmed = self::trimMessageToFit($fallback, $message);
        if ($trimmed !== '') {
            $fallback['message'] = $trimmed;
            return $fallback;
        }

        return $base;
    }

    /**
     * @param array<mixed, mixed> $base
     */
    private static function trimMessageToFit(array $base, string $message): string
    {
        $msg = mb_substr($message, 0, self::MAX_DETAIL_BYTES);
        while ($msg !== '') {
            $base['message'] = $msg;
            $encoded = json_encode($base);
            if ($encoded !== false && strlen($encoded) <= self::MAX_DETAIL_BYTES) {
                return $msg;
            }
            $over = $encoded === false ? 1 : (strlen($encoded) - self::MAX_DETAIL_BYTES);
            $drop = max(1, (int) ceil($over / 6));
            $len = mb_strlen($msg);
            if ($drop >= $len) {
                return '';
            }
            $msg = mb_substr($msg, 0, $len - $drop);
        }
        return '';
    }
}
