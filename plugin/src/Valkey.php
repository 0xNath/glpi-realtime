<?php

/**
 * @license GPL-3.0-or-later
 */

declare(strict_types=1);

namespace GlpiPlugin\Realtime;

use Redis;
use Throwable;

/**
 * Fail-open access to Valkey.
 *
 * - Dedicated persistent connection (own persistent id): never shares the connection
 *   GLPI uses for its cache, so SELECT cannot interfere with it.
 * - 50 ms timeouts; after one failure, Valkey is skipped for the rest of the request.
 * - Errors are logged at most once per minute.
 */
final class Valkey
{
    private static ?Redis $client = null;
    private static bool $down = false;

    /** @internal tests */
    public static ?Redis $override = null;

    /**
     * Setting valkey_socket: a unix socket path, or host[:port] (default port 6379).
     *
     * @return array{0: string, 1: int} host or path, and port (0 for a socket)
     */
    public static function target(string $setting): array
    {
        if (str_starts_with($setting, '/')) {
            return [$setting, 0];
        }
        $setting = preg_replace('#^(redis|valkey|tcp)://#', '', $setting) ?? $setting;
        if (preg_match('/^\[(.+)\](?::(\d+))?$/', $setting, $m)) { // [IPv6]:port
            return [$m[1], (int) ($m[2] ?? 6379) ?: 6379];
        }
        [$host, $port] = array_pad(explode(':', $setting, 2), 2, '6379');
        return [$host, (int) $port ?: 6379];
    }

    public static function client(): ?Redis
    {
        if (self::$override !== null) {
            return self::$override;
        }
        if (self::$down) {
            return null;
        }
        if (self::$client !== null) {
            return self::$client;
        }
        $r = null;
        try {
            $timeout = (float) Settings::get('valkey_timeout');
            $r = new Redis();
            [$host, $port] = self::target(Settings::get('valkey_socket'));
            if (!$r->pconnect($host, $port, $timeout, 'glpi-realtime')) {
                throw new \RuntimeException('Valkey pconnect failed');
            }
            $r->setOption(Redis::OPT_READ_TIMEOUT, $timeout);
            $password = Settings::valkeyPassword();
            if ($password !== '') {
                $user = Settings::get('valkey_username');
                if (!$r->auth($user !== '' ? [$user, $password] : $password)) {
                    throw new \RuntimeException('Valkey auth refused');
                }
            }
            $db = (int) Settings::get('valkey_db');
            if (!$r->select($db)) {
                throw new \RuntimeException("Valkey SELECT $db refused");
            }
            return self::$client = $r;
        } catch (Throwable $e) {
            self::fail($e, $r);
            return null;
        }
    }

    /**
     * Runs $fn with the client; returns $fallback when Valkey is unavailable.
     *
     * @template T
     * @param callable(Redis): T $fn
     * @param T $fallback
     * @return T
     */
    public static function run(callable $fn, mixed $fallback = null): mixed
    {
        $r = self::client();
        if ($r === null) {
            return $fallback;
        }
        try {
            return $fn($r);
        } catch (Throwable $e) {
            self::fail($e);
            return $fallback;
        }
    }

    public static function key(string $suffix): string
    {
        return Settings::get('key_prefix') . $suffix;
    }

    private static function fail(Throwable $e, ?Redis $failed = null): void
    {
        $client = self::$client ?? $failed;
        self::$down = true;
        self::$client = null;
        // Close the persistent socket so a half-read / desynced buffer is never reused by the next request.
        if ($client !== null) {
            try {
                $client->close();
            } catch (Throwable) {
                // ignore close errors during fail-open
            }
        }
        // Once a minute across requests when APCu works here; APCu can be loaded but off
        // (the CLI's default, apc.enable_cli=0: cron), where apcu_add() always fails.
        $throttled = function_exists('apcu_enabled') && apcu_enabled()
            && !apcu_add('plugin_realtime_valkey_error', 1, 60);
        if (!$throttled) {
            \Toolbox::logInFile('realtime', 'Valkey unavailable, real-time features disabled for this request: ' . $e->getMessage() . "\n");
        }
    }

    /** @internal tests */
    public static function reset(): void
    {
        self::$client = null;
        self::$down = false;
    }
}
