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

    /** Global generation observed by the most recent `get()` call (null when Valkey was skipped). */
    public static ?string $lastGen = null;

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
            InboxStore::canSeeOthers() ? '1' : '0',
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
        self::$lastGen = null;
        if ($uid <= 0) {
            return null;
        }
        /** @var array{gen: string, ugen: string, raw: ?string}|null $fetched */
        $fetched = Valkey::run(static function (Redis $r) use ($uid, $ctx): ?array {
            $res = $r->multi(Redis::PIPELINE)
                ->hGetAll(Valkey::key(self::GEN_SUFFIX))
                ->hGetAll(Valkey::key(self::USER_PREFIX . $uid))
                ->exec();
            if (!is_array($res) || count($res) < 2 || !is_array($res[0]) || !is_array($res[1])) {
                return null;
            }
            $genMap = $res[0];
            $userMap = $res[1];
            $expectedGen = is_string($genMap['v'] ?? null) ? $genMap['v'] : '0';
            $expectedUGen = is_string($userMap['_g'] ?? null) ? $userMap['_g'] : '';
            $payload = $userMap[$ctx] ?? null;
            return [
                'gen'  => $expectedGen,
                'ugen' => $expectedUGen,
                'raw'  => is_string($payload) ? $payload : null,
            ];
        }, null);
        if ($fetched === null) {
            return null;
        }
        $observedGen = $fetched['gen'];
        $observedUGen = $fetched['ugen'];
        $raw = $fetched['raw'];
        self::$lastGen = $observedGen . ':' . $observedUGen;
        if (!is_string($raw) || $raw === '') {
            self::$lastOutcome = 'miss';
            return null;
        }
        $envelope = json_decode($raw, true);
        if (
            !is_array($envelope)
            || ($envelope['g'] ?? null) !== $observedGen
            || ($envelope['ug'] ?? null) !== $observedUGen
            || !is_array($envelope['d'] ?? null)
        ) {
            self::$lastOutcome = 'miss';
            return null;
        }
        $out = [];
        foreach ($envelope['d'] as $k => $v) {
            if (is_string($k)) {
                $out[$k] = $v;
            }
        }
        self::$lastOutcome = 'hit';
        return $out;
    }

    /**
     * Stores the `InboxStore::list()` array for `$uid` and `$ctx` with a bounded TTL.
     * Each context field embeds both the global generation and per-user `_g` generation
     * observed BEFORE querying the DB so neither concurrent `invalidateAll()`, concurrent
     * `invalidateUsers()`, nor writing a sibling context can resurrect stale entries.
     *
     * @param array<string, mixed> $list
     */
    public static function set(int $uid, string $ctx, array $list, ?string $expectedGen = null): void
    {
        if ($uid <= 0) {
            return;
        }
        Valkey::run(static function (Redis $r) use ($uid, $ctx, $list, $expectedGen): void {
            $key = Valkey::key(self::USER_PREFIX . $uid);
            $sep = $expectedGen !== null ? strpos($expectedGen, ':') : false;
            if ($expectedGen !== null && $sep !== false) {
                $gen = substr($expectedGen, 0, $sep);
                $uGen = substr($expectedGen, $sep + 1);
            } else {
                $res = $r->multi(Redis::PIPELINE)
                    ->hGetAll(Valkey::key(self::GEN_SUFFIX))
                    ->hGetAll($key)
                    ->exec();
                $genMap = is_array($res) && is_array($res[0] ?? null) ? $res[0] : [];
                $userMap = is_array($res) && is_array($res[1] ?? null) ? $res[1] : [];
                $gen = $expectedGen ?? (is_string($genMap['v'] ?? null) ? $genMap['v'] : '0');
                $uGen = is_string($userMap['_g'] ?? null) ? $userMap['_g'] : '';
            }
            $json = json_encode(['g' => $gen, 'ug' => $uGen, 'd' => $list]);
            if (!is_string($json)) {
                return;
            }
            $r->multi(Redis::PIPELINE)
                ->hSet($key, $ctx, $json)
                ->expire($key, self::TTL)
                ->exec();
        });
    }

    /**
     * Invalidates cached inbox payloads for the given user IDs and stamps a fresh per-user
     * `_g` generation token so any in-flight `InboxStore::list()` DB query started before
     * invalidation cannot populate stale data afterwards.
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
        $uGen = bin2hex(random_bytes(8));
        $run = static function (Redis $r) use ($keys, $uGen): void {
            foreach (array_chunk($keys, 100) as $chunk) {
                $pipe = $r->multi(Redis::PIPELINE);
                foreach ($chunk as $key) {
                    $pipe->del($key)->hSet($key, '_g', $uGen)->expire($key, self::TTL);
                }
                $pipe->exec();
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
        self::$lastGen = null;
    }
}
