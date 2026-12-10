<?php

/**
 * SLA Tribunal of the 3D hub (central technicians only). GLPI decides the lobby, the match,
 * its ticket and the assignment; Valkey keeps the state (without it: {"available": false}).
 *
 * GET  ?action=state[&lobby=1] → {"available", "assign_enabled", "lobby", "starts_in_ms",
 *                       "match", "verdict", "accepted", "caps", "now_ms"} (Tribunal::state());
 *      lobby=1 (sent only by the tab showing the lobby) may start a match
 * POST {"action": "join"} / {"action": "leave"} → {"ok": true}
 * POST {"action": "verdict", "match": id, "loser": uid, "absent": [uid]} → {"ok": bool}
 *      (false: a verdict was already recorded)
 * POST {"action": "accept", "match": id} → {"ok": bool, "outcome": "assigned"|"open_only"|
 *      "no_jurisdiction"|"acquitted", "url": string}
 *
 * @license GPL-3.0-or-later
 */

use GlpiPlugin\Realtime\Access;
use GlpiPlugin\Realtime\Request;
use GlpiPlugin\Realtime\Tribunal;

Session::checkLoginUser();
Access::check();
header('Content-Type: application/json; charset=utf-8');
header('Cache-Control: no-store');

$send = static function (array $body, int $code = 200): void {
    http_response_code($code);
    echo json_encode($body, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES | JSON_INVALID_UTF8_SUBSTITUTE);
};

if (Session::getCurrentInterface() !== 'central') {
    $send(['error' => 'Central interface required'], 403);
    return;
}

$method = $_SERVER['REQUEST_METHOD'] ?? 'GET';
$in = [];
if ($method === 'GET') {
    $action = $_GET['action'] ?? '';
} elseif ($method === 'POST') {
    $parsed = Request::jsonBody(4096);
    if (!$parsed['ok']) {
        $send(['error' => $parsed['status'] === 413 ? 'Payload too large' : 'Bad request'], $parsed['status']);
        return;
    }
    $in = $parsed['data'];
    $action = $in['action'] ?? '';
} else {
    $send(['error' => 'GET or POST only'], 405);
    return;
}
if (!in_array($action, ['state', 'join', 'leave', 'verdict', 'accept'], true)) {
    $send(['error' => 'Unknown action'], 400);
    return;
}
if (($action === 'state') !== ($method === 'GET')) {
    $send(['error' => $action === 'state' ? 'GET only' : 'POST only'], 405);
    return;
}
if (!Tribunal::available()) {
    $send(['available' => false]);
    return;
}

$uid = (int) Session::getLoginUserID();
$now = time();
$matchId = is_string($in['match'] ?? null) ? $in['match'] : '';

switch ($action) {
    case 'state':
        // Polling keeps a lobby member in; only `join` is a consent. Only the tab showing
        // the lobby may start a match: the user's other hub tabs poll too (for the caps),
        // and two tabs of the creator would race (no SETNX in the ACL).
        Tribunal::touch($uid, $now);
        if (($_GET['lobby'] ?? '') === '1') {
            Tribunal::maybeStart($uid, $now);
        }
        $send(Tribunal::state($uid, $now));
        return;
    case 'join':
        Tribunal::join($uid, $now);
        $send(['ok' => true]);
        return;
    case 'leave':
        Tribunal::leave($uid);
        $send(['ok' => true]);
        return;
    case 'verdict':
        $loser = $in['loser'] ?? null;
        $absent = $in['absent'] ?? [];
        if (
            !is_int($loser)
            || !is_array($absent)
            || !array_is_list($absent)
            || count($absent) > Tribunal::MAX_PLAYERS
            || array_filter($absent, static fn(mixed $a): bool => !is_int($a)) !== []
        ) {
            $send(['error' => 'Bad request'], 400);
            return;
        }
        /** @var list<int> $absent */
        $result = Tribunal::recordVerdict($matchId, $uid, $loser, $absent, $now);
        if ($result === 'forbidden') {
            $send(['error' => 'Forbidden'], 403);
            return;
        }
        $send(['ok' => $result === 'recorded']);
        return;
    case 'accept':
        $result = Tribunal::accept($matchId, $uid, $now);
        if ($result === null) {
            $send(['error' => 'Forbidden'], 403);
            return;
        }
        $send(['ok' => $result['outcome'] !== 'no_jurisdiction'] + $result);
        return;
}
