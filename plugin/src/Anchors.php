<?php

/**
 * @license GPL-3.0-or-later
 */

declare(strict_types=1);

namespace GlpiPlugin\Realtime;

use Redis;

/**
 * What browsers did not find in GLPI's pages (client/src/glpi.ts): the client decorates
 * GLPI's markup, which a GLPI release may change. A feature whose anchors are missing
 * stays off on that page; the browser tells us here, and the checks say which features
 * GLPI's pages broke, on which GLPI version.
 *
 * `rt:anchors`: hash feature => JSON {missing, page, glpi, plugin, at}, kept a week after
 * the last report. Anyone with the plugin can write a report: it only ever shows as a
 * warning in the checks, with what was sent, validated here.
 */
final class Anchors
{
    public const FEATURES = ['presence', 'timeline', 'bell', 'list'];
    private const TTL = 7 * 86400;
    private const MAX_MISSING = 5;

    /** @internal tests */
    public static ?string $glpiVersion = null;

    /**
     * Validates and stores one report. Returns false when the report is not one the client
     * sends (unknown feature, odd selector) or Valkey is unavailable.
     *
     * @param mixed $in decoded JSON body: {feature, missing: string[], page}
     */
    public static function record(mixed $in, ?int $now = null): bool
    {
        if (!is_array($in)) {
            return false;
        }
        $feature = $in['feature'] ?? null;
        $missing = $in['missing'] ?? null;
        $page = $in['page'] ?? '';
        if (!is_string($feature) || !in_array($feature, self::FEATURES, true)) {
            return false;
        }
        if (!is_array($missing) || $missing === [] || count($missing) > self::MAX_MISSING || !array_is_list($missing)) {
            return false;
        }
        foreach ($missing as $sel) {
            // CSS selectors as the client writes them: no markup, no control characters.
            if (!is_string($sel) || !preg_match('/^[A-Za-z0-9 #.\-_\[\]=\'":>+*()^$,]{1,100}$/', $sel)) {
                return false;
            }
        }
        if (!is_string($page) || !preg_match('#^(/[A-Za-z0-9._~%-]*){0,12}$#', $page) || strlen($page) > 200) {
            return false;
        }
        $report = json_encode([
            'missing' => $missing,
            'page'    => $page,
            'glpi'    => self::glpiVersion(),
            'plugin'  => defined('PLUGIN_REALTIME_VERSION') ? PLUGIN_REALTIME_VERSION : '',
            'at'      => $now ?? time(),
        ]);
        return Valkey::run(function (Redis $r) use ($feature, $report) {
            $key = Valkey::key('anchors');
            $res = $r->multi(Redis::PIPELINE)->hSet($key, $feature, $report)->expire($key, self::TTL)->exec();
            return is_array($res) && !in_array(false, $res, true);
        }, false);
    }

    /**
     * Reports of the last week, by feature.
     *
     * @return array<string, array{missing: list<string>, page: string, glpi: string, plugin: string, at: int}>
     */
    public static function reports(Redis $r): array
    {
        $raw = $r->hGetAll(Valkey::key('anchors'));
        $out = [];
        foreach (is_array($raw) ? $raw : [] as $feature => $json) {
            $v = json_decode((string) $json, true);
            if (in_array($feature, self::FEATURES, true) && is_array($v) && is_array($v['missing'] ?? null)) {
                $out[(string) $feature] = [
                    'missing' => array_values(array_map(self::text(...), $v['missing'])),
                    'page'    => self::text($v['page'] ?? ''),
                    'glpi'    => self::text($v['glpi'] ?? ''),
                    'plugin'  => self::text($v['plugin'] ?? ''),
                    'at'      => is_int($v['at'] ?? null) ? $v['at'] : 0,
                ];
            }
        }
        ksort($out);
        return $out;
    }

    /** Forgets the reports (the administrator updated the plugin, or checked). */
    public static function clear(Redis $r): void
    {
        $r->del(Valkey::key('anchors'));
    }

    private static function glpiVersion(): string
    {
        if (self::$glpiVersion !== null) {
            return self::$glpiVersion;
        }
        return defined('GLPI_VERSION') ? self::text(constant('GLPI_VERSION')) : '';
    }

    /** A stored value as text: what is not a scalar (a report written by hand) is empty. */
    private static function text(mixed $v): string
    {
        return is_scalar($v) ? (string) $v : '';
    }
}
