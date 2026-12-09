<?php

/**
 * Real GLPI data snapshot for the 3D GLPI Tech Hub / Datacenter easter egg (central
 * technicians only). Every returned object is filtered by GLPI's own `can($id, READ)` and
 * active entity scope. Also ensures the WebSocket session token and grants `World:0`.
 *
 * GET → JSON payload (see WorldData::collect())
 *
 * @license GPL-3.0-or-later
 */

use GlpiPlugin\Realtime\Access;
use GlpiPlugin\Realtime\Grants;
use GlpiPlugin\Realtime\SessionToken;
use GlpiPlugin\Realtime\WorldData;

Session::checkLoginUser();
Access::check();
header('Content-Type: application/json; charset=utf-8');
header('Cache-Control: no-store');

if (($_SERVER['REQUEST_METHOD'] ?? 'GET') !== 'GET') {
    http_response_code(405);
    echo json_encode(['error' => 'GET only']);
    return;
}

if (Session::getCurrentInterface() !== 'central') {
    http_response_code(403);
    echo json_encode(['error' => 'Central interface required']);
    return;
}

$uid = (int) Session::getLoginUserID();
SessionToken::ensure($uid);
Grants::writeWorld();

echo json_encode(
    WorldData::collect(),
    JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES | JSON_INVALID_UTF8_SUBSTITUTE
);
