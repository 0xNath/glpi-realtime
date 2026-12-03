# Contributing

- `server/`: WebSocket server in Rust (tokio, axum, fred/Valkey).
- `plugin/`: GLPI plugin `realtime` (PHP): issues session tokens and per-item grants.
- `client/`: browser client in TypeScript, bundled into `plugin/public/realtime.js`.
- `deploy/`: `install.sh` (installs and upgrades the binary and the plugin), and
  `examples/`: configuration, systemd unit, system user, Valkey, nginx and Apache vhosts.
- `e2e/`: end-to-end tests in a real Chromium, against your GLPI or a disposable one
  (`e2e/env/`, containers) ([setup](e2e/README.md)).
- `docs/`: protocol, security model, troubleshooting; `docs/img/`: the screenshots.

Requirements: Rust ≥ 1.85, Node ≥ 22.6, `valkey-server` (integration tests),
`php-legacy` with the `redis` extension (plugin and interop tests), `composer` (PHPStan,
the plugin's static analysis against GLPI 11's and 12's sources, downloaded once; skipped
without composer, run by the CI).

```bash
./scripts/test-all.sh          # Rust unit + integration, PHP plugin (tests, PHPStan), client (tsc, oxlint, tests)
(cd server && cargo build --release)
(cd client && npm ci && npm run build)
```

End-to-end, against a disposable GLPI in containers (Docker or Podman; any
`docker.io/glpi/glpi` tag with `GLPI_VERSION`):

```bash
e2e/env/up.sh && (cd e2e && npm ci && E2E_ENV_FILE=../.e2e.local.env npx playwright test)
e2e/env/sync.sh                # after a plugin or client change: copied in, seconds
e2e/env/down.sh
```

`up.sh` loads every plugin class and runs the plugin's database code inside the real
GLPI, and stops GLPI's automatic actions (time stays frozen: a run hours later tests the
same thing). Each test creates and removes its own items, so Playwright runs several
workers; against your own GLPI the tests share the seeded items, one at a time.

The CI runs them on GLPI 11.0, 12.0.0 and the latest 12.0, after an upgrade from the
previous release (`UPGRADE_FROM`), and, as warnings only, on the next 12.0 and GLPI's main
branch. They include accessibility checks (axe-core, WCAG 2.1 AA) of the real-time
layer's elements and a Valkey restart. The README's screenshots come from the same
environment: `npx playwright test --config screenshots.config.ts` in `e2e/`.

The CI also guards against performance regressions (2 000 connections, every p99 under
1 s) and fuzzes what browsers and Valkey send the server:

```bash
cd server && cargo run --release --example loadtest -- --valkey unix:///path/to/valkey.sock \
    --connections 2000 --rooms 200 --check --max-p99-ms 1000 --max-rss-mib 768
cargo +nightly fuzz run message --fuzz-dir fuzz     # and room, batch, handshake (cargo-fuzz)
```

Fuzzing: 20 s per target on pull requests, a minute on master and tags, 5 minutes on
the Monday run. A PHP error of the plugin in GLPI's log fails an end-to-end job even when
no test noticed it, and a pull request runs the end-to-end tests it changed 5 times.

The examples of `deploy/` run through the software they are written for (server,
Valkey, nginx, Apache httpd, Caddy, compose), in the CI and with
`scripts/check-examples.sh` (Docker or Podman).

Claude Code: `CLAUDE.md` holds the project's rules and how to verify a change; the
`/release` skill (`.claude/skills/release/`) prepares a release;
`.github/workflows/claude.yml` answers "@claude" from maintainers, triages new issues
and reviews pull requests once enabled (repository variable `CLAUDE_ENABLED=true`, secret
`ANTHROPIC_API_KEY` or `CLAUDE_CODE_OAUTH_TOKEN`, the [Claude GitHub app](https://github.com/apps/claude) installed).

Release archives (what users install): `scripts/release.sh` builds
`dist/glpi-realtime-<version>-linux-<arch>.tar.gz` (static binary when the
`x86_64-unknown-linux-musl` target is installed, plugin, `deploy/`, docs),
`dist/glpi-plugin-realtime-<version>.tar.bz2` and `SHA256SUMS`. The CI publishes them for
`v*` tags, once every suite, the dependency audits, the load test, the fuzzing and the
end-to-end tests pass, with the server's image; then it checks what users get: the
published archive (checksum, attestation) installed in a disposable GLPI
(`RELEASE_ARCHIVE` of `e2e/env/up.sh`) and the end-to-end tests run on it.
`deploy/install.sh` also works from a built repository.

Packages of the server (.deb, .rpm): `scripts/package.sh <binary> [arch]` builds them into
`dist/` with [nfpm](https://nfpm.goreleaser.com/) (`packaging/nfpm.yaml`, the maintainer
scripts in `packaging/`; `scripts/install-nfpm.sh <dir>` fetches the pinned nfpm, checked
against its SHA-256). `scripts/check-packages.sh <deb> <rpm>` installs them in Debian,
Ubuntu and AlmaLinux containers and checks what docs/install.md promises (a configuration
created only when there is none and kept on upgrade and removal, a manual installation
left as it was, `deploy/install.sh` leaving the packaged binary alone). The CI runs both on
every pull request and publishes the packages with each release.


## Translations

- Plugin messages: GLPI's gettext, domain `realtime` (`plugin/locales/*.po`, compiled
  `.mo`). Maintainers: `scripts/i18n.py` extracts the strings and compiles.
- Browser texts: French and English are built in. Any other language:
  `cd client && npm run i18n-template` writes `plugin/locales/client-template.json`; copy it
  to `plugin/locales/client/<lang>.json` (`de_DE.json` or `de.json`, after GLPI's language codes), translate
  the texts (`{0}`, `{1}`… are values), and deploy: no rebuild.

Translators can also work on a hosted Weblate (e.g. hosted.weblate.org, free for libre
projects), set up by a maintainer with two components on this repository:

| Component | File format | File mask | Template |
|---|---|---|---|
| Plugin | gettext PO | `plugin/locales/*.po` | `plugin/locales/realtime.pot` |
| Browser | JSON nested structure | `plugin/locales/client/*.json` | `plugin/locales/client-template.json` |

with the "Compile MO files" add-on on the first one. Weblate opens pull requests; the CI
checks that the template matches the sources (`scripts/i18n.py --check`).

