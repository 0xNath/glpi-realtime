<?php

/**
 * glpi-realtime: real-time presence, events, notifications and collaborative drafts for GLPI.
 *
 * This plugin is the only authority on identities and rights: it writes session tokens
 * and per-item grants into Valkey; the Rust WebSocket server only reads them.
 * Every Valkey access fails open: if Valkey is down, GLPI behaves exactly as without
 * the plugin.
 *
 * @license GPL-3.0-or-later
 */

use Glpi\Plugin\Hooks;
use GlpiPlugin\Realtime\Access;
use GlpiPlugin\Realtime\EntityTab;
use GlpiPlugin\Realtime\ConcurrencyGuard;
use GlpiPlugin\Realtime\Events;
use GlpiPlugin\Realtime\Grants;
use GlpiPlugin\Realtime\ProfileTab;
use GlpiPlugin\Realtime\Request;
use GlpiPlugin\Realtime\SessionToken;
use GlpiPlugin\Realtime\Settings;
use GlpiPlugin\Realtime\SolutionGuard;

define('PLUGIN_REALTIME_VERSION', '1.3.0');
define('PLUGIN_REALTIME_MIN_GLPI', '11.0.0');
define('PLUGIN_REALTIME_MAX_GLPI', '12.0.99');

spl_autoload_register(static function (string $class): void {
    $prefix = 'GlpiPlugin\\Realtime\\';
    if (!str_starts_with($class, $prefix)) {
        return;
    }
    $file = __DIR__ . '/src/' . str_replace('\\', '/', substr($class, strlen($prefix))) . '.php';
    if (is_file($file)) {
        require_once $file;
    }
});

function plugin_version_realtime(): array
{
    return [
        'name'         => 'Realtime',
        'version'      => PLUGIN_REALTIME_VERSION,
        'author'       => 'Nathanaël Renaud',
        'license'      => 'GPLv3+',
        'homepage'     => 'https://github.com/0xNath/glpi-realtime',
        'requirements' => [
            'glpi' => ['min' => PLUGIN_REALTIME_MIN_GLPI, 'max' => PLUGIN_REALTIME_MAX_GLPI],
            'php'  => ['min' => '8.2'],
        ],
    ];
}

function plugin_realtime_check_prerequisites(): bool
{
    if (!extension_loaded('redis')) {
        echo 'The PHP "redis" extension (phpredis) is required to talk to Valkey.';
        return false;
    }
    return true;
}

/** @param bool $verbose */
function plugin_realtime_check_config($verbose = false): bool
{
    return true;
}

function plugin_init_realtime(): void
{
    global $PLUGIN_HOOKS;

    // Browser client (served from public/realtime.js and public/realtime.css).
    $PLUGIN_HOOKS[Hooks::ADD_JAVASCRIPT]['realtime'] = ['realtime.js'];
    $PLUGIN_HOOKS[Hooks::ADD_CSS]['realtime'] = ['realtime.css'];

    // Valkey password encrypted with GLPI's key (and re-encrypted by glpi:security:changekey).
    // Written here rather than read from a class: nothing may fail before the try below.
    $PLUGIN_HOOKS[Hooks::SECURED_CONFIGS]['realtime'] = ['valkey_password'];

    // GLPI deactivates a plugin for good when its init throws. Right after an upgrade, PHP's
    // opcache may still serve some old files next to new ones (opcache.revalidate_freq):
    // never let that disable the plugin; the next requests, once files are revalidated, work.
    try {
        // The end-of-request flush (notifications, live events) is registered now, before
        // anything else: GLPI's automatic actions register a shutdown handler that exits on
        // the command line (CronTask::handleAbnormalTermination), and the handlers registered
        // after it never run: what the mail collector or any task changed went unnoticed.
        Events::ensureFlush();

        // Users whose profile lacks the right (Access) — or GLPI modal popups (`_in_modal=1`),
        // whose parent GLPI page already runs the client — get no script or stylesheet.
        if (!Access::allowed() || Request::inModal()) {
            unset($PLUGIN_HOOKS[Hooks::ADD_JAVASCRIPT]['realtime'], $PLUGIN_HOOKS[Hooks::ADD_CSS]['realtime']);
        } else {
            // Where the client opens its WebSocket: the setting that is also the session
            // cookie's Path (SessionToken), so that the browser sends the cookie there.
            // Enabled modules are passed alongside so the client only starts what is on.
            $PLUGIN_HOOKS[Hooks::ADD_HEADER_TAG]['realtime'] = [
                [
                    'tag'        => 'meta',
                    'properties' => ['name' => 'glpi-realtime-ws-path', 'content' => Settings::get('ws_path')],
                ],
                [
                    'tag'        => 'meta',
                    'properties' => ['name' => 'glpi-realtime-features', 'content' => implode(',', Settings::enabledFeatures())],
                ],
            ];
            $uid = (int) \Session::getLoginUserID();
            if ($uid > 0) {
                $iface = \Session::getCurrentInterface() === 'helpdesk' ? 'helpdesk' : 'central';
                $profile = is_array($_SESSION['glpiactiveprofile'] ?? null)
                    ? (int) ($_SESSION['glpiactiveprofile']['id'] ?? 0)
                    : 0;
                $PLUGIN_HOOKS[Hooks::ADD_HEADER_TAG]['realtime'][] = [
                    'tag'        => 'meta',
                    'properties' => ['name' => 'glpi-realtime-user', 'content' => "u{$uid}:{$iface}:p{$profile}"],
                ];
            }
        }

        // Session token: issued, slid and revoked on regular GLPI requests (no extra request).
        $PLUGIN_HOOKS[Hooks::POST_INIT]['realtime'] = [SessionToken::class, 'onPostInit'];
        // Profile or entity switch (POST /Session/ChangeProfile, ChangeEntity, force_profile/entity):
        // revoke stale room grants (or the session itself if the new profile lacks access) immediately.
        $PLUGIN_HOOKS[Hooks::CHANGE_PROFILE]['realtime'] = [SessionToken::class, 'onScopeChange'];
        $PLUGIN_HOOKS[Hooks::CHANGE_ENTITY]['realtime'] = [SessionToken::class, 'onScopeChange'];

        // Per-item grants, computed by GLPI when the item form is displayed.
        $PLUGIN_HOOKS[Hooks::POST_ITEM_FORM]['realtime'] = [Grants::class, 'onPostItemForm'];

        // Live events and notifications: item_add, item_update, ... on tickets, changes,
        // problems and their sub-items.
        foreach (Events::hooks() as $hook => $byClass) {
            $PLUGIN_HOOKS[$hook]['realtime'] = $byClass;
        }

        // One solution at a time, enforced by GLPI.
        if (Settings::featureEnabled('timeline') && Settings::featureEnabled('locks')) {
            $PLUGIN_HOOKS[Hooks::PRE_ITEM_ADD]['realtime']['ITILSolution'] = [SolutionGuard::class, 'onPreAdd'];
        }

        // Never save a fields form older than the database (whatever the browsers do).
        // (Updates without the form's hidden date, or of items without one, pass.)
        if (Settings::featureEnabled('locks')) {
            $PLUGIN_HOOKS[Hooks::PRE_ITEM_UPDATE]['realtime'] = array_fill_keys(
                Settings::enabledItemtypes(),
                [ConcurrencyGuard::class, 'onPreUpdate']
            );
            // Snapshot the parent item's pre-mutation state once per request before an
            // actor link is mutated earlier in the same PHP request (e.g. plugins like
            // escalade adding an observer before calling Ticket::update() with #itil-form).
            foreach (ConcurrencyGuard::actorLinkClasses() as $actorClass) {
                $PLUGIN_HOOKS[Hooks::PRE_ITEM_ADD]['realtime'][$actorClass]    = [ConcurrencyGuard::class, 'onPreActorMutation'];
                $PLUGIN_HOOKS[Hooks::PRE_ITEM_UPDATE]['realtime'][$actorClass] = [ConcurrencyGuard::class, 'onPreActorMutation'];
                $PLUGIN_HOOKS[Hooks::PRE_ITEM_DELETE]['realtime'][$actorClass] = [ConcurrencyGuard::class, 'onPreActorMutation'];
                $PLUGIN_HOOKS[Hooks::PRE_ITEM_PURGE]['realtime'][$actorClass]  = [ConcurrencyGuard::class, 'onPreActorMutation'];
            }
        }

        // Administration > Entities > Realtime: shared reading of notifications.
        Plugin::registerClass(EntityTab::class, ['addtabon' => ['Entity']]);
        // Administration > Profiles > Realtime: who has the plugin.
        Plugin::registerClass(ProfileTab::class, ['addtabon' => ['Profile']]);

        // Setup > Plugins > Realtime: health checks (everything needed, and how to fix it).
        if (Session::haveRight('config', UPDATE)) {
            $PLUGIN_HOOKS[Hooks::CONFIG_PAGE]['realtime'] = 'front/config.php';
        }
    } catch (\Throwable $e) {
        Toolbox::logInFile('realtime', 'plugin init skipped (files being upgraded?): ' . $e->getMessage() . "\n");
    }
}
