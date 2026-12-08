# Maintainers

What only maintainers do: publish releases, set up translation hosting, run the project's
automation. Building and testing: [CONTRIBUTING.md](../CONTRIBUTING.md).

## Releases

The `/release` skill of Claude Code (`.claude/skills/release/`) prepares one: suites,
end-to-end matrix, review, CHANGELOG, version bump. A maintainer pushes the `v*` tag.

For each tag, the CI publishes, once every suite, the dependency audits, the load test,
the fuzzing and the end-to-end tests pass:

- the archives, built by `scripts/release.sh`:
  `dist/glpi-realtime-<version>-linux-<arch>.tar.gz` (static binary when the
  `x86_64-unknown-linux-musl` target is installed, plugin, `deploy/`, docs),
  `dist/glpi-plugin-realtime-<version>.tar.bz2` and `SHA256SUMS`;
- the server's packages (below);
- the server's image, `ghcr.io/0xnath/glpi-realtime:<version>`.

Then it checks what users get: the published archive (checksum, attestation) installed in
a disposable GLPI (`RELEASE_ARCHIVE` of `e2e/env/up.sh`) and the end-to-end tests run on
it. `deploy/install.sh` also works from a built repository.

## Packages (.deb, .rpm)

`scripts/package.sh <binary> [arch]` builds them into `dist/` with
[nfpm](https://nfpm.goreleaser.com/) (`packaging/nfpm.yaml`, the maintainer scripts in
`packaging/`; `scripts/install-nfpm.sh <dir>` fetches the pinned nfpm, checked against its
SHA-256). `scripts/check-packages.sh <deb> <rpm>` installs them in Debian, Ubuntu and
AlmaLinux containers and checks what docs/install.md promises: a configuration created
only when there is none and kept on upgrade and removal, a manual installation left as it
was, `deploy/install.sh` leaving the packaged binary alone. The CI runs both on every pull
request and publishes the packages with each release.

## The CI's schedule

On pull requests, master, tags, and every Monday at 02:00 UTC:

- fuzzing: 20 s per target on pull requests, a minute on master and tags, 5 minutes on
  Mondays;
- end-to-end tests changed by a pull request run 5 times, to catch flaky ones; on
  Mondays, each test runs 3 times on GLPI 12.0;
- the end-to-end tests also run on the next GLPI 12.0 and GLPI's main branch, as
  warnings (not required); on Mondays, a failure there opens or updates an issue labelled
  `glpi-nightly`;
- on Mondays, a 10-minute soak test (`server/examples/soak.rs`) looks for what grows with
  use.

## Translations on Weblate

Translators can work on a hosted Weblate (e.g. hosted.weblate.org, free for libre
projects), set up by a maintainer with two components on this repository:

| Component | File format | File mask | Template |
|---|---|---|---|
| Plugin | gettext PO | `plugin/locales/*.po` | `plugin/locales/realtime.pot` |
| Browser | JSON nested structure | `plugin/locales/client/*.json` | `plugin/locales/client-template.json` |

with the "Compile MO files" add-on on the first one. Weblate opens pull requests; the CI
checks that the template matches the sources and every `.mo` matches its `.po`
(`scripts/i18n.py --check`), and that client catalogs match `client-template.json`
(`client/test/i18n.test.ts`).

## Claude Code

`CLAUDE.md` holds the project's rules and how to verify a change.
`.github/workflows/claude.yml` answers "@claude" from maintainers, triages new issues and
reviews pull requests once enabled: repository variable `CLAUDE_ENABLED=true`, secret
`ANTHROPIC_API_KEY` or `CLAUDE_CODE_OAUTH_TOKEN`, and the
[Claude GitHub app](https://github.com/apps/claude) installed.
