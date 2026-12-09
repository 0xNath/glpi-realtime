<?php

/**
 * @license GPL-3.0-or-later
 */

namespace GlpiPlugin\Realtime;

use Config;

final class Settings
{
    public const CONTEXT = 'plugin:realtime';

    /**
     * Must match the server's config.toml where they overlap: valkey_socket/valkey_db/
     * valkey_username/valkey_password with [valkey] url/db/username/password, key_prefix
     * with [valkey] key_prefix, cookie_name with [security] cookie_name.
     */
    public const DEFAULTS = [
        'valkey_socket'      => '/run/valkey/valkey.sock',
        'valkey_db'          => '6',
        // Valkey ACL user and password (empty: no AUTH). The password is stored encrypted
        // with GLPI's key (secured config): set it with
        //   bin/console config:set --context=plugin:realtime valkey_password '...'
        'valkey_username'    => '',
        'valkey_password'    => '',
        'key_prefix'         => 'rt:',
        'cookie_name'        => 'glpi_rt',
        'ws_path'            => '/ws',
        // Valkey timeout for every plugin call, in seconds: GLPI must never wait on us.
        'valkey_timeout'     => '0.05',
        // Items with presence and the single editor of their fields (any GLPI item with a
        // standard form, custom assets included); tickets, changes and problems also get
        // the live timeline, drafts and notifications. The server follows this list (a room
        // needs a grant GLPI wrote; [security] allowed_itemtypes, when set, only restricts
        // it). Upgrades keep the list an install already has.
        'enabled_itemtypes'  => '["Ticket","Change","Problem","Project","ProjectTask","Computer","Monitor","NetworkEquipment","Peripheral","Phone","Printer"]',
        // Shared draft expiration enforced by the "draftpurge" automatic action, in minutes
        // (5..43200, default 1440 = 24 hours; 0 disables automatic cleanup and relies solely
        // on the server's Valkey TTL).
        'draft_ttl_minutes'  => '1440',
        // Per-module feature toggles ('1' = enabled, '0' = disabled). All default to '1'
        // so existing installations keep every module enabled.
        'feature_presence'   => '1',
        'feature_locks'      => '1',
        'feature_timeline'   => '1',
        'feature_drafts'     => '1',
        'feature_bell'       => '1',
        // Real assignment by the 3D hub's SLA Tribunal ('1' = a verdict assigns the ticket to
        // the sentenced technician). Off by default.
        'tribunal_assign'    => '0',
        // Optional allowlist of GLPI group IDs (JSON list of positive integers). Empty '[]'
        // allows all users whose profile has the plugin right; non-empty restricts the
        // plugin to members of those groups (including recursive subgroups).
        'allowed_groups'     => '[]',
    ];

    /** Modules that can be toggled independently: short name => setting key. */
    public const FEATURES = [
        'presence' => 'feature_presence',
        'locks'    => 'feature_locks',
        'timeline' => 'feature_timeline',
        'drafts'   => 'feature_drafts',
        'bell'     => 'feature_bell',
    ];


    private static ?array $values = null;

    public static function get(string $name): string
    {
        if (self::$values === null) {
            $stored = [];
            try {
                $stored = Config::getConfigurationValues(self::CONTEXT, array_keys(self::DEFAULTS));
            } catch (\Throwable) {
                // Not installed yet: defaults.
            }
            self::$values = array_merge(self::DEFAULTS, array_filter($stored, static fn($v) => $v !== null && $v !== ''));
        }
        return (string) self::$values[$name];
    }

    /** Settings stored encrypted by GLPI (secured configs). */
    public const SECURED = ['valkey_password'];

    /** Valkey password, decrypted (GLPI encrypts secured configs but returns them as stored). */
    public static function valkeyPassword(): string
    {
        $raw = self::get('valkey_password');
        if ($raw === '') {
            return '';
        }
        try {
            return (string) (new \GLPIKey())->decrypt($raw);
        } catch (\Throwable) {
            return '';
        }
    }

    /** @return list<string> */
    public static function enabledItemtypes(): array
    {
        $list = json_decode(self::get('enabled_itemtypes'), true);
        if (!is_array($list)) {
            return ['Ticket', 'Change', 'Problem'];
        }
        // Classes that exist and are GLPI items (a misspelt or removed one is ignored).
        return array_values(array_filter($list, static fn($t) => is_string($t) && is_a($t, \CommonDBTM::class, true)));
    }

    /** Shared draft expiration in minutes (0 = disabled; 5..43200). */
    public static function draftTtlMinutes(): int
    {
        $raw = trim(self::get('draft_ttl_minutes'));
        if (!preg_match('/^\d{1,5}$/', $raw)) {
            return (int) self::DEFAULTS['draft_ttl_minutes'];
        }
        $n = (int) $raw;
        if ($n === 0) {
            return 0;
        }
        return max(5, min(43200, $n));
    }

    /** Whether the SLA Tribunal of the 3D hub really assigns tickets (only when stored as exactly '1'). */
    public static function tribunalAssign(): bool
    {
        return self::get('tribunal_assign') === '1';
    }

    /** Whether a module (short name like 'presence' or key like 'feature_presence') is enabled. */
    public static function featureEnabled(string $name): bool
    {
        $key = self::FEATURES[$name] ?? $name;
        if (!in_array($key, self::FEATURES, true)) {
            return false;
        }
        return self::get($key) !== '0';
    }

    /** @return list<string> short names of enabled modules, in canonical order */
    public static function enabledFeatures(): array
    {
        $out = [];
        foreach (self::FEATURES as $name => $key) {
            if (self::get($key) !== '0') {
                $out[] = $name;
            }
        }
        return $out;
    }

    /**
     * GLPI group IDs allowed to use the plugin. Empty list means no group restriction
     * (all users whose active profile has the `plugin_realtime` right may use it).
     *
     * @return list<int>
     */
    public static function allowedGroups(): array
    {
        $list = json_decode(self::get('allowed_groups'), true);
        if (!is_array($list)) {
            return [];
        }
        $out = [];
        foreach ($list as $v) {
            if (is_int($v) || (is_string($v) && ctype_digit($v))) {
                $id = (int) $v;
                if ($id > 0) {
                    $out[$id] = $id;
                }
            }
        }
        return array_values($out);
    }

    /** Lifetime of the token: the PHP session lifetime, slid on each GLPI request. */
    public static function sessionTtl(): int
    {
        return max(300, (int) ini_get('session.gc_maxlifetime'));
    }

    /** @internal tests */
    public static function reset(): void
    {
        self::$values = null;
    }
}
