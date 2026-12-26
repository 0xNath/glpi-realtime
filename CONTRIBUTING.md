# Contributing

## Layout

- `server/`: WebSocket server in Rust (tokio, axum, fred/Valkey).
- `plugin/`: GLPI plugin `realtime` (PHP): issues session tokens and per-item grants.
- `client/`: browser client in TypeScript, bundled into `plugin/public/realtime.js`,
  `plugin/public/realtime-worker.js`, `plugin/public/realtime.css`,
  `plugin/public/realtime-world.js`, and `plugin/public/realtime-world.css`.
- `deploy/`: `install.sh` (installs and upgrades the binary and the plugin), and
  `examples/`: configuration, systemd unit, system user, Valkey, nginx and Apache vhosts.
- `e2e/`: end-to-end tests in a real Chromium, against your GLPI or a disposable one
  (`e2e/env/`, containers) ([setup](e2e/README.md)).
- `docs/`: protocol, security model, troubleshooting; `docs/img/`: the screenshots.

## Build and test

Requirements: Rust ≥ 1.89, Node ≥ 22.6, `valkey-server` ≥ 9.0 (integration tests),
`php` (8.4) with the `redis` extension (plugin and interop tests; the test scripts use
`PHP` if set, otherwise `php-legacy` — e.g. on Arch Linux — then `php`), and optionally
`composer` (PHPStan, the plugin's static analysis against GLPI 11's and 12's sources;
skipped without composer, the CI runs it).

A ready-to-use devcontainer is provided in `.devcontainer/` (Rust, Node 22, PHP 8.4 with
`phpredis`, Composer, and Valkey 9.0) so you can run `./scripts/test-all.sh` out of the
box on Debian, Ubuntu, macOS or Windows without installing toolchains on the host.

```bash
./scripts/test-all.sh          # Rust unit + integration, PHP plugin (tests, PHPStan), client (tsc, oxlint, tests)
(cd server && cargo build --release)
(cd client && npm ci && npm run build)
```

The client's generated assets (`plugin/public/realtime.js`, `plugin/public/realtime.js.map`,
`plugin/public/realtime-worker.js`, `plugin/public/realtime-worker.js.map`,
`plugin/public/realtime.css`, `plugin/public/realtime-world.js`,
`plugin/public/realtime-world.js.map`, and `plugin/public/realtime-world.css`) are
committed: rebuild them after a change in `client/src`. If rebasing or merging causes a
conflict on the bundle, do not resolve it by hand — pick either side, rebuild from
`client/src`, and stage the result:

```bash
git checkout --ours -- plugin/public/realtime.js plugin/public/realtime.js.map \
    plugin/public/realtime-worker.js plugin/public/realtime-worker.js.map \
    plugin/public/realtime.css plugin/public/realtime-world.js \
    plugin/public/realtime-world.js.map plugin/public/realtime-world.css
(cd client && npm run build)
git add plugin/public/realtime.js plugin/public/realtime.js.map \
    plugin/public/realtime-worker.js plugin/public/realtime-worker.js.map \
    plugin/public/realtime.css plugin/public/realtime-world.js \
    plugin/public/realtime-world.js.map plugin/public/realtime-world.css
```

## End-to-end tests

Against a disposable GLPI in containers (Docker or Podman; any `docker.io/glpi/glpi` tag
with `GLPI_VERSION`):

```bash
e2e/env/up.sh && (cd e2e && npm ci && E2E_ENV_FILE=../.e2e.local.env npx playwright test)
e2e/env/sync.sh                # after a plugin or client change: copied in, seconds
e2e/env/down.sh
```

`up.sh` loads every plugin class and runs the plugin's database code inside the real
GLPI, and stops GLPI's automatic actions (time stays frozen: a run hours later tests the
same thing). Each test creates and removes its own items, so Playwright runs several
workers; against your own GLPI the tests share the seeded items, one at a time. Tests
wait on conditions, never for a fixed time (the CI refuses `waitForTimeout`).

The README's screenshots come from the same environment:
`npx playwright test --config screenshots.config.ts` in `e2e/`.

## What the CI checks

Every pull request runs the suites above, plus:

- the end-to-end tests on GLPI 11.0, 12.0.0 and the latest 12.0, after an upgrade from
  the previous release; accessibility checks (axe-core, WCAG 2.1 AA) of the real-time
  layer's elements; any PHP error of the plugin in GLPI's log fails the job;
- a load test (2 000 connections, every p99 under 1 s) and fuzzing of what browsers and
  Valkey send the server:

  ```bash
  cd server && cargo run --release --example loadtest -- --valkey unix:///path/to/valkey.sock \
      --connections 2000 --rooms 200 --check --max-p99-ms 1000 --max-rss-mib 768
  cargo +nightly fuzz run message --fuzz-dir fuzz     # and room, batch, handshake (cargo-fuzz)
  ```

- the examples of `deploy/`, run through the software they are written for (server,
  Valkey, nginx, Apache httpd, Caddy, compose): `scripts/check-examples.sh` locally;
- the server's packages, built and installed in Debian, Ubuntu and AlmaLinux containers.

## Proposing a change

The pull request template lists what a change needs: the suites passing, end-to-end
tests for what browsers see, the bundle rebuilt, translations extracted, and an entry in
CHANGELOG.md (with a "Configuration" paragraph when users must edit something). A bug fix
comes with a test that fails without it.

## Translations

- Plugin messages: GLPI's gettext, domain `realtime` (`plugin/locales/*.po`, compiled
  `.mo`; French, Spanish, German, Brazilian Portuguese and Italian are shipped). After
  changing them, `python3 scripts/i18n.py` extracts the strings and compiles; the French
  catalog must stay complete.
- Browser texts: French and English are built in; Spanish (`es_ES`), German (`de_DE`),
  Brazilian Portuguese (`pt_BR`) and Italian (`it_IT`) ship in `plugin/locales/client/`.
  Any other language: `cd client && npm run i18n-template` writes
  `plugin/locales/client-template.json`; copy it to `plugin/locales/client/<lang>.json`
  (`nl_NL.json` or `nl.json`, after GLPI's language codes), translate the texts (`{0}`,
  `{1}`… are values), and deploy: no rebuild.

Releases, packages and the project's automation: [docs/maintainers.md](docs/maintainers.md).
