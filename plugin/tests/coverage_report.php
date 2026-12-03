<?php

/**
 * Adds up the coverage files of coverage_prepend.php (arguments: their directories, e.g.
 * the unit tests' and an e2e run's) and prints, per file of the plugin (src/, ajax/,
 * front/, setup.php, hook.php), the share of its executable lines some test ran. Files no
 * test loads are listed as "not run".
 */

declare(strict_types=1);

$root = (string) realpath(__DIR__ . '/..');
$run = [];      // file => line => true (run by at least one script)
$lines = [];    // file => line => true (executable)
$files = [];
foreach (array_slice($argv, 1) as $dir) {
    array_push($files, ...(glob($dir . '/*.json') ?: []));
}
foreach ($files as $f) {
    foreach (json_decode((string) file_get_contents($f), true) ?: [] as $file => $hits) {
        foreach ($hits as $line => $h) {
            $lines[$file][$line] = true;
            if ($h > 0) {
                $run[$file][$line] = true;
            }
        }
    }
}
$all = ['setup.php', 'hook.php'];
foreach (['src', 'ajax', 'front'] as $d) {
    $it = new RecursiveIteratorIterator(new RecursiveDirectoryIterator("$root/$d", FilesystemIterator::SKIP_DOTS));
    foreach ($it as $f) {
        if (str_ends_with($f->getPathname(), '.php')) {
            $all[] = substr($f->getPathname(), strlen($root) + 1);
        }
    }
}
foreach ($all as $rel) {
    $lines[$rel] ??= [];
}
// Files of an older layout (an e2e run of an upgrade) that this checkout no longer has.
$lines = array_intersect_key($lines, array_flip($all));
ksort($lines);
$total = $covered = 0;
/** "12-14 20 31-33": the given line numbers as ranges. */
function ranges(array $nums): string
{
    sort($nums);
    $out = [];
    $start = $prev = null;
    foreach ($nums as $n) {
        if ($prev !== null && $n === $prev + 1) {
            $prev = $n;
            continue;
        }
        if ($start !== null) {
            $out[] = $start === $prev ? "$start" : "$start-$prev";
        }
        $start = $prev = $n;
    }
    if ($start !== null) {
        $out[] = $start === $prev ? "$start" : "$start-$prev";
    }
    return implode(' ', $out);
}

printf("%-44s %8s %8s  %s\n", 'file (plugin/)', 'lines', 'cover', 'uncovered lines');
foreach ($lines as $file => $l) {
    $n = count($l);
    $c = count($run[$file] ?? []);
    $total += $n;
    $covered += $c;
    $missed = array_map('intval', array_keys(array_diff_key($l, $run[$file] ?? [])));
    printf("%-44s %8d %7s  %s\n", $file, $n, $n ? sprintf('%.1f%%', 100 * $c / $n) : 'not run', ranges($missed));
}
printf("%-44s %8d %7.1f%%\n", 'TOTAL', $total, $total ? 100 * $covered / $total : 0);
