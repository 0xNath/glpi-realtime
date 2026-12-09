<?php

/**
 * @license GPL-3.0-or-later
 */

namespace GlpiPlugin\Realtime;

use Redis;
use Throwable;

/**
 * Checks shown on the plugin's configuration page: is everything the real-time layer needs
 * available, and if not, what to do. Orchestrates GLPI-side checks here, Valkey and server
 * instance checks in HealthValkey, and CLI web server probing in HealthProbe. The browser
 * checks the web server (`/ws`) itself on the configuration page.
 *
 * @phpstan-type Check array{id: string, label: string, status: string, detail: string, fix: string}
 */
final class Health
{
    public const OK = 'ok';
    public const WARNING = 'warning';
    public const ERROR = 'error';
    public const INFO = 'info';

    /** @internal tests: GLPI's URL, the plugin's version, and checks needing GLPI's database. */
    public static ?string $urlBase = null;
    /** @internal tests: scheme://host[:port] of the current request. */
    public static ?string $requestOrigin = null;
    public static ?string $version = null;
    public static bool $skipDatabase = false;
    /** @internal tests: override the directory containing public/ client assets. */
    public static ?string $publicDir = null;
    /**
     * @internal tests: HTTP client of the command line checks,
     * fn(string $url, array<string, string> $headers): array{0: int, 1: string} (status, body).
     */
    public static ?\Closure $http = null;

    /** What the checks do not explain, in detail. */
    public const TROUBLESHOOTING = 'https://github.com/0xNath/glpi-realtime/blob/master/docs/troubleshooting.md';

    /** Groups of checks: those of the command line add the web server. */
    public const GROUPS = ['glpi', 'valkey', 'server', 'web'];

    /**
     * @return list<array{group: string, id: string, label: string, status: string, detail: string, fix: string}>
     */
    public static function run(bool $cli = false): array
    {
        $out = [];

        // --- GLPI -------------------------------------------------------------------
        $out[] = self::grouped('glpi', self::phpRedis());
        $out[] = self::grouped('glpi', self::https());
        $out[] = self::grouped('glpi', self::urlSetting());
        if (!self::$skipDatabase) {
            $out[] = self::grouped('glpi', self::tables());
            $out[] = self::grouped('glpi', self::cron());
            $out[] = self::grouped('glpi', self::slaTask());
        }
        $out[] = self::grouped('glpi', self::bundle());
        if (!$cli) {
            $out[] = self::grouped('glpi', self::opcache()); // the command line's PHP is not the web server's
        }

        // --- Valkey -----------------------------------------------------------------
        [$r, $check] = HealthValkey::connect();
        $out[] = self::grouped('valkey', $check);
        if ($r !== null) {
            $out[] = self::grouped('valkey', HealthValkey::version($r));
            $out[] = self::grouped('valkey', HealthValkey::permissions($r));
            $out[] = self::grouped('glpi', self::pages($r));
            if (!$cli) {
                $out[] = self::grouped('glpi', self::sessionToken($r)); // no GLPI session on the command line
            }
            // --- Server -------------------------------------------------------------
            foreach (HealthValkey::servers($r) as $check) {
                $out[] = self::grouped('server', $check);
            }
            if ($r !== Valkey::$override) {
                $r->close(); // ours only (tests pass their client)
            }
        }
        // --- Web server: what the browser checks on the configuration page -------------
        if ($cli) {
            foreach (HealthProbe::webServer() as $check) {
                $out[] = self::grouped('web', $check);
            }
        }
        return $out;
    }

    /**
     * @param Check $check
     * @return array{group: string, id: string, label: string, status: string, detail: string, fix: string}
     */
    private static function grouped(string $group, array $check): array
    {
        return ['group' => $group] + $check;
    }

    /** @return Check */
    public static function check(string $id, string $label, string $status, string $detail = '', string $fix = ''): array
    {
        return compact('id', 'label', 'status', 'detail', 'fix');
    }

    // ------------------------------------------------------------------ GLPI

    /** @return Check */
    private static function phpRedis(): array
    {
        $label = __('PHP redis extension', 'realtime');
        if (extension_loaded('redis')) {
            return self::check('php_redis', $label, self::OK, sprintf(__('Version %s, for %s.', 'realtime'), phpversion('redis'), PHP_SAPI));
        }
        return self::check(
            'php_redis',
            $label,
            self::ERROR,
            sprintf(__('Not loaded by the PHP that runs GLPI (%s).', 'realtime'), PHP_SAPI),
            __('Install the "redis" extension (phpredis) for this PHP (Debian/Ubuntu: php-redis, Arch: php-redis or php-legacy-redis, RHEL: php-pecl-redis), enable it, and restart PHP (PHP-FPM, uWSGI or Apache).', 'realtime')
        );
    }

    private static function urlBase(): string
    {
        global $CFG_GLPI;
        return rtrim((string) (self::$urlBase ?? $CFG_GLPI['url_base'] ?? ''), '/');
    }

    /** scheme://host[:port] of GLPI's URL, as browsers send it in `Origin` (http/https only). */
    public static function origin(string $url): string
    {
        $p = parse_url($url);
        if (!is_array($p) || empty($p['scheme']) || empty($p['host'])) {
            return '';
        }
        $scheme = strtolower($p['scheme']);
        if ($scheme !== 'http' && $scheme !== 'https') {
            return '';
        }
        $host = strtolower($p['host']);
        if (preg_match('/[\s\x00-\x1F\x7F]/', $host)) {
            return '';
        }
        if (isset($p['port']) && $p['port'] < 1) {
            return '';
        }
        return $scheme . '://' . $host . (isset($p['port']) ? ':' . $p['port'] : '');
    }

    /**
     * What browsers really use: the origin of this request (behind a proxy too), which is
     * what they send in `Origin` when they open the WebSocket.
     */
    public static function requestOrigin(): string
    {
        if (self::$requestOrigin !== null) {
            return self::$requestOrigin;
        }
        $https = (!empty($_SERVER['HTTPS']) && strtolower((string) $_SERVER['HTTPS']) !== 'off')
            || strtolower((string) ($_SERVER['HTTP_X_FORWARDED_PROTO'] ?? '')) === 'https'
            || strtolower((string) ($_SERVER['REQUEST_SCHEME'] ?? '')) === 'https'
            || (string) ($_SERVER['SERVER_PORT'] ?? '') === '443';
        $host = (string) ($_SERVER['HTTP_X_FORWARDED_HOST'] ?? $_SERVER['HTTP_HOST'] ?? '');
        return $host === '' ? '' : self::origin(($https ? 'https' : 'http') . '://' . explode(',', $host)[0]);
    }

    /** The address browsers use: this request's, else (command line) GLPI's URL setting. */
    public static function browserOrigin(): string
    {
        return self::requestOrigin() ?: self::origin(self::urlBase());
    }

    /** @return Check */
    private static function https(): array
    {
        $label = __('HTTPS', 'realtime');
        $origin = self::browserOrigin();
        if (str_starts_with($origin, 'https://')) {
            return self::check('https', $label, self::OK, $origin);
        }
        return self::check(
            'https',
            $label,
            self::ERROR,
            sprintf(__('This page is served over %s: the WebSocket cookie is "Secure" and browsers only send it over HTTPS.', 'realtime'), $origin),
            __('Serve GLPI over HTTPS (and set its URL in Setup > General > General setup, "URL of the application").', 'realtime')
        );
    }

    /**
     * GLPI's URL setting (links in notifications) should be the address people use.
     *
     * @return Check
     */
    private static function urlSetting(): array
    {
        $label = __('GLPI\'s URL', 'realtime');
        $url = self::urlBase();
        $origin = self::requestOrigin();
        if ($origin === '' || self::origin($url) === $origin) {
            return self::check('url_base', $label, self::OK, $url);
        }
        return self::check(
            'url_base',
            $label,
            self::WARNING,
            sprintf(__('GLPI\'s URL is "%s" while this page is used at %s: links in GLPI\'s notifications point there, and the real-time server would refuse browsers coming from it.', 'realtime'), $url, $origin),
            sprintf(__('Set "%s" in Setup > General > General setup ("URL of the application").', 'realtime'), $origin)
        );
    }

    /** @return Check */
    private static function tables(): array
    {
        global $DB;
        $label = __('Plugin tables', 'realtime');
        $missing = array_values(array_filter([Inbox::TABLE, Inbox::PREFS_TABLE, Reads::TABLE, SharedRead::TABLE], static fn($t) => !$DB->tableExists($t)));
        if ($missing === []) {
            return self::check('tables', $label, self::OK);
        }
        return self::check(
            'tables',
            $label,
            self::ERROR,
            sprintf(__('Missing: %s.', 'realtime'), implode(', ', $missing)),
            __('Run the plugin upgrade: deploy/install.sh, or bin/console plugin:install --force realtime then bin/console plugin:activate realtime (as the user running GLPI).', 'realtime')
        );
    }

    /** @return Check */
    private static function cron(): array
    {
        $label = __('Notification purge task', 'realtime');
        $task = new \CronTask();
        if (!$task->getFromDBbyName(Inbox::class, 'inboxpurge')) {
            return self::check('cron', $label, self::WARNING, __('The task is not registered.', 'realtime'), __('Run the plugin upgrade (deploy/install.sh) to register it.', 'realtime'));
        }
        if ((int) $task->fields['state'] === \CronTask::STATE_DISABLE) {
            return self::check('cron', $label, self::WARNING, __('The task is disabled: read notifications are never purged.', 'realtime'), __('Enable it in Setup > Automatic actions ("inboxpurge").', 'realtime'));
        }
        $last = (string) ($task->fields['lastrun'] ?? '');
        if ($last === '' || strtotime($last) < time() - 3 * DAY_TIMESTAMP) {
            return self::check(
                'cron',
                $label,
                self::WARNING,
                $last === '' ? __('Never run.', 'realtime') : sprintf(__('Last run: %s.', 'realtime'), $last),
                __('GLPI\'s automatic actions do not seem to run: add a system cron job running "php front/cron.php" (in GLPI\'s directory) every minute as the user running GLPI (see GLPI\'s documentation).', 'realtime')
            );
        }
        return self::check('cron', $label, self::OK, sprintf(__('Last run: %s.', 'realtime'), $last));
    }

    /**
     * The time-to-resolve alerts' task, every 5 minutes: it tells whether GLPI's cron runs
     * often enough, which also decides when changes made by automatic actions (the mail
     * collector...) are notified.
     *
     * @return Check
     */
    private static function slaTask(): array
    {
        $label = __('Time-to-resolve alerts task', 'realtime');
        $cron = __('GLPI\'s automatic actions must run every minute: a system cron job running "php front/cron.php" (in GLPI\'s directory) as the user running GLPI (see GLPI\'s documentation).', 'realtime');
        $task = new \CronTask();
        if (!$task->getFromDBbyName(Inbox::class, 'slaalert')) {
            return self::check('cron_sla', $label, self::WARNING, __('The task is not registered: no alert of tickets nearing their time to resolve.', 'realtime'), __('Run the plugin upgrade (deploy/install.sh) to register it.', 'realtime'));
        }
        if ((int) $task->fields['state'] === \CronTask::STATE_DISABLE) {
            return self::check('cron_sla', $label, self::INFO, __('The task is disabled: technicians are not warned of tickets nearing their time to resolve.', 'realtime'), __('Enable it in Setup > Automatic actions ("slaalert") to warn them.', 'realtime'));
        }
        $last = (string) ($task->fields['lastrun'] ?? '');
        if ($last === '' || strtotime($last) < time() - 30 * MINUTE_TIMESTAMP) {
            return self::check(
                'cron_sla',
                $label,
                self::WARNING,
                $last === ''
                    ? __('Never run: GLPI\'s automatic actions do not seem to run. Alerts, and the notifications of changes made by the mail collector, are missing.', 'realtime')
                    : sprintf(__('Last run: %s (it runs every 5 minutes): GLPI\'s automatic actions do not run, or not often enough. Alerts, and the notifications of changes made by the mail collector, are late.', 'realtime'), $last),
                $cron
            );
        }
        if ((int) ($task->fields['mode'] ?? \CronTask::MODE_EXTERNAL) !== \CronTask::MODE_EXTERNAL) {
            return self::check('cron_sla', $label, self::INFO, sprintf(__('Last run: %s; run by GLPI\'s pages (mode GLPI): only while someone browses GLPI.', 'realtime'), $last), __('Set its mode to CLI in Setup > Automatic actions, with a system cron job running "php front/cron.php" every minute.', 'realtime'));
        }
        return self::check('cron_sla', $label, self::OK, sprintf(__('Last run: %s.', 'realtime'), $last));
    }

    /** @return Check */
    private static function bundle(): array
    {
        $label = __('Browser client', 'realtime');
        $dir = self::$publicDir ?? (dirname(__DIR__) . '/public');
        $assets = ['realtime.js', 'realtime-worker.js', 'realtime.css', 'realtime-world.js', 'realtime-world.css'];
        $missing = [];
        $totalBytes = 0;
        $latestMtime = 0;
        foreach ($assets as $asset) {
            $path = $dir . '/' . $asset;
            $size = is_file($path) ? filesize($path) : false;
            if ($size === false || $size <= 0) {
                $missing[] = 'public/' . $asset;
                continue;
            }
            $totalBytes += $size;
            $mtime = (int) filemtime($path);
            if ($mtime > $latestMtime) {
                $latestMtime = $mtime;
            }
        }
        if ($missing === []) {
            return self::check('bundle', $label, self::OK, sprintf(__('%d KiB, built %s.', 'realtime'), (int) round($totalBytes / 1024), date('Y-m-d H:i', $latestMtime)));
        }
        return self::check(
            'bundle',
            $label,
            self::ERROR,
            sprintf(__('Missing browser client asset(s): %s.', 'realtime'), implode(', ', $missing)),
            __('Build it (cd client && npm ci && npm run build) and run deploy/install.sh, or install a release archive.', 'realtime')
        );
    }

    /** @return Check */
    private static function opcache(): array
    {
        $label = __('PHP opcache and upgrades', 'realtime');
        if (!function_exists('opcache_get_status') || !ini_get('opcache.enable')) {
            return self::check('opcache', $label, self::OK, __('opcache is off.', 'realtime'));
        }
        if (!ini_get('opcache.validate_timestamps')) {
            return self::check('opcache', $label, self::WARNING, __('opcache never revalidates files: after an upgrade, PHP keeps serving the old plugin files.', 'realtime'), __('Reload PHP after every upgrade: deploy/install.sh with RELOAD_PHP (e.g. "systemctl reload php-fpm").', 'realtime'));
        }
        $freq = (int) ini_get('opcache.revalidate_freq');
        return self::check('opcache', $label, self::INFO, sprintf(__('Files are revalidated every %d s.', 'realtime'), $freq), $freq > 2 ? __('When upgrading, pass RELOAD_PHP to deploy/install.sh (otherwise it waits for opcache).', 'realtime') : '');
    }

    /**
     * What browsers did not find in GLPI's pages this week (Anchors): features left off.
     *
     * @return Check
     */
    private static function pages(Redis $r): array
    {
        $label = __('GLPI\'s pages', 'realtime');
        try {
            $reports = Anchors::reports($r);
        } catch (Throwable $e) {
            return self::check('glpi_pages', $label, self::WARNING, $e->getMessage());
        }
        if ($reports === []) {
            return self::check('glpi_pages', $label, self::OK, __('Browsers found what they need in GLPI\'s pages.', 'realtime'));
        }
        $names = [
            'presence' => __('presence on items', 'realtime'),
            'timeline' => __('live timeline', 'realtime'),
            'bell'     => __('bell in the header', 'realtime'),
            'list'     => __('presence on lists', 'realtime'),
        ];
        $lines = [];
        foreach ($reports as $feature => $rep) {
            $lines[] = sprintf(
                // TRANS: %1$s a feature, %2$s CSS selectors, %3$s a page, %4$s GLPI's version, %5$s a date
                __('%1$s: %2$s not found on %3$s (GLPI %4$s, %5$s)', 'realtime'),
                $names[$feature] ?? $feature,
                implode(', ', $rep['missing']),
                $rep['page'] !== '' ? $rep['page'] : '?',
                $rep['glpi'] !== '' ? $rep['glpi'] : '?',
                date('Y-m-d H:i', $rep['at'])
            );
        }
        return self::check(
            'glpi_pages',
            $label,
            self::WARNING,
            sprintf(__('GLPI\'s pages are not what these features expect; they stay off there: %s.', 'realtime'), implode('; ', $lines)),
            __('Look for a plugin version supporting this GLPI version, or report it on the plugin\'s issue tracker with these details. Reports are forgotten a week after the last one, and when the plugin is upgraded.', 'realtime')
        );
    }

    /** @return Check */
    private static function sessionToken(Redis $r): array
    {
        $label = __('Your WebSocket session', 'realtime');
        $hash = SessionToken::currentHash();
        if ($hash === null) {
            return self::check('session', $label, self::WARNING, __('No token was issued for your GLPI session (Valkey was probably unavailable when you logged in).', 'realtime'), __('Once the Valkey checks pass, log out and in again.', 'realtime'));
        }
        try {
            $present = (int) $r->exists(SessionToken::sessionKey($hash));
        } catch (\Throwable $e) {
            return self::check('session', $label, self::WARNING, $e->getMessage());
        }
        if ($present === 0) {
            return self::check('session', $label, self::WARNING, __('Your token is not in Valkey any more (Valkey restarted, or another database/prefix).', 'realtime'), __('Reload the page: a new token is issued. If it keeps happening, check valkey_db and key_prefix.', 'realtime'));
        }
        return self::check('session', $label, self::OK);
    }

    // ------------------------------------------------------------------ delegators (public API)

    /**
     * @param array<string, string> $info INFO server
     * @return array{0: string, 1: string, 2: bool}
     */
    public static function versionOk(array $info): array
    {
        return HealthValkey::versionOk($info);
    }

    /** @return list<array<string, mixed>> statuses published by the running instances */
    public static function statuses(Redis $r): array
    {
        return HealthValkey::statuses($r);
    }

    /** @return list<Check> */
    public static function servers(Redis $r): array
    {
        return HealthValkey::servers($r);
    }

    /** @return list<Check> */
    public static function webServer(): array
    {
        return HealthProbe::webServer();
    }
}
