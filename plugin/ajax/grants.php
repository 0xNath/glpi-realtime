<?php

/**
 * Grants for the rows of a list page (tickets, changes, problems), so that the client may
 * follow who is on them. GLPI checks READ on each item, as when it is displayed.
 *
 * Items this session already has a grant on are not checked again: grants are deleted
 * whenever rights may change (actors, entity, profiles, groups), so a grant still there is
 * current. Paging through a list only costs the new rows.
 *
 * POST {"items": ["Ticket:5", "Change:3", ...]}  →  {"rooms": [granted items]}
 *
 * @license GPL-3.0-or-later
 */

use GlpiPlugin\Realtime\Access;
use GlpiPlugin\Realtime\Grants;
use GlpiPlugin\Realtime\Request;
use GlpiPlugin\Realtime\SessionToken;

Session::checkLoginUser();
Access::check();
SessionToken::ensure((int) Session::getLoginUserID());
header('Content-Type: application/json; charset=UTF-8');
header('Cache-Control: no-store');

if (($_SERVER['REQUEST_METHOD'] ?? '') !== 'POST') {
    http_response_code(405);
    echo json_encode(['rooms' => []]);
    return;
}

$parsed = Request::jsonBody(65536);
if (!$parsed['ok']) {
    http_response_code($parsed['status']);
    echo json_encode(['rooms' => []]);
    return;
}
$in = $parsed['data'];
$items = is_array($in['items'] ?? null) ? array_values($in['items']) : [];

echo json_encode(['rooms' => Grants::grantRooms($items)]);
