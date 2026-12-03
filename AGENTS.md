# glpi-realtime: notes for coding agents

Real-time layer for GLPI 11 and 12: Rust WebSocket server (`server/`), GLPI plugin
(`plugin/`, PHP), browser client (`client/`, TypeScript bundled into
`plugin/public/realtime.js`).

**`CLAUDE.md` is the project's rulebook.** It was written for Claude Code, but every rule
in it applies to any agent working here (where it says "Claude", read "the agent"). Read
it in full before changing anything. **`HANDOVER.md`** (when present) describes the work
in progress left by the previous agent: read it next.

## The essentials (details in CLAUDE.md)

- Answer the maintainer in **French**; code, comments, docs and commit messages in
  English.
- Never push to `master`: work on a branch, open a pull request, enable auto-merge
  (`gh pr merge --auto --squash`); `master` merges only when the required CI checks pass.
  Push with `git -c credential.helper= -c credential.helper='!gh auth git-credential' push -u origin <branch>`
  (do not touch git's configuration). CLAUDE.md names agent branches `claude/<topic>`;
  its rules about them (e.g. deleting them once merged) apply to your own prefix too.
- Tags and releases: allowed once the release pull request is merged into `master` and
  `master` CI is green — create and push `v<version>` with
  `git -c credential.helper= -c credential.helper='!gh auth git-credential' push origin v<version>`.
- Never without the maintainer: secrets, repository settings, deleting unmerged branches,
  rewriting published history, force pushes, deploying to their server (`sudo`), spending
  money, speaking publicly for the project.
- Changes of defaults, of configuration users must edit, of upgrade behaviour or of the
  protocol: allowed, but say so in the pull request (decision and alternatives) and in
  CHANGELOG.md (a "Configuration:" paragraph when users must edit something).
- A bug fix comes with a test that fails without it: show it failing on the old code.
- Verify by running, report the actual output (commands in CLAUDE.md, "Verify, do not
  assume"). Dependencies and CI actions: exact versions at least two weeks old.
- Never write system configuration (vhosts, units, /etc): the project ships examples in
  `deploy/examples/`. No `sudo` on this machine.

## This machine

- It is the maintainer's desktop (31 GiB, shared): **one heavy job at a time** (an e2e
  environment, a container build, a cargo build/test, a large Node test run: never two
  together). Tear down e2e environments (`e2e/env/down.sh`) when done.
- `composer` is not installed: PHPStan runs only in the CI's `test` job (read its log for
  "Found N errors"). Do not download tool binaries to run them locally; the CI installs
  them pinned and checksummed.
- Podman, not Docker; rootless: no port below 1024, unix socket paths under 108 bytes.

## Equivalences with Claude Code

- The `/release` skill: `.agents/skills/release/SKILL.md` (copy of
  `.claude/skills/release/SKILL.md`; keep both the same).
- "Review in a fresh session" (`/code-review`, `/security-review`): a review of the diff by
  a new agent conversation that did not write the code.
- `.claude/worktrees/` holds git worktrees of earlier Claude Code agents; see HANDOVER.md
  before removing any.
