<?php

/**
 * Admin configuration page: sends a benign real-time test notification to the current
 * administrator's own WebSocket tabs via Valkey without creating any GLPI ticket or inbox row.
 *
 * POST → {"ok": true} | {"ok": false, "error": "..."}
 *
 * @license GPL-3.0-or-later
 */

use GlpiPlugin\Realtime\Access;
use GlpiPlugin\Realtime\Events;

Session::checkLoginUser();
Session::checkRight('config', UPDATE);
Access::check();
header('Content-Type: application/json; charset=UTF-8');
header('Cache-Control: no-store');

if ($_SERVER['REQUEST_METHOD'] !== 'POST') {
    http_response_code(405);
    echo json_encode(['ok' => false, 'error' => 'POST only']);
    return;
}

$uid = (int) Session::getLoginUserID();
if (!Events::publishTestNotification($uid)) {
    http_response_code(503);
    echo json_encode(['ok' => false, 'error' => __('Valkey is unreachable.', 'realtime')]);
    return;
}

echo json_encode(['ok' => true]);
