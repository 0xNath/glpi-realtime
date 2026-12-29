# glpi-realtime

[![CI](https://github.com/0xNath/glpi-realtime/actions/workflows/ci.yml/badge.svg?branch=master)](https://github.com/0xNath/glpi-realtime/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/0xNath/glpi-realtime)](https://github.com/0xNath/glpi-realtime/releases/latest)
![GLPI 11 | 12](https://img.shields.io/badge/GLPI-11%20%7C%2012-2f6feb)
[![License: GPL-3.0-or-later](https://img.shields.io/badge/License-GPL--3.0--or--later-blue)](LICENSE)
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

## Feature showcase

| Live presence & user cards | Notification bell & queues |
|---|---|
| ![Ticket presence bar showing active and idle rings, live status dot, and GLPI user info card on hover](docs/img/presence.png)<br>*Active (green) and idle (grey) presence rings, live connection status, and GLPI's user card on hover.* | ![Notification bell panel with queue tabs, quick search bar, mention, SLA alert, folded events, and Assume](docs/img/bell.png)<br>*Filter queues (All, New, Mine, Team, Observed, Requested…), `@mentions`, high-priority SLA alerts, folded events, Assume, and quick search.* |

| Shared live drafts with pasted images | Live timeline, unread divider & jump pill |
|---|---|
| ![Sandboxed live draft preview displaying text, a pasted diagnostic image, and Leave and Request hand controls](docs/img/draft.png)<br>*Follow a colleague's draft live in a sandboxed frame—including pasted images—with Leave and Request hand controls.* | ![Live ticket timeline showing New since your last visit divider, unread accent bar, and floating New entry jump pill](docs/img/timeline-live.png)<br>*New entries merge without reloading, with a New since your last visit divider, unread highlight, and floating New entry jump pill.* |

| Exclusive fields lock & takeover | Full notifications history (GLPI dark theme) |
|---|---|
| ![Ticket fields panel locked by another technician with Take over button and disabled Save button](docs/img/fields-lock.png)<br>*One editor of the fields at a time, with read-only locking and Take over when the holder becomes idle.* | ![Full notifications history table rendered in GLPI Dark Auror theme with search, multi-filters, batch Mark selected read, and Assume](docs/img/notifications-dark.png)<br>*Filterable full history page with status, period, priority, and entity filters, batch actions, and GLPI dark theme support.* |

<details>
<summary>More views: search list presence, live list updates, assets &amp; diagnostics</summary>

| Ticket list presence & composing badges | Live list change banner |
|---|---|
| ![GLPI ticket search list showing per-row presence avatars with composing pencil badge, idle ring, and unread dots](docs/img/list.png)<br>*Compact per-row avatars with composing mini-badges, active/idle rings, and unread row indicators.* | ![GLPI computer search list showing Items changed in this list banner with Refresh button and highlighted modified row](docs/img/list-changed.png)<br>*Rows edited by colleagues are highlighted live with a scroll-preserving Refresh banner.* |

| Assets presence & form lock | Built-in diagnostics, modular toggles & group rollout |
|---|---|
| ![GLPI Computer form showing presence avatar with lock badge and exclusive fields lock banner](docs/img/asset.png)<br>*Live presence with lock mini-badges and single-editor protection on Computers and other enabled GLPI assets.* | ![Setup > Plugins > Realtime page showing all green health checks, Copy diagnostics, five feature toggles, and Allowed groups](docs/img/checks.png)<br>*End-to-end health checks, Copy diagnostics, five independent feature toggles, and `allowed_groups` pilot filtering in **Setup > Plugins > Realtime**.* |

</details>

## How it works

The architecture is built around a strict separation of responsibilities:

- **GLPI (PHP plugin)** is the sole authority for MySQL/MariaDB data and permissions
  (`can(READ)` / `can(UPDATE)`).
- **Valkey** acts as the shared memory bridge: hashed session tokens, per-item grants,
  shared drafts, short-lived notification bell cache, and real-time Pub/Sub channels.
- **The Rust WebSocket server (`glpi-realtime`)** never talks to GLPI's database. It reads
  session tokens and grants from Valkey, maintains in-memory room presence and locks, and
  fans out live events over WebSocket.
- **Fail-open design**: if Valkey or the Rust server is unreachable, GLPI continues to
  operate normally without errors.

```mermaid
flowchart LR
    subgraph Browser["Browser (one profile)"]
        T1["Leader Tab\nrealtime.js (Bell + Sound + Timeline)"]
        T2["Follower Tabs\nrealtime.js (UI sync)"]
        SW["SharedWorker\nrealtime-worker.js (1 WS/profile)"]
        T1 <-- "BroadcastChannel (user-scoped)\n+ localStorage" --> T2
        T1 <-- "MessagePort" --> SW
        T2 <-- "MessagePort" --> SW
    end

    RP["Reverse Proxy\nnginx or Apache (HTTPS + WSS)"]

    subgraph GLPI["GLPI (PHP plugin)"]
        Hooks["Hooks and API\nEvents, InboxRecorder, RightsWatch, ConcurrencyGuard"]
        Ajax["AJAX Endpoints\ninbox.php, grant(s).php, session.php"]
    end

    DB[("MySQL / MariaDB\nGLPI data and rights")]
    VK[("Valkey\nrt:s:* | rt:g:* | rt:d:* | rt:ic:*\nPub/Sub rt:ev, rt:pc, rt:lc, rt:dc")]
    RS["Rust server glpi-realtime\n/ws | /health | /readyz | /metrics"]

    T1 -- "HTTPS (pages and AJAX)" --> RP
    SW -- "WSS /ws (or direct WS fallback)" --> RP
    RP -- "PHP-FPM / mod_php" --> GLPI
    RP -- "WebSocket proxy (unix socket)" --> RS
    GLPI <--> DB
    Hooks -- "Writes tokens/grants, invalidates cache,\npublishes events" --> VK
    Ajax -- "Reads/writes bell cache (rt:ic:*)\nand batched grants" --> VK
    RS -- "Reads tokens/grants/drafts,\nsubscribes to Pub/Sub" --> VK
```

The WebSocket carries no ticket content except shared drafts; browsers reload everything
else from GLPI (see [docs/security.md](docs/security.md)).

The full [Architecture & Functional Overview](docs/architecture.md) dives deeper into the
rest of the system with sequence and component diagrams:

- **[Authentication, grants, and live revocation](docs/architecture.md#2-authentication-grants-and-live-revocation)** —
  how `HttpOnly` SHA-256 cookies, per-item visibility grants, and instant `RightsWatch`
  revocation keep permissions strictly in sync with GLPI.
- **[Live collaboration on a ticket](docs/architecture.md#3-functional-flow-live-collaboration-on-a-ticket)** —
  how presence, exclusive locks, `ConcurrencyGuard` DB fingerprints, and live-streamed
  shared drafts with handoff/takeover run with zero MySQL queries while typing.
- **[Live timeline, notification bell, and cross-tab coordination](docs/architecture.md#4-functional-flow-live-timeline-notification-bell-and-cross-tab-coordination)** —
  how `SharedWorker` WebSocket multiplexing, `BroadcastChannel` leader election, and the
  Valkey `InboxCache` cut PHP/SQL load across open tabs while preventing duplicate chimes.
- **[Modular feature map](docs/architecture.md#5-modular-feature-map)** —
  how `presence`, `locks`, `timeline`, `drafts`, `bell`, and the public PHP API plug
  independently into the core stack.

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

- [Features](docs/features.md): complete inventory of all implemented real-time modules and user-facing features
- [Architecture](docs/architecture.md): technical and functional Mermaid.js diagrams (trust boundaries, auth & revocation, live collaboration, cross-tab coordination, modular map)
- [Install and upgrade](docs/install.md): quick-start container stack, release archive installation, `.deb`/`.rpm` packages, web server & Valkey setup, and upgrades
- [Configuration](docs/configuration.md): server & plugin settings, who has the plugin, item types, and [feature matrix](docs/configuration.md#feature-matrix)
- [Troubleshooting](docs/troubleshooting.md): diagnostic checks (`plugins:realtime:check`), common Valkey/proxy/opcache issues, and browser debug logging
- [Operations](docs/operations.md): `/health` and `/readyz` probes, Prometheus `/metrics`, Grafana dashboard & alerts, and Valkey restart recovery
- [Security model](docs/security.md): trust boundaries, `HttpOnly` SHA-256 session tokens, GLPI-only authorization, and live revocation
- [Security policy](SECURITY.md): private vulnerability reporting, supported versions, and security scope
- [Protocol](docs/protocol.md): WebSocket v1 wire specification (handshake checks, JSON frames, locks, shared drafts, `SharedWorker` multiplexing)
- [Plugin integrations](docs/integrations.md): public PHP API (`GlpiPlugin\Realtime\Api`) for pushing bell notifications from other GLPI plugins
- [Changes](CHANGELOG.md): release history, security fixes, and manual configuration notes for upgrades
- [Contributing](CONTRIBUTING.md): repository layout, devcontainer, building, unit/integration tests, and translations
- [End-to-end tests](e2e/README.md): Playwright test suite in real Chromium against a disposable containerized GLPI (11/12/nightly), upgrade checks, and PHP coverage
- [Maintainers](docs/maintainers.md): release process, `.deb`/`.rpm` packaging (`nfpm`), CI schedule (fuzzing, soak tests, GLPI nightly), and Weblate setup
- [AI agent guidelines](AGENTS.md) & [CLAUDE.md](CLAUDE.md): project rules, verification workflow, autonomy bounds, and pitfalls for coding agents

## Credits & Inspirations

Several user-facing features of **glpi-realtime** draw inspiration from existing plugins in
the GLPI ecosystem, re-implemented on top of `glpi-realtime`'s WebSocket push architecture:

- **[Notifier+](https://github.com/RicardoBarboza/glpi-plugin-notifier-plus)** by Ricardo
  Barboza (Omium Tecnologias & Negócios) — itself an enhanced fork of
  **[Notifier](https://github.com/dvbnl/glpi-plugin-notifier)** by DVBNL (with contributions
  from [dinoue/glpi-plugin-notifier](https://github.com/dinoue/glpi-plugin-notifier)):
  inspired the notification bell's feature set, recipient routing rules (actors, recursive
  groups, entity technicians for unassigned items, and the *Others* queue gated by `STEAL`),
  categorized queues (*All*, *New*, *Mine*, *Team*, *Others*, *Resolved*, *Closed* / *Ended*),
  event-grouping styles (*Priority*, *Combined*, *Multiple*), per-queue sound and user
  preferences, and the full notifications history page with 1-click *Assume*.
- **[Unread messages](https://glpi-plugins.readthedocs.io/en/latest/unread/index.html)**
  (GLPI Network plugin by Teclib'): inspired — strictly from its public documentation, with
  no code reused — the timeline *"New since your last visit"* unread separator and per-entry
  markers, unread row highlighting in search lists, and the per-entity *Shared reading* mode
  (**Administration > Entities > Realtime**, with inheritance and optional per-user opt-in).

### AI Agents & Toolchain

`glpi-realtime` is built with AI coding agents and an open-source development toolchain:

- **AI coding agents**: **Claude Code** (Anthropic, Claude models — configured via
  [`CLAUDE.md`](CLAUDE.md), [`.claude/skills/`](.claude/skills/), and automated PR review /
  issue triage via `claude-code-action` in [`.github/workflows/claude.yml`](.github/workflows/claude.yml))
  and **Google Antigravity** (Google DeepMind, Gemini models — configured via
  [`AGENTS.md`](AGENTS.md) and [`.agents/skills/`](.agents/skills/), with fresh-session
  review and multi-agent swarm workflows).
- **Server** ([`server/`](server/)): Rust (Tokio, Axum, `fred`, Prometheus `metrics`),
  `clippy`, `cargo-deny`, and `cargo-fuzz`.
- **Plugin** ([`plugin/`](plugin/)): PHP ≥ 8.2 (`phpredis`), PHPStan (checked against
  GLPI 11 and 12), and GNU `gettext`.
- **Client** ([`client/`](client/)): TypeScript, `esbuild`, `oxlint`, the Node.js test
  runner, and WebGL2.
- **Testing, packaging & CI**: Playwright (Chromium + `axe-core` accessibility audits),
  Podman / Docker Compose, Valkey, `nfpm` (`.deb`/`.rpm` packages via
  [`packaging/nfpm.yaml`](packaging/nfpm.yaml)), GitHub Actions
  ([`.github/workflows/ci.yml`](.github/workflows/ci.yml)), CodeQL, Dependabot
  ([`.github/dependabot.yml`](.github/dependabot.yml)), and `promtool` alongside nginx,
  Apache httpd, and Caddy configuration validation.
