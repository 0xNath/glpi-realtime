<?php

/**
 * Unit tests for the public inter-plugin notification API (GlpiPlugin\Realtime\Api).
 *
 * @license GPL-3.0-or-later
 */

declare(strict_types=1);

require __DIR__ . '/bootstrap.php';

use GlpiPlugin\Realtime\Api;
use GlpiPlugin\Realtime\Events;
use GlpiPlugin\Realtime\Inbox;
use GlpiPlugin\Realtime\InboxBuffer;
use GlpiPlugin\Realtime\Settings;

$r = test_valkey((string) ($argv[1] ?? '6379'));
$r->flushDB();
Events::$autoFlush = false;
Inbox::$directory = new FakeDirectory();

$fails = 0;
function ok(bool $cond, string $msg): void
{
    global $fails;
    if ($cond) {
        echo "ok   $msg\n";
    } else {
        $fails++;
        fwrite(STDERR, "FAIL $msg\n");
    }
}

Inbox::reset();
Events::reset();

ok(Api::isAvailable() === true, 'Api::isAvailable returns true when bell enabled and Valkey up');

Config::$values['feature_bell'] = '0';
Settings::reset();
ok(Api::isAvailable() === false, 'Api::isAvailable returns false when bell feature disabled');
ok(Api::notify('Ticket', 42, 'sensitive_document', [7]) === 0, 'Api::notify returns 0 when bell feature disabled');

Config::$values['feature_bell'] = '1';
Settings::reset();

// Invalid inputs fail open with 0.
ok(Api::notify('Ticket;DROP', 42, 'custom_event', [7]) === 0, 'invalid itemtype rejected');
ok(Api::notify('Ticket', 0, 'custom_event', [7]) === 0, 'non-positive item id rejected');
ok(Api::notify('Ticket', 42, 'BAD EVENT!', [7]) === 0, 'invalid event slug rejected');
ok(Api::notify('Ticket', 42, 'custom_event', [0, -5]) === 0, 'non-positive recipients ignored');

// Valid custom notification buffers rows and truncates message to 240 chars.
Session::$uid = 1;
$written = [];
InboxBuffer::$writer = static function (array $rows) use (&$written): void {
    $written = array_merge($written, $rows);
};

$longMsg = str_repeat('a', 300);
$count = Api::notify('Ticket', 42, 'sensitive_document', [7, 7, 8], [
    'channel' => 'direct',
    'message' => $longMsg,
    'detail'  => ['plugin' => 'documentaliste'],
    'system'  => true,
    'flush'   => true,
]);
ok($count === 2, 'Api::notify deduplicates recipients and returns count');
ok(count($written) === 2, 'Api::notify flushes rows for each recipient');
$d = json_decode($written[0]['detail'] ?? '', true);
ok(is_array($d) && ($d['plugin'] ?? '') === 'documentaliste', 'Api::notify preserves custom detail keys');
ok(is_array($d) && mb_strlen((string) ($d['message'] ?? '')) === 240, 'Api::notify caps custom message length at 240 chars');
ok(($written[0]['event'] ?? '') === 'sensitive_document', 'Api::notify records custom event slug');
ok(($written[0]['actor_users_id'] ?? -1) === 0, 'system=true records system actor (0)');

// Unknown channel falls back to direct.
$written = [];
Api::notify('Ticket', 99, 'custom_alert', [7], ['channel' => 'invalid', 'system' => true, 'flush' => true]);
ok(($written[0]['channel'] ?? '') === 'direct', 'unknown channel falls back to direct');

InboxBuffer::$writer = null;
exit($fails > 0 ? 1 : 0);
