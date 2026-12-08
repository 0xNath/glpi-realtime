<?php

/**
 * Plugin classes extending GLPI's compile against GLPI 11's and GLPI 12's declarations:
 * a property or signature that fits only one of them is a compile error, which nothing
 * catches (the class's page breaks, or the plugin when it is loaded at init).
 * php plugin/tests/compat_test.php
 */

declare(strict_types=1);

$failures = 0;
$stubs = [
    // GLPI 11: untyped static properties.
    'GLPI 11' => 'abstract class CommonGLPI { public static $rightname = ""; public static function getTypeName($nb = 0) { return ""; }
        public function getTabNameForItem(CommonGLPI $item, $withtemplate = 0) { return ""; }
        public static function displayTabContentForItem(CommonGLPI $item, $tabnum = 1, $withtemplate = 0) { return false; } }',
    // GLPI 12: typed.
    'GLPI 12' => 'abstract class CommonGLPI { public static string $rightname = ""; public static function getTypeName($nb = 0) { return ""; }
        public function getTabNameForItem(CommonGLPI $item, $withtemplate = 0) { return ""; }
        public static function displayTabContentForItem(CommonGLPI $item, $tabnum = 1, $withtemplate = 0) { return false; } }',
];
$php = PHP_BINARY;
foreach ($stubs as $glpi => $stub) {
    foreach (['EntityTab'] as $class) {
        $file = realpath(__DIR__ . "/../src/$class.php");
        $code = $stub . ' class Entity extends CommonGLPI {} require ' . var_export($file, true) . '; echo class_exists(' . var_export("GlpiPlugin\\Realtime\\$class", true) . ', false) ? "ok" : "missing";';
        $out = shell_exec(escapeshellarg($php) . ' -d display_errors=stderr -r ' . escapeshellarg($code) . ' 2>&1');
        $ok = trim((string) $out) === 'ok';
        echo ($ok ? 'ok   ' : 'FAIL ') . "$class compiles against $glpi" . ($ok ? '' : ': ' . trim((string) $out)) . "\n";
        $failures += $ok ? 0 : 1;
    }
}

// Rows changed by a query: GLPI 12 and later deprecate DBmysql::affectedRows() (logged on
// every call), GLPI 11 has nothing else.
require_once __DIR__ . '/../src/Compat.php';
$glpi11 = new class {
    public function affectedRows(): int
    {
        return 3;
    }
};
$glpi12 = new class {
    public bool $deprecated = false;
    public function affectedRows(): int
    {
        $this->deprecated = true;
        return 3;
    }
    public function getAffectedRows(): int
    {
        return 4;
    }
};
$checks = [
    'affected rows on GLPI 11 (affectedRows())' => GlpiPlugin\Realtime\Compat::affectedRows($glpi11) === 3,
    'affected rows on GLPI 12+ (getAffectedRows())' => GlpiPlugin\Realtime\Compat::affectedRows($glpi12) === 4,
    'GLPI 12+: the deprecated affectedRows() is not called' => !$glpi12->deprecated,
];
// Global invariant: GLPI 12 Document_Item::SEEPRIVATE checks stay centralized in Compat.php.
$rawSeePrivate = [];
foreach (glob(__DIR__ . '/../src/*.php') ?: [] as $srcFile) {
    if (basename($srcFile) === 'Compat.php') {
        continue;
    }
    if (str_contains((string) file_get_contents($srcFile), 'Document_Item::SEEPRIVATE')) {
        $rawSeePrivate[] = basename($srcFile);
    }
}
$checks['Document_Item::SEEPRIVATE is centralized in Compat.php (not duplicated in: ' . implode(', ', $rawSeePrivate) . ')'] = $rawSeePrivate === [];
foreach ($checks as $name => $ok) {
    echo ($ok ? 'ok   ' : 'FAIL ') . "$name\n";
    $failures += $ok ? 0 : 1;
}
exit($failures === 0 ? 0 : 1);
