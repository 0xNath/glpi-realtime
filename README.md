# glpi-realtime

[![CI](https://github.com/0xNath/glpi-realtime/actions/workflows/ci.yml/badge.svg?branch=master)](https://github.com/0xNath/glpi-realtime/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/0xNath/glpi-realtime)](https://github.com/0xNath/glpi-realtime/releases/latest)
![GLPI 11 | 12](https://img.shields.io/badge/GLPI-11%20%7C%2012-2f6feb)
[![License: GPL-3.0-or-later](https://img.shields.io/badge/License-GPL--3.0--or--later-blue)](#license)
[![Container image](https://img.shields.io/badge/ghcr.io-glpi--realtime-2496ed)](https://github.com/0xNath/glpi-realtime/pkgs/container/glpi-realtime)
[![Rust server](https://img.shields.io/badge/Rust-server-dea584)](server/)
[![PHP >= 8.2](https://img.shields.io/badge/PHP-%E2%89%A58.2-777bb4)](plugin/)

A real-time layer for GLPI 11 and 12. Technicians see who else is on a ticket and what
changes, without reloading the page.

- **Presence**: who is on an item or a list, with GLPI's avatars.
- **One editor at a time** for an item's fields. GLPI also refuses to save a form that is
  older than the item.
- **Live changes**: the ticket's timeline updates as people answer. Lists mark the rows
  that someone else changed.
- **Shared drafts**: see who is writing an answer, follow the draft live, and take it
  over if they left.
- **Notification bell**: what GLPI would mail (followups, tasks, solutions, approvals,
  mentions, time to resolve), with read and unread, and "Assume".

Presence, list change markers and the single editor work on every enabled GLPI item
(assets, projects). The live timeline, shared drafts, unread markers and the bell are for
tickets, changes and problems (see the [feature matrix](docs/configuration.md#feature-matrix)
by role and item type). GLPI works unchanged when the server, Valkey or the plugin is
missing.

| | |
|---|---|
| ![Who else is on the ticket, with GLPI's user card](docs/img/presence.png) | ![The bell: queues, read and unread, assume, a ticket due soon](docs/img/bell.png) |
| ![One editor of the fields at a time](docs/img/fields-lock.png) | ![Following a colleague's draft live](docs/img/draft.png) |

## How it works

```mermaid
flowchart LR
    browser["Browser<br/>(client: realtime.js)"]
    web["Web server<br/>nginx or Apache"]
    php["GLPI on PHP<br/>(plugin realtime)"]
    server["glpi-realtime<br/>(Rust)"]
    valkey[("Valkey")]

    browser -- "GLPI pages (HTTPS)" --> web
    browser -- "wss" --> web
    web -- "PHP-FPM or mod_php" --> php
    web -- "/ws, unix socket" --> server
    php -- "writes tokens and grants,<br/>publishes events" --> valkey
    server -- "reads tokens and grants,<br/>subscribes to events" --> valkey
```

GLPI decides who sees what. The plugin writes each session's rights into Valkey, and the
server only reads them. The WebSocket carries no ticket content except shared drafts.
Browsers reload everything else from GLPI. See [docs/security.md](docs/security.md).

## Install

You need GLPI 11 or 12 with PHP's `redis` extension, Valkey ≥ 9.0 (or Redis ≥ 7.4),
systemd, nginx or Apache httpd ≥ 2.4.47, and HTTPS, on Linux x86_64 or aarch64.

1. Download a release and run `deploy/install.sh`. It installs the server and the
   plugin, and you run it again for every upgrade.
2. Set up the server, Valkey and the web server once, from `deploy/examples/`. The
   project never writes system configuration.
3. Check everything in **Setup > Plugins > Realtime**, or with
   `php bin/console plugins:realtime:check`.

The steps are in [docs/install.md](docs/install.md), with packages for Debian, Ubuntu and
RHEL (.deb, .rpm), a container setup, and how to upgrade.

## Documentation

- [Install and upgrade](docs/install.md)
- [Configuration](docs/configuration.md): settings, who has the plugin, item types, [feature matrix](docs/configuration.md#feature-matrix)
- [Troubleshooting](docs/troubleshooting.md)
- [Operations](docs/operations.md): health, metrics, performance
- [Security model](docs/security.md), [reporting a vulnerability](SECURITY.md)
- [Protocol](docs/protocol.md)
- [Plugin integrations](docs/integrations.md): pushing bell notifications from other GLPI plugins
- [Changes](CHANGELOG.md)
- [Contributing](CONTRIBUTING.md): build, tests, translations

## License

GPL-3.0-or-later.
