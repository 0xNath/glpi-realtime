<?php

/**
 * Shared draft expiration automatic action (DraftPurge) against a real Valkey.
 * php plugin/tests/draft_purge_test.php <valkey-port>
 */

declare(strict_types=1);

require __DIR__ . '/bootstrap.php';

use GlpiPlugin\Realtime\DraftPurge;
use GlpiPlugin\Realtime\Settings;
use GlpiPlugin\Realtime\Valkey;

final class CronTask
{
    public int $volume = 0;
    /** @var list<string> */
    public array $logs = [];

    public function addVolume(int $volume): void
    {
        $this->volume += $volume;
    }

    public function log(string $message): void
    {
        $this->logs[] = $message;
    }
}

final class RecordingValkey extends Redis
{
    /** @var list<array{channel: string, message: string}> */
    public array $published = [];

    public function publish(string $channel, string $message): Redis|int|false
    {
        $this->published[] = ['channel' => $channel, 'message' => $message];
        return parent::publish($channel, $message);
    }
}

// --- Key parsing ------------------------------------------------------------------------
check(
    DraftPurge::parseKey('rt:d:Ticket:42:followup', 'rt:') === ['room' => 'Ticket:42', 'kind' => 'followup', 'draft_id' => null],
    'parseKey: v1 key'
);
check(
    DraftPurge::parseKey('rt:d:Change:7:solution:abc-1', 'rt:') === ['room' => 'Change:7', 'kind' => 'solution', 'draft_id' => 'abc-1'],
    'parseKey: v2 key'
);
check(
    DraftPurge::parseKey('custom:d:Problem:9:task:id_2', 'custom:') === ['room' => 'Problem:9', 'kind' => 'task', 'draft_id' => 'id_2'],
    'parseKey: custom prefix'
);
foreach ([
    'other:d:Ticket:1:followup',
    'rt:dl:Ticket:1',
    'rt:d:Ticket:1:invalidkind',
    'rt:d:Ticket:0:followup',
    'rt:d:Ticket:abc:followup',
    'rt:d:Ticket:1:followup:',
    'rt:d:Ticket:1:followup:a:b',
] as $badKey) {
    check(DraftPurge::parseKey($badKey, 'rt:') === null, "parseKey ignores $badKey");
}

// --- Setup real Valkey ------------------------------------------------------------------
$port = (int) ($argv[1] ?? 6379);
$r = new RecordingValkey();
$r->connect('127.0.0.1', $port, 1.0);
$r->select(6);
$r->flushDB();
Valkey::$override = $r;
Config::$values = ['key_prefix' => 'rt:', 'draft_ttl_minutes' => '60'];
Settings::reset();

$now = 1_800_000_000;
$draftJson = static fn(int $updated): string => (string) json_encode([
    'writer'  => ['conn' => 'c1', 'id' => 1, 'name' => 'Alice'],
    'html'    => '<p>hello</p>',
    'private' => false,
    'updated' => $updated,
]);

// Expired v1 draft (90 min old) + fresh v1 draft (10 min old).
$r->set('rt:d:Ticket:42:followup', $draftJson($now - 90 * 60));
$r->set('rt:d:Ticket:42:task', $draftJson($now - 10 * 60));

// Expired v2 draft (120 min old) with dl: index, two di: images, and dil: image index.
$r->set('rt:d:Ticket:99:solution:d1', $draftJson($now - 120 * 60));
$r->hSet('rt:dl:Ticket:99', 'solution:d1', '1');
$r->hSet('rt:dl:Ticket:99', 'followup:d2', '1');
$r->set('rt:di:Ticket:99:solution:d1:0123456789abcdef', '{"mime":"image/png","data":"AAAA"}');
$r->set('rt:di:Ticket:99:solution:d1:fedcba9876543210', '{"mime":"image/jpeg","data":"BBBB"}');
$r->hSet('rt:dil:Ticket:99:solution:d1', '0123456789abcdef', '1');

// Fresh v2 draft (5 min old) with its own image and dil: index.
$r->set('rt:d:Ticket:99:followup:d2', $draftJson($now - 5 * 60));
$r->set('rt:di:Ticket:99:followup:d2:abcdef0123456789', '{"mime":"image/png","data":"CCCC"}');
$r->hSet('rt:dil:Ticket:99:followup:d2', 'abcdef0123456789', '1');

// Unrelated keys (must never be touched).
$r->set('rt:s:session1', 'keep');
$r->set('rt:d:Ticket:99:unknownkind', $draftJson($now - 999 * 60));

$purged = DraftPurge::purge(60, $now);
check($purged === 2, 'purged exactly 2 expired drafts (1 v1 + 1 v2)');

// v1 assertions.
check($r->exists('rt:d:Ticket:42:followup') === 0, 'expired v1 draft deleted');
check($r->exists('rt:d:Ticket:42:task') === 1, 'fresh v1 draft preserved');

// v2 assertions.
check($r->exists('rt:d:Ticket:99:solution:d1') === 0, 'expired v2 draft deleted');
check($r->hExists('rt:dl:Ticket:99', 'solution:d1') === false, 'expired v2 draft removed from dl: index');
check($r->hExists('rt:dl:Ticket:99', 'followup:d2') === true, 'fresh v2 draft kept in dl: index');
check($r->exists('rt:di:Ticket:99:solution:d1:0123456789abcdef') === 0, 'expired v2 image 1 deleted');
check($r->exists('rt:di:Ticket:99:solution:d1:fedcba9876543210') === 0, 'expired v2 image 2 deleted');
check($r->exists('rt:dil:Ticket:99:solution:d1') === 0, 'expired v2 dil: index deleted');

check($r->exists('rt:d:Ticket:99:followup:d2') === 1, 'fresh v2 draft preserved');
check($r->exists('rt:di:Ticket:99:followup:d2:abcdef0123456789') === 1, 'fresh v2 image preserved');
check($r->exists('rt:dil:Ticket:99:followup:d2') === 1, 'fresh v2 dil: index preserved');

// Unrelated keys.
check($r->exists('rt:s:session1') === 1, 'non-draft key untouched');
check($r->exists('rt:d:Ticket:99:unknownkind') === 1, 'malformed draft key untouched');

// Pub/sub notifications on rt:dc.
check(count($r->published) === 2, '2 change notifications published on rt:dc');
$decoded = [];
foreach ($r->published as $pub) {
    check($pub['channel'] === 'rt:dc', 'published on {prefix}dc');
    $msg = json_decode($pub['message'], true);
    $decoded[$msg['room'] . ':' . $msg['kind']] = $msg;
}
check(
    isset($decoded['Ticket:42:followup'])
        && $decoded['Ticket:42:followup']['op'] === 'changed'
        && $decoded['Ticket:42:followup']['draft_id'] === 'default'
        && $decoded['Ticket:42:followup']['from'] === 'glpi-cron',
    'v1 dc notification payload matches v1 and v2 schema'
);
check(
    isset($decoded['Ticket:99:solution'])
        && $decoded['Ticket:99:solution']['op'] === 'changed'
        && $decoded['Ticket:99:solution']['draft_id'] === 'd1'
        && $decoded['Ticket:99:solution']['from'] === 'glpi-cron',
    'v2 dc notification payload includes draft_id and op=changed'
);

// --- CronTask entry point & draft_ttl_minutes = 0 ---------------------------------------
$r->flushDB();
$r->published = [];
$r->set('rt:d:Ticket:5:followup:old', $draftJson(time() - 7200));

Config::$values = ['key_prefix' => 'rt:', 'draft_ttl_minutes' => '0'];
Settings::reset();
$task = new CronTask();
check(DraftPurge::cronDraftpurge($task) === 0, 'draft_ttl_minutes=0 returns 0');
check($task->volume === 0, 'draft_ttl_minutes=0 adds 0 volume');
check($r->exists('rt:d:Ticket:5:followup:old') === 1, 'draft_ttl_minutes=0 skips purge');

Config::$values = ['key_prefix' => 'rt:', 'draft_ttl_minutes' => '60'];
Settings::reset();
$task = new CronTask();
check(DraftPurge::cronDraftpurge($task) === 1, 'cronDraftpurge returns 1 when drafts purged');
check($task->volume === 1, 'cronDraftpurge adds purged count to task volume');
check($task->logs !== [], 'cronDraftpurge logs purged count');
check($r->exists('rt:d:Ticket:5:followup:old') === 0, 'cronDraftpurge deleted the expired draft');

$task2 = new CronTask();
check(DraftPurge::cronDraftpurge($task2) === 0, 'cronDraftpurge returns 0 when nothing to purge');
check($task2->volume === 0, 'cronDraftpurge adds 0 volume when nothing purged');

check(DraftPurge::cronInfo('draftpurge')['description'] !== '', 'cronInfo returns description');

// --- Fail-open when Valkey is unreachable -----------------------------------------------
$r->close();
Valkey::$override = null;
Valkey::reset();
Toolbox::$logs = [];
Config::$values = [
    'valkey_socket'     => '/tmp/rt-draft-purge-no-such.sock',
    'key_prefix'        => 'rt:',
    'draft_ttl_minutes' => '60',
];
Settings::reset();

check(DraftPurge::purge(60, $now) === null, 'purge returns null when Valkey unreachable');
$taskFail = new CronTask();
check(DraftPurge::cronDraftpurge($taskFail) === 0, 'cronDraftpurge fails open cleanly (returns 0)');
check($taskFail->volume === 0, 'cronDraftpurge adds 0 volume on Valkey failure');
check(count(Toolbox::$logs) === 1 && str_contains(Toolbox::$logs[0][1], 'Valkey unavailable'), 'Valkey failure logged once');

exit($GLOBALS['failures'] === 0 ? 0 : 1);
