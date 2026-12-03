<?php

// The disposable GLPI logs deprecations too (GLPI logs warnings and worse by default):
// php-errors.sh then fails a run when the plugin calls something GLPI deprecated, long
// before a GLPI release removes it.
define('GLPI_LOG_LVL', 'info');
