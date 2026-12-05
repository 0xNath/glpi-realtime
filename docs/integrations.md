# Integrating other GLPI plugins

Other GLPI plugins can push notifications directly into **glpi-realtime**'s bell
(database row + live WebSocket alert) through `GlpiPlugin\Realtime\Api` without touching
Valkey or the internal WebSocket protocol.

## Requirements

- Always guard calls with `class_exists(\GlpiPlugin\Realtime\Api::class)` so your plugin
  keeps working unchanged when `glpi-realtime` is not installed.
- Every `Api` method **fails open**: if the bell feature is disabled, Valkey is down, or an
  argument is invalid, it returns `false` / `0` without throwing.
- GLPI's own `READ` check still applies when each recipient opens their bell.

## Example

```php
use GlpiPlugin\Realtime\Api;

if (class_exists(Api::class) && Api::isAvailable()) {
    Api::notify(
        'Ticket',
        $ticketId,
        'sensitive_document',
        $recipientUserIds,
        [
            'message' => 'Sensitive data detected in an attached document',
            'channel' => 'direct', // 'direct' | 'group' | 'other'
            'system'  => true,     // true for cron/scanner alerts (not suppressed for current user)
            'flush'   => true,     // set true in CLI / cron tasks; optional in web requests
        ],
    );
}
```

## Parameters

| Argument / option | Description |
|---|---|
| `$itemtype` | GLPI item class (`[A-Za-z_\\]{1,64}`), e.g. `Ticket`, `Change`, `Problem`. |
| `$itemsId` | Positive item ID. |
| `$event` | Event slug (`[a-z0-9_]{1,32}`). Built-in `Inbox::*` constants use glpi-realtime's localized labels; custom slugs display `options['message']` in the bell. |
| `$userIds` | List of GLPI user IDs (deduplicated; non-positive IDs ignored). |
| `channel` | `'direct'` (default), `'group'`, or `'other'`. |
| `message` | Plain-text summary shown in the bell for custom events (trimmed so the JSON-encoded `detail` payload fits in `VARCHAR(255)`, always rendered as text). |
| `detail` | Optional extra JSON-serializable associative array merged into the row's detail payload. |
| `system` | When `true`, records `actor_users_id = 0` so alerts from background jobs or scanners are delivered even to the user whose request triggered the job. |
| `flush` | When `true`, writes rows and publishes live pushes immediately instead of waiting for PHP shutdown (recommended in CLI / cron tasks). |
