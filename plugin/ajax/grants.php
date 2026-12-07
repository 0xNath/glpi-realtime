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

Session::checkLoginUser();
Access::check();
header('Content-Type: application/json; charset=UTF-8');
header('Cache-Control: no-store');

$in = json_decode((string) file_get_contents('php://input'), true);
$items = is_array($in['items'] ?? null) ? array_values($in['items']) : [];

echo json_encode(['rooms' => Grants::grantRooms($items)]);
