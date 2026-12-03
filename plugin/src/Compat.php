<?php

/**
 * @license GPL-3.0-or-later
 */

declare(strict_types=1);

namespace GlpiPlugin\Realtime;

/**
 * What differs between the GLPI versions the plugin supports, in one place.
 */
final class Compat
{
    /**
     * Rows changed by the last query. GLPI 12 added DBmysql::getAffectedRows() and
     * deprecated affectedRows() (a deprecation logged on every call, GLPI 13 included);
     * GLPI 11 only has affectedRows().
     */
    public static function affectedRows(object $db): int
    {
        if (method_exists($db, 'getAffectedRows')) {
            $n = $db->getAffectedRows();
        } elseif (method_exists($db, 'affectedRows')) {
            $n = $db->affectedRows();
        } else {
            return 0;
        }
        return is_numeric($n) ? (int) $n : 0;
    }
}
