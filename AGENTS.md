# AGENTS.md — Capgate (OSS)

Contributor and coding-agent guidance for `m-wasii/capgate` (Apache-2.0 TypeScript MCP server, CLI, and policy engine).

## Engineering Standards

- **TDD by default (red → green → refactor):** Write a failing behavioral test first, capture the real failure (not a missing import, typo, or syntax error), implement the minimum fix, then re-run focused and full suites. Never weaken assertions or checks to go green.
- **One file, one purpose:** Split mixed-responsibility files along domain seams while preserving imports/re-exports. Avoid `utils/`/`helpers/` dumping grounds.
- **Evidence over inference:** Verify diffs, CI checks, and `npm run verify` before claiming a change is ready.
- **Auto-fix real risks:** Address skipped items that could cause wrong behavior, data loss, security exposure, or broken CI in the same change.
- **Human-owned decisions:** Keep product scope, ADRs, licensing, and publishing decisions separate from implementation work.

## Architecture & Core Contract

- Gate tool calls through `authorize → run → settle/release` with risk tiers, `costUsd` (plus optional `cost` spec), daily caps, and human approvals.
- Retried `POST /api/v1/decide` sends one `Idempotency-Key` scoped to the API key; reusing the same key with different tool/args returns `409 idempotency_conflict`.
- Pending approvals return an id instead of blocking unless `CAPGATE_BLOCK_ON_APPROVAL=1`.
- Client sends `x-capgate-client-version` and `x-capgate-api: 1` on every request.
- `capgate doctor` exit codes: `0` healthy, `2` misconfigured, `3` control plane unreachable.
- `CAPGATE_OFFLINE=POLICY` allows only tools marked `offlineSafe` (never spend, send, delete, or pii) using local policy, with a stderr warning.
- Telemetry is opt-in: nothing is sent unless both `CAPGATE_TELEMETRY=1` and `CAPGATE_TELEMETRY_URL` are set (error class and package version only).
- Published HTTP contract: `docs/api/openapi.yaml`.

## Toolchain, Tests & Security CI

- **Toolchain:** Node 26 (Active LTS in `.nvmrc` and CI; `engines.node` is `>=22`), TypeScript `6.0.3`, `@types/node` `26`. TypeScript 6 requires explicit `"types": ["node"]` in `tsconfig.json`.
- **Single test:** `npm run build && node --test dist/<name>.test.js`
- **Full suite:** `npm test`
- **Full gate (CI):** `npm run verify` (tests + `self-check`)
- **Security CI:** `gitleaks` (full history, `fetch-depth: 0`), `osv-scanner`, and `semgrep`. Avoid test fixtures matching `sk_live_`, `cg_`, `whsec_`, `xoxb-`, or long `re_` tokens.
- Keep worktree directory names flat (e.g., `.worktrees/feat-example`) to avoid breaking relative `file:` sibling links.
