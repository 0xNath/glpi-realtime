<?php

/**
 * Notification preferences of the session user.
 * GET → preferences; POST {key: value, ...} → saved preferences.
 *
 * @license GPL-3.0-or-later
 */

use GlpiPlugin\Realtime\Access;
use GlpiPlugin\Realtime\InboxPreferences;
use GlpiPlugin\Realtime\InboxStore;
use GlpiPlugin\Realtime\Request;
use GlpiPlugin\Realtime\Settings;

Session::checkLoginUser();
Access::check();
header('Content-Type: application/json; charset=UTF-8');
header('Cache-Control: no-store');

if (!Settings::featureEnabled('bell')) {
    http_response_code(403);
    echo json_encode(['error' => 'bell disabled']);
    return;
}

$uid = (int) Session::getLoginUserID();
if ($_SERVER['REQUEST_METHOD'] === 'POST') {
    $parsed = Request::jsonBody(8192);
    if (!$parsed['ok']) {
        http_response_code($parsed['status']);
        echo json_encode(['error' => $parsed['status'] === 413 ? 'payload too large' : 'invalid json']);
        return;
    }
    $prefs = InboxPreferences::save($uid, $parsed['data']);
} else {
    $prefs = InboxPreferences::get($uid);
}
echo json_encode(['preferences' => $prefs, 'can_see_others' => InboxStore::canSeeOthers()]);
