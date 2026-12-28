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
$docs = [
    'README.md' => $readme,
    'docs/install.md' => $install,
    'docs/configuration.md' => $configuration,
    'docs/operations.md' => $operations,
    'docs/architecture.md' => $read('docs/architecture.md'),
    'docs/features.md' => $read('docs/features.md'),
    'docs/protocol.md' => $read('docs/protocol.md'),
    'docs/integrations.md' => $read('docs/integrations.md'),
    'CONTRIBUTING.md' => $read('CONTRIBUTING.md'),
    'docs/maintainers.md' => $read('docs/maintainers.md'),
    'docs/troubleshooting.md' => $trouble,
    'docs/security.md' => $security,
    'deploy/examples' => $examples,
    'plugin/front/config.php' => $configPage,
] + $healthDocs;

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
    // "limits.idle_timeout_secs"; not file names (valkey.conf, valkey.sock, valkey.service, security.md) or domain annotations (metrics.dynatrace.com).
    preg_match_all("/(?<![\\w.\\/-])($alt)\\.(?!conf\\b|sock\\b|service\\b|dynatrace\\b|md\\b)(\\w+)/", $text, $m2, PREG_SET_ORDER);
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
    preg_match_all('/\brt_(?:[a-z_]+_(?:total|seconds)|connections|draining)\b/', $text, $m);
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

// --- Valkey key/channel prefixes named in docs must exist in PHP or Rust code ------------
$valkeyPrefixes = [
    // Channels
    'ev', 'pc', 'lc', 'dc',
    // Session, grants, indexes
    's', 'g', 'gi', 'gs', 'us',
    // Presence, locks, drafts, draft images
    'p', 'l', 'd', 'dl', 'di', 'dil',
    // Inbox cache, server status, anchor reports, health probe, SLA Tribunal
    'ic', 'srv', 'anchors', 'check', 'trib',
];
foreach ($docs as $name => $text) {
    preg_match_all('/(?<![A-Za-z0-9_])rt:([a-z]+)/', $text, $m);
    foreach (array_unique($m[1]) as $prefix) {
        $expect(in_array($prefix, $valkeyPrefixes, true), "$name: Valkey key/channel rt:$prefix exists");
    }
    $expect(!str_contains($text, '/healthz'), "$name: uses /health (not /healthz)");
}

// --- Built-in notification events (plugin/src/Inbox.php) appear in docs/protocol.md ------
$inboxPhp = $read('plugin/src/Inbox.php');
preg_match_all("/public const (?!TABLE\\b|PREFS_TABLE\\b)[A-Z_]+ = '([a-z0-9_]+)';/", $inboxPhp, $inboxMatches);
$inboxEvents = array_values(array_unique($inboxMatches[1]));
$expect(count($inboxEvents) >= 20, count($inboxEvents) . ' notification event constants read from plugin/src/Inbox.php');
$protocol = $docs['docs/protocol.md'];
foreach ($inboxEvents as $event) {
    $expect(str_contains($protocol, "`$event`"), "docs/protocol.md documents notification event `$event`");
}

// --- Cron tasks registered in plugin/hook.php appear in docs/troubleshooting.md ----------
preg_match_all("/CronTask::register\\([^,]+,\\s*'(\\w+)'/", $read('plugin/hook.php'), $cronMatches);
$cronTasks = array_values(array_unique($cronMatches[1]));
$expect(count($cronTasks) >= 3, count($cronTasks) . ' cron tasks read from plugin/hook.php');
foreach ($cronTasks as $task) {
    $expect(str_contains($trouble, "`$task`"), "docs/troubleshooting.md names cron task `$task`");
}

// --- Every plugin/ajax/*.php endpoint enforces GLPI login and plugin access --------------
$ajaxFiles = glob("$root/plugin/ajax/*.php") ?: [];
sort($ajaxFiles);
$expect(count($ajaxFiles) >= 8, count($ajaxFiles) . ' AJAX endpoints checked');
foreach ($ajaxFiles as $ajaxFile) {
    $base = basename($ajaxFile);
    $src = (string) file_get_contents($ajaxFile);
    $expect(str_contains($src, 'Session::checkLoginUser();'), "plugin/ajax/$base calls Session::checkLoginUser()");
    if ($base !== 'i18n.php') {
        $expect(str_contains($src, 'Access::check();'), "plugin/ajax/$base calls Access::check()");
    }
}

// --- Client build outputs (client/package.json) stay in sync everywhere ------------------
$pkg = json_decode($read('client/package.json'), true);
$buildScript = is_array($pkg) ? (string) ($pkg['scripts']['build'] ?? '') : '';
$runtimeAssets = [];
$generatedAssets = [];
foreach (explode('&&', $buildScript) as $step) {
    if (preg_match('/--outfile=\.\.\/plugin\/public\/([^\s"\']+)/', $step, $om)) {
        $asset = $om[1];
        $runtimeAssets[] = $asset;
        $generatedAssets[] = $asset;
        if (str_contains($step, '--sourcemap')) {
            $generatedAssets[] = "$asset.map";
        }
    }
}
$expect(count($runtimeAssets) >= 3, count($runtimeAssets) . ' runtime client assets parsed from client/package.json');
$installSh = $read('deploy/install.sh');
$syncSh = $read('e2e/env/sync.sh');
$ciYml = $read('.github/workflows/ci.yml');
$gitattributes = $read('.gitattributes');
$releaseSkill = $read('.agents/skills/release/SKILL.md');
$contributing = $docs['CONTRIBUTING.md'];
foreach ($runtimeAssets as $asset) {
    $expect(str_contains($installSh, "plugin/public/$asset"), "deploy/install.sh checks plugin/public/$asset");
    $expect(str_contains($syncSh, "plugin/public/$asset"), "e2e/env/sync.sh checks plugin/public/$asset");
    $expect(str_contains($healthDocs['plugin/src/Health.php'], "'$asset'"), "plugin/src/Health.php checks $asset");
    $expect(str_contains($ciYml, "realtime/public/$asset"), ".github/workflows/ci.yml verifies realtime/public/$asset in release archive");
    $expect(str_contains($trouble, "public/$asset"), "docs/troubleshooting.md names public/$asset");
}
foreach ($generatedAssets as $asset) {
    $expect(str_contains($gitattributes, "plugin/public/$asset linguist-generated=true"), ".gitattributes marks plugin/public/$asset as linguist-generated");
    $expect(str_contains($ciYml, "plugin/public/$asset"), ".github/workflows/ci.yml checks plugin/public/$asset up to date");
    $expect(str_contains($releaseSkill, "plugin/public/$asset"), ".agents/skills/release/SKILL.md checks plugin/public/$asset");
    $expect(str_contains($contributing, "plugin/public/$asset"), "CONTRIBUTING.md lists plugin/public/$asset");
}

// --- Devcontainer Valkey version mentions stay aligned with .devcontainer/Dockerfile -----
$devcontainerDockerfile = $read('.devcontainer/Dockerfile');
$hasValkeyFrom = preg_match('/^FROM\s+docker\.io\/valkey\/valkey:(\d+)\.(\d+)/m', $devcontainerDockerfile, $vm) === 1;
$expect($hasValkeyFrom, '.devcontainer/Dockerfile pins docker.io/valkey/valkey:<major>.<minor>');
if ($hasValkeyFrom) {
    $vkMajor = $vm[1];
    $vkMinor = "$vm[1].$vm[2]";
    foreach (['.devcontainer/Dockerfile' => $devcontainerDockerfile, 'CONTRIBUTING.md' => $contributing] as $file => $txt) {
        preg_match_all('/\bValkey\s+(\d+(?:\.\d+)?)\b/', $txt, $mentions);
        foreach (array_unique($mentions[1]) as $v) {
            $expect($v === $vkMajor || $v === $vkMinor, "$file: Valkey version mention ($v) matches .devcontainer/Dockerfile ($vkMinor)");
        }
    }
}

// --- .agents/skills and .claude/skills stay byte-for-byte identical ----------------------
$collectSkills = static function (string $dir): array {
    $files = [];
    if (!is_dir($dir)) {
        return $files;
    }
    foreach (new RecursiveIteratorIterator(new RecursiveDirectoryIterator($dir, FilesystemIterator::SKIP_DOTS)) as $f) {
        if ($f->isFile()) {
            $rel = substr($f->getPathname(), strlen($dir) + 1);
            $files[$rel] = (string) file_get_contents($f->getPathname());
        }
    }
    ksort($files);
    return $files;
};
$agentSkills = $collectSkills("$root/.agents/skills");
$claudeSkills = $collectSkills("$root/.claude/skills");
$expect(count($agentSkills) >= 1 && $agentSkills === $claudeSkills, '.agents/skills/ and .claude/skills/ are identical (' . implode(', ', array_keys($agentSkills)) . ')');

// --- Every shipped .po translation catalog has zero empty translations -------------------
$potText = $read('plugin/locales/realtime.pot');
$expect(
    str_contains($potText, "#, php-format\nmsgid \"%1\$s: %2\$s not found"),
    'plugin/locales/realtime.pot marks positional %1$s strings with #, php-format',
);
$poFiles = glob("$root/plugin/locales/*.po") ?: [];
sort($poFiles);
$expect(count($poFiles) >= 5, count($poFiles) . ' .po catalogs checked');
foreach ($poFiles as $poFile) {
    $poBase = basename($poFile);
    $poText = (string) file_get_contents($poFile);
    $poEntries = preg_split('/\R{2,}/', trim($poText)) ?: [];
    $emptyPo = [];
    foreach (array_slice($poEntries, 1) as $entry) {
        if (preg_match('/^msgstr ""$/m', $entry) && !preg_match('/^msgstr ""\R"/m', $entry)) {
            if (preg_match('/^msgid "(.+)"$/m', $entry, $mm)) {
                $emptyPo[] = $mm[1];
            } elseif (preg_match('/^msgid ""\R"(.+)"$/m', $entry, $mm)) {
                $emptyPo[] = $mm[1] . '…';
            } else {
                $emptyPo[] = '(multiline)';
            }
        }
    }
    $expect($emptyPo === [], "plugin/locales/$poBase has no untranslated strings" . ($emptyPo === [] ? '' : ': ' . implode(', ', $emptyPo)));
}

// --- Workflow security invariants (.github/workflows/claude.yml) -------------------------
$claudeYml = $read('.github/workflows/claude.yml');
preg_match('/^  triage:\R(.*?)(?=^  [a-z_-]+:|\z)/ms', $claudeYml, $triageBlock);
preg_match('/^  review:\R(.*?)(?=^  [a-z_-]+:|\z)/ms', $claudeYml, $reviewBlock);
$triage = $triageBlock[1] ?? '';
$expect(str_contains($triage, 'persist-credentials: false'), 'claude.yml triage sets persist-credentials: false');
$expect(!str_contains($triage, 'issues: write'), 'claude.yml triage runs without issues: write permission');
$expect(!str_contains($triage, 'gh issue edit'), 'claude.yml triage does not grant gh issue edit');
$expect(!str_contains($triage, 'Bash('), 'claude.yml triage does not grant Bash tool to untrusted issue text');
$expect(str_contains($triage, 'Read(docs/**)'), 'claude.yml triage restricts Read to docs/** allowlist');
$expect(str_contains($reviewBlock[1] ?? '', 'persist-credentials: false'), 'claude.yml review sets persist-credentials: false');

// --- Version parity across setup.php, server/Cargo.toml and docs/install.md --------------
$setupPhp = $read('plugin/setup.php');
preg_match("/define\\('PLUGIN_REALTIME_VERSION', '([^']+)'\\)/", $setupPhp, $vSetup);
preg_match('/^version = "([^"]+)"/m', $read('server/Cargo.toml'), $vCargo);
preg_match('/^VERSION=([0-9]+\.[0-9]+\.[0-9]+)/m', $install, $vInstall);
$pluginVersion = $vSetup[1] ?? '';
$expect($pluginVersion !== '' && $pluginVersion === ($vCargo[1] ?? ''), "server/Cargo.toml version matches setup.php ($pluginVersion)");
$expect($pluginVersion !== '' && $pluginVersion === ($vInstall[1] ?? ''), "docs/install.md VERSION matches setup.php ($pluginVersion)");

// --- GLPI Marketplace metadata (plugin.xml & plugin/setup.php) ---------------------------
$xmlPrev = libxml_use_internal_errors(true);
$xml = simplexml_load_string($read('plugin.xml'));
libxml_clear_errors();
libxml_use_internal_errors($xmlPrev);
$expect($xml instanceof SimpleXMLElement, 'plugin.xml is well-formed XML');
if ($xml instanceof SimpleXMLElement) {
    $supportedTags = [
        'name', 'key', 'state', 'logo', 'description',
        'homepage', 'download', 'issues', 'readme', 'changelog',
        'authors', 'versions', 'langs', 'license', 'tags', 'screenshots',
    ];
    $actualTags = [];
    foreach ($xml->children() as $tagName => $_child) {
        $actualTags[] = $tagName;
    }
    $unsupported = array_values(array_diff($actualTags, $supportedTags));
    $missing = array_values(array_diff($supportedTags, $actualTags));
    $expect($unsupported === [], 'plugin.xml uses only supported GLPI catalog XML tags' . ($unsupported === [] ? '' : ': ' . implode(', ', $unsupported)));
    $expect($missing === [], 'plugin.xml includes all required and Marketplace sub-icon tags' . ($missing === [] ? '' : ': ' . implode(', ', $missing)));
    $expect((string) $xml->key === 'realtime', 'plugin.xml <key> is realtime');

    // Author parity between plugin.xml and plugin/setup.php.
    preg_match("/'author'\\s*=>\\s*'([^']+)'/", $setupPhp, $aSetup);
    $setupAuthor = $aSetup[1] ?? '';
    $xmlAuthors = [];
    foreach ($xml->authors->author as $a) {
        $xmlAuthors[] = (string) $a;
    }
    $expect($setupAuthor === 'Nathanaël Renaud' && $xmlAuthors === [$setupAuthor], "plugin.xml <authors> matches setup.php author ($setupAuthor)");

    // Latest version & valid version children.
    $firstVersion = isset($xml->versions->version[0]) ? (string) $xml->versions->version[0]->num : '';
    $expect($firstVersion === $pluginVersion, "plugin.xml latest version matches setup.php ($pluginVersion)");
    $badVersionChildren = [];
    foreach ($xml->versions->version as $ver) {
        foreach ($ver->children() as $prop => $_val) {
            if (!in_array($prop, ['num', 'compatibility', 'download_url'], true)) {
                $badVersionChildren[] = $prop;
            }
        }
    }
    $expect($badVersionChildren === [], 'plugin.xml <version> entries contain only <num>, <compatibility>, <download_url>');

    // Languages match en_GB + shipped .po catalogs and respect the 10-char catalog limit.
    $expectedLangs = ['en_GB'];
    foreach ($poFiles as $poFile) {
        $expectedLangs[] = basename($poFile, '.po');
    }
    sort($expectedLangs);
    $xmlLangs = [];
    $longLangs = [];
    foreach ($xml->langs->lang as $langNode) {
        $l = (string) $langNode;
        $xmlLangs[] = $l;
        if (strlen($l) > 10) {
            $longLangs[] = $l;
        }
    }
    $sortedXmlLangs = $xmlLangs;
    sort($sortedXmlLangs);
    $expect($sortedXmlLangs === $expectedLangs && $longLangs === [], 'plugin.xml <langs> matches shipped catalogs and respects 10-char limit');

    // Tags respect the 25-byte catalog DB limit.
    $longTags = [];
    foreach ($xml->tags->children() as $lang => $group) {
        foreach ($group->tag as $t) {
            $tv = (string) $t;
            if (strlen($tv) > 25) {
                $longTags[] = "$lang:$tv";
            }
        }
    }
    $expect($longTags === [], 'plugin.xml <tags> entries fit within 25 bytes');

    // Every blob/master/<path> URL in <readme>, <changelog>, and <description><long> resolves to a real file.
    $blobPrefix = 'https://github.com/0xNath/glpi-realtime/blob/master/';
    $repoLinks = [(string) $xml->readme, (string) $xml->changelog];
    foreach ($xml->description->long->children() as $descNode) {
        preg_match_all('~' . preg_quote($blobPrefix, '~') . '([^\s)#]+)~', (string) $descNode, $lm);
        foreach ($lm[0] as $u) {
            $repoLinks[] = $u;
        }
    }
    foreach (array_values(array_unique($repoLinks)) as $url) {
        $rel = str_starts_with($url, $blobPrefix) ? explode('#', substr($url, strlen($blobPrefix)), 2)[0] : '';
        $expect($rel !== '' && is_file("$root/$rel"), "plugin.xml repo link resolves to $rel");
    }

    // Logo and screenshots format & uniqueness.
    $rawImgPrefix = 'https://raw.githubusercontent.com/0xNath/glpi-realtime/master/docs/img/';
    $logoUrl = (string) $xml->logo;
    $expect($logoUrl === $rawImgPrefix . 'logo.png' && is_file("$root/docs/img/logo.png"), 'plugin.xml <logo> points to existing docs/img/logo.png');
    $shots = [];
    $badShots = [];
    foreach ($xml->screenshots->screenshot as $s) {
        $su = (string) $s;
        $shots[] = $su;
        if (!str_starts_with($su, $rawImgPrefix) || !str_ends_with($su, '.png')) {
            $badShots[] = $su;
        }
    }
    $expect($shots !== [] && $badShots === [] && count($shots) === count(array_unique($shots)), 'plugin.xml <screenshots> has ' . count($shots) . ' unique docs/img/*.png URLs');
}

// --- Every plugin/tests/*_test.php is invoked by scripts/test-php.sh ---------------------
$testPhpSh = $read('scripts/test-php.sh');
$phpTests = glob("$root/plugin/tests/*_test.php") ?: [];
sort($phpTests);
foreach ($phpTests as $testFile) {
    $base = basename($testFile);
    $expect(str_contains($testPhpSh, "plugin/tests/$base"), "scripts/test-php.sh runs plugin/tests/$base");
}

exit($failures === 0 ? 0 : 1);
