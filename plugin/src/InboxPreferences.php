<?php

/**
 * @license GPL-3.0-or-later
 */

namespace GlpiPlugin\Realtime;

use Throwable;

/**
 * Each user's notification preferences (the bell's settings panel), stored as JSON in
 * Inbox::PREFS_TABLE; a missing row or key means the default.
 */
final class InboxPreferences
{
    public const DEFAULTS = [
        // Which notifications to receive, per item type and channel.
        'notify_ticket_direct'      => true,
        'notify_ticket_group'       => true,
        'notify_change_direct'      => true,
        'notify_change_group'       => true,
        'notify_problem_direct'     => true,
        'notify_problem_group'      => true,
        'notify_projecttask_direct' => true,
        'notify_projecttask_group'  => true,
        // Follow group items even after an individual technician is assigned directly.
        'notify_group_assigned'     => false,
        // Activity on items one can see without being an actor (STEAL right only).
        'notify_others'             => false,
        // "@me" in a description, followup, task, solution or approval.
        'notify_mentions'           => true,
        // Followups and tasks edited or deleted (GLPI mails them by default too).
        'notify_edits'              => true,
        // Shared reading with the other technicians, where the entity leaves the choice
        // to each user (SharedRead).
        'shared_read'               => false,
        // Sound, globally and per queue.
        'sound_enabled'             => true,
        'sound_new'                 => true,
        'sound_mine'                => true,
        'sound_team'                => true,
        'sound_observed'            => true,
        'sound_requested'           => true,
        'sound_other'               => true,
        'sound_ended'               => false,
        // priority: the most important change; combined: "A + B"; multiple: "Multiple changes".
        'update_message_style'      => 'priority',
        'show_resolved'             => true,
        'show_closed'               => true,
        // separate: Resolved and Closed tabs; ended: one "Ended" tab.
        'resolved_closed_style'     => 'separate',
        // Minutes before an assigned ticket's time to resolve to be warned; '0': never.
        'sla_alert'                 => '60',
        // Which notifications trigger sound & desktop alerts (everything still stays in the bell).
        'alert_level'               => 'all',
    ];

    private const CHOICES = [
        'update_message_style'  => ['priority', 'combined', 'multiple'],
        'resolved_closed_style' => ['separate', 'ended'],
        'sla_alert'             => ['0', '30', '60', '240'],
        'alert_level'           => ['all', 'important', 'urgent'],
    ];

    /** @internal tests: users_id => stored preferences, instead of the database. */
    public static ?\Closure $reader = null;

    /** @var array<int, array<string, bool|string>> */
    private static array $cache = [];

    /** @return array<string, bool|string> */
    public static function get(int $users_id): array
    {
        if (isset(self::$cache[$users_id])) {
            return self::$cache[$users_id];
        }
        $stored = [];
        if (self::$reader !== null) {
            return self::$cache[$users_id] = self::clean((self::$reader)($users_id));
        }
        try {
            global $DB;
            $row = $DB->request(['SELECT' => ['preferences'], 'FROM' => Inbox::PREFS_TABLE, 'WHERE' => ['users_id' => $users_id]])->current();
            $stored = is_array($row) ? (json_decode((string) $row['preferences'], true) ?: []) : [];
        } catch (Throwable) {
            // Table missing (plugin not updated yet): defaults.
        }
        return self::$cache[$users_id] = self::clean($stored);
    }

    /**
     * Batch-loads preferences for a list of users in one SQL query, populating the
     * per-request cache so subsequent `get()` calls cost zero queries.
     *
     * @param list<int> $uids
     * @return array<int, array<string, bool|string>>
     */
    public static function getMany(array $uids): array
    {
        $missing = [];
        foreach ($uids as $uid) {
            if ($uid > 0 && !isset(self::$cache[$uid])) {
                $missing[$uid] = $uid;
            }
        }
        if ($missing !== []) {
            if (self::$reader !== null) {
                foreach ($missing as $uid) {
                    self::$cache[$uid] = self::clean((self::$reader)($uid));
                }
            } else {
                $loaded = [];
                try {
                    global $DB;
                    if (isset($DB)) {
                        foreach ($DB->request([
                            'SELECT' => ['users_id', 'preferences'],
                            'FROM'   => Inbox::PREFS_TABLE,
                            'WHERE'  => ['users_id' => array_values($missing)],
                        ]) as $row) {
                            if (is_array($row) && is_numeric($row['users_id'] ?? null)) {
                                $u = (int) $row['users_id'];
                                $decoded = json_decode((string) ($row['preferences'] ?? ''), true);
                                $loaded[$u] = is_array($decoded) ? $decoded : [];
                            }
                        }
                    }
                } catch (Throwable) {
                    // Table missing (plugin not updated yet): defaults.
                }
                foreach ($missing as $uid) {
                    self::$cache[$uid] = self::clean($loaded[$uid] ?? []);
                }
            }
        }
        $out = [];
        foreach ($uids as $uid) {
            if ($uid > 0) {
                $out[$uid] = self::$cache[$uid] ?? self::DEFAULTS;
            }
        }
        return $out;
    }

    /**
     * Known keys only, with the default type; unknown values fall back to the default.
     *
     * @param array<string, mixed> $input
     * @return array<string, bool|string>
     */
    public static function clean(array $input, array $base = self::DEFAULTS): array
    {
        $out = $base;
        foreach (self::DEFAULTS as $key => $default) {
            if (!array_key_exists($key, $input)) {
                continue;
            }
            if (is_bool($default)) {
                $out[$key] = filter_var($input[$key], FILTER_VALIDATE_BOOLEAN);
            } elseif (in_array($input[$key], self::CHOICES[$key] ?? [], true)) {
                $out[$key] = $input[$key];
            }
        }
        return $out;
    }

    /** @param array<string, mixed> $input */
    public static function save(int $users_id, array $input): array
    {
        global $DB;
        $prefs = self::clean($input, self::get($users_id));
        $DB->updateOrInsert(
            Inbox::PREFS_TABLE,
            ['preferences' => json_encode($prefs), 'date_mod' => date('Y-m-d H:i:s')],
            ['users_id' => $users_id]
        );
        self::$cache[$users_id] = $prefs;
        InboxCache::invalidateUsers([$users_id]);
        InboxBuffer::sync($users_id);
        return $prefs;
    }

    /** @internal tests */
    public static function reset(): void
    {
        self::$cache = [];
    }
}
