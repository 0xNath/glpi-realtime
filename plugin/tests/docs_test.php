<?php

/**
 * The user-facing docs name only what exists, and name all of it:
 * - docs/troubleshooting.md has a row for every check of Health.php and of the
 *   configuration page's browser checks ("The checks, one by one"), with its French name:
 *   users start from the name the configuration page shows them;
 * - server settings named in the docs (`[section] key`, `section.key`, GLPI_RT_SECTION__KEY)
 *   are in deploy/examples/config.toml.example (which a Rust test ties to the server's
 *   Config, both ways);
 * - plugin settings named with config:set exist, and docs/configuration.md names each of them;
 * - console commands named in the docs exist;
 * - metrics (rt_*) named in the docs, alerts and dashboard are the server's, and the
 *   table of docs/operations.md lists every one of them;
 * - deploy/install.sh's settings are in the table of docs/install.md.
 * php plugin/tests/docs_test.php
 */

declare(strict_types=1);

$root = dirname(__DIR__, 2);
$read = static fn(string $path): string => (string) file_get_contents("$root/$path");
$failures = 0;
$expect = static function (bool $ok, string $what) use (&$failures): void {
    echo ($ok ? 'ok   ' : 'FAIL ') . "$what\n";
    $failures += $ok ? 0 : 1;
};

$readme = $read('README.md');
$install = $read('docs/install.md');
$configuration = $read('docs/configuration.md');
$operations = $read('docs/operations.md');
$trouble = $read('docs/troubleshooting.md');
$security = $read('docs/security.md');
$healthFiles = glob("$root/plugin/src/Health*.php") ?: [];
sort($healthFiles);
$health = '';
$healthDocs = [];
foreach ($healthFiles as $f) {
    $content = (string) file_get_contents($f);
    $health .= $content . "\n";
    $healthDocs['plugin/src/' . basename($f)] = $content;
}
$configPage = $read('plugin/front/config.php');
$examples = '';
foreach (glob("$root/deploy/examples/*") as $f) {
    $examples .= file_get_contents($f) . "\n";
}
$docs = ['README.md' => $readme, 'docs/install.md' => $install, 'docs/configuration.md' => $configuration,
    'docs/operations.md' => $operations, 'CONTRIBUTING.md' => $read('CONTRIBUTING.md'), 'docs/maintainers.md' => $read('docs/maintainers.md'), 'docs/troubleshooting.md' => $trouble, 'docs/security.md' => $security,
    'deploy/examples' => $examples, 'plugin/front/config.php' => $configPage] + $healthDocs;

// --- Checks: a troubleshooting row each, with the French name of fr_FR.po ---------------
$unescape = static fn(string $l): string => str_replace("\\'", "'", $l);
preg_match_all("/\\\$label = __\\('((?:[^'\\\\]|\\\\.)+)', 'realtime'\\)/", $health, $a);
preg_match_all("/(?:self|Health)::check\\('\\w+', __\\('((?:[^'\\\\]|\\\\.)+)', 'realtime'\\)/", $health, $b);
// The browser's own checks on the configuration page.
preg_match_all("/'(?:location|ws)'\\s*=> __\\('((?:[^'\\\\]|\\\\.)+)', 'realtime'\\)/", $configPage, $c);
$labels = array_values(array_unique(array_map($unescape, [...$a[1], ...$b[1], ...$c[1]])));
$po = $read('plugin/locales/fr_FR.po');
foreach ($labels as $label) {
    $fr = preg_match('/^msgid "' . preg_quote(addcslashes($label, '"'), '/') . '"\nmsgstr "((?:[^"\\\\]|\\\\.)*)"/m', $po, $m)
        ? stripcslashes($m[1]) : null;
    $expect($fr !== null && str_contains($trouble, "| **$label** ($fr) |"), "troubleshooting.md has a row for the check \"$label\" ($fr)");
}
$expect(count($labels) >= 17, count($labels) . ' check labels found: the patterns still match');

// --- Server settings ---------------------------------------------------------------------
$settings = [];
$section = '';
foreach (explode("\n", $read('deploy/examples/config.toml.example')) as $line) {
    $l = trim(ltrim(trim($line), '#'));
    if (preg_match('/^\[(\w+)\]$/', $l, $m)) {
        $section = $m[1];
    } elseif ($section !== '' && preg_match('/^(\w+)\s*=/', $l, $m)) {
        $settings["$section.$m[1]"] = true;
    }
}
$settings['listen.addr'] = true; // the tcp form, shown in a comment
$sections = array_unique(array_map(static fn($k) => explode('.', $k)[0], array_keys($settings)));
$expect(count($settings) > 30, count($settings) . ' server settings read from config.toml.example');
$alt = implode('|', $sections);
foreach ($docs as $name => $text) {
    // "[security] allowed_origins", "`[revocation] keyspace_events = true`"; not prose
    // such as "[security] in config.toml".
    preg_match_all("/\\[($alt)\\][ \\t]+`?(?!in\\b|of\\b|and\\b)([a-z_]+)\\b/", $text, $m1, PREG_SET_ORDER);
    // "limits.idle_timeout_secs"; not file names (valkey.conf, valkey.sock, valkey.service) or domain annotations (metrics.dynatrace.com).
    preg_match_all("/(?<![\\w.\\/-])($alt)\\.(?!conf\\b|sock\\b|service\\b|dynatrace\\b)(\\w+)/", $text, $m2, PREG_SET_ORDER);
    preg_match_all('/GLPI_RT_([A-Z]+)__([A-Z_]+)/', $text, $m3, PREG_SET_ORDER);
    $named = [];
    foreach ([...$m1, ...$m2] as $m) {
        $named["$m[1].$m[2]"] = true;
    }
    foreach ($m3 as $m) {
        $named[strtolower($m[1]) . '.' . strtolower($m[2])] = true;
    }
    foreach (array_keys($named) as $key) {
        $expect(isset($settings[$key]), "$name: the server setting $key exists");
    }
}

// --- Plugin settings ---------------------------------------------------------------------
$settingsPhp = $read('plugin/src/Settings.php');
preg_match('/DEFAULTS = \[(.*?)\];/s', $settingsPhp, $m);
preg_match_all("/'(\\w+)'\\s*=>/", $m[1] ?? '', $d);
$plugin = $d[1];
$expect(count($plugin) >= 9, count($plugin) . ' plugin settings read from Settings::DEFAULTS');
foreach ($plugin as $p) {
    $expect(str_contains($configuration, "`$p`"), "docs/configuration.md names the plugin setting $p");
}
foreach ($docs as $name => $text) {
    preg_match_all('/config:set\s+--context=plugin:realtime\s+(\w+)/', $text, $m);
    foreach (array_unique($m[1]) as $p) {
        $expect(in_array($p, $plugin, true), "$name: the plugin setting $p (config:set) exists");
    }
    preg_match_all('/plugin setting (\w+)/', $text, $m);
    foreach (array_unique($m[1]) as $p) {
        $expect(in_array($p, $plugin, true), "$name: the plugin setting $p exists");
    }
}

// --- Console commands --------------------------------------------------------------------
$commands = [];
foreach (glob("$root/plugin/src/Console/*.php") as $f) {
    preg_match_all("/setName\\('([\\w:]+)'\\)/", (string) file_get_contents($f), $m);
    array_push($commands, ...$m[1]);
}
foreach ($docs as $name => $text) {
    preg_match_all('/plugins:realtime:[\w-]+/', $text, $m);
    foreach (array_unique($m[0]) as $cmd) {
        $expect(in_array($cmd, $commands, true), "$name: the command $cmd exists");
    }
}

// --- Metrics -----------------------------------------------------------------------------
$code = '';
foreach (new RecursiveIteratorIterator(new RecursiveDirectoryIterator("$root/server/src")) as $f) {
    if ($f->isFile() && str_ends_with($f->getFilename(), '.rs')) {
        $code .= file_get_contents($f->getPathname());
    }
}
preg_match_all('/metrics::(?:counter|gauge|histogram)!\(\s*"(rt_\w+)"/', $code, $m);
$metrics = array_values(array_unique($m[1]));
$expect(count($metrics) >= 10, count($metrics) . ' metrics found in server/src');
foreach ($metrics as $metric) {
    $expect(str_contains($operations, "`$metric`"), "docs/operations.md's table lists the metric $metric");
}
$docs['scripts/prometheus-rules.test.yml'] = $read('scripts/prometheus-rules.test.yml');
foreach ($docs as $name => $text) {
    preg_match_all('/\brt_[a-z_]+_total\b|\brt_connections\b/', $text, $m);
    foreach (array_unique($m[0]) as $metric) {
        $expect(in_array($metric, $metrics, true), "$name: the metric $metric exists");
    }
}
// Handshake results: the list of docs/operations.md is what the handshake (server/src/ws/mod.rs) counts.
preg_match_all('/reject\(StatusCode::\w+, "(\w+)"\)/', $read('server/src/ws/mod.rs'), $m);
$results = [...array_unique($m[1]), 'ok'];
preg_match('/`rt_handshakes_total` \| `result`: ([^|]+)\|/', $operations, $row);
preg_match_all('/`(\w+)`/', $row[1] ?? '', $listed);
sort($results);
$documented = $listed[1];
sort($documented);
$expect($results === $documented, 'docs/operations.md lists the handshake results ' . implode(', ', $results));

// --- deploy/install.sh's settings ------------------------------------------------------
preg_match('/# Settings \(environment variables\).*?\nset -euo/s', $read('deploy/install.sh'), $m);
preg_match_all('/^#   ([A-Z_]+)=/m', $m[0] ?? '', $vars);
$expect(count($vars[1]) >= 8, count($vars[1]) . ' settings read from deploy/install.sh');
foreach ($vars[1] as $var) {
    $expect(str_contains($install, "| `$var` |"), "docs/install.md's install table has $var");
}

exit($failures === 0 ? 0 : 1);
