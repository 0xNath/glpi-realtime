<?php

/**
 * "Assume": assigns the session user to an item from the bell, with GLPI's own rule
 * (canAssignToMe). GLPI moves a new item to "assigned" by itself.
 * POST {"item": "Ticket:5"} → {"ok": bool, "message": string}
 *
 * @license GPL-3.0-or-later
 */

use GlpiPlugin\Realtime\Access;
use GlpiPlugin\Realtime\GlpiDirectory;
use GlpiPlugin\Realtime\InboxCache;
use GlpiPlugin\Realtime\Request;
use GlpiPlugin\Realtime\Settings;

Session::checkLoginUser();
Session::checkCentralAccess();
Access::check();
header('Content-Type: application/json; charset=UTF-8');
header('Cache-Control: no-store');

$reply = static function (bool $ok, string $message, int $code = 200): void {
    http_response_code($code);
    echo json_encode(['ok' => $ok, 'message' => $message]);
};
if (!Settings::featureEnabled('bell')) {
    $reply(false, __("You don't have permission to perform this action."), 403);
    return;
}
if ($_SERVER['REQUEST_METHOD'] !== 'POST') {
    $reply(false, 'POST only', 405);
    return;
}
$parsed = Request::jsonBody(4096);
if (!$parsed['ok']) {
    $reply(false, $parsed['status'] === 413 ? 'Payload too large' : __('Item not found'), $parsed['status']);
    return;
}
$in = $parsed['data'];
if (!preg_match('/^(Ticket|Change|Problem):([1-9][0-9]*)$/', (string) ($in['item'] ?? ''), $m)) {
    $reply(false, __('Item not found'), 400);
    return;
}
[, $type, $id] = $m;
$id = (int) $id;
$item = new $type();
if (!$item->getFromDB($id) || !$item->can($id, READ)) {
    $reply(false, __('Item not found'), 404);
    return;
}
if (!$item->canAssignToMe() || !Session::haveAccessToEntity($item->getEntityID())) {
    $reply(false, __("You don't have permission to perform this action."), 403);
    return;
}
$uid = (int) Session::getLoginUserID();
[$userLink, , $fk] = GlpiDirectory::LINKS[$type];
$link = new $userLink();
if ($link->find([$fk => $id, 'users_id' => $uid, 'type' => CommonITILActor::ASSIGN]) !== []) {
    $reply(true, __('You are already assigned to this item.', 'realtime'));
    return;
}
$ok = (bool) $link->add([$fk => $id, 'users_id' => $uid, 'type' => CommonITILActor::ASSIGN, 'use_notification' => 1]);
if ($ok) {
    // Assigning removes the ticket from "New" for all technicians and updates the caller's "Mine" queue.
    InboxCache::invalidateAll();
}
$reply($ok, $ok ? __('Item successfully updated') : __('Error'), $ok ? 200 : 500);
