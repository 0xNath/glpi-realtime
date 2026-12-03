<?php

/**
 * What the browser did not find in GLPI's page (client/src/glpi.ts), for the checks.
 * POST {"feature": "timeline", "missing": [".itil-timeline"], "page": "/front/ticket.form.php"}
 * → {"ok": bool}
 *
 * @license GPL-3.0-or-later
 */

use GlpiPlugin\Realtime\Access;
use GlpiPlugin\Realtime\Anchors;

Session::checkLoginUser();
Access::check();
header('Content-Type: application/json; charset=UTF-8');
header('Cache-Control: no-store');

if ($_SERVER['REQUEST_METHOD'] !== 'POST') {
    http_response_code(405);
    echo json_encode(['ok' => false]);
    return;
}
$body = (string) file_get_contents('php://input', length: 4096);
$ok = Anchors::record(json_decode($body, true));
http_response_code($ok ? 200 : 400);
echo json_encode(['ok' => $ok]);
