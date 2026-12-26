<?php

/**
 * @license GPL-3.0-or-later
 */

namespace GlpiPlugin\Rtseed\Console;

use Glpi\Console\AbstractCommand;
use Group;
use Group_User;
use Profile;
use Profile_User;
use Session;
use Symfony\Component\Console\Input\InputInterface;
use Symfony\Component\Console\Input\InputOption;
use Symfony\Component\Console\Output\OutputInterface;
use Change;
use Computer;
use Problem;
use Project;
use ProjectTask;
use Ticket;
use User;

/**
 * Creates (or resets) the e2e accounts and ticket, as e2e/README.md describes them:
 * rt-alice (Technician), rt-bob (Super-Admin, also Technician), rt-carol (Technician and
 * Self-Service), the groups rt-pilot (rt-alice, rt-bob) and rt-tribunal (rt-alice, rt-carol,
 * assignable), and the items of the tests (tickets, a change, a problem), requested by
 * "glpi", which Self-Service users do not see. Prints "<key>=<id>" for each.
 */
final class SeedCommand extends AbstractCommand
{
    protected function configure()
    {
        parent::configure();
        $this->setName('plugins:rtseed:seed');
        $this->setDescription('Creates the e2e accounts and ticket (tests only)');
        foreach (['alice', 'bob', 'carol'] as $who) {
            $this->addOption("$who-password", null, InputOption::VALUE_REQUIRED);
        }
    }

    private function profile(string $name): int
    {
        $p = new Profile();
        if (!$p->getFromDBByCrit(['name' => $name])) {
            throw new \RuntimeException("No profile named $name");
        }
        return (int) $p->getID();
    }

    /** @param list<string> $profiles the first one is the default */
    private function user(string $login, string $firstname, string $realname, string $password, array $profiles): int
    {
        $user = new User();
        $input = ['name' => $login, 'firstname' => $firstname, 'realname' => $realname, 'password' => $password, 'password2' => $password, 'is_active' => 1];
        if ($user->getFromDBbyName($login)) {
            $id = (int) $user->getID();
            $user->update(['id' => $id] + $input);
        } else {
            $id = (int) $user->add($input);
        }
        if ($id <= 0) {
            throw new \RuntimeException("Cannot create $login");
        }
        $pu = new Profile_User();
        $pu->deleteByCriteria(['users_id' => $id], true);
        foreach ($profiles as $name) {
            $pu->add(['users_id' => $id, 'profiles_id' => $this->profile($name), 'entities_id' => 0, 'is_recursive' => 1]);
        }
        $user->update(['id' => $id, 'profiles_id' => $this->profile($profiles[0])]);
        return $id;
    }

    protected function execute(InputInterface $input, OutputInterface $output): int
    {
        $passwords = [];
        foreach (['alice', 'bob', 'carol'] as $who) {
            $passwords[$who] = (string) $input->getOption("$who-password");
            if ($passwords[$who] === '') {
                throw new \InvalidArgumentException("--$who-password is required");
            }
        }
        // GLPI 12.0.4+ / 13 filters ITIL actors (CommonITILObject::removeActorChangesNotAllowed /
        // removeIneligibleActors) when CLI commands run without a logged-in user unless right
        // checks are explicitly bypassed via Session::callAsSystem().
        Session::callAsSystem(function () use ($passwords, $output): void {
            $this->seed($passwords, $output);
        });
        return 0;
    }

    /** @param array<string, string> $passwords */
    private function seed(array $passwords, OutputInterface $output): void
    {
        $alice = $this->user('rt-alice', 'Alice', 'Martin', $passwords['alice'], ['Technician']);
        $bob = $this->user('rt-bob', 'Bob', 'Durand', $passwords['bob'], ['Super-Admin', 'Technician']);
        $carol = $this->user('rt-carol', 'Carol', 'Petit', $passwords['carol'], ['Technician', 'Self-Service']);
        // Pilot group for allowed_groups E2E coverage: includes rt-alice and rt-bob, excludes rt-carol.
        // tribunal.spec.ts relies on it having no overdue ticket assigned (rt-bob consents
        // there and must stay out of rt-alice's match): never give it one.
        $group = new Group();
        if ($group->getFromDBByCrit(['name' => 'rt-pilot'])) {
            $pilotGroupId = (int) $group->getID();
        } else {
            $pilotGroupId = (int) $group->add(['name' => 'rt-pilot', 'entities_id' => 0, 'is_recursive' => 1]);
        }
        if ($pilotGroupId <= 0) {
            throw new \RuntimeException('Cannot create rt-pilot group');
        }
        $gu = new Group_User();
        $gu->deleteByCriteria(['groups_id' => $pilotGroupId], true);
        foreach ([$alice, $bob] as $uid) {
            $gu->add(['groups_id' => $pilotGroupId, 'users_id' => $uid]);
        }
        // SLA Tribunal (tribunal.spec.ts): a group tickets can be assigned to, shared by
        // rt-alice and rt-carol only (rt-bob plays no match).
        if ($group->getFromDBByCrit(['name' => 'rt-tribunal'])) {
            $tribunalGroupId = (int) $group->getID();
            $group->update(['id' => $tribunalGroupId, 'is_assign' => 1]);
        } else {
            $tribunalGroupId = (int) $group->add(['name' => 'rt-tribunal', 'entities_id' => 0, 'is_recursive' => 1, 'is_assign' => 1]);
        }
        if ($tribunalGroupId <= 0) {
            throw new \RuntimeException('Cannot create rt-tribunal group');
        }
        $gu->deleteByCriteria(['groups_id' => $tribunalGroupId], true);
        foreach ([$alice, $carol] as $uid) {
            $gu->add(['groups_id' => $tribunalGroupId, 'users_id' => $uid]);
        }
        $output->writeln("tribunal_group=$tribunalGroupId");

        // Data of the plugin, which upgrades must keep: rt-carol's notification preferences.
        // (Upgrade tests seed an older plugin, where Inbox kept the preferences.)
        if (class_exists(\GlpiPlugin\Realtime\InboxPreferences::class)) {
            \GlpiPlugin\Realtime\InboxPreferences::save($carol, ['sound_ended' => true]);
        } elseif (class_exists(\GlpiPlugin\Realtime\Inbox::class)) {
            \GlpiPlugin\Realtime\Inbox::savePreferences($carol, ['sound_ended' => true]);
        }

        $glpi = new User();
        $glpi->getFromDBbyName('glpi');
        $requester = (int) $glpi->getID();
        // Requested by "glpi": Self-Service users (rt-carol's second profile) do not see them.
        $items = [
            'ticket'          => [Ticket::class, 'glpi-realtime e2e'],
            'assign_ticket'   => [Ticket::class, 'glpi-realtime e2e: assign to me'],
            // Assigned to rt-alice, so that she may solve it.
            'solution_ticket' => [Ticket::class, 'glpi-realtime e2e: one solution', ['_users_id_assign' => $alice]],
            // Assigned to rt-alice, due in 30 minutes when seeded: her bell warns her (slaalert task).
            'sla_ticket'      => [Ticket::class, 'glpi-realtime e2e: due soon', ['_users_id_assign' => $alice]],
            'change'          => [Change::class, 'glpi-realtime e2e change'],
            'problem'         => [Problem::class, 'glpi-realtime e2e problem'],
        ];
        foreach ($items as $key => [$class, $name]) {
            $extra = $items[$key][2] ?? [];
            $item = new $class();
            $id = (int) $item->add($extra + [
                'name'                => $name,
                'content'             => 'Item of the end-to-end tests.',
                'entities_id'         => 0,
                '_users_id_requester' => $requester,
            ]);
            if ($id <= 0) {
                throw new \RuntimeException("Cannot create the $key");
            }
            if (isset($extra['_users_id_assign'])) {
                $assigned = new $class();
                $assigned->getFromDB($id);
                $uids = array_map(static fn($a) => (int) ($a['users_id'] ?? 0), $assigned->getUsers(\CommonITILActor::ASSIGN));
                if (!in_array((int) $extra['_users_id_assign'], $uids, true)) {
                    throw new \RuntimeException("GLPI dropped _users_id_assign on $key ($class $id)");
                }
            }
            if ($key === 'sla_ticket') {
                // GLPI ignores a time to resolve given at creation without an SLA: set after
                // (the state its form leaves, which needs a session with the SLM right). The
                // slaalert task, run once by up.sh, alerts rt-alice; nothing runs it again
                // (plugins:rtseed:freeze), so her alert stays "soon" once this time has passed.
                global $DB;
                $DB->update(Ticket::getTable(), ['time_to_resolve' => date('Y-m-d H:i:s', time() + 1800)], ['id' => $id]);
            }
            $output->writeln("$key=$id");
        }

        // Items other than tickets, changes and problems: presence and the fields lock.
        $computer = (int) (new Computer())->add(['name' => 'glpi-realtime e2e computer', 'entities_id' => 0]);
        $project = (int) (new Project())->add(['name' => 'glpi-realtime e2e project', 'entities_id' => 0, 'content' => 'Project of the end-to-end tests.']);
        $task = (int) (new ProjectTask())->add(['name' => 'glpi-realtime e2e project task', 'projects_id' => $project, 'entities_id' => 0]);
        foreach (['computer' => $computer, 'project' => $project, 'project_task' => $task] as $key => $id) {
            if ($id <= 0) {
                throw new \RuntimeException("Cannot create the $key");
            }
            $output->writeln("$key=$id");
        }
    }
}
