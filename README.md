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

> [!NOTE]
> **Project status**: This project was developed entirely with AI assistance and is still
> in active development. It has been running in production on a small group of very active
> GLPI users for several days.
>
> To evaluate it safely with minimal blast radius, activation can be restricted to specific
> **profiles** and/or **user groups** ([Who has the plugin](docs/configuration.md#who-has-the-plugin)).
> Thanks to its **fail-open architecture** ([docs/architecture.md](docs/architecture.md)),
> stopping the `glpi-realtime` server or Valkey does not disrupt GLPI: Valkey calls time
> out after 50 ms and disable real-time for the rest of the request, and real-time hooks
> are isolated so GLPI continues to work normally.

- **Presence**: who is on an item or a search list row, with GLPI's avatars, active/idle
  rings, composing/editing mini-badges, and live connection RTT.
- **One editor at a time**: exclusive fields lock and single-solution guard, backed by
  server-side conflict protection so outdated forms cannot overwrite newer changes.
- **Live timeline & lists**: new followups, tasks, solutions, and edits appear without
  reloading, with unread markers, floating jump pills, and scroll-preserving list refresh.
- **Shared & auto-saved drafts**: followup, task, and solution drafts (content, privacy,
  form fields, pasted images) are automatically persisted on the server and in
  `localStorage` so you can resume after a reload or crash with an age & text preview,
  follow a colleague's draft live in a sandboxed frame, or hand off / take over editing.
- **Notification bell & full history**: instant bell with queues (*Mine*, *Team*,
  *Observed*, *Requested*…), `@mentions`, SLA alerts, *Assume*, quick search, keyboard
  shortcuts (`Alt+N`, `j`/`k`, `m`), browser tab badge, distinct tones, foreground-tab
  suppression, large-team noise controls, and a filterable history page with batch actions.
- **Modular & extensible**: toggle each module independently, diagnose the full stack from
  GLPI's config page, dark-theme & WCAG AA support, and a [public PHP API](docs/integrations.md)
  for other GLPI plugins.

See [docs/features.md](docs/features.md) for the complete feature list and the
[feature matrix](docs/configuration.md#feature-matrix) by role and item type. GLPI works
unchanged when the server, Valkey or the plugin is missing.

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
Browsers reload everything else from GLPI. See [docs/architecture.md](docs/architecture.md)
for detailed technical and functional diagrams, and [docs/security.md](docs/security.md).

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

- [Features](docs/features.md): complete inventory of all implemented features
- [Architecture](docs/architecture.md): technical and functional diagrams (Mermaid.js)
- [Install and upgrade](docs/install.md)
- [Configuration](docs/configuration.md): settings, who has the plugin, item types, [feature matrix](docs/configuration.md#feature-matrix)
- [Troubleshooting](docs/troubleshooting.md)
- [Operations](docs/operations.md): health, metrics, performance
- [Security model](docs/security.md), [reporting a vulnerability](SECURITY.md)
- [Protocol](docs/protocol.md)
- [Plugin integrations](docs/integrations.md): pushing bell notifications from other GLPI plugins
- [Changes](CHANGELOG.md)
- [Contributing](CONTRIBUTING.md): build, tests, translations
