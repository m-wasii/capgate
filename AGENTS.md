## Learned User Preferences

- Keep replies concise, skimmable and need-to-know; the user has repeatedly cut essay-length answers and cluttered output, and repeats of the same subagent confirmation count as clutter.
- Auto-address ponytail "Skipped"/"Risk" lines in the same turn when they can cause wrong behaviour, data loss, security exposure or broken CI — never wait to be asked.
- Treat TDD as the default for every change even when the user forgets to say so: capture the failing run first, then implement, then report both commands.
- Wants the thinking done up front — current standards/practices research and ADRs finished in advance — so writer agents spend their context only on implementation.
- Wants an explicit, persistent list of work only the human can do (accounts, billing, legal, domains, platform upgrades), kept separate from agent work.
- Before a wave, wants the plan to state what must merge first, which writers run concurrently, and what would break.
- TypeScript MCP server plus Next.js cloud is the settled stack; Rust was considered and rejected on server cost/install ergonomics, so do not re-open it.
- After merging, delete the branch, remove the worktree, free the dev port, and leave both primary checkouts clean.
- Do not persist or restore dashboard scroll position; keep the user where they are.
- Never use cloud agents: delegated work runs as Cursor subagents over SSH to `murtaza-desktop`, nothing else.
- Verify a name (npm, GitHub, domain) before proposing or applying a rename, and keep the product name consistent across Linear, repos and PR titles.
- Prefer the smallest change that clears a real risk over broad refactors.

## Learned Workspace Facts

- Two sibling repos form one product: `capgate` (OSS, public, `m-wasii/capgate`, TypeScript MCP server/CLI/policy engine) and `capgate-cloud` (private Next.js control plane and dashboard on Railway); cloud consumes OSS through `"capgate": "file:../capgate"`. Both working copies live only on `Murtaza-Desktop` under `C:\Users\Murta\Projects\`; the `wasi-dell` laptop (Windows user profile `C:\Users\DELL`, SSH user `wasi`) is a thin client with no synced repos.
- Core contract: gate tools through authorize → run → settle/release, with risk tiers, `costUsd` plus an optional `cost` spec, daily caps and human approvals.
- Prod runs at `https://capgate.up.railway.app`: single replica (`replicas: 1` in `.railway/railway.ts`), volume mounted at `/data`, Redis wired via `CAPGATE_REDIS_URL`.
- Deploy chain: `ci` on `master` → `deploy-pin` force-pushes `deploy` → Railway builds production from `deploy`; never branch from, push to or merge into `deploy` by hand.
- Linear: workspace `mForge` (renamed from eatwave), team `CAP`; PRs titled `CAP-N: <issue title>` auto-link, and parent issues auto-close once all children are Done.
- Keys: the dashboard uses a Bearer `cg_...` kept in sessionStorage as `capgate-ui-key`; MCP keys live in `~/.cursor/mcp.json`; `CAPGATE_UI_SECRET` separates UI auth from API Bearer.
- Break-glass when no active key exists: run `scripts/bootstrap-keygen.mjs` once, vault the JSON offline, then `bootstrap-mint.mjs` mints a fresh `cg_...`; `CAPGATE_DEV_KEY` is not a recovery path.
- `scripts/prod-smoke.mjs` is the production acceptance check (health, status, authorize/settle, approvals) and needs `CAPGATE_API_URL` plus `CAPGATE_API_KEY`.
- Tests: OSS builds then runs `node --test dist/*.test.js`; cloud runs `npx tsx --test tests/*.test.mjs`; both expose `npm run self-check`, and cloud CI also runs `next build` so a broken dashboard fails before merge.
- Private `capgate-cloud` cannot enable branch protection or secret scanning without GitHub Pro/GHAS (API returns 422/403), which is why merges go through `scripts/merge.ps1`.
- In PowerShell, `$env:USERPROFILE` is passed literally to native programs, so scripts need `%USERPROFILE%` or a resolved absolute path.
- Railway's edge buffers SSE, so dashboard live updates use Redis pub/sub (CAP-27), with a polling fallback acceptable when the edge blocks long-lived streams.
