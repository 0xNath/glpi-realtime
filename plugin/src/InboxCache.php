<?php

/**
 * @license GPL-3.0-or-later
 */

declare(strict_types=1);

namespace GlpiPlugin\Realtime;

use Redis;
use Session;

/**
 * Short-lived Valkey cache for `InboxStore::list()`, invalidated on every inbox write,
 * read-state change, preference update, or rights change.
 *
 * Uses only commands already permitted to the `rt-glpi` Valkey ACL user
 * (`HGETALL`, `HSET`, `HMSET`, `EXPIRE`, `DEL`, `MULTI`/`EXEC` on `key_prefix` keys).
 * Fails open: when Valkey is unreachable, `get()` returns null and callers query GLPI.
 */
final class InboxCache
{
    /** Maximum lifetime of a cached inbox payload (seconds). */
    public const TTL = 60;

    /** Global generation hash key suffix (bumped on global cleanups / purge). */
    private const GEN_SUFFIX = 'ic:gen';

    /** Per-user cache hash key prefix (`rt:ic:{uid}`). */
    private const USER_PREFIX = 'ic:';

    /** Outcome of the most recent `get()` call in this request: `hit`, `miss`, or `bypass`. */
    public static string $lastOutcome = 'bypass';

    /**
     * Context fingerprint scoping the cached payload to the caller's active GLPI session
     * (interface, profile, active entities, groups, language, STEAL right, query flags).
     */
    public static function contextHash(bool $withRead, bool $full): string
    {
        $rawEntities = $_SESSION['glpiactiveentities'] ?? [];
        $entities = is_array($rawEntities)
            ? array_values(array_map(static fn(mixed $v): int => is_numeric($v) ? (int) $v : 0, $rawEntities))
            : [];
        sort($entities);
        $rawGroups = $_SESSION['glpigroups'] ?? [];
        $groups = is_array($rawGroups)
            ? array_values(array_map(static fn(mixed $v): int => is_numeric($v) ? (int) $v : 0, $rawGroups))
            : [];
        sort($groups);
        $profile = $_SESSION['glpiactiveprofile'] ?? null;
        $profileId = is_array($profile) && is_numeric($profile['id'] ?? null) ? (int) $profile['id'] : 0;
        $lang = is_string($_SESSION['glpilanguage'] ?? null) ? $_SESSION['glpilanguage'] : '';
        $parts = [
            (string) Session::getCurrentInterface(),
            (string) $profileId,
            implode(',', $entities),
            implode(',', $groups),
            $lang,
            Session::haveRight('ticket', \Ticket::STEAL) ? '1' : '0',
            $withRead ? '1' : '0',
            $full ? '1' : '0',
        ];
        return substr(hash('sha256', implode('|', $parts)), 0, 16);
    }

    /**
     * Returns the cached `InboxStore::list()` array for `$uid` and `$ctx`, or null on miss.
     *
     * @return array<string, mixed>|null
     */
    public static function get(int $uid, string $ctx): ?array
    {
        self::$lastOutcome = 'bypass';
        if ($uid <= 0) {
            return null;
        }
        $checked = false;
        $raw = Valkey::run(static function (Redis $r) use ($uid, $ctx, &$checked): ?string {
            $checked = true;
            $res = $r->multi(Redis::PIPELINE)
                ->hGetAll(Valkey::key(self::GEN_SUFFIX))
                ->hGetAll(Valkey::key(self::USER_PREFIX . $uid))
                ->exec();
            if (!is_array($res) || count($res) < 2 || !is_array($res[1])) {
                return null;
            }
            $genMap = is_array($res[0]) ? $res[0] : [];
            $userMap = $res[1];
            $expectedGen = is_string($genMap['v'] ?? null) ? $genMap['v'] : '0';
            if (($userMap['gen'] ?? '') !== $expectedGen) {
                return null;
            }
            $payload = $userMap[$ctx] ?? null;
            return is_string($payload) ? $payload : null;
        });
        if (!$checked) {
            return null;
        }
        if (!is_string($raw) || $raw === '') {
            self::$lastOutcome = 'miss';
            return null;
        }
        $decoded = json_decode($raw, true);
        if (!is_array($decoded)) {
            self::$lastOutcome = 'miss';
            return null;
        }
        $out = [];
        foreach ($decoded as $k => $v) {
            if (is_string($k)) {
                $out[$k] = $v;
            }
        }
        self::$lastOutcome = 'hit';
        return $out;
    }

    /**
     * Stores the `InboxStore::list()` array for `$uid` and `$ctx` with a bounded TTL.
     *
     * @param array<string, mixed> $list
     */
    public static function set(int $uid, string $ctx, array $list): void
    {
        if ($uid <= 0) {
            return;
        }
        $json = json_encode($list);
        if (!is_string($json)) {
            return;
        }
        Valkey::run(static function (Redis $r) use ($uid, $ctx, $json): void {
            $genMap = $r->hGetAll(Valkey::key(self::GEN_SUFFIX));
            $gen = is_array($genMap) && is_string($genMap['v'] ?? null) ? $genMap['v'] : '0';
            $key = Valkey::key(self::USER_PREFIX . $uid);
            $r->multi(Redis::PIPELINE)
                ->hMSet($key, ['gen' => $gen, $ctx => $json])
                ->expire($key, self::TTL)
                ->exec();
        });
    }

    /**
     * Invalidates cached inbox payloads for the given user IDs.
     *
     * @param list<int> $uids
     */
    public static function invalidateUsers(array $uids, ?Redis $client = null): void
    {
        $clean = array_values(array_unique(array_filter($uids, static fn(int $u): bool => $u > 0)));
        if ($clean === []) {
            return;
        }
        $keys = array_map(static fn(int $u) => Valkey::key(self::USER_PREFIX . $u), $clean);
        $run = static function (Redis $r) use ($keys): void {
            foreach (array_chunk($keys, 200) as $chunk) {
                $r->del($chunk);
            }
        };
        if ($client !== null) {
            $run($client);
            return;
        }
        Valkey::run($run);
    }

    /** Invalidates all cached user inboxes in O(1) by bumping the global generation token. */
    public static function invalidateAll(): void
    {
        $token = bin2hex(random_bytes(8));
        Valkey::run(static function (Redis $r) use ($token): void {
            $r->hSet(Valkey::key(self::GEN_SUFFIX), 'v', $token);
        });
    }

    /** Resets per-request cache outcome tracking. */
    public static function reset(): void
    {
        self::$lastOutcome = 'bypass';
    }
}
