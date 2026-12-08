<?php

/**
 * One solution at a time, enforced in GLPI (pre_item_add on ITILSolution).
 * php -d extension=igbinary -d extension=redis plugin/tests/solution_test.php
 */

declare(strict_types=1);

require __DIR__ . '/bootstrap.php';

use GlpiPlugin\Realtime\SolutionGuard;

$existing = 0;
$locks = [];
$log = [];
SolutionGuard::$counter = static function (string $type, int $id) use (&$existing) {
    return $existing;
};
SolutionGuard::$mutex = static function (string $name, bool $take) use (&$locks, &$log) {
    $log[] = ($take ? 'take ' : 'release ') . $name;
    if ($take) {
        $locks[$name] = true;
    } else {
        unset($locks[$name]);
    }
    return true;
};

$s = new ITILSolution();
$s->input = ['itemtype' => 'Ticket', 'items_id' => 5, 'content' => 'fixed'];
SolutionGuard::onPreAdd($s);
check(is_array($s->input) && $locks === ['glpi_rt_solution_Ticket_5' => true], 'first solution: allowed, item locked until it is stored');
$s->fields = ['itemtype' => 'Ticket', 'items_id' => 5];
SolutionGuard::onAdd($s);
check($locks === [], 'released once stored');

$existing = 1; // the first one is now in the database
$s2 = new ITILSolution();
$s2->input = ['itemtype' => 'Ticket', 'items_id' => 5, 'content' => 'me too'];
SolutionGuard::onPreAdd($s2);
check($s2->input === false, 'second solution refused while one is pending or accepted');
check(Session::$messages !== [] && Session::$messages[0][1] === ERROR, 'the user is told why');
check($locks === [], 'lock released on refusal');

$existing = 0; // the previous one was refused
$s3 = new ITILSolution();
$s3->input = ['itemtype' => 'Ticket', 'items_id' => 5];
SolutionGuard::onPreAdd($s3);
check(is_array($s3->input), 'a refused solution can be replaced');
SolutionGuard::releaseAll();
check($locks === [], 'end of request releases whatever is left');

$other = new ITILFollowup();
$other->input = ['itemtype' => 'Ticket', 'items_id' => 5];
$before = count($log);
SolutionGuard::onPreAdd($other);
SolutionGuard::onPreAdd(new ITILSolution()); // no input
check(count($log) === $before, 'other items and incomplete input untouched');

// The database lock itself fails (connection lost, no GET_LOCK): the solution goes through,
// the failure is logged; a lock that cannot be released is left to MariaDB.
SolutionGuard::$mutex = static function (string $name, bool $take): bool {
    throw new RuntimeException('lock unavailable');
};
Toolbox::$logs = [];
$s5 = new ITILSolution();
$s5->input = ['itemtype' => 'Ticket', 'items_id' => 8];
SolutionGuard::onPreAdd($s5);
check(is_array($s5->input), 'guard broken: the solution is not blocked');
check(str_contains(Toolbox::$logs[0][1] ?? '', 'solution guard: lock unavailable'), 'and the failure is logged');
// Taken, then the release fails: no error reaches GLPI.
$taken = false;
SolutionGuard::$mutex = static function (string $name, bool $take) use (&$taken): bool {
    if ($take) {
        return $taken = true;
    }
    throw new RuntimeException('connection gone');
};
$s6 = new ITILSolution();
$s6->input = ['itemtype' => 'Ticket', 'items_id' => 9];
SolutionGuard::onPreAdd($s6);
$s6->fields = ['itemtype' => 'Ticket', 'items_id' => 9];
SolutionGuard::onAdd($s6);
check($taken && is_array($s6->input), 'release failure swallowed');

// If counting existing solutions throws after GET_LOCK was acquired, the lock must be released immediately.
$locks = [];
SolutionGuard::$mutex = static function (string $name, bool $take) use (&$locks): bool {
    if ($take) {
        $locks[$name] = true;
    } else {
        unset($locks[$name]);
    }
    return true;
};
SolutionGuard::$counter = static function (): int {
    throw new RuntimeException('db timeout');
};
$s7 = new ITILSolution();
$s7->input = ['itemtype' => 'Ticket', 'items_id' => 10];
SolutionGuard::onPreAdd($s7);
check($locks === [] && is_array($s7->input), 'exception during existing() releases GET_LOCK immediately');

// --- Real SolutionGuard::existing() against reopened vs solved/waiting items ---
/** @var list<array{itemtype: string, items_id: int, status: int}> $solutionRows */
$solutionRows = [];
function countElementsInTable(string $table, array $criteria): int
{
    global $solutionRows;
    if ($table !== 'glpi_itilsolutions') {
        return 0;
    }
    $count = 0;
    foreach ($solutionRows as $row) {
        if ($row['itemtype'] !== ($criteria['itemtype'] ?? '') || $row['items_id'] !== (int) ($criteria['items_id'] ?? 0)) {
            continue;
        }
        if (isset($criteria['status']) && $row['status'] !== (int) $criteria['status']) {
            continue;
        }
        if (isset($criteria['NOT']['status']) && $row['status'] === (int) $criteria['NOT']['status']) {
            continue;
        }
        $count++;
    }
    return $count;
}

SolutionGuard::$counter = null;

// 1. Reopened Ticket with historical ACCEPTED solution: must allow proposing a new solution.
CommonITILObject::$statuses[Ticket::class][50] = CommonITILObject::ASSIGNED;
$solutionRows = [['itemtype' => 'Ticket', 'items_id' => 50, 'status' => CommonITILValidation::ACCEPTED]];
$reopenedTicket = new ITILSolution();
$reopenedTicket->input = ['itemtype' => 'Ticket', 'items_id' => 50, 'content' => 'second fix'];
SolutionGuard::onPreAdd($reopenedTicket);
check(is_array($reopenedTicket->input), 'reopened ticket with historical ACCEPTED solution can be solved again');
SolutionGuard::releaseAll();

// 2. Reopened Change with historical ACCEPTED solution: must allow proposing a new solution.
CommonITILObject::$statuses[Change::class][51] = CommonITILObject::ASSIGNED;
$solutionRows = [['itemtype' => 'Change', 'items_id' => 51, 'status' => CommonITILValidation::ACCEPTED]];
$reopenedChange = new ITILSolution();
$reopenedChange->input = ['itemtype' => 'Change', 'items_id' => 51, 'content' => 'new change solution'];
SolutionGuard::onPreAdd($reopenedChange);
check(is_array($reopenedChange->input), 'reopened change with historical ACCEPTED solution can be solved again');
SolutionGuard::releaseAll();

// 3. Open Ticket with a WAITING solution: must still block concurrent/duplicate solutions.
CommonITILObject::$statuses[Ticket::class][52] = CommonITILObject::ASSIGNED;
$solutionRows = [['itemtype' => 'Ticket', 'items_id' => 52, 'status' => CommonITILValidation::WAITING]];
$waitingTicket = new ITILSolution();
$waitingTicket->input = ['itemtype' => 'Ticket', 'items_id' => 52, 'content' => 'duplicate'];
SolutionGuard::onPreAdd($waitingTicket);
check($waitingTicket->input === false && $locks === [], 'open ticket with WAITING solution is still blocked');

// 4. Solved Change with an ACCEPTED solution (concurrent double-submit on Change/Problem or autoclose=0): must block.
CommonITILObject::$statuses[Change::class][53] = CommonITILObject::SOLVED;
$solutionRows = [['itemtype' => 'Change', 'items_id' => 53, 'status' => CommonITILValidation::ACCEPTED]];
$solvedChange = new ITILSolution();
$solvedChange->input = ['itemtype' => 'Change', 'items_id' => 53, 'content' => 'duplicate change'];
SolutionGuard::onPreAdd($solvedChange);
check($solvedChange->input === false && $locks === [], 'solved change with ACCEPTED solution blocks duplicate submission');

// 5. Solved Ticket with only a REFUSED solution: allowed.
CommonITILObject::$statuses[Ticket::class][54] = CommonITILObject::SOLVED;
$solutionRows = [['itemtype' => 'Ticket', 'items_id' => 54, 'status' => CommonITILValidation::REFUSED]];
$refusedOnly = new ITILSolution();
$refusedOnly->input = ['itemtype' => 'Ticket', 'items_id' => 54, 'content' => 'replacement'];
SolutionGuard::onPreAdd($refusedOnly);
check(is_array($refusedOnly->input), 'refused-only historical solution does not block');
SolutionGuard::releaseAll();

// 6. Closed Ticket (e.g. autoclose_delay=0) with an ACCEPTED solution: must block duplicate submission.
CommonITILObject::$statuses[Ticket::class][55] = CommonITILObject::CLOSED;
$solutionRows = [['itemtype' => 'Ticket', 'items_id' => 55, 'status' => CommonITILValidation::ACCEPTED]];
$closedTicket = new ITILSolution();
$closedTicket->input = ['itemtype' => 'Ticket', 'items_id' => 55, 'content' => 'duplicate autoclose'];
SolutionGuard::onPreAdd($closedTicket);
check($closedTicket->input === false && $locks === [], 'closed ticket with ACCEPTED solution blocks duplicate submission');

exit($GLOBALS['failures'] === 0 ? 0 : 1);
