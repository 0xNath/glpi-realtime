<?php

/**
 * @license GPL-3.0-or-later
 */

declare(strict_types=1);

namespace GlpiPlugin\Realtime;

/**
 * Resets every per-request static buffer and cache held by the plugin.
 *
 * Traditional PHP SAPIs (PHP-FPM, uWSGI, Apache) start each request with fresh static
 * properties, whereas tests and long-lived PHP workers reuse the process across requests.
 * Calling RequestState::reset() clears all buffered events, notifications, caches, locks
 * and Valkey failure flags in one call while leaving test doubles untouched.
 */
final class RequestState
{
    public static function reset(): void
    {
        Events::reset();
        InboxBuffer::reset();
        InboxCache::reset();
        InboxPreferences::reset();
        SharedRead::reset();
        RightsWatch::reset();
        ConcurrencyGuard::reset();
        SolutionGuard::reset();
        Access::reset();
        Settings::reset();
        Valkey::reset();
    }
}
