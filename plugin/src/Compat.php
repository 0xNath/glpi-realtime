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

    /**
     * Bitmask for viewing private documents on ITIL items (`Document_Item::SEEPRIVATE`,
     * introduced in GLPI 12). Returns null on GLPI 11 where private documents do not exist.
     */
    public static function documentSeePrivateRight(): ?int
    {
        return self::intClassConstant(\Document_Item::class, 'SEEPRIVATE');
    }

    private static function intClassConstant(string $class, string $constant): ?int
    {
        $name = $class . '::' . $constant;
        if (!defined($name)) {
            return null;
        }
        $val = constant($name);
        return is_int($val) ? $val : null;
    }
}
