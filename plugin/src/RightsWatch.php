<?php

/**
 * @license GPL-3.0-or-later
 */

namespace GlpiPlugin\Realtime;

use CommonDBTM;
use Redis;

/**
 * Rights changed during a session: grants computed earlier must not outlive them.
 *
 * - A user gains or loses a profile or a group (Profile_User, Group_User), or a profile's
 *   rights change (Profile, ProfileRight): the grants of every session of the users
 *   concerned are deleted, and their open tabs are asked to get new ones from GLPI
 *   (`regrant`, for those sessions only).
 * - A user is deactivated, trashed or purged: their sessions are revoked (connections
 *   closed by the server).
 *
 * Index keys: `rt:us:{uid}` (sessions of a user, SessionToken) and `rt:gs:{hash}` (rooms a
 * session has grants on, Grants).
 */
final class RightsWatch
{
    public const CLASSES = ['Profile_User', 'Group_User', 'Profile', 'ProfileRight', 'User'];

    /** @var array<int, true> users whose grants must go */
    private static array $regrant = [];
    /** @var array<int, true> users whose sessions must go */
    private static array $revoke = [];
    /** @var array<int, list<int>> per-request memoization of profile -> user IDs */
    private static array $profileUsers = [];

    /** @internal tests: profile id => users having it */
    public static ?\Closure $usersOfProfile = null;

    public static function record(CommonDBTM $item, string $action): void
    {
        $f = $item->fields;
        switch ($item::class) {
            case 'Profile_User':
                $uids = [(int) ($f['users_id'] ?? 0)];
                if ($action === 'update' && array_key_exists('users_id', $item->oldvalues)) {
                    $uids[] = (int) $item->oldvalues['users_id'];
                }
                $uids = array_values(array_unique(array_filter($uids, static fn(int $u): bool => $u > 0)));
                if ($uids === []) {
                    return;
                }
                if (in_array($action, ['delete', 'purge', 'update'], true)) {
                    $stillAllowed = self::usersStillAllowed($uids);
                    if ($stillAllowed !== null) {
                        $allowedMap = array_flip($stillAllowed);
                        $revoke = [];
                        $regrant = [];
                        foreach ($uids as $uid) {
                            if (!isset($allowedMap[$uid])) {
                                $revoke[] = $uid;
                            } else {
                                $regrant[] = $uid;
                            }
                        }
                        self::revoke($revoke);
                        self::regrant($regrant);
                        return;
                    }
                }
                self::regrant($uids);
                return;
            case 'Group_User':
                $uids = [(int) ($f['users_id'] ?? 0)];
                if ($action === 'update' && array_key_exists('users_id', $item->oldvalues)) {
                    $uids[] = (int) $item->oldvalues['users_id'];
                }
                $uids = array_values(array_unique(array_filter($uids, static fn(int $u): bool => $u > 0)));
                if ($uids === []) {
                    return;
                }
                // When allowed_groups restricts access, leaving or switching groups may drop a user
                // outside the allowlist: revoke their WebSocket sessions immediately.
                if (Settings::allowedGroups() !== [] && in_array($action, ['delete', 'purge', 'update'], true)) {
                    $revoke = [];
                    $regrant = [];
                    foreach ($uids as $uid) {
                        if (!Access::isInAllowedGroups($uid)) {
                            $revoke[] = $uid;
                        } else {
                            $regrant[] = $uid;
                        }
                    }
                    self::revoke($revoke);
                    self::regrant($regrant);
                } else {
                    self::regrant($uids);
                }
                return;
            case 'ProfileRight':
                $uids = self::usersOf((int) ($f['profiles_id'] ?? 0));
                if (($f['name'] ?? '') === Access::RIGHT
                    && ($action === 'purge' || (((int) ($f['rights'] ?? 0)) & Access::USE) !== Access::USE)
                ) {
                    // Removing plugin_realtime from a profile revokes active sessions of its users.
                    self::revoke($uids);
                } else {
                    self::regrant($uids);
                }
                return;
            case 'Profile':
                if ($action === 'update' || $action === 'purge') {
                    self::regrant(self::usersOf((int) ($f['id'] ?? 0)));
                }
                return;
            case 'User':
                $gone = in_array($action, ['delete', 'purge'], true)
                    || ($action === 'update' && in_array('is_active', $item->updates, true) && empty($f['is_active']))
                    || ($action === 'update' && in_array('is_deleted', $item->updates, true) && !empty($f['is_deleted']));
                if ($gone && (int) ($f['id'] ?? 0) > 0) {
                    self::revoke([(int) $f['id']]);
                }
                return;
        }
    }

    /**
     * Subset of `$uids` that still hold access to the plugin, or null when neither
     * a test directory nor GLPI's database is available.
     *
     * @param list<int> $uids
     * @return list<int>|null
     */
    private static function usersStillAllowed(array $uids): ?array
    {
        global $DB;
        if (Inbox::$directory === null && !isset($DB)) {
            return null;
        }
        try {
            return Inbox::dir()->withAccess($uids);
        } catch (\Throwable) {
            return [];
        }
    }

    /** @param list<int> $uids */
    private static function revoke(array $uids): void
    {
        foreach ($uids as $u) {
            if ($u > 0) {
                self::$revoke[$u] = true;
            }
        }
        if (self::$revoke !== []) {
            Events::ensureFlush();
        }
    }

    /**
     * Immediately revokes active WebSocket sessions of users not belonging to any group in
     * `$allowedGroups` (called when an administrator tightens `allowed_groups` in config.php).
     *
     * @param list<int> $allowedGroups
     */
    public static function revokeExcludedByGroups(array $allowedGroups): void
    {
        if ($allowedGroups === []) {
            return;
        }
        Valkey::run(static function (Redis $r) use ($allowedGroups): void {
            $prefix = Valkey::key('us:');
            $prefixLen = strlen($prefix);
            $uids = [];
            $r->setOption(Redis::OPT_SCAN, Redis::SCAN_RETRY);
            $it = null;
            $scans = 0;
            while ($scans++ < 500 && ($keys = $r->scan($it, $prefix . '*', 200)) !== false) {
                foreach ($keys as $key) {
                    if (str_starts_with($key, $prefix)) {
                        $raw = substr($key, $prefixLen);
                        if (ctype_digit($raw) && (int) $raw > 0) {
                            $uids[(int) $raw] = (int) $raw;
                        }
                    }
                }
            }
            if ($uids === []) {
                return;
            }
            $all = array_values($uids);
            $allowed = array_flip(Access::usersInAllowedGroups($all, $allowedGroups));
            $excluded = array_values(array_filter($all, static fn(int $u): bool => !isset($allowed[$u])));
            if ($excluded === []) {
                return;
            }
            foreach (array_chunk($excluded, 100) as $chunk) {
                $pipe = $r->multi(Redis::PIPELINE);
                foreach ($chunk as $uid) {
                    $pipe->sMembers(Valkey::key('us:' . $uid));
                }
                $res = $pipe->exec();
                if (!is_array($res)) {
                    continue;
                }
                foreach ($chunk as $i => $uid) {
                    $hashes = is_array($res[$i] ?? null) ? $res[$i] : [];
                    $toDel = [Valkey::key('us:' . $uid)];
                    $validHashes = [];
                    foreach ($hashes as $h) {
                        if (is_string($h) && $h !== '') {
                            $validHashes[] = $h;
                            $toDel[] = SessionToken::sessionKey($h);
                        }
                    }
                    // Delete session keys first so keyspace revocation disconnects WebSockets immediately.
                    foreach (array_chunk($toDel, 200) as $delChunk) {
                        $r->del($delChunk);
                    }
                    foreach ($validHashes as $h) {
                        Grants::revokeSession($r, $h);
                    }
                }
            }
            InboxCache::invalidateUsers($excluded, $r);
        });
    }

    /** @param list<int> $uids */
    private static function regrant(array $uids): void
    {
        foreach ($uids as $u) {
            if ($u > 0) {
                self::$regrant[$u] = true;
            }
        }
        if (self::$regrant !== []) {
            Events::ensureFlush();
        }
    }

    /** @return list<int> */
    private static function usersOf(int $profiles_id): array
    {
        if ($profiles_id <= 0) {
            return [];
        }
        if (isset(self::$profileUsers[$profiles_id])) {
            return self::$profileUsers[$profiles_id];
        }
        if (self::$usersOfProfile !== null) {
            return self::$profileUsers[$profiles_id] = (self::$usersOfProfile)($profiles_id);
        }
        global $DB;
        $out = [];
        foreach ($DB->request([
            'SELECT'   => 'users_id',
            'DISTINCT' => true,
            'FROM'     => 'glpi_profiles_users',
            'WHERE'    => ['profiles_id' => $profiles_id],
        ]) as $row) {
            $out[] = (int) $row['users_id'];
        }
        return self::$profileUsers[$profiles_id] = $out;
    }

    /**
     * Applies what the request recorded. Returns the batches to publish: room => session
     * hashes that must regrant.
     *
     * @return array<string, list<string>>
     */
    public static function flush(Redis $r): array
    {
        $regrant = array_keys(self::$regrant);
        $revoke = array_keys(self::$revoke);
        self::$regrant = self::$revoke = [];
        self::$profileUsers = [];

        // Batch-fetch all session hashes per affected user via pipelined SMEMBERS.
        $allUids = array_values(array_unique([...$revoke, ...$regrant]));
        $sessionsByUid = [];
        foreach (array_chunk($allUids, 100) as $chunk) {
            $pipe = $r->multi(Redis::PIPELINE);
            foreach ($chunk as $uid) {
                $pipe->sMembers(Valkey::key('us:' . $uid));
            }
            $res = $pipe->exec();
            if (is_array($res)) {
                foreach ($chunk as $i => $uid) {
                    $members = $res[$i] ?? [];
                    $sessionsByUid[$uid] = is_array($members) ? $members : [];
                }
            }
        }

        foreach ($revoke as $uid) {
            $index = Valkey::key('us:' . $uid);
            $hashes = $sessionsByUid[$uid] ?? [];
            $toDel = [$index];
            $validHashes = [];
            foreach ($hashes as $h) {
                if (is_string($h) && $h !== '') {
                    $validHashes[] = $h;
                    $toDel[] = SessionToken::sessionKey($h);
                }
            }
            // Delete session keys first so keyspace revocation disconnects WebSockets immediately.
            foreach (array_chunk($toDel, 200) as $delChunk) {
                $r->del($delChunk);
            }
            foreach ($validHashes as $h) {
                Grants::revokeSession($r, $h);
            }
        }

        // Check liveness of regrant session hashes in one pipeline to prune expired entries from rt:us:{uid}.
        $regrant = array_values(array_diff($regrant, $revoke));
        /** @var list<array{0: int, 1: string}> $regrantPairs */
        $regrantPairs = [];
        foreach ($regrant as $uid) {
            foreach ($sessionsByUid[$uid] ?? [] as $h) {
                if (is_string($h) && $h !== '') {
                    $regrantPairs[] = [$uid, $h];
                }
            }
        }
        $rooms = [];
        foreach (array_chunk($regrantPairs, 200) as $chunk) {
            $pipe = $r->multi(Redis::PIPELINE);
            foreach ($chunk as [, $h]) {
                $pipe->exists(SessionToken::sessionKey($h));
            }
            $alive = $pipe->exec();
            /** @var array<int, list<string>> $deadByUid */
            $deadByUid = [];
            foreach ($chunk as $i => [$uid, $h]) {
                $exists = is_array($alive) ? ($alive[$i] ?? false) : true;
                $isLive = is_int($exists) ? $exists > 0 : (bool) $exists;
                if (!$isLive) {
                    $deadByUid[$uid][] = $h;
                    continue;
                }
                if (strlen($h) !== SessionToken::HASH_LEN) {
                    // Legacy SHA-256 session left over from a pre-SHA-384 upgrade: revoke and prune
                    // so mixed 64/96-hex session lists never cause Rust's Batch::parse() to drop regrants.
                    $r->del(SessionToken::sessionKey($h));
                    Grants::revokeSession($r, $h);
                    $deadByUid[$uid][] = $h;
                    continue;
                }
                foreach (Grants::revokeSession($r, $h) as $room) {
                    $rooms[$room][] = $h;
                }
            }
            if ($deadByUid !== []) {
                $prune = $r->multi(Redis::PIPELINE);
                foreach ($deadByUid as $uid => $deadHashes) {
                    $prune->sRem(Valkey::key('us:' . $uid), ...$deadHashes);
                }
                $prune->exec();
            }
        }
        if ($allUids !== []) {
            InboxCache::invalidateUsers($allUids, $r);
        }
        return $rooms;
    }

    /** @internal tests */
    public static function pending(): array
    {
        return ['regrant' => array_keys(self::$regrant), 'revoke' => array_keys(self::$revoke)];
    }

    /** Clears per-request pending regrant and revocation sets. */
    public static function reset(): void
    {
        self::$regrant = [];
        self::$revoke = [];
        self::$profileUsers = [];
    }
}
