<?php

/**
 * @license GPL-3.0-or-later
 */

namespace GlpiPlugin\Realtime;

use Redis;
use Throwable;

/**
 * Valkey connectivity, version, ACL and server instance status checks (`rt:srv:*`, see
 * server/src/status.rs). Called by Health::run() on a dedicated 1 s connection so errors
 * are reported directly rather than hidden by the plugin's fail-open client.
 *
 * @phpstan-import-type Check from Health
 */
final class HealthValkey
{
    /** Oldest Valkey and Redis versions with hash field TTLs (HEXPIRE). */
    private const MIN_VALKEY = '9.0.0';
    private const MIN_REDIS = '7.4.0';

    /** @return array{0: ?Redis, 1: Check} */
    public static function connect(): array
    {
        $label = __('Valkey connection', 'realtime');
        $target = Settings::get('valkey_socket');
        $user = (string) (function_exists('posix_geteuid') && function_exists('posix_getpwuid') ? (posix_getpwuid(posix_geteuid())['name'] ?? '?') : '?');
        if (!extension_loaded('redis')) {
            return [null, Health::check('valkey', $label, Health::ERROR, __('Cannot try without the PHP redis extension.', 'realtime'))];
        }
        try {
            $r = Valkey::$override ?? new Redis();
            if (Valkey::$override === null) {
                [$host, $port] = Valkey::target($target);
                if ($port === 0) {
                    if (!file_exists($target)) {
                        return [null, Health::check('valkey', $label, Health::ERROR, sprintf(__('No socket at %s.', 'realtime'), $target), __('Check that Valkey runs and that its "unixsocket" (valkey.conf) is the plugin setting valkey_socket (bin/console config:set --context=plugin:realtime valkey_socket ...).', 'realtime'))];
                    }
                }
                if (!$r->connect($host, $port, 1.0)) {
                    throw new \RuntimeException('Connection refused');
                }
            }
            $password = Settings::valkeyPassword();
            if ($password !== '') {
                $name = Settings::get('valkey_username');
                if (!$r->auth($name !== '' ? [$name, $password] : $password)) {
                    return [null, Health::check('valkey', $label, Health::ERROR, __('Valkey refused the user name or password.', 'realtime'), __('Check valkey_username and valkey_password (bin/console config:set --context=plugin:realtime valkey_password ...) against the ACL user of valkey.conf.', 'realtime'))];
                }
            }
            if ($r->ping() === false) {
                throw new \RuntimeException('PING failed');
            }
            $db = (int) Settings::get('valkey_db');
            if (!$r->select($db)) {
                throw new \RuntimeException("SELECT $db refused");
            }
        } catch (Throwable $e) {
            $msg = $e->getMessage();
            $fix = match (true) {
                stripos($msg, 'permission denied') !== false => sprintf(__('The user running PHP (%s) cannot open Valkey\'s socket: add it to the socket\'s group (valkey or redis, see "unixsocketperm" in valkey.conf) and restart PHP.', 'realtime'), $user),
                stripos($msg, 'NOAUTH') !== false => __('Valkey requires a password: set valkey_username and valkey_password (bin/console config:set --context=plugin:realtime valkey_password ...).', 'realtime'),
                stripos($msg, 'WRONGPASS') !== false => __('Wrong user name or password: check valkey_username and valkey_password against valkey.conf.', 'realtime'),
                default => __('Check that Valkey runs, and the plugin settings valkey_socket and valkey_db.', 'realtime'),
            };
            return [null, Health::check('valkey', $label, Health::ERROR, sprintf(__('%s (as %s): %s', 'realtime'), $target, $user, $msg), $fix)];
        }
        return [$r, Health::check('valkey', $label, Health::OK, sprintf(__('%s, database %d.', 'realtime'), $target, (int) Settings::get('valkey_db')))];
    }

    /**
     * @param array<string, string> $info INFO server
     * @return array{0: string, 1: string, 2: bool}
     */
    public static function versionOk(array $info): array
    {
        if (isset($info['valkey_version'])) {
            return ['Valkey', $info['valkey_version'], version_compare($info['valkey_version'], self::MIN_VALKEY, '>=')];
        }
        $v = (string) ($info['redis_version'] ?? '0');
        return ['Redis', $v, version_compare($v, self::MIN_REDIS, '>=')];
    }

    /** @return Check */
    public static function version(Redis $r): array
    {
        $label = __('Valkey version', 'realtime');
        try {
            [$name, $v, $ok] = self::versionOk((array) $r->info('server'));
        } catch (Throwable $e) {
            return Health::check('valkey_version', $label, Health::WARNING, $e->getMessage());
        }
        if ($ok) {
            return Health::check('valkey_version', $label, Health::OK, "$name $v");
        }
        return Health::check(
            'valkey_version',
            $label,
            Health::ERROR,
            sprintf(__('%s %s does not expire hash fields (presence needs HEXPIRE).', 'realtime'), $name, $v),
            sprintf(__('Upgrade to Valkey %s or later (or Redis %s or later).', 'realtime'), self::MIN_VALKEY, self::MIN_REDIS)
        );
    }

    /**
     * What the plugin does with Valkey, on a probe key: write, read, index, publish, delete.
     *
     * @return Check
     */
    public static function permissions(Redis $r): array
    {
        $label = __('Valkey permissions', 'realtime');
        $key = Valkey::key('check:' . bin2hex(random_bytes(6)));
        try {
            foreach ([
                'HSET'     => fn() => $r->hSet($key, 'probe', '1'),
                'HMSET'    => fn() => $r->hMSet($key, ['probe' => '1']),
                'EXPIRE'   => fn() => $r->expire($key, 60),
                'EXISTS'   => fn() => $r->exists($key),
                'TTL'      => fn() => $r->ttl($key),
                'HGETALL'  => fn() => $r->hGetAll($key),
                'HDEL'     => fn() => $r->hDel($key, 'probe'),
                'SADD'     => fn() => $r->sAdd($key . ':s', 'x'),
                'SMEMBERS' => fn() => $r->sMembers($key . ':s'),
                'SREM'     => fn() => $r->sRem($key . ':s', 'x'),
                'PUBLISH'  => fn() => $r->publish(Valkey::key('check'), '{}'),
                'DEL'      => fn() => $r->del($key, $key . ':s'),
            ] as $cmd => $call) {
                if ($call() === false) {
                    throw new \RuntimeException("$cmd: " . ($r->getLastError() ?? 'refused'));
                }
            }
        } catch (Throwable $e) {
            return Health::check(
                'valkey_acl',
                $label,
                Health::ERROR,
                $e->getMessage(),
                sprintf(__('Valkey\'s ACL must allow the plugin\'s user the keys and channels "%s*" (see deploy/examples/valkey.conf.example).', 'realtime'), Settings::get('key_prefix'))
            );
        }
        return Health::check('valkey_acl', $label, Health::OK, __('Read, write, publish and delete allowed.', 'realtime'));
    }

    /** @return list<array<string, mixed>> statuses published by the running instances */
    public static function statuses(Redis $r): array
    {
        $out = [];
        $it = null;
        $r->setOption(Redis::OPT_SCAN, Redis::SCAN_RETRY);
        while (($keys = $r->scan($it, Valkey::key('srv:*'), 100)) !== false) {
            foreach ($keys as $k) {
                $s = json_decode((string) $r->get($k), true);
                if (is_array($s)) {
                    $out[] = $s;
                }
            }
        }
        usort($out, static fn($a, $b) => strcmp((string) ($a['instance'] ?? ''), (string) ($b['instance'] ?? '')));
        return $out;
    }

    /** @return list<Check> */
    public static function servers(Redis $r): array
    {
        $label = __('glpi-realtime server', 'realtime');
        try {
            $statuses = self::statuses($r);
        } catch (Throwable $e) {
            return [Health::check('server', $label, Health::ERROR, $e->getMessage())];
        }
        if ($statuses === []) {
            return [Health::check(
                'server',
                $label,
                Health::ERROR,
                __('No server instance reports to this Valkey database.', 'realtime'),
                sprintf(
                    __('Start it (systemctl start glpi-realtime; journalctl -u glpi-realtime shows why it stopped). Its config.toml must use the same Valkey as GLPI: [valkey] url, db = %d, key_prefix = "%s".', 'realtime'),
                    (int) Settings::get('valkey_db'),
                    Settings::get('key_prefix')
                )
            )];
        }

        $conns = array_sum(array_map(static fn($s) => (int) ($s['connections'] ?? 0), $statuses));
        return [
            Health::check('server', $label, Health::OK, sprintf(__('Instances: %d, connections: %d.', 'realtime'), count($statuses), $conns)),
            self::serverVersion($statuses),
            self::cookie($statuses),
            self::allowedOrigin($statuses),
            self::itemtypes($statuses),
            self::keyspace($statuses),
        ];
    }

    /**
     * @param non-empty-list<array<string, mixed>> $statuses
     * @return Check
     */
    private static function serverVersion(array $statuses): array
    {
        $label = __('Server version', 'realtime');
        $plugin = Health::$version ?? (defined('PLUGIN_REALTIME_VERSION') ? PLUGIN_REALTIME_VERSION : '');
        $versions = array_values(array_unique(array_map(static fn($s) => (string) ($s['version'] ?? '?'), $statuses)));
        if ($versions === [$plugin]) {
            return Health::check('server_version', $label, Health::OK, $plugin);
        }
        return Health::check(
            'server_version',
            $label,
            Health::WARNING,
            sprintf(__('Plugin %s, server %s.', 'realtime'), $plugin, implode(', ', $versions)),
            __('Install the same version of both: deploy/install.sh installs the binary and the plugin together.', 'realtime')
        );
    }

    /**
     * @param non-empty-list<array<string, mixed>> $statuses
     * @return Check
     */
    private static function cookie(array $statuses): array
    {
        $label = __('Session cookie name', 'realtime');
        $cookie = Settings::get('cookie_name');
        $bad = array_values(array_filter($statuses, static fn($s) => ($s['cookie_name'] ?? '') !== $cookie));
        if ($bad === []) {
            return Health::check('cookie', $label, Health::OK, $cookie);
        }
        return Health::check(
            'cookie',
            $label,
            Health::ERROR,
            sprintf(__('The plugin sets "%s", the server reads "%s": every connection is refused (401).', 'realtime'), $cookie, (string) $bad[0]['cookie_name']),
            __('Use the same name: [security] cookie_name in config.toml, plugin setting cookie_name.', 'realtime')
        );
    }

    /**
     * @param non-empty-list<array<string, mixed>> $statuses
     * @return Check
     */
    private static function allowedOrigin(array $statuses): array
    {
        $label = __('Allowed origin', 'realtime');
        $origin = Health::browserOrigin();
        $bad = array_values(array_filter($statuses, static function ($s) use ($origin) {
            $allowed = array_map(static fn($o) => strtolower(rtrim((string) $o, '/')), (array) ($s['allowed_origins'] ?? []));
            return !in_array($origin, $allowed, true);
        }));
        if ($bad === []) {
            return Health::check('origin', $label, Health::OK, $origin);
        }
        return Health::check(
            'origin',
            $label,
            Health::ERROR,
            sprintf(__('Browsers open the WebSocket from %s, the server only accepts %s: every connection is refused (403).', 'realtime'), $origin, implode(', ', (array) ($bad[0]['allowed_origins'] ?? [])) ?: '—'),
            sprintf(__('Add "%s" to [security] allowed_origins in config.toml, then restart the server.', 'realtime'), $origin)
        );
    }

    /**
     * The server follows GLPI's list unless config.toml restricts it (allowed_itemtypes).
     *
     * @param non-empty-list<array<string, mixed>> $statuses
     * @return Check
     */
    private static function itemtypes(array $statuses): array
    {
        $label = __('Item types', 'realtime');
        $enabled = Settings::enabledItemtypes();
        $missing = [];
        foreach ($statuses as $s) {
            $allowed = (array) ($s['allowed_itemtypes'] ?? []);
            if ($allowed !== []) {
                $missing = [...$missing, ...array_diff($enabled, $allowed)];
            }
        }
        $missing = array_values(array_unique($missing));
        if ($missing !== []) {
            return Health::check(
                'itemtypes',
                $label,
                Health::WARNING,
                sprintf(__('Enabled in GLPI but refused by the server: %s.', 'realtime'), implode(', ', $missing)),
                __('Remove allowed_itemtypes from [security] in config.toml (the server then follows GLPI\'s list), or add them to it; then restart the server.', 'realtime')
            );
        }
        // Types of the default list this install does not have (upgrades keep their list).
        $available = array_values(array_diff(json_decode(Settings::DEFAULTS['enabled_itemtypes'], true), $enabled));
        if ($available !== []) {
            return Health::check(
                'itemtypes',
                $label,
                Health::INFO,
                sprintf(__('Enabled: %s. Also available (presence and a single editor of their form): %s.', 'realtime'), implode(', ', $enabled), implode(', ', $available)),
                __('Enable them in the plugin\'s settings (Setup > Plugins > Realtime, "Item types").', 'realtime')
            );
        }
        return Health::check('itemtypes', $label, Health::OK, implode(', ', $enabled));
    }

    /**
     * Instant revocation across all reported instances (worst status wins).
     *
     * @param non-empty-list<array<string, mixed>> $statuses
     * @return Check
     */
    private static function keyspace(array $statuses): array
    {
        $label = __('Instant logout', 'realtime');
        $missing = null;
        $off = false;
        $unknown = false;
        foreach ($statuses as $s) {
            if (empty($s['keyspace_events'])) {
                $off = true;
                continue;
            }
            $config = (string) ($s['keyspace_config'] ?? '');
            if ($config === 'ok') {
                continue;
            }
            if (str_starts_with($config, 'missing')) {
                $missing ??= substr($config, 8);
            } else {
                $unknown = true;
            }
        }
        if ($missing !== null) {
            return Health::check('keyspace', $label, Health::WARNING, sprintf(__('Valkey\'s notify-keyspace-events is %s: logouts are only noticed within 15 s.', 'realtime'), $missing), __('Set "notify-keyspace-events Kgx" in valkey.conf (or CONFIG SET notify-keyspace-events Kgx) and restart Valkey.', 'realtime'));
        }
        if ($off) {
            return Health::check('keyspace', $label, Health::INFO, __('Off ([revocation] keyspace_events = false): a closed GLPI session is noticed within 15 s.', 'realtime'), __('For instant revocation: notify-keyspace-events Kgx in valkey.conf, and keyspace_events = true in config.toml.', 'realtime'));
        }
        if ($unknown) {
            return Health::check('keyspace', $label, Health::INFO, __('Cannot be verified: Valkey refuses CONFIG GET to the server (ACL). Make sure notify-keyspace-events contains K, g and x.', 'realtime'));
        }
        return Health::check('keyspace', $label, Health::OK, __('Keyspace notifications are on.', 'realtime'));
    }
}
