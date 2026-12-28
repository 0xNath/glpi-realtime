<?php

/**
 * @license GPL-3.0-or-later
 */

use GlpiPlugin\Realtime\Access;
use GlpiPlugin\Realtime\Anchors;
use GlpiPlugin\Realtime\DraftPurge;
use GlpiPlugin\Realtime\Inbox;
use GlpiPlugin\Realtime\Reads;
use GlpiPlugin\Realtime\SharedRead;
use GlpiPlugin\Realtime\Settings;
use GlpiPlugin\Realtime\Valkey;

function plugin_realtime_install(): bool
{
    global $DB;

    // Store defaults once; existing values are kept on upgrade.
    $current = Config::getConfigurationValues(Settings::CONTEXT);
    $missing = array_diff_key(Settings::DEFAULTS, $current);
    if ($missing !== []) {
        Config::setConfigurationValues(Settings::CONTEXT, $missing);
    }
    if (array_key_exists('tribunal_assign', $current)) {
        Config::deleteConfigurationValues(Settings::CONTEXT, ['tribunal_assign']);
    }

    // What browsers did not find in GLPI's pages concerned the previous version.
    Valkey::run(static fn(Redis $r) => Anchors::clear($r));

    // The right to use the plugin, given to every existing profile when it is created
    // (Access); later upgrades keep what administrators chose.
    Access::install();

    $charset   = DBConnection::getDefaultCharset();
    $collation = DBConnection::getDefaultCollation();
    $sign      = DBConnection::getDefaultPrimaryKeySignOption();

    // Inbox: one row per recipient and event. Titles are not stored: they are read from
    // GLPI when the list is displayed, after GLPI checked READ on the item.
    if (!$DB->tableExists(Inbox::TABLE)) {
        $DB->doQuery("CREATE TABLE `" . Inbox::TABLE . "` (
            `id`             INT {$sign} NOT NULL AUTO_INCREMENT,
            `users_id`       INT {$sign} NOT NULL DEFAULT 0 COMMENT 'recipient',
            `actor_users_id` INT {$sign} NOT NULL DEFAULT 0 COMMENT 'who did it (0: GLPI)',
            `itemtype`       VARCHAR(100) NOT NULL DEFAULT '',
            `items_id`       INT {$sign} NOT NULL DEFAULT 0,
            `event`          VARCHAR(32) NOT NULL DEFAULT '',
            `channel`        VARCHAR(10) NOT NULL DEFAULT '' COMMENT 'direct | group | other | seen',
            `detail`         VARCHAR(255) NOT NULL DEFAULT '' COMMENT 'JSON: changed fields...',
            `is_read`        TINYINT NOT NULL DEFAULT 0,
            `date_creation`  TIMESTAMP NULL DEFAULT NULL,
            `date_mod`       TIMESTAMP NULL DEFAULT NULL,
            PRIMARY KEY (`id`),
            KEY `user_unread` (`users_id`, `is_read`, `date_creation`),
            KEY `item` (`itemtype`, `items_id`, `users_id`),
            KEY `date_mod` (`date_mod`),
            KEY `date_creation` (`date_creation`)
        ) ENGINE=InnoDB DEFAULT CHARSET={$charset} COLLATE={$collation} ROW_FORMAT=DYNAMIC");
    } else {
        $idx = $DB->doQuery("SHOW INDEX FROM `" . Inbox::TABLE . "` WHERE Key_name = 'date_creation'");
        if ($idx instanceof \mysqli_result && $idx->num_rows === 0) {
            $DB->doQuery("ALTER TABLE `" . Inbox::TABLE . "` ADD KEY `date_creation` (`date_creation`)");
        }
    }

    // Last visit of each user on each ticket, change or problem: the timeline marks what
    // others added since (Reads).
    if (!$DB->tableExists(Reads::TABLE)) {
        $DB->doQuery("CREATE TABLE `" . Reads::TABLE . "` (
            `id`        INT {$sign} NOT NULL AUTO_INCREMENT,
            `users_id`  INT {$sign} NOT NULL DEFAULT 0,
            `itemtype`  VARCHAR(100) NOT NULL DEFAULT '',
            `items_id`  INT {$sign} NOT NULL DEFAULT 0,
            `date_read` TIMESTAMP NULL DEFAULT NULL,
            PRIMARY KEY (`id`),
            UNIQUE KEY `unicity` (`users_id`, `itemtype`, `items_id`),
            KEY `date_read` (`date_read`)
        ) ENGINE=InnoDB DEFAULT CHARSET={$charset} COLLATE={$collation} ROW_FORMAT=DYNAMIC");
    }

    // Shared reading mode of each entity that sets one (SharedRead); none: inherited, and
    // the root entity leaves the choice to each user.
    if (!$DB->tableExists(SharedRead::TABLE)) {
        $DB->doQuery("CREATE TABLE `" . SharedRead::TABLE . "` (
            `entities_id` INT {$sign} NOT NULL,
            `unread_mode` TINYINT NOT NULL DEFAULT -2 COMMENT '-2 inherit, 0 user choice, 1 shared, 2 per user',
            PRIMARY KEY (`entities_id`)
        ) ENGINE=InnoDB DEFAULT CHARSET={$charset} COLLATE={$collation} ROW_FORMAT=DYNAMIC");
    }

    // Preferences: a missing row means the defaults (InboxPreferences::DEFAULTS).
    if (!$DB->tableExists(Inbox::PREFS_TABLE)) {
        $DB->doQuery("CREATE TABLE `" . Inbox::PREFS_TABLE . "` (
            `users_id`    INT {$sign} NOT NULL,
            `preferences` TEXT NOT NULL COMMENT 'JSON, see InboxPreferences::DEFAULTS',
            `date_mod`    TIMESTAMP NULL DEFAULT NULL,
            PRIMARY KEY (`users_id`)
        ) ENGINE=InnoDB DEFAULT CHARSET={$charset} COLLATE={$collation} ROW_FORMAT=DYNAMIC");
    }

    CronTask::register(Inbox::class, 'inboxpurge', DAY_TIMESTAMP, [
        'comment' => 'Realtime: purge read notifications and those of inactive users',
        'mode'    => CronTask::MODE_EXTERNAL,
        'param'   => 30, // days a read notification is kept
    ]);
    CronTask::register(Inbox::class, 'slaalert', 5 * MINUTE_TIMESTAMP, [
        'comment' => 'Realtime: bell alerts (time to resolve, planning reminders of tasks, approval reminders)',
        'mode'    => CronTask::MODE_EXTERNAL,
    ]);
    CronTask::register(DraftPurge::class, 'draftpurge', 15 * MINUTE_TIMESTAMP, [
        'comment' => 'Realtime: purge shared drafts older than the configured expiration',
        'mode'    => CronTask::MODE_EXTERNAL,
    ]);
    return true;
}

function plugin_realtime_uninstall(): bool
{
    global $DB;
    Config::deleteConfigurationValues(Settings::CONTEXT, [...array_keys(Settings::DEFAULTS), 'tribunal_assign']);
    foreach ([Inbox::TABLE, Inbox::PREFS_TABLE, Reads::TABLE, SharedRead::TABLE] as $table) {
        if ($DB->tableExists($table)) {
            $DB->doQuery("DROP TABLE `{$table}`");
        }
    }
    CronTask::unregister('Realtime');
    Access::uninstall();
    // Valkey keys expire by themselves (session TTL).
    return true;
}
