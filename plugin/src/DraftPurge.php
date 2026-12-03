<?php

/**
 * @license GPL-3.0-or-later
 */

declare(strict_types=1);

namespace GlpiPlugin\Realtime;

use Redis;

/**
 * Automatic action ("draftpurge") that deletes shared drafts in Valkey whose last update
 * is older than the configured `draft_ttl_minutes` setting.
 *
 * Supports both v1 (`{prefix}d:{room}:{kind}`) and v2 (`{prefix}d:{room}:{kind}:{draft_id}`)
 * Valkey draft keys, removes v2 index/image keys (`dl:`, `di:`, `dil:`), and publishes a
 * change notification on `{prefix}dc` so connected server instances immediately broadcast
 * `draft_info` with `writer: null` to open browsers.
 */
final class DraftPurge
{
    /** Valid draft answer kinds. */
    private const KINDS = ['followup', 'task', 'solution'];

    /** @return array{description: string} */
    public static function cronInfo(string $name): array
    {
        return [
            'description' => __('Purge shared drafts older than the configured expiration', 'realtime'),
        ];
    }

    public static function cronDraftpurge(\CronTask $task): int
    {
        $ttl = Settings::draftTtlMinutes();
        if ($ttl <= 0) {
            return 0;
        }
        $purged = self::purge($ttl, time());
        if ($purged === null || $purged === 0) {
            return 0;
        }
        $task->addVolume($purged);
        $task->log(sprintf('Purged %d expired shared draft(s)', $purged));
        return 1;
    }

    /**
     * Parses a Valkey draft key under $prefix into room, kind and optional v2 draft_id.
     *
     * @return array{room: string, kind: string, draft_id: ?string}|null
     */
    public static function parseKey(string $key, string $prefix): ?array
    {
        $head = $prefix . 'd:';
        if (!str_starts_with($key, $head)) {
            return null;
        }
        $parts = explode(':', substr($key, strlen($head)));
        $count = count($parts);
        if ($count !== 3 && $count !== 4) {
            return null;
        }
        [$itemtype, $id, $kind] = $parts;
        if ($itemtype === '' || !ctype_digit($id) || (int) $id <= 0 || !in_array($kind, self::KINDS, true)) {
            return null;
        }
        $draftId = $count === 4 ? $parts[3] : null;
        if ($draftId === '') {
            return null;
        }
        return [
            'room'     => $itemtype . ':' . $id,
            'kind'     => $kind,
            'draft_id' => $draftId,
        ];
    }

    /**
     * Scans Valkey for shared drafts older than $ttlMinutes and deletes them.
     * Returns the number of drafts purged, or null when Valkey is unreachable (fail-open).
     */
    public static function purge(?int $ttlMinutes = null, ?int $now = null): ?int
    {
        $ttl = $ttlMinutes ?? Settings::draftTtlMinutes();
        if ($ttl <= 0) {
            return 0;
        }
        $cutoff = ($now ?? time()) - ($ttl * 60);

        return Valkey::run(static function (Redis $r) use ($cutoff): int {
            $prefix = Settings::get('key_prefix');
            $r->setOption(Redis::OPT_SCAN, Redis::SCAN_RETRY);
            $it = null;
            $purged = 0;

            while (($keys = $r->scan($it, $prefix . 'd:*', 100)) !== false) {
                foreach ($keys as $key) {
                    $parsed = self::parseKey($key, $prefix);
                    if ($parsed === null) {
                        continue;
                    }
                    $raw = $r->get($key);
                    if (!is_string($raw)) {
                        continue;
                    }
                    $data = json_decode($raw, true);
                    if (!is_array($data) || !isset($data['updated']) || (!is_int($data['updated']) && !is_float($data['updated']))) {
                        continue;
                    }
                    if ((int) $data['updated'] >= $cutoff) {
                        continue;
                    }

                    $room = $parsed['room'];
                    $kind = $parsed['kind'];
                    $draftId = $parsed['draft_id'];

                    $r->del($key);

                    if ($draftId !== null) {
                        $r->hDel($prefix . 'dl:' . $room, $kind . ':' . $draftId);

                        $imgIt = null;
                        $imgPattern = $prefix . 'di:' . $room . ':' . $kind . ':' . $draftId . ':*';
                        while (($imgKeys = $r->scan($imgIt, $imgPattern, 100)) !== false) {
                            if ($imgKeys !== []) {
                                $r->del($imgKeys);
                            }
                        }
                        $r->del($prefix . 'dil:' . $room . ':' . $kind . ':' . $draftId);
                    }

                    // Compatible with both v1 (ignores "op" and "draft_id") and v2 BusMsg::Changed.
                    $payload = (string) json_encode([
                        'op'       => 'changed',
                        'room'     => $room,
                        'kind'     => $kind,
                        'draft_id' => $draftId ?? 'default',
                        'from'     => 'glpi-cron',
                    ], JSON_UNESCAPED_SLASHES);
                    $r->publish($prefix . 'dc', $payload);

                    $purged++;
                }
            }

            return $purged;
        }, null);
    }
}
