<?php

/**
 * @license GPL-3.0-or-later
 */

namespace GlpiPlugin\Rtseed\Console;

use CommonITILActor;
use CommonITILValidation;
use Document;
use Document_Item;
use Entity;
use Glpi\Console\AbstractCommand;
use ITILFollowup;
use PendingReason;
use PendingReason_Item;
use Session;
use Symfony\Component\Console\Input\InputInterface;
use Symfony\Component\Console\Output\OutputInterface;
use Ticket;
use Ticket_User;
use TicketTask;
use User;

/**
 * Does, on a new ticket, what the bell announces beyond followups and assignments (tests
 * only): rt-alice made an observer, the status changed and changed back, a document
 * attached, a followup added and edited then another one, a task of hers with a planning
 * reminder due, the ticket put on hold with a reason, an approval asked of her two hours
 * ago in an entity that reminds after one hour. Each step is its own "request" (the
 * plugin's notifications are flushed after each), as when done from the web interface.
 * The slaalert task, run afterwards, adds the reminders. Prints "notify_ticket=<id>".
 */
final class NotifyCommand extends AbstractCommand
{
    protected function configure()
    {
        parent::configure();
        $this->setName('plugins:rtseed:notify');
        $this->setDescription('Does what the bell announces on a new ticket (tests only)');
    }

    private function step(string $what, mixed $ok): void
    {
        if ($ok === false || $ok === 0 || $ok === null) {
            // GLPI says why in the messages it keeps for the next page.
            $why = json_encode($_SESSION['MESSAGE_AFTER_REDIRECT'] ?? []);
            throw new \RuntimeException("Cannot $what: $why");
        }
        \GlpiPlugin\Realtime\Events::flush();
    }

    protected function execute(InputInterface $input, OutputInterface $output): int
    {
        global $DB;
        $alice = new User();
        $glpi = new User();
        if (!$alice->getFromDBbyName('rt-alice') || !$glpi->getFromDBbyName('glpi')) {
            throw new \RuntimeException('Run plugins:rtseed:seed first');
        }
        $aliceId = (int) $alice->getID();

        $ticket = new Ticket();
        $id = (int) Session::callAsSystem(static fn() => $ticket->add([
            'name'                => 'glpi-realtime e2e: notifications',
            'content'             => 'Item of the end-to-end tests.',
            'entities_id'         => 0,
            '_users_id_requester' => (int) $glpi->getID(),
        ]));
        $this->step('create the ticket', $id);

        $this->step('add an observer', Session::callAsSystem(static fn() => (new Ticket_User())->add(['tickets_id' => $id, 'users_id' => $aliceId, 'type' => CommonITILActor::OBSERVER])));

        // A status changed, then back before she looked: nothing new for her.
        // Without a profile, GLPI lets only an automatic action change it (as the mail
        // collector does).
        $_SESSION['glpicronuserrunning'] = 'cron_rtseed';
        $this->step('change the status', Session::callAsSystem(static fn() => $ticket->update(['id' => $id, 'status' => Ticket::WAITING])));
        $this->step('change the status back', Session::callAsSystem(static fn() => $ticket->update(['id' => $id, 'status' => Ticket::INCOMING])));
        unset($_SESSION['glpicronuserrunning']);

        // A document, then its link to the ticket (what GLPI does after an upload, which a
        // document created for an item requires).
        $doc = (int) Session::callAsSystem(static fn() => (new Document())->add(['name' => 'glpi-realtime e2e document', 'link' => 'https://glpi.example.org/doc', 'entities_id' => 0]));
        $this->step('attach a document', $doc > 0 ? Session::callAsSystem(static fn() => (new Document_Item())->add(['documents_id' => $doc, 'itemtype' => Ticket::class, 'items_id' => $id])) : false);

        $followup = new ITILFollowup();
        $fid = (int) Session::callAsSystem(static fn() => $followup->add(['itemtype' => Ticket::class, 'items_id' => $id, 'content' => 'First version.', 'is_private' => 0]));
        $this->step('add a followup', $fid);
        $this->step('edit the followup', Session::callAsSystem(static fn() => $followup->update(['id' => $fid, 'content' => 'Second version.'])));
        // Another one: with the first, unread, "2 new followups".
        $this->step('add another followup', Session::callAsSystem(static fn() => (new ITILFollowup())->add(['itemtype' => Ticket::class, 'items_id' => $id, 'content' => 'Another one.', 'is_private' => 0])));

        $task = (int) Session::callAsSystem(static fn() => (new TicketTask())->add(['tickets_id' => $id, 'content' => 'A task of rt-alice.', 'users_id_tech' => $aliceId]));
        $this->step('add a task', $task);
        // Her planning reminder of the task, due a minute ago (as GLPI's form sets it).
        $DB->insert('glpi_planningrecalls', [
            'itemtype' => TicketTask::class, 'items_id' => $task, 'users_id' => $aliceId,
            'before_time' => 0, 'when' => date('Y-m-d H:i:s', time() - 60),
        ]);

        // On hold with a reason, as GLPI's form does it: the reason and the status at once
        // (one request). Last: GLPI lifts the reason on any other change of status, and its
        // own task lifts a reason left on a ticket that is not on hold.
        $reason = (int) Session::callAsSystem(static fn() => (new PendingReason())->add(['name' => 'e2e: waiting for the supplier', 'entities_id' => 0, 'is_recursive' => 1]));
        $ticket->getFromDB($id);
        $_SESSION['glpicronuserrunning'] = 'cron_rtseed';
        $held = $reason > 0 && Session::callAsSystem(static fn() => PendingReason_Item::createForItem($ticket, [
            'pendingreasons_id' => $reason, 'followup_frequency' => 0, 'followups_before_resolution' => 0,
        ]) && $ticket->update(['id' => $id, 'status' => Ticket::WAITING]));
        unset($_SESSION['glpicronuserrunning']);
        $this->step('put it on hold with a reason', $held);

        // Approval asked of rt-alice two hours ago; the root entity reminds after an hour.
        $DB->update(Entity::getTable(), ['approval_reminder_repeat_interval' => HOUR_TIMESTAMP], ['id' => 0]);
        $DB->insert('glpi_ticketvalidations', [
            'tickets_id' => $id, 'entities_id' => 0, 'users_id' => (int) $glpi->getID(),
            'itemtype_target' => User::class, 'items_id_target' => $aliceId, 'users_id_validate' => $aliceId,
            'comment_submission' => 'Approve, please.', 'status' => CommonITILValidation::WAITING,
            'submission_date' => date('Y-m-d H:i:s', time() - 2 * HOUR_TIMESTAMP),
        ]);

        // Shared reading: a ticket rt-alice and rt-carol both observe.
        $carol = new User();
        $carol->getFromDBbyName('rt-carol');
        $shared = (int) Session::callAsSystem(static fn() => (new Ticket())->add([
            'name' => 'glpi-realtime e2e: shared reading', 'content' => 'Item of the end-to-end tests.',
            'entities_id' => 0, '_users_id_requester' => (int) $glpi->getID(),
        ]));
        $this->step('create the shared ticket', $shared);
        foreach ([$aliceId, (int) $carol->getID()] as $observer) {
            $this->step('add an observer', Session::callAsSystem(static fn() => (new Ticket_User())->add(['tickets_id' => $shared, 'users_id' => $observer, 'type' => CommonITILActor::OBSERVER])));
        }

        $output->writeln("notify_ticket=$id");
        $output->writeln("shared_ticket=$shared");
        return 0;
    }
}
