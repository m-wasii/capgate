# Contributing to CapGate

Thanks for helping. This repository is the open-source MCP server and policy engine; the hosted
control plane lives in the private `capgate-cloud` repository. Issues and PRs here are for this
repository only.

By participating you agree to the [Code of Conduct](CODE_OF_CONDUCT.md). For security issues, follow
[SECURITY.md](SECURITY.md) instead of opening an issue.

## Setup

Requires **Node 22 or newer** (CI pins 26 from `.nvmrc`) and npm. Node 20 reached end of life on 2026-04-30, so it is no longer a supported floor.

Local secret hook is opt-in per clone: `git config core.hooksPath .githooks`. CI is the real gate.

### Windows (PowerShell)

```powershell
git clone https://github.com/m-wasii/capgate.git
cd capgate
npm ci
npm run build
npm test
npm run self-check
```

### macOS / Linux

```bash
git clone https://github.com/m-wasii/capgate.git
cd capgate
npm ci
npm run build
npm test
npm run self-check
```

### What each command does

| Command             | What it does                                                                                  | Expected result                          |
| ------------------- | --------------------------------------------------------------------------------------------- | ---------------------------------------- |
| `npm ci`            | Clean install exactly from `package-lock.json` (no lockfile drift). Use this, not `npm install`. | `added … packages`, `found 0 vulnerabilities` |
| `npm run build`     | `tsc -p tsconfig.json` → `dist/`. Tests run against `dist/`, not `src/`.                       | exit 0, no emit errors                    |
| `npm test`          | Builds, then `node --test "dist/*.test.js"`.                                                   | `tests 48`, `pass 48`, `fail 0`           |
| `npm run self-check`| Builds, then runs `scripts/self-check.mjs` against `policy.example.yaml` (policy + gating smoke test). | `capgate self-check ok`              |
| `npm run verify`    | What CI runs on both `ubuntu-latest` and `windows-latest`: `npm test` (build + tests) then `scripts/self-check.mjs`. | all tests pass, then `capgate self-check ok` |

The test tally grows over time; the pass count must equal the test count and `fail` must be `0`.

## Branching and worktrees

- One branch per Linear issue: `feat/cap-<n>-<slug>` (for example `feat/cap-54-community-templates`).
- Implementation work happens in a git worktree under `.worktrees/<branch>`, never directly in the
  primary checkout, and **one write agent owns one branch**. Details:
  [`.cursor/rules/parallel-agent-worktrees.mdc`](.cursor/rules/parallel-agent-worktrees.mdc) and
  [docs/parallel-agents.md](docs/parallel-agents.md).
- A fresh worktree has no `node_modules` — run `npm ci` in it once before testing.

## Pull requests

- **PR title must be exactly `CAP-N: <Linear issue title>`**, for example
  `CAP-54: OSS: SECURITY.md, CONTRIBUTING, CODE_OF_CONDUCT, issue templates`. The prefix and the
  title text are what auto-link the PR to Linear; a paraphrase breaks the link.
- Link the issue in the PR body.
- Keep the diff scoped to one issue. Do not reformat unrelated files, and do not mix an OSS change
  with a control-plane change.
- CI must be green on `ubuntu-latest` and `windows-latest`: `npm ci`,
  `npm audit --omit=dev --audit-level=high`, then `npm run verify`. A `verify` job aggregates the
  matrix legs so the required `verify` check still posts.

## Test-first

This repo builds red → green → refactor. Every behaviour change starts with a failing test written
from the issue's acceptance criteria, and the PR shows the evidence:

1. The **red** command and its exact failure output.
2. The **green** command and its tally.

"Tests added" is not evidence. A bug fix starts with a test that reproduces the bug against
unmodified `master`; if the test passes before the fix, it is not testing the bug. Never write a test
that cannot fail (`assert.ok(true)`, a snapshot of current output, an assertion against your own
constant). One test file per issue.

The full rule is in [`.cursor/rules/tdd.mdc`](.cursor/rules/tdd.mdc). A docs-only PR may state
"no test — docs only" in the TDD block.

## Commit style and DCO

- Commits are signed off under the Developer Certificate of Origin: commit with `git commit -s`.
  The `Signed-off-by: Name <email>` trailer must match the commit author.
- Subject line is imperative and has no emoji: `Add X`, `Fix Y`, `Block Z`. Prefix with the Linear
  key, matching the PR title: `CAP-54: OSS: add security policy and contribution docs`.
- The body explains **why**, not what the diff already shows. Keep lines reasonably short.

## Reporting bugs and requesting features

Use the issue forms under [New issue](https://github.com/m-wasii/capgate/issues/new/choose). Include the
version or commit, whether you are on the local YAML path (`CAPGATE_POLICY`) or the hosted control
plane (`CAPGATE_API_URL`), and the smallest reproduction. Redact `cg_…` keys and real secrets.

Anything that looks like a gate bypass, cap bypass, meter tampering, approval replay, or key leak goes
to [SECURITY.md](SECURITY.md), never the public tracker.
