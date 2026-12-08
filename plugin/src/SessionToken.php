<?php

/**
 * @license GPL-3.0-or-later
 */

namespace GlpiPlugin\Realtime;

use Redis;
use Session;

/**
 * Opaque WebSocket token tied to the GLPI session.
 *
 * - Clear token (64 hex chars) only lives in an HttpOnly, Secure, SameSite=Strict cookie
 *   restricted to the WebSocket path: JavaScript never sees it, other GLPI URLs never get it.
 * - Valkey stores `rt:s:{sha256(token)}` => {uid, name, avatar, groups} with the PHP
 *   session lifetime;
 *   every GLPI request slides that TTL (one EXPIRE), so no extra request is ever needed.
 * - Logout and identity changes (impersonation) delete the key: the Rust server closes the
 *   corresponding connections.
 */
final class SessionToken
{
    private const SESSION_KEY = 'plugin_realtime';

    public static function onPostInit(mixed $unused = null): void
    {
        if (PHP_SAPI === 'cli' || session_status() !== PHP_SESSION_ACTIVE) {
            return;
        }
        if (self::isLogoutRequest()) {
            self::revoke();
            return;
        }
        $uid = Session::getLoginUserID();
        if (!is_numeric($uid) || (int) $uid <= 0) {
            return;
        }
        self::ensure((int) $uid);
    }

    public static function ensure(int $uid): void
    {
        if (!Access::allowed()) {
            self::revoke(); // their profile lost the right, or they switched to one without it
            return;
        }
        $state = $_SESSION[self::SESSION_KEY] ?? null;
        $ttl = Settings::sessionTtl();

        if (is_array($state) && ($state['uid'] ?? null) === $uid && isset($state['hash'])) {
            $facts = self::facts($uid);
            $factsChanged = ($state['facts'] ?? null) !== $facts;
            // Slide the TTL in one pipeline when facts are unchanged; when facts changed, check
            // session existence first so a revoked key is never resurrected by hMSet.
            $alive = Valkey::run(function (Redis $r) use ($state, $uid, $ttl, $facts, $factsChanged) {
                $key = self::sessionKey((string) $state['hash']);
                $userKey = Valkey::key('us:' . $uid);
                if (!$factsChanged) {
                    $res = $r->multi(Redis::PIPELINE)
                        ->expire($key, $ttl)
                        ->expire($userKey, $ttl)
                        ->exec();
                    return is_array($res) ? (bool) ($res[0] ?? false) : null;
                }
                if (!(bool) $r->expire($key, $ttl)) {
                    return false;
                }
                $res = $r->multi(Redis::PIPELINE)
                    ->hMSet($key, $facts)
                    ->expire($key, $ttl)
                    ->expire($userKey, $ttl)
                    ->exec();
                return is_array($res) && ($res[0] ?? false) !== false ? true : null;
            }, null);
            if ($alive === true && $factsChanged) {
                $_SESSION[self::SESSION_KEY]['facts'] = $facts;
            }
            if ($alive !== false) {
                return; // alive, or Valkey down (fail open: keep the current cookie)
            }
        } elseif (is_array($state) && isset($state['hash'])) {
            // Identity changed within the same PHP session (impersonation): revoke the old one.
            self::revoke();
        }

        self::issue($uid, $ttl);
    }

    /**
     * Re-syncs session facts (`groups`, `anon`, `anon_view`) onto an already-issued token
     * without issuing a new cookie (safe to call after response headers have been sent,
     * such as inside `post_item_form` after GLPI 12's `SessionVariables` middleware).
     */
    public static function syncFacts(int $uid): void
    {
        if (!Access::allowed()) {
            self::revoke();
            return;
        }
        $state = $_SESSION[self::SESSION_KEY] ?? null;
        if (!is_array($state) || ($state['uid'] ?? null) !== $uid || !isset($state['hash'])) {
            return;
        }
        $facts = self::facts($uid);
        if (($state['facts'] ?? null) === $facts) {
            return;
        }
        $ttl = Settings::sessionTtl();
        $ok = Valkey::run(static function (Redis $r) use ($state, $uid, $facts, $ttl): bool {
            $key = self::sessionKey((string) $state['hash']);
            if (!(bool) $r->expire($key, $ttl)) {
                return false;
            }
            $res = $r->multi(Redis::PIPELINE)
                ->hMSet($key, $facts)
                ->expire($key, $ttl)
                ->expire(Valkey::key('us:' . $uid), $ttl)
                ->exec();
            return is_array($res) && ($res[0] ?? false) !== false;
        }, false);
        if ($ok) {
            $_SESSION[self::SESSION_KEY]['facts'] = $facts;
        }
    }

    private static function issue(int $uid, int $ttl): void
    {
        // Never write a new token into Valkey/$_SESSION if the browser cannot receive its cookie:
        // otherwise subsequent ajax/session.php calls would see the un-delivered hash alive and skip re-issuing.
        if (PHP_SAPI !== 'cli' && self::$cookieSink === null && headers_sent()) {
            return;
        }
        $token = bin2hex(random_bytes(32));
        $hash = hash('sha256', $token);
        $name = (string) ($_SESSION['glpifriendlyname'] ?? $_SESSION['glpiname'] ?? '');
        $avatar = json_encode(self::avatar($uid));
        $facts = self::facts($uid);

        $ok = Valkey::run(function (Redis $r) use ($hash, $uid, $name, $avatar, $facts, $ttl) {
            $key = self::sessionKey($hash);
            $mine = Valkey::key('us:' . $uid); // sessions of this user (rights changes)
            $res = $r->multi(Redis::PIPELINE)
                ->hMSet($key, ['uid' => (string) $uid, 'name' => $name, 'avatar' => $avatar] + $facts)
                ->expire($key, $ttl)
                ->sAdd($mine, $hash)
                ->expire($mine, $ttl)
                ->exec();
            return is_array($res) && !in_array(false, $res, true);
        }, false);
        if (!$ok) {
            return;
        }

        $_SESSION[self::SESSION_KEY] = ['uid' => $uid, 'hash' => $hash, 'facts' => $facts];
        $options = [
            'expires'  => 0,
            'path'     => Settings::get('ws_path'),
            'secure'   => true,
            'httponly' => true,
            'samesite' => 'Strict',
        ];
        if (self::$cookieSink !== null) {
            (self::$cookieSink)(Settings::get('cookie_name'), $token, $options);
        } elseif (!headers_sent()) {
            setcookie(Settings::get('cookie_name'), $token, $options);
        }
    }

    /**
     * What may change during a session, refreshed on each request:
     * - `groups`: the user's GLPI groups as JSON (private tasks of "my groups");
     * - `anon_view`: "1" when this session must see support agents anonymized
     *   (self-service interface, entity setting `anonymize_support_agents`);
     * - `anon`: how this user appears to such sessions (JSON, "" when not anonymized).
     *
     * @return array{groups: string, anon_view: string, anon: string}
     */
    private static function facts(int $uid): array
    {
        $anon = self::anonymous($uid);
        return [
            'groups'    => self::groups(),
            'anon_view' => self::anonView() ? '1' : '0',
            'anon'      => $anon === null ? '' : (string) json_encode($anon),
        ];
    }

    /** Self-service session in any active entity that anonymizes support agents. */
    public static function anonView(): bool
    {
        try {
            if (Session::getCurrentInterface() !== 'helpdesk') {
                return false;
            }
            if (\Entity::getAnonymizeConfig() !== \Entity::ANONYMIZE_DISABLED) {
                return true;
            }
            $entities = $_SESSION['glpiactiveentities'] ?? [];
            if (is_array($entities)) {
                foreach ($entities as $eid) {
                    if (is_numeric($eid) && \Entity::getAnonymizeConfig((int) $eid) !== \Entity::ANONYMIZE_DISABLED) {
                        return true;
                    }
                }
            }
            return false;
        } catch (\Throwable) {
            return false;
        }
    }

    /**
     * How a support agent appears to self-service users when their entity anonymizes
     * agents (GLPI's generic name or nickname; initials on a neutral color, no picture).
     * Always emits a safe generic fallback for central sessions even when the agent's own
     * active entity disables anonymization, because the agent may view/edit items in a
     * child/sibling entity where self-service viewers have `anon_view = true` (the Rust
     * server strips `anon` whenever `anon_view == false`). Null for self-service sessions
     * and on GLPI lookup failures.
     *
     * @return array{name: string, avatar: array{picture: string, initials: string, color: string, fg: string}}|null
     */
    public static function anonymous(int $uid, ?int $entity = null): ?array
    {
        try {
            if (Session::getCurrentInterface() !== 'central') {
                return null;
            }
            $entity ??= (int) Session::getActiveEntity();
            $name = \User::getAnonymizedNameForUser($uid, $entity);
            $name = ($name !== null && $name !== '') ? $name : __('Helpdesk user');
            return ['name' => $name, 'avatar' => [
                'picture'  => '',
                'initials' => mb_strtoupper(mb_substr($name, 0, 2)),
                'color'    => '#667382',
                'fg'       => '#ffffff',
            ]];
        } catch (\Throwable) {
            return null;
        }
    }

    /** The user's GLPI groups as JSON (`[3,8]`): private tasks of "my groups". */
    private static function groups(): string
    {
        $ids = array_map('intval', (array) ($_SESSION['glpigroups'] ?? []));
        sort($ids);
        return json_encode(array_values(array_unique(array_filter($ids, static fn(int $g) => $g > 0))), JSON_THROW_ON_ERROR);
    }

    /** @internal tests: receives (name, value, options) instead of setcookie(). */
    public static ?\Closure $cookieSink = null;

    /**
     * The user's avatar exactly as GLPI draws it (components/user/picture.html.twig):
     * picture thumbnail, else initials on the user's color (or the default picture when the
     * entity disables initials).
     *
     * @return array{picture: string, initials: string, color: string, fg: string}|array{}
     */
    public static function avatar(int $uid): array
    {
        try {
            $user = new \User();
            if (!$user->getFromDB($uid)) {
                return [];
            }
            $picture = $user->getThumbnailPicturePath();
            $entity = (int) Session::getActiveEntity();
            if ($picture === null && !\Entity::getUsedConfig('display_users_initials', $entity)) {
                $picture = $user->getPicturePath();
            }
            $color = $user->getUserInitialsBgColor();
            return [
                'picture'  => (string) ($picture ?? ''),
                'initials' => $user->getUserInitials(),
                'color'    => $color,
                'fg'       => \Toolbox::getFgColor($color, 60),
            ];
        } catch (\Throwable) {
            return []; // never break a GLPI request for an avatar
        }
    }

    public static function revoke(): void
    {
        $state = $_SESSION[self::SESSION_KEY] ?? null;
        if (is_array($state) && isset($state['hash'])) {
            $hash = (string) $state['hash'];
            $uid = isset($state['uid']) && is_numeric($state['uid']) ? (int) $state['uid'] : 0;
            Valkey::run(static function (Redis $r) use ($hash, $uid): void {
                // Delete the session key first so keyspace revocation disconnects WebSockets
                // immediately even if subsequent grant cleanup times out.
                $pipe = $r->multi(Redis::PIPELINE);
                $pipe->del(self::sessionKey($hash));
                if ($uid > 0) {
                    $pipe->sRem(Valkey::key('us:' . $uid), $hash);
                }
                $pipe->exec();
                Grants::revokeSession($r, $hash);
            });
        }
        unset($_SESSION[self::SESSION_KEY]);
    }

    /** sha256 of the current token, if any. */
    public static function currentHash(): ?string
    {
        $state = $_SESSION[self::SESSION_KEY] ?? null;
        return is_array($state) && isset($state['hash']) ? (string) $state['hash'] : null;
    }

    public static function sessionKey(string $hash): string
    {
        return Valkey::key('s:' . $hash);
    }

    private static function isLogoutRequest(): bool
    {
        $path = parse_url((string) ($_SERVER['REQUEST_URI'] ?? ''), PHP_URL_PATH);
        return is_string($path) && str_ends_with($path, '/front/logout.php');
    }
}
