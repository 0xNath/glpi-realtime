<?php

/**
 * @license GPL-3.0-or-later
 */

namespace GlpiPlugin\Rtseed\Console;

use CronTask;
use Glpi\Console\AbstractCommand;
use Session;
use Symfony\Component\Console\Input\InputInterface;
use Symfony\Component\Console\Input\InputOption;
use Symfony\Component\Console\Output\OutputInterface;

/**
 * Disables GLPI's automatic actions (tests only), as Setup > Automatic actions does, except
 * the named ones: the environment then stays as it was seeded, however long it runs. GLPI
 * runs its "internal" actions on page loads (the tests'), e.g. pendingreason_autobump_autosolve
 * lifts a pending reason, and slaticket or the plugin's slaalert act on times to resolve
 * that pass. The tasks stay registered (the upgrade test checks that they are). Prints the
 * actions left enabled.
 */
final class FreezeCommand extends AbstractCommand
{
    protected function configure()
    {
        parent::configure();
        $this->setName('plugins:rtseed:freeze');
        $this->setDescription('Disable GLPI\'s automatic actions but the given ones (tests only)');
        $this->addOption('except', null, InputOption::VALUE_REQUIRED | InputOption::VALUE_IS_ARRAY, 'Name of an action to keep (e.g. slaalert)', []);
    }

    protected function execute(InputInterface $input, OutputInterface $output): int
    {
        global $DB;
        $keep = array_map('strval', (array) $input->getOption('except'));
        $task = new CronTask();
        $enabled = [];
        foreach ($DB->request(['FROM' => CronTask::getTable()]) as $row) {
            if (in_array($row['name'], $keep, true)) {
                $enabled[] = $row['name'];
                continue;
            }
            if ((int) $row['state'] !== CronTask::STATE_DISABLE
                && !Session::callAsSystem(static fn() => $task->update(['id' => (int) $row['id'], 'state' => CronTask::STATE_DISABLE]))) {
                throw new \RuntimeException("Cannot disable {$row['name']}");
            }
        }
        sort($enabled);
        $output->writeln('enabled=' . implode(',', $enabled));
        return 0;
    }
}
