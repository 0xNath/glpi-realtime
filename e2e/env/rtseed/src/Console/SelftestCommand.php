<?php

/**
 * @license GPL-3.0-or-later
 */

namespace GlpiPlugin\Rtseed\Console;

use Glpi\Console\AbstractCommand;
use GlpiPlugin\Realtime\Access;
use GlpiPlugin\Realtime\GlpiDirectory;
use GlpiPlugin\Realtime\Inbox;
use GlpiPlugin\Realtime\InboxStore;
use GlpiPlugin\Realtime\Reads;
use GlpiPlugin\Realtime\SharedRead;
use Symfony\Component\Console\Input\InputInterface;
use Symfony\Component\Console\Output\OutputInterface;
use Ticket;
use User;

/**
 * The plugin's database code against GLPI's real schema, in seconds (tests only): what the
 * unit tests cannot reach (they have no database) and Playwright reaches slowly. Each case
 * works on rows it creates, and removes them. Prints "ok ..." / "FAIL ..."; fails if any
 * case fails. Run by e2e/env/up.sh.
 */
final class SelftestCommand extends AbstractCommand
{
    private int $failures = 0;
    private OutputInterface $out;

    protected function configure()
    {
        parent::configure();
        $this->setName('plugins:rtseed:selftest');
        $this->setDescription("Checks the realtime plugin's database code (tests only)");
    }

    private function check(bool $ok, string $label): void
    {
        $this->out->writeln(($ok ? 'ok   ' : 'FAIL ') . $label);
        $this->failures += $ok ? 0 : 1;
    }

    private function uid(string $login): int
    {
        $u = new User();
        if (!$u->getFromDBbyName($login)) {
            throw new \RuntimeException("Run plugins:rtseed:seed first ($login)");
        }
        return (int) $u->getID();
    }

    private function ticket(string $name): int
    {
        global $DB;
        $DB->insert('glpi_tickets', ['name' => "selftest: $name", 'content' => 'selftest', 'entities_id' => 0, 'status' => Ticket::INCOMING, 'date' => date('Y-m-d H:i:s'), 'date_creation' => date('Y-m-d H:i:s')]);
        return (int) $DB->insertId();
    }

    /** @param array<string, mixed> $f */
    private function notification(int $uid, int $ticket, string $event, string $channel = 'direct'): int
    {
        global $DB;
        $now = date('Y-m-d H:i:s');
        $DB->insert(Inbox::TABLE, ['users_id' => $uid, 'actor_users_id' => 0, 'itemtype' => 'Ticket', 'items_id' => $ticket, 'event' => $event, 'channel' => $channel, 'detail' => '', 'is_read' => 0, 'date_creation' => $now, 'date_mod' => $now]);
        return (int) $DB->insertId();
    }

    private function isRead(int $id): bool
    {
        global $DB;
        return (int) ($DB->request(['SELECT' => ['is_read'], 'FROM' => Inbox::TABLE, 'WHERE' => ['id' => $id]])->current()['is_read'] ?? 0) === 1;
    }

    protected function execute(InputInterface $input, OutputInterface $output): int
    {
        global $DB;
        $this->out = $output;
        $alice = $this->uid('rt-alice');
        $carol = $this->uid('rt-carol');
        $glpi = $this->uid('glpi');
        $tickets = [];
        $groups = [];
        $users = [];
        $profiles = [];
        $savedMode = SharedRead::stored(0);
        $savedInterval = $DB->request(['SELECT' => ['approval_reminder_repeat_interval'], 'FROM' => 'glpi_entities', 'WHERE' => ['id' => 0]])->current()['approval_reminder_repeat_interval'] ?? 0;
        $session = $_SESSION;
        try {
            // --- Reminders read every row, paged (none starved behind a fixed LIMIT) ----------
            $t = $tickets[] = $this->ticket('reminders');
            $n = 1005; // more than one page of the former LIMIT (1000)
            $now = date('Y-m-d H:i:s');
            for ($i = 0; $i < $n; $i++) {
                $DB->insert('glpi_tickettasks', ['tickets_id' => $t, 'content' => 'selftest', 'users_id' => $glpi, 'date' => $now, 'date_creation' => $now]);
                $DB->insert('glpi_planningrecalls', ['itemtype' => 'TicketTask', 'items_id' => (int) $DB->insertId(), 'users_id' => $alice, 'before_time' => 0, 'when' => date('Y-m-d H:i:s', time() - 60)]);
                $DB->insert('glpi_ticketvalidations', ['tickets_id' => $t, 'entities_id' => 0, 'users_id' => $glpi, 'itemtype_target' => 'User', 'items_id_target' => $alice, 'users_id_validate' => $alice, 'status' => \CommonITILValidation::WAITING, 'submission_date' => date('Y-m-d H:i:s', time() - 7200)]);
            }
            $DB->update('glpi_entities', ['approval_reminder_repeat_interval' => HOUR_TIMESTAMP], ['id' => 0]);
            $dir = new GlpiDirectory();
            $recalls = count(array_filter($dir->dueRecalls(time() - DAY_TIMESTAMP, time()), static fn($r) => $r['itemtype'] === 'Ticket' && $r['items_id'] === $t));
            $this->check($recalls === $n, "planning reminders: all $n due ones read (got $recalls)");
            $waiting = count(array_filter($dir->waitingValidations(), static fn($v) => $v['itemtype'] === 'Ticket' && $v['items_id'] === $t));
            $this->check($waiting === $n, "approval reminders: all $n waiting approvals read (got $waiting)");

            // --- Timeline: what is new since the last visit ------------------------------------
            $t = $tickets[] = $this->ticket('reads');
            $at = date('Y-m-d H:i:s', time() - 30);
            $DB->insert('glpi_groups', ['name' => 'selftest: task-group', 'entities_id' => 0, 'is_recursive' => 1, 'groups_id' => 0]);
            $taskGroup = $groups[] = (int) $DB->insertId();
            $DB->insert('glpi_groups_users', ['groups_id' => $taskGroup, 'users_id' => $alice]);
            $DB->insert('glpi_itilfollowups', ['itemtype' => 'Ticket', 'items_id' => $t, 'users_id' => $glpi, 'content' => 'public', 'is_private' => 0, 'date' => $at, 'date_creation' => $at]);
            $public = (int) $DB->insertId();
            $DB->insert('glpi_itilfollowups', ['itemtype' => 'Ticket', 'items_id' => $t, 'users_id' => $glpi, 'content' => 'private', 'is_private' => 1, 'date' => $at, 'date_creation' => $at]);
            $private = (int) $DB->insertId();
            $DB->insert('glpi_tickettasks', ['tickets_id' => $t, 'users_id' => $glpi, 'users_id_tech' => $carol, 'content' => 'public task', 'is_private' => 0, 'date' => $at, 'date_creation' => $at]);
            $publicTask = (int) $DB->insertId();
            $DB->insert('glpi_tickettasks', ['tickets_id' => $t, 'users_id' => $glpi, 'users_id_tech' => $carol, 'groups_id_tech' => $taskGroup, 'content' => 'private group task', 'is_private' => 1, 'date' => $at, 'date_creation' => $at]);
            $privateGroupTask = (int) $DB->insertId();
            $DB->insert('glpi_ticketvalidations', ['tickets_id' => $t, 'entities_id' => 0, 'users_id' => $glpi, 'itemtype_target' => 'User', 'items_id_target' => $alice, 'users_id_validate' => $alice, 'status' => \CommonITILValidation::WAITING, 'submission_date' => $at]);
            $validation = (int) $DB->insertId();
            $_SESSION['glpigroups'] = [$taskGroup];
            // Self-service with SEEPUBLIC followup and no task right: only the public followup.
            $_SESSION['glpiactiveprofile'] = ['interface' => 'helpdesk', 'followup' => \ITILFollowup::SEEPUBLIC, 'task' => 0, 'ticketvalidation' => 0];
            $keys = Reads::newEntries($alice, 'Ticket', $t, date('Y-m-d H:i:s', time() - 3600));
            $this->check($keys === ["ITILFollowup:$public"], 'self-service: only the public followup, not private entries, tasks nor approvals (' . json_encode($keys) . ')');
            // Without followup or task view rights at all: nothing leaked.
            $_SESSION['glpiactiveprofile'] = ['interface' => 'helpdesk', 'followup' => 0, 'task' => 0, 'ticketvalidation' => 0];
            $keys = Reads::newEntries($alice, 'Ticket', $t, date('Y-m-d H:i:s', time() - 3600));
            $this->check($keys === [], 'no followup/task rights: zero entry IDs leaked (' . json_encode($keys) . ')');
            // Central technician with private followup + public task only (no SEEPRIVATEGROUPS, no ticketvalidation):
            // sees followups and public task, NOT private group task or validations.
            $_SESSION['glpiactiveprofile'] = ['interface' => 'central', 'followup' => \ITILFollowup::SEEPRIVATE | \ITILFollowup::SEEPUBLIC, 'task' => \CommonITILTask::SEEPUBLIC, 'ticketvalidation' => 0];
            $keys = Reads::newEntries($alice, 'Ticket', $t, date('Y-m-d H:i:s', time() - 3600));
            $this->check(
                in_array("ITILFollowup:$private", $keys, true)
                    && in_array("TicketTask:$publicTask", $keys, true)
                    && !in_array("TicketTask:$privateGroupTask", $keys, true)
                    && !in_array("TicketValidation:$validation:validation-request", $keys, true),
                'technician without SEEPRIVATEGROUPS/ticketvalidation: private group task and validations hidden (' . json_encode($keys) . ')'
            );
            // Central technician with SEEPRIVATEGROUPS and ticketvalidation right: sees private group task and validations too.
            $_SESSION['glpiactiveprofile'] = ['interface' => 'central', 'followup' => \ITILFollowup::SEEPRIVATE | \ITILFollowup::SEEPUBLIC, 'task' => \CommonITILTask::SEEPUBLIC | \CommonITILTask::SEEPRIVATEGROUPS, 'ticketvalidation' => \TicketValidation::VALIDATEINCIDENT];
            $keys = Reads::newEntries($alice, 'Ticket', $t, date('Y-m-d H:i:s', time() - 3600));
            $this->check(
                in_array("TicketTask:$privateGroupTask", $keys, true)
                    && in_array("TicketValidation:$validation:validation-request", $keys, true),
                'technician with SEEPRIVATEGROUPS and ticketvalidation: private group task and validations included (' . json_encode($keys) . ')'
            );
            // A visit recorded in the second an entry was written (the live timeline showed it):
            // not new again.
            $keys = Reads::newEntries($alice, 'Ticket', $t, $at);
            $this->check(!in_array("ITILFollowup:$public", $keys, true), 'an entry from the second of the last visit is not new again (seen live)');

            // --- Shared reading ------------------------------------------------------------------
            SharedRead::store(0, SharedRead::SHARED);
            $_SESSION['glpiID'] = $alice;
            $_SESSION['glpiactive_entity'] = 0;
            $_SESSION['glpiactiveentities'] = [0 => 0];
            $_SESSION['glpiactiveprofile'] = ['interface' => 'central', 'ticket' => Ticket::READALL];
            $t = $tickets[] = $this->ticket('shared');
            $mine = $this->notification($alice, $t, Inbox::COMMENTED);
            $hers = $this->notification($carol, $t, Inbox::COMMENTED);
            $assigned = $this->notification($carol, $t, Inbox::ASSIGNED, 'direct');
            InboxStore::markRead($alice, $mine);
            $this->check($this->isRead($hers), 'shared: Alice reads a followup notification, Carol\'s is read too');
            $later = $this->notification($carol, $t, Inbox::COMMENTED);
            InboxStore::markRead($alice, $mine); // already read: another tab, a retry
            $this->check(!$this->isRead($later), 'shared: reading an already read notification again shares nothing');
            // Without READ access on the item, marking one's own stale row read does not propagate.
            $_SESSION['glpiactiveprofile'] = ['interface' => 'central', 'ticket' => 0];
            $stale = $this->notification($alice, $t, Inbox::COMMENTED);
            InboxStore::markRead($alice, $stale);
            $this->check($this->isRead($stale) && !$this->isRead($later), 'shared: without READ access, marking a notification read does not propagate');
            $_SESSION['glpiactiveprofile'] = ['interface' => 'central', 'ticket' => Ticket::READALL];
            // Both assigned to it: Alice opens the item, Carol's "assigned to you" stays hers.
            $this->notification($alice, $t, Inbox::ASSIGNED, 'direct');
            $this->notification($alice, $t, Inbox::COMMENTED); // the same followup as Carol's $later
            InboxStore::markItemRead($alice, 'Ticket', $t);
            $this->check(!$this->isRead($assigned), 'shared: Alice opens an item both are assigned to, Carol\'s "assigned to you" stays hers');
            $this->check($this->isRead($later), 'shared: and the followup notification Alice had too is read for Carol');

            // --- Group actors: members, subgroups, inactive users ---------------------------------
            $DB->insert('glpi_groups', ['name' => 'selftest: parent', 'entities_id' => 0, 'is_recursive' => 1, 'recursive_membership' => 1, 'groups_id' => 0]);
            $parent = $groups[] = (int) $DB->insertId();
            $DB->insert('glpi_groups', ['name' => 'selftest: child', 'entities_id' => 0, 'is_recursive' => 1, 'groups_id' => $parent]);
            $child = $groups[] = (int) $DB->insertId();
            $DB->insert('glpi_users', ['name' => 'rt-selftest-inactive', 'is_active' => 0]);
            $inactive = $users[] = (int) $DB->insertId();
            $DB->insert('glpi_groups_users', ['groups_id' => $child, 'users_id' => $carol]);
            $DB->insert('glpi_groups_users', ['groups_id' => $parent, 'users_id' => $alice]);
            $DB->insert('glpi_groups_users', ['groups_id' => $parent, 'users_id' => $inactive]);
            $t = $tickets[] = $this->ticket('group actors');
            $DB->insert('glpi_groups_tickets', ['tickets_id' => $t, 'groups_id' => $parent, 'type' => \CommonITILActor::ASSIGN]);
            $DB->insert('glpi_tickets_users', ['tickets_id' => $t, 'users_id' => $alice, 'type' => \CommonITILActor::REQUESTER]);
            $dir = new GlpiDirectory();
            $actors = $dir->actors('Ticket', $t);
            $this->check(($actors[$carol] ?? null) === ['channel' => 'group', 'types' => [\CommonITILActor::ASSIGN]], 'group actors: a member of a subgroup of the assigned group (recursive membership) is reached as a group member (' . json_encode($actors[$carol] ?? null) . ')');
            $types = $actors[$alice]['types'] ?? [];
            sort($types);
            $this->check(($actors[$alice]['channel'] ?? null) === 'direct' && $types === [\CommonITILActor::REQUESTER, \CommonITILActor::ASSIGN], 'group actors: the requester, also in the group, stays direct with both roles (' . json_encode($actors[$alice] ?? null) . ')');
            $this->check(!isset($actors[$inactive]), 'group actors: an inactive member is left out');
            $this->check($dir->hasAssignee('Ticket', $t), 'group actors: a group assigned counts as an assignee');
            $members = $dir->groupMembers($parent);
            sort($members);
            $expected = [$alice, $carol];
            sort($expected);
            $this->check($members === $expected, 'group actors: groupMembers lists the active members, subgroups included (' . json_encode($members) . ')');
            $DB->update('glpi_groups', ['recursive_membership' => 0], ['id' => $parent]);
            $this->check(!isset($dir->actors('Ticket', $t)[$carol]), 'group actors: without recursive membership, the subgroup\'s members are not reached');

            // --- The right to use the plugin (Access): profiles with and without it --------
            $DB->insert('glpi_profiles', ['name' => 'selftest: without realtime', 'interface' => 'central']);
            $without = $profiles[] = (int) $DB->insertId();
            $DB->insert('glpi_profiles', ['name' => 'selftest: with realtime', 'interface' => 'central']);
            $with = $profiles[] = (int) $DB->insertId();
            $DB->insert('glpi_profilerights', ['profiles_id' => $without, 'name' => Access::RIGHT, 'rights' => 0]);
            $DB->insert('glpi_profilerights', ['profiles_id' => $with, 'name' => Access::RIGHT, 'rights' => Access::USE]);
            $DB->insert('glpi_users', ['name' => 'rt-selftest-without', 'is_active' => 1]);
            $nope = $users[] = (int) $DB->insertId();
            $DB->insert('glpi_users', ['name' => 'rt-selftest-both', 'is_active' => 1]);
            $both = $users[] = (int) $DB->insertId();
            $DB->insert('glpi_profiles_users', ['users_id' => $nope, 'profiles_id' => $without, 'entities_id' => 0]);
            $DB->insert('glpi_profiles_users', ['users_id' => $both, 'profiles_id' => $without, 'entities_id' => 0]);
            $DB->insert('glpi_profiles_users', ['users_id' => $both, 'profiles_id' => $with, 'entities_id' => 0]);
            $got = (new GlpiDirectory())->withAccess([$alice, $nope, $both]);
            sort($got);
            $expected = [$alice, $both];
            sort($expected);
            $this->check($got === $expected, 'access: notified users are those with a profile that has the right (' . json_encode($got) . ')');
            $_SESSION['glpiID'] = $nope;
            $_SESSION['glpiactiveprofile'] = ['id' => $without, 'interface' => 'central'];
            Access::reset();
            $this->check(!Access::allowed(), 'access: read from the active profile (without the right)');
            $_SESSION['glpiactiveprofile'] = ['id' => $with, 'interface' => 'central'];
            $this->check(Access::allowed(), 'access: ... (with it)');
            Access::reset();

            // --- Daily purge (inboxpurge): what goes, what stays -------------------------------
            $_SESSION = $session;
            $t = $tickets[] = $this->ticket('purge');
            $ago = static fn(int $days): string => date('Y-m-d H:i:s', time() - $days * DAY_TIMESTAMP - 60);
            $row = function (int $uid, int $read, string $created, string $modified) use ($t): int {
                global $DB;
                $DB->insert(Inbox::TABLE, ['users_id' => $uid, 'actor_users_id' => 0, 'itemtype' => 'Ticket', 'items_id' => $t, 'event' => Inbox::COMMENTED, 'channel' => 'direct', 'detail' => '', 'is_read' => $read, 'date_creation' => $created, 'date_mod' => $modified]);
                return (int) $DB->insertId();
            };
            $DB->insert('glpi_users', ['name' => 'rt-selftest-purge-inactive', 'is_active' => 0]);
            $gone = $users[] = (int) $DB->insertId();
            $DB->insert('glpi_users', ['name' => 'rt-selftest-purge-deleted', 'is_active' => 1, 'is_deleted' => 1]);
            $deleted = $users[] = (int) $DB->insertId();
            $rows = [
                'read 31 days ago'                  => [$row($alice, 1, $ago(40), $ago(31)), false],
                'read 29 days ago'                  => [$row($alice, 1, $ago(40), $ago(29)), true],
                'unread, written 181 days ago'      => [$row($alice, 0, $ago(181), $ago(181)), false],
                'unread, written 179 days ago'      => [$row($alice, 0, $ago(179), $ago(179)), true],
                'unread, of an inactive user'       => [$row($gone, 0, $ago(0), $ago(0)), false],
                'unread, of a deleted user'         => [$row($deleted, 0, $ago(0), $ago(0)), false],
                'unread, of an active user, recent' => [$row($carol, 0, $ago(0), $ago(0)), true],
            ];
            $visit = function (int $uid, string $at) use ($t): int {
                global $DB;
                $DB->insert(Reads::TABLE, ['users_id' => $uid, 'itemtype' => 'Ticket', 'items_id' => $t, 'date_read' => $at]);
                return (int) $DB->insertId();
            };
            $visits = [
                'visit 181 days ago' => [$visit($alice, $ago(Reads::KEEP_DAYS + 1)), false],
                'visit 179 days ago' => [$visit($carol, $ago(Reads::KEEP_DAYS - 1)), true],
            ];
            $cron = new \CronTask();
            $this->check($cron->getFromDBbyName(Inbox::class, 'inboxpurge'), 'purge: the inboxpurge task is registered');
            $cron->fields['param'] = 30; // days a read notification is kept (the default)
            $this->check(Inbox::cronInboxpurge($cron) === 1, 'purge: the task reports it ran');
            $left = static fn(string $table, int $id): bool => count($DB->request(['SELECT' => ['id'], 'FROM' => $table, 'WHERE' => ['id' => $id]])) === 1;
            foreach ($rows as $label => [$id, $kept]) {
                $this->check($left(Inbox::TABLE, $id) === $kept, "purge: notification $label " . ($kept ? 'kept' : 'purged'));
            }
            foreach ($visits as $label => [$id, $kept]) {
                $this->check($left(Reads::TABLE, $id) === $kept, "purge: $label " . ($kept ? 'kept' : 'purged'));
            }
        } finally {
            $_SESSION = $session;
            foreach ($profiles as $p) {
                $DB->delete('glpi_profiles_users', ['profiles_id' => $p]);
                $DB->delete('glpi_profilerights', ['profiles_id' => $p]);
                $DB->delete('glpi_profiles', ['id' => $p]);
            }
            SharedRead::store(0, $savedMode === SharedRead::INHERIT ? SharedRead::USER : $savedMode);
            $DB->update('glpi_entities', ['approval_reminder_repeat_interval' => $savedInterval], ['id' => 0]);
            foreach ($groups as $g) {
                $DB->delete('glpi_groups_users', ['groups_id' => $g]);
                $DB->delete('glpi_groups_tickets', ['groups_id' => $g]);
            }
            foreach (array_reverse($groups) as $g) {
                $DB->delete('glpi_groups', ['id' => $g]);
            }
            foreach ($users as $u) {
                $DB->delete('glpi_users', ['id' => $u]);
            }
            foreach ($tickets as $t) {
                $DB->delete('glpi_tickets_users', ['tickets_id' => $t]);
                foreach ($DB->request(['SELECT' => ['id'], 'FROM' => 'glpi_tickettasks', 'WHERE' => ['tickets_id' => $t]]) as $task) {
                    $DB->delete('glpi_planningrecalls', ['itemtype' => 'TicketTask', 'items_id' => (int) $task['id']]);
                }
                $DB->delete('glpi_tickettasks', ['tickets_id' => $t]);
                $DB->delete('glpi_ticketvalidations', ['tickets_id' => $t]);
                $DB->delete('glpi_itilfollowups', ['itemtype' => 'Ticket', 'items_id' => $t]);
                $DB->delete(Inbox::TABLE, ['itemtype' => 'Ticket', 'items_id' => $t]);
                $DB->delete(Reads::TABLE, ['itemtype' => 'Ticket', 'items_id' => $t]);
                $DB->delete('glpi_tickets', ['id' => $t]);
            }
        }
        $output->writeln($this->failures === 0 ? 'selftest: all passed' : "selftest: {$this->failures} failed");
        return $this->failures === 0 ? 0 : 1;
    }
}
