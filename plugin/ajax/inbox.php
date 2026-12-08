<?php

/**
 * The bell, for the session user. Titles and details are read here, after GLPI checked
 * READ on each item: nothing of the kind travels on the WebSocket.
 *
 * GET  ?read=0|1&full=0|1                       → list
 * POST {"action": "read"|"unread", "id": N}
 *      {"action": "read_item", "item": "Ticket:5"}
 *      {"action": "read_tab", "tab": "all"|"new"|"mine"|"team"|"observed"|"requested"|"other"|"resolved"|"closed"|"ended"}
 *                                               → list (the user's other tabs refresh live)
 *
 * @license GPL-3.0-or-later
 */

use GlpiPlugin\Realtime\Access;
use GlpiPlugin\Realtime\InboxCache;
use GlpiPlugin\Realtime\InboxStore;
use GlpiPlugin\Realtime\InboxView;
use GlpiPlugin\Realtime\Request;
use GlpiPlugin\Realtime\Settings;

Session::checkLoginUser();
Access::check();
header('Content-Type: application/json; charset=UTF-8');
header('Cache-Control: no-store');

if (!Settings::featureEnabled('bell')) {
    if ($_SERVER['REQUEST_METHOD'] === 'POST') {
        http_response_code(403);
        echo json_encode(['error' => 'bell disabled']);
    } else {
        echo json_encode(['enabled' => false, 'items' => [], 'objects' => [], 'users' => [], 'counts' => []]);
    }
    return;
}

$uid = (int) Session::getLoginUserID();

if ($_SERVER['REQUEST_METHOD'] === 'POST') {
    $parsed = Request::jsonBody(4096);
    if (!$parsed['ok']) {
        http_response_code($parsed['status']);
        echo json_encode(['error' => $parsed['status'] === 413 ? 'payload too large' : 'invalid json']);
        return;
    }
    $in = $parsed['data'];
    $action = (string) ($in['action'] ?? '');
    switch ($action) {
        case 'read':
        case 'unread':
            InboxStore::markRead($uid, (int) ($in['id'] ?? 0), $action === 'read');
            break;
        case 'read_item':
            if (preg_match('/^([A-Za-z0-9_\\\\]+):([1-9][0-9]*)$/', (string) ($in['item'] ?? ''), $m)) {
                InboxStore::markItemRead($uid, $m[1], (int) $m[2], allowShare: InboxStore::canReadItem($m[1], (int) $m[2]));
            }
            break;
        case 'read_tab':
            $tab = (string) ($in['tab'] ?? 'all');
            if (in_array($tab, InboxView::TABS, true)) {
                InboxStore::markTabRead($uid, $tab);
            }
            break;
        default:
            http_response_code(400);
            echo json_encode(['error' => 'unknown action']);
            return;
    }
}

// Self-service users get the bell too, with a single "All" tab (queues are technicians').
$list = InboxStore::list(
    $uid,
    withRead: ($_GET['read'] ?? '0') === '1',
    full: ($_GET['full'] ?? '0') === '1',
);
header('X-GLPI-Realtime-Cache: ' . InboxCache::$lastOutcome);
echo json_encode(['enabled' => true, 'interface' => Session::getCurrentInterface()] + $list);
