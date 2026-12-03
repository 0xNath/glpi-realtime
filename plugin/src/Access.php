<?php

/**
 * @license GPL-3.0-or-later
 */

namespace GlpiPlugin\Realtime;

/**
 * Who may use the plugin: the GLPI profile right `plugin_realtime` ("Use", Administration >
 * Profiles > a profile > Realtime). Installs and upgrades give it to every existing
 * profile; removing it from a profile turns the plugin off for its users (a pilot on a
 * dedicated profile, for instance).
 *
 * Without it, GLPI behaves as without the plugin for that user: no script, no WebSocket
 * token, no grants, no bell, no notification recorded for them, no guard on their saves.
 * What they do still reaches those who have it (live timeline, notifications).
 */
final class Access
{
    public const RIGHT = 'plugin_realtime';
    public const USE = 1; // READ

    /** @internal tests: profile id => rights (null: no row for that profile) */
    public static ?\Closure $lookup = null;

    /** @var array<int, bool> this request's answers, per profile */
    private static array $known = [];

    /**
     * Whether the session user, with their active profile, may use the plugin.
     *
     * Read from the database once per request, not from the session: GLPI drops plugin
     * rights from the session of simplified-interface profiles (Profile::cleanProfile),
     * and reloads changed rights only after plugins are initialized (the first request
     * after a change would still see the old ones).
     */
    public static function allowed(): bool
    {
        $uid = \Session::getLoginUserID();
        if (!is_numeric($uid) || (int) $uid <= 0) {
            return false;
        }
        $profile = $_SESSION['glpiactiveprofile'] ?? [];
        $id = is_array($profile) ? (int) ($profile['id'] ?? 0) : 0;
        if (!isset(self::$known[$id])) {
            $rights = self::profileRights($id);
            // No row: the right does not exist (yet) for this profile, as before it did.
            self::$known[$id] = $rights === null || ($rights & self::USE) === self::USE;
        }
        return self::$known[$id];
    }

    /** @internal tests, and after the rights changed within a request */
    public static function reset(): void
    {
        self::$known = [];
    }

    /** For the plugin's own pages and AJAX endpoints: 403 without the right. */
    public static function check(): void
    {
        if (!self::allowed()) {
            throw new \Glpi\Exception\Http\AccessDeniedHttpException('Realtime is not enabled for this profile');
        }
    }

    /** The profile's bits for the right, null when the right has no row for it. */
    private static function profileRights(int $profiles_id): ?int
    {
        if (self::$lookup !== null) {
            return (self::$lookup)($profiles_id);
        }
        global $DB;
        if ($profiles_id <= 0) {
            return null;
        }
        try {
            $row = $DB->request([
                'SELECT' => ['rights'],
                'FROM'   => 'glpi_profilerights',
                'WHERE'  => ['profiles_id' => $profiles_id, 'name' => self::RIGHT],
            ])->current();
        } catch (\Throwable) {
            return null;
        }
        return $row === null ? null : (int) $row['rights'];
    }

    /**
     * Install and upgrade: creates the right, given to every existing profile, once (an
     * administrator's choices are kept on later upgrades). Returns whether it was created.
     */
    public static function install(): bool
    {
        global $DB;
        $exists = $DB->request([
            'COUNT' => 'cpt',
            'FROM'  => 'glpi_profilerights',
            'WHERE' => ['name' => self::RIGHT],
        ])->current();
        if ((int) ($exists['cpt'] ?? 0) > 0) {
            return false;
        }
        \ProfileRight::addProfileRights([self::RIGHT]);
        $DB->update('glpi_profilerights', ['rights' => self::USE], ['name' => self::RIGHT]);
        return true;
    }

    public static function uninstall(): void
    {
        \ProfileRight::deleteProfileRights([self::RIGHT]);
    }
}
