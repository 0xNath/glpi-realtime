<?php

/**
 * @license GPL-3.0-or-later
 */

declare(strict_types=1);

namespace GlpiPlugin\Realtime;

/**
 * HTTP request helpers for plugin endpoints and setup hooks:
 * - `inModal()`: detects GLPI modal requests (`_in_modal=1`) safely across scalar types.
 * - `jsonBody()`: bounded JSON object reader for AJAX endpoints (caps `php://input` reads,
 *   distinguishes 413 from 400, and enforces strict typing).
 */
final class Request
{
    /** @internal tests: the request body used when no $raw is given (null: php://input) */
    public static ?string $body = null;

    /**
     * Whether the current GLPI request is rendered inside a modal window (`_in_modal=1`).
     * Matches GLPI's `Html::header()` / `DropdownFormController` convention while safely
     * ignoring non-scalar or falsy (`0`, `false`, empty) values.
     *
     * @param array<array-key, mixed>|null $request Optional override for unit tests (defaults to `$_REQUEST`).
     */
    public static function inModal(?array $request = null): bool
    {
        $raw = $request !== null ? ($request['_in_modal'] ?? null) : ($_REQUEST['_in_modal'] ?? null);
        if (is_bool($raw)) {
            return $raw;
        }
        if (is_int($raw)) {
            return $raw !== 0;
        }
        if (is_string($raw)) {
            $v = strtolower(trim($raw));
            return $v !== '' && $v !== '0' && $v !== 'false';
        }
        return false;
    }

    /**
     * Reads and decodes a JSON object request body bounded to `$maxBytes` (at most 1 MiB).
     *
     * @param int $maxBytes Maximum accepted body size in bytes (clamped to `1..1048576`).
     * @param string|null $raw Optional raw body override for unit tests.
     * @return array{ok: bool, status: int, data: array<string, mixed>}
     */
    public static function jsonBody(int $maxBytes = 65536, ?string $raw = null): array
    {
        $limit = max(1, min($maxBytes, 1048576));
        $raw ??= self::$body;
        if ($raw === null) {
            $body = file_get_contents('php://input', false, null, 0, $limit + 1);
            if (!is_string($body)) {
                return ['ok' => false, 'status' => 400, 'data' => []];
            }
        } else {
            $body = $raw;
        }
        if (strlen($body) > $limit) {
            return ['ok' => false, 'status' => 413, 'data' => []];
        }
        if (trim($body) === '') {
            return ['ok' => true, 'status' => 200, 'data' => []];
        }
        $decoded = json_decode($body, true, 16);
        if (!is_array($decoded) || ($decoded !== [] && array_is_list($decoded))) {
            return ['ok' => false, 'status' => 400, 'data' => []];
        }
        /** @var array<string, mixed> $data */
        $data = [];
        foreach ($decoded as $k => $v) {
            if (is_string($k)) {
                $data[$k] = $v;
            }
        }
        return ['ok' => true, 'status' => 200, 'data' => $data];
    }
}
