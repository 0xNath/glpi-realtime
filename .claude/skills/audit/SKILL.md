---
name: audit
description: Run a focused security, performance, robustness, and documentation audit of glpi-realtime, fixing verified issues in small PRs with regression tests, CI invariants, and fresh-context reviews.
---

# Auditing glpi-realtime

Use this checklist for targeted or full 4-axis audits of `glpi-realtime`. Focus only on
real, verified issues (never cosmetic refactors).

## 1. Four audit axes

1. **Security & privacy**:
   - Browser client (`client/src/`): draft HTML sanitization (mXSS, GET-CSRF URLs, CSS
     `url()`, inline handlers), user-scoped `localStorage`/`BroadcastChannel`, strict CSP
     (GLPI 13), zero secrets in diagnostics/logs.
   - Rust server (`server/src/`): grant flag enforcement on every live delivery and
     command (`sub`, `watch`, `lock`, `unlock`, `draft*`, `draft_handoff`, `regrant`),
     session refresh (`groups`, `anon_view`), helpdesk agent anonymization, rate limiting
     (text + binary frames), bounded memory/maps/watchers/images.
   - PHP plugin (`plugin/`): `Session::checkLoginUser()` + `Access::check()` on every
     AJAX endpoint, `can(READ)` / `canUpdateItem()` / `canAssignToMe()` checks, private
     content / `@mention` / GLPI 12 private document visibility, helpdesk anonymization,
     `allowed_groups` enforcement, `InboxCache` session/entity isolation.
   - Valkey ACLs (`deploy/examples/valkey.conf.example`): every PHP command allowed under
     `rt-glpi` and every Rust/Lua command allowed under `rt-server`.
2. **Performance & scalability**:
   - SQL: eliminate N+1 queries (batch existence, user names, preferences, unassigned items).
   - Valkey: pipeline batch operations, avoid `O(K*E)` nested `SCAN`s, skip unused JSON
     serialization and unnecessary `writer_left` round-trips for pure readers.
   - Client & wire: SharedWorker WS multiplexing, `BroadcastChannel` inbox/timeline sharing,
     incremental `draft_patch`, `O(N)` DOM reconciliation, bounded backoff jitter.
3. **Robustness & concurrency**:
   - Client: SharedWorker port liveness (sleep/freeze safe), `bfcache` (`pagehide`/`pageshow`),
     leader failover, `sub`/`regrant`/`lock` race conditions, observer/timer disposal.
   - Server: CAS on lock takeovers, `presence_touch` expiry restoration, pub/sub lag/reconnect
     recovery, slow-client abort.
   - PHP: fail-open on Valkey failures, boolean/pipeline error checking, `InboxCache`
     generation-stamped invalidation, `ConcurrencyGuard` / `SolutionGuard` correctness.
4. **Documentation, packaging & CI invariants**:
   - Keep `README.md`, `CONTRIBUTING.md`, `CHANGELOG.md`, `docs/*.md`, `deploy/examples/*`,
     and `plugin/locales/fr_FR.po` aligned with the code.
   - Keep every `client/package.json` build output synced across `deploy/install.sh`,
     `e2e/env/sync.sh`, `plugin/src/Health.php`, `.github/workflows/ci.yml`,
     `.gitattributes`, and `.agents/skills/release/SKILL.md`.
   - Turn every bug class into a permanent mechanical CI guard (`plugin/tests/docs_test.php`,
     `plugin/tests/acl_test.php`, `server/tests/acl.rs`).

## 2. Execution rules

- Group fixes into **small, coherent PRs** (one topic per PR) on a feature branch; never
  push directly to `master`. Enable auto-merge (`gh pr merge --auto --squash --delete-branch`).
- **Prove before fixing**: write a regression test that fails on the old code, then apply
  the fix and verify it passes.
- **One heavy job at a time** on the desktop (31 GiB shared): never overlap `cargo`,
  large Node test runs, or container builds. Cap Node tests with
  `NODE_OPTIONS="--max-old-space-size=256" node --test --test-concurrency=1`.
- **Fresh-context review**: before pushing each PR, delegate a diff review (security,
  regressions, docs) to a fresh `research` subagent that did not write the code; fix every
  confirmed finding and re-verify.
- Run `python3 scripts/i18n.py && python3 scripts/i18n.py --check` after any PHP edit
  touching `__()` or line numbers.
- Do not consider the audit complete until all PRs pass CI (PHPStan GLPI 11/12, CodeQL,
  Rust, client, PHP, examples, E2E) and merge into `master`.
