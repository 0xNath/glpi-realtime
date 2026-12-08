<?php

/**
 * @license GPL-3.0-or-later
 */

namespace GlpiPlugin\Realtime;

/**
 * HTTP and WebSocket upgrade probe for the command line health check (`plugins:realtime:check`):
 * verifies that the web server forwards the WebSocket path (`/ws`) and its upgrade headers to
 * glpi-realtime. On the configuration page, the browser checks this directly.
 *
 * @phpstan-import-type Check from Health
 */
final class HealthProbe
{
    /**
     * @param array<string, string> $headers
     * @return array{0: int, 1: string} HTTP status (0: no answer) and body, or the error
     */
    private static function fetch(string $url, array $headers): array
    {
        if (Health::$http !== null) {
            return (Health::$http)($url, $headers);
        }
        if (!preg_match('#^https?://#i', $url) || preg_match('/[\x00-\x1F\x7F]/', $url)) {
            return [0, 'Only http:// and https:// URLs are supported'];
        }
        if (!function_exists('curl_init')) {
            return [0, 'PHP curl extension missing'];
        }
        $ch = curl_init($url);
        $lines = [];
        foreach ($headers as $k => $v) {
            $lines[] = "$k: $v";
        }
        $opts = [
            CURLOPT_RETURNTRANSFER => true,
            CURLOPT_HTTP_VERSION   => CURL_HTTP_VERSION_1_1, // WebSocket upgrades are HTTP/1.1
            CURLOPT_HTTPHEADER     => $lines,
            CURLOPT_CONNECTTIMEOUT => 5,
            CURLOPT_TIMEOUT        => 5,
            CURLOPT_FOLLOWLOCATION => false,
            CURLOPT_PROTOCOLS      => CURLPROTO_HTTP | CURLPROTO_HTTPS,
            CURLOPT_REDIR_PROTOCOLS => CURLPROTO_HTTP | CURLPROTO_HTTPS,
        ];
        curl_setopt_array($ch, $opts);
        $body = curl_exec($ch);
        $status = (int) curl_getinfo($ch, CURLINFO_RESPONSE_CODE);
        $error = curl_error($ch);
        return $body === false ? [0, $error] : [$status, (string) $body];
    }

    /**
     * The /ws location of the web server, from GLPI's URL: a plain request must reach the
     * server (which answers 400, not GLPI's 404), and a WebSocket upgrade without session
     * must get the server's 401 (upgrade passed, origin accepted), not its 403 (origin) nor
     * a 400 (upgrade headers lost by the proxy).
     *
     * @return list<Check>
     */
    public static function webServer(): array
    {
        $origin = Health::browserOrigin();
        $path = Settings::get('ws_path');
        $label = __('Web server forwards /ws', 'realtime');
        if ($origin === '') {
            return [Health::check('ws_location', $label, Health::ERROR, __('GLPI\'s URL is not set.', 'realtime'), __('Set it in Setup > General > General setup ("URL of the application").', 'realtime'))];
        }
        if (!preg_match('#^/(?!/)[A-Za-z0-9_/.\-]*$#', $path)) {
            return [Health::check('ws_location', $label, Health::ERROR, __('WebSocket path: starts with / (e.g. /ws).', 'realtime'))];
        }
        $url = $origin . $path;
        [$status, $body] = self::fetch($url, []);
        $glpiPage = stripos($body, '<html') !== false;
        if ($status === 0) {
            return [Health::check('ws_location', $label, Health::ERROR, sprintf(__('No answer from %s: %s', 'realtime'), $url, $body), __('Check that GLPI\'s URL can be reached from this machine (DNS, firewall, certificate).', 'realtime'))];
        }
        if ($status === 404 || (($status === 400 || $status === 426) && $glpiPage)) {
            return [Health::check('ws_location', $label, Health::ERROR, sprintf(__('%s is answered by GLPI itself (HTTP %d): the web server does not forward it.', 'realtime'), $url, $status), __('Add the /ws location to the GLPI vhost (docs/install.md, "Web server": nginx location or Apache ProxyPass), then reload the web server.', 'realtime'))];
        }
        if ($status >= 502 && $status <= 504) {
            return [Health::check('ws_location', $label, Health::ERROR, sprintf(__('The web server cannot reach glpi-realtime (HTTP %s).', 'realtime'), $status), __('Start the server (systemctl status glpi-realtime). With a unix socket, the web server\'s user must be in the socket\'s group: [listen] group in config.toml, and the service\'s SupplementaryGroups.', 'realtime'))];
        }
        if ($status !== 400 && $status !== 426) {
            return [Health::check('ws_location', $label, Health::WARNING, sprintf(__('Unexpected answer from %s: HTTP %d.', 'realtime'), $url, $status))];
        }
        $out = [Health::check('ws_location', $label, Health::OK, sprintf(__('%s reaches glpi-realtime (HTTP %d).', 'realtime'), $url, $status))];

        $label = __('WebSocket upgrade', 'realtime');
        [$status, $body] = self::fetch($url, [
            'Connection'            => 'Upgrade',
            'Upgrade'               => 'websocket',
            'Sec-WebSocket-Version' => '13',
            'Sec-WebSocket-Key'     => base64_encode(random_bytes(16)),
            'Origin'                => $origin,
        ]);
        $out[] = match (true) {
            $status === 401 => Health::check('ws_upgrade', $label, Health::OK, __('The upgrade reaches the server, which accepts GLPI\'s origin (and asks for a session: expected here).', 'realtime')),
            $status === 403 => Health::check('ws_upgrade', $label, Health::ERROR, sprintf(__('The server refuses the origin %s.', 'realtime'), $origin), sprintf(__('Add "%s" to [security] allowed_origins in config.toml, then restart the server.', 'realtime'), $origin)),
            $status === 400 || $status === 426 => Health::check('ws_upgrade', $label, Health::ERROR, sprintf(__('The upgrade headers do not reach the server (HTTP %d: %s).', 'realtime'), $status, trim(substr($body, 0, 120))), __('nginx: proxy_http_version 1.1, proxy_set_header Upgrade $http_upgrade and Connection "upgrade"; Apache: upgrade=websocket on the ProxyPass (docs/install.md, "Web server").', 'realtime')),
            $status === 429 => Health::check('ws_upgrade', $label, Health::WARNING, __('Rate-limited by the web server (HTTP 429): try again in a minute.', 'realtime')),
            default => Health::check('ws_upgrade', $label, Health::WARNING, sprintf(__('Unexpected answer: HTTP %d.', 'realtime'), $status)),
        };
        return $out;
    }
}
