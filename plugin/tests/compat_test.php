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
exit($failures === 0 ? 0 : 1);
