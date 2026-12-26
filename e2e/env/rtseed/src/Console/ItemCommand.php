<?php

/**
 * @license GPL-3.0-or-later
 */

namespace GlpiPlugin\Rtseed\Console;

use Change;
use CommonITILObject;
use Computer;
use Glpi\Console\AbstractCommand;
use Group;
use ITILFollowup;
use Problem;
use Project;
use ProjectTask;
use Session;
use Symfony\Component\Console\Input\InputInterface;
use Symfony\Component\Console\Input\InputOption;
use Symfony\Component\Console\Output\OutputInterface;
use Ticket;
use User;

/**
 * Creates one item of an end-to-end test (tests only), so that each test owns its items
 * and tests can run in parallel: a ticket, change or problem requested by "glpi" (which
 * Self-Service users do not see), with the given users assigned or observing and,
 * optionally, a followup by nobody (as the mail collector adds one); or a computer,
 * project or project task. Prints "id=<id>". With --purge, purges items of a test instead
 * (a project task with its project): nothing piles up in the bells run after run.
 *
 * SLA Tribunal (tribunal.spec.ts): --group-assign assigns a group to the ticket, --overdue
 * makes its time to resolve past, earlier than that of any ticket made before (so the
 * tribunal picks the newest test's ticket, whatever an earlier failed run left behind).
 * --assignees Ticket:<id> prints "assign=<login>,..." (the users assigned to the ticket).
 */
final class ItemCommand extends AbstractCommand
{
    private const TYPES = [
        'Ticket' => Ticket::class, 'Change' => Change::class, 'Problem' => Problem::class,
        'Computer' => Computer::class, 'Project' => Project::class, 'ProjectTask' => ProjectTask::class,
    ];

    protected function configure()
    {
        parent::configure();
        $this->setName('plugins:rtseed:item');
        $this->setDescription('Creates an item of an end-to-end test (tests only)');
        $this->addOption('type', null, InputOption::VALUE_REQUIRED, implode(', ', array_keys(self::TYPES)));
        $this->addOption('name', null, InputOption::VALUE_REQUIRED);
        $this->addOption('assign', null, InputOption::VALUE_REQUIRED | InputOption::VALUE_IS_ARRAY, 'login of a user to assign');
        $this->addOption('observer', null, InputOption::VALUE_REQUIRED | InputOption::VALUE_IS_ARRAY, 'login of an observer');
        $this->addOption('followup', null, InputOption::VALUE_REQUIRED, 'a public followup to add');
        $this->addOption('group-assign', null, InputOption::VALUE_REQUIRED, 'name of a group to assign');
        $this->addOption('overdue', null, InputOption::VALUE_NONE, 'time to resolve in the past (tickets)');
        $this->addOption('assignees', null, InputOption::VALUE_REQUIRED, 'Ticket:<id>: prints its assigned users');
        $this->addOption('purge', null, InputOption::VALUE_REQUIRED | InputOption::VALUE_IS_ARRAY, '<type>:<id> of an item to purge');
    }

    private function purge(array $items, OutputInterface $output): int
    {
        Session::callAsSystem(function () use ($items): void {
            foreach ($items as $spec) {
                [$type, $id] = explode(':', (string) $spec, 2) + [1 => '0'];
                if (!isset(self::TYPES[$type]) || (int) $id <= 0) {
                    throw new \InvalidArgumentException("--purge $spec: <type>:<id> expected");
                }
                $item = new (self::TYPES[$type])();
                if (!$item->getFromDB((int) $id)) {
                    continue; // already gone
                }
                $project = $type === 'ProjectTask' ? (int) $item->fields['projects_id'] : 0;
                if (!$item->delete(['id' => (int) $id], true)) {
                    throw new \RuntimeException("Cannot purge $spec");
                }
                if ($project > 0) {
                    (new Project())->delete(['id' => $project], true);
                }
            }
        });
        if (class_exists(\GlpiPlugin\Realtime\Events::class)) {
            \GlpiPlugin\Realtime\Events::flush();
        }
        $output->writeln('purged=' . count($items));
        return 0;
    }

    private function userId(string $login): int
    {
        $user = new User();
        if (!$user->getFromDBbyName($login)) {
            throw new \InvalidArgumentException("No user $login (run plugins:rtseed:seed first)");
        }
        return (int) $user->getID();
    }

    private function assignees(string $spec, OutputInterface $output): int
    {
        [$type, $id] = explode(':', $spec, 2) + [1 => '0'];
        $ticket = new Ticket();
        if ($type !== 'Ticket' || !$ticket->getFromDB((int) $id)) {
            throw new \InvalidArgumentException("--assignees $spec: an existing Ticket:<id> expected");
        }
        $logins = [];
        foreach ($ticket->getUsers(\CommonITILActor::ASSIGN) as $actor) {
            $user = new User();
            if ($user->getFromDB((int) $actor['users_id'])) {
                $logins[] = (string) $user->fields['name'];
            }
        }
        sort($logins);
        $output->writeln('assign=' . implode(',', $logins));
        return 0;
    }

    protected function execute(InputInterface $input, OutputInterface $output): int
    {
        $assignees = (string) $input->getOption('assignees');
        if ($assignees !== '') {
            return $this->assignees($assignees, $output);
        }
        $purge = (array) $input->getOption('purge');
        if ($purge !== []) {
            return $this->purge($purge, $output);
        }
        $type = (string) $input->getOption('type');
        $name = (string) $input->getOption('name');
        if (!isset(self::TYPES[$type]) || $name === '') {
            throw new \InvalidArgumentException('--type (' . implode(', ', array_keys(self::TYPES)) . ') and --name are required');
        }
        $class = self::TYPES[$type];
        $fields = ['name' => $name, 'entities_id' => 0];
        if (is_a($class, CommonITILObject::class, true)) {
            $fields += ['content' => 'Item of the end-to-end tests.', '_users_id_requester' => $this->userId('glpi')];
            foreach (['assign', 'observer'] as $role) {
                $logins = (array) $input->getOption($role);
                if ($logins !== []) {
                    $fields["_users_id_$role"] = array_map($this->userId(...), $logins);
                }
            }
            $groupName = (string) $input->getOption('group-assign');
            if ($groupName !== '') {
                $group = new Group();
                if (!$group->getFromDBByCrit(['name' => $groupName])) {
                    throw new \InvalidArgumentException("No group $groupName (run plugins:rtseed:seed first)");
                }
                $fields['_groups_id_assign'] = [(int) $group->getID()];
            }
        } elseif ($class === Project::class) {
            $fields['content'] = 'Project of the end-to-end tests.';
        }
        $id = Session::callAsSystem(function () use ($class, $type, $name, $fields, $input): int {
            if ($class === ProjectTask::class) {
                $fields['projects_id'] = (int) (new Project())->add($fields + ['content' => 'Project of the end-to-end tests.']);
                if ($fields['projects_id'] <= 0) {
                    throw new \RuntimeException("Cannot create the project of $name");
                }
            }
            $id = (int) (new $class())->add($fields);
            if ($id <= 0) {
                throw new \RuntimeException("Cannot create the $type: " . json_encode($_SESSION['MESSAGE_AFTER_REDIRECT'] ?? []));
            }
            if (is_a($class, CommonITILObject::class, true)) {
                $created = new $class();
                $created->getFromDB($id);
                foreach (['_users_id_assign' => \CommonITILActor::ASSIGN, '_users_id_observer' => \CommonITILActor::OBSERVER] as $key => $actorType) {
                    if (!empty($fields[$key])) {
                        $linked = array_map(static fn($a) => (int) ($a['users_id'] ?? 0), $created->getUsers($actorType));
                        foreach ((array) $fields[$key] as $uid) {
                            if (!in_array((int) $uid, $linked, true)) {
                                throw new \RuntimeException("GLPI dropped $key ($uid) on $type $id");
                            }
                        }
                    }
                }
                if (!empty($fields['_groups_id_assign'])) {
                    $linkedGroups = array_map(static fn($a) => (int) ($a['groups_id'] ?? 0), $created->getGroups(\CommonITILActor::ASSIGN));
                    foreach ((array) $fields['_groups_id_assign'] as $gid) {
                        if (!in_array((int) $gid, $linkedGroups, true)) {
                            throw new \RuntimeException("GLPI dropped _groups_id_assign ($gid) on $type $id");
                        }
                    }
                }
            }
            if ($input->getOption('overdue')) {
                // As SeedCommand's sla_ticket: GLPI ignores a time to resolve given at creation
                // without an SLA. Ten years ago, minus the time since 2026: each run's ticket is
                // more overdue than every earlier one.
                global $DB;
                $ttr = strtotime('2016-01-01 00:00:00') - (time() - strtotime('2026-01-01 00:00:00'));
                $DB->update($class::getTable(), ['time_to_resolve' => date('Y-m-d H:i:s', $ttr)], ['id' => $id]);
            }
            $followup = (string) $input->getOption('followup');
            if ($followup !== '') {
                $fid = (int) (new ITILFollowup())->add(['itemtype' => $class, 'items_id' => $id, 'content' => $followup, 'is_private' => 0]);
                if ($fid <= 0) {
                    throw new \RuntimeException("Cannot add the followup to $type $id");
                }
            }
            return $id;
        });
        // What the plugin recorded (notifications), written before the test goes on.
        if (class_exists(\GlpiPlugin\Realtime\Events::class)) {
            \GlpiPlugin\Realtime\Events::flush();
        }
        $output->writeln("id=$id");
        return 0;
    }
}
