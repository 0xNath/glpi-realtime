<?php

/**
 * Records which lines of the plugin a PHP process ran (pcov, or Xdebug), into
 * $PHP_COVERAGE_DIR; coverage_report.php adds the files up. Prepended (auto_prepend_file)
 * to each test script by scripts/test-php.sh when PHP_COVERAGE_DIR is set, and to every
 * request and console command of the e2e environment started with PHP_COVERAGE=1
 * (e2e/env/Containerfile).
 *
 * Counted: src/, ajax/, front/, setup.php and hook.php of the plugin in $PHP_COVERAGE_ROOT
 * (default: this repository's plugin/), as paths relative to it ("src/Config.php"), so
 * that the unit tests' files and the e2e environment's add up. One JSON file per distinct
 * result, named by its hash: the thousands of requests of an e2e run that run the same
 * lines write the same file.
 */

declare(strict_types=1);

(static function (): void {
    $dir = getenv('PHP_COVERAGE_DIR');
    if (!is_string($dir) || $dir === '') {
        return;
    }
    $root = realpath((string) (getenv('PHP_COVERAGE_ROOT') ?: __DIR__ . '/..'));
    if ($root === false) {
        return;
    }
    if (function_exists('pcov\\start')) {
        \pcov\start();
        $collect = static fn (): array => \pcov\collect(\pcov\all);
    } elseif (function_exists('xdebug_start_code_coverage')) {
        xdebug_start_code_coverage(XDEBUG_CC_UNUSED | XDEBUG_CC_DEAD_CODE);
        $collect = static fn (): array => xdebug_get_code_coverage();
    } else {
        fwrite(STDERR, "coverage: neither pcov nor Xdebug is loaded\n");
        return;
    }
    register_shutdown_function(static function () use ($dir, $root, $collect): void {
        $lines = [];
        foreach ($collect() as $file => $hits) {
            $file = (string) $file;
            if (!str_starts_with($file, $root . '/')) {
                continue;
            }
            $rel = substr($file, strlen($root) + 1);
            if (!preg_match('~^(?:(?:src|ajax|front)/.+|setup|hook)\.php$~', $rel)) {
                continue;
            }
            // 1: run; -1: not run; -2 (Xdebug): dead code, not counted.
            $l = array_map(static fn ($h) => $h > 0 ? 1 : -1, array_filter($hits, static fn ($h) => $h !== -2));
            ksort($l);
            $lines[$rel] = $l;
        }
        if ($lines === []) {
            return;
        }
        ksort($lines);
        $json = (string) json_encode($lines);
        $out = $dir . '/' . hash('sha256', $json) . '.json';
        if (!is_file($out)) {
            // Written aside, then renamed: concurrent requests never read half a file.
            $tmp = $out . '.' . getmypid() . '.tmp';
            if (@file_put_contents($tmp, $json) !== false) {
                @rename($tmp, $out);
            }
        }
    });
})();
