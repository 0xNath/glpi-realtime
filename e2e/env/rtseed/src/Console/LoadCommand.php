<?php

/**
 * @license GPL-3.0-or-later
 */

namespace GlpiPlugin\Rtseed\Console;

use Glpi\Console\AbstractCommand;
use Plugin;
use Symfony\Component\Console\Input\InputInterface;
use Symfony\Component\Console\Output\OutputInterface;

/**
 * Loads every class of the realtime plugin (plugin/src) through GLPI's autoloader, in the
 * running GLPI (tests only): a class that does not compile against this GLPI version (a
 * typed property of GLPI redeclared untyped, a signature that no longer matches) breaks
 * the environment at once, not only the page that uses it. Such a compile error is fatal
 * and no try catches it: the class being loaded is printed first, so the output names it.
 * Run by e2e/env/up.sh.
 */
final class LoadCommand extends AbstractCommand
{
    protected function configure()
    {
        parent::configure();
        $this->setName('plugins:rtseed:load');
        $this->setDescription('Loads every class of the realtime plugin (tests only)');
    }

    protected function execute(InputInterface $input, OutputInterface $output): int
    {
        $src = Plugin::getPhpDir('realtime') . '/src';
        $classes = [];
        if (is_dir($src)) {
            $files = new \RecursiveIteratorIterator(new \RecursiveDirectoryIterator($src, \FilesystemIterator::SKIP_DOTS));
            foreach ($files as $file) {
                if ($file->getExtension() === 'php') {
                    $relative = substr($file->getPathname(), strlen($src) + 1, -4);
                    $classes[] = 'GlpiPlugin\\Realtime\\' . str_replace('/', '\\', $relative);
                }
            }
        }
        if ($classes === []) {
            $output->writeln("load: no class under $src");
            return 1;
        }
        sort($classes);
        $failures = 0;
        foreach ($classes as $class) {
            $output->writeln("load $class");
            if (!class_exists($class) && !interface_exists($class) && !trait_exists($class) && !enum_exists($class)) {
                $output->writeln("FAIL $class: not declared by its file (namespace or name differs)");
                $failures++;
            }
        }
        $output->writeln($failures === 0 ? 'load: all ' . count($classes) . ' classes loaded' : "load: $failures failed");
        return $failures === 0 ? 0 : 1;
    }
}
