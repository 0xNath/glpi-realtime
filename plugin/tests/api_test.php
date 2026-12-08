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
ok(Api::notify('2BadLeadingDigit', 42, 'custom_event', [7]) === 0, 'itemtype starting with digit rejected');
ok(Api::notify('Foo\\\\Bar', 42, 'custom_event', [7]) === 0, 'double backslash itemtype rejected');
ok(Api::notify('Foo\\2Bar', 42, 'custom_event', [7]) === 0, 'namespace segment starting with digit rejected');
ok(Api::notify('Foo\\', 42, 'custom_event', [7]) === 0, 'trailing backslash itemtype rejected');
ok(Api::notify(str_repeat('A', 65), 42, 'custom_event', [7]) === 0, 'itemtype longer than 64 chars rejected');
ok(Api::notify('Ticket', 0, 'custom_event', [7]) === 0, 'non-positive item id rejected');
ok(Api::notify('Ticket', 42, 'BAD EVENT!', [7]) === 0, 'invalid event slug rejected');
ok(Api::notify('Ticket', 42, str_repeat('a', 33), [7]) === 0, 'event slug longer than VARCHAR(32) rejected');
ok(Api::notify('Ticket', 42, 'custom_event', [0, -5]) === 0, 'non-positive recipients ignored');

// Namespaced custom assets and plugin classes containing digits are accepted.
ok(Api::notify('Glpi\\CustomAsset\\Server2Asset', 42, 'custom_event', [7]) === 1, 'custom asset itemtype with digits accepted');
ok(Api::notify('PluginOcs2Item', 42, 'custom_event', [7]) === 1, 'plugin itemtype with digits accepted');
Inbox::reset();

// Valid custom notification buffers rows and fits detail JSON inside VARCHAR(255).
Session::$uid = 1;
$written = [];
InboxBuffer::$writer = static function (array $rows) use (&$written): void {
    $written = array_merge($written, $rows);
};

$longMsg = str_repeat('é', 200);
$count = Api::notify('Ticket', 42, 'sensitive_document', [7, 7, 8], [
    'channel' => 'direct',
    'message' => $longMsg,
    'detail'  => ['plugin' => 'documentaliste'],
    'system'  => true,
    'flush'   => true,
]);
ok($count === 2, 'Api::notify deduplicates recipients and returns count');
ok(count($written) === 2, 'Api::notify flushes rows for each recipient');
ok(strlen((string) ($written[0]['detail'] ?? '')) <= 255, 'serialized detail JSON fits in VARCHAR(255)');
$d = json_decode($written[0]['detail'] ?? '', true);
ok(is_array($d) && ($d['plugin'] ?? '') === 'documentaliste', 'Api::notify preserves custom detail keys');
ok(is_array($d) && ($d['message'] ?? '') !== '' && str_starts_with($longMsg, (string) $d['message']), 'Api::notify trims multibyte message cleanly to fit');
ok(($written[0]['event'] ?? '') === 'sensitive_document', 'Api::notify records custom event slug');
ok(($written[0]['actor_users_id'] ?? -1) === 0, 'system=true records system actor (0)');

// Oversized detail payload and malformed option types fail open without exceeding VARCHAR(255).
$written = [];
Api::notify('Ticket', 99, 'custom_alert', [7], [
    'channel' => ['not-a-string'],
    'message' => 'Short alert',
    'detail'  => ['blob' => str_repeat('x', 300)],
    'system'  => true,
    'flush'   => true,
]);
ok(($written[0]['channel'] ?? '') === 'direct', 'malformed channel falls back to direct');
ok(strlen((string) ($written[0]['detail'] ?? '')) <= 255, 'oversized detail still fits in VARCHAR(255)');
$d2 = json_decode($written[0]['detail'] ?? '', true);
ok(is_array($d2) && ($d2['message'] ?? '') === 'Short alert', 'message preserved when oversized extra detail is dropped');

InboxBuffer::$writer = null;
exit($fails > 0 ? 1 : 0);
