# Capgate (OSS)

[![License: Apache-2.0](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](LICENSE)

Agent spend + approval gate as an MCP server. Apache-2.0.

Hosted control plane lives in the private sibling repo `capgate-cloud`.

![Local path only: refund pending, then approved and charged](docs/assets/demo-local.gif)

Local path only. The frames are that scenario's own step log: a `capgate_demo_refund` stays `pending_approval`, then `CAPGATE_LOCAL_APPROVE` lets the next call complete and charge the meter. Deny is a clean outcome and does not charge. This is not a hosted Slack recording.

## Quickstart

**[docs/mvp-quickstart.md](docs/mvp-quickstart.md)** — clone → Railway control plane (or local YAML) → Cursor MCP → first gated call.

## Install

> **Not published to npm.** This project is installed by cloning. `npm i capgate` installs an
> unrelated project — the npm name is taken. Until a package is published, use the steps below.
> See [ADR-0001](docs/adr-0001-package-name.md).

```bash
npm install
npm run self-check
npm start
```

Before opening a PR, run `npm run verify` — the same command CI runs on Ubuntu and Windows.

## Modes

**Local** (YAML policy, no cloud):

```bash
set CAPGATE_POLICY=./policy.example.yaml
set CAPGATE_LOCAL_APPROVE=1
npm start
```

**Cloud** (approvals + meter on control plane):

Local control plane:

```bash
set CAPGATE_API_URL=http://localhost:3000
set CAPGATE_API_KEY=dev-key
npm start
```

Hosted control plane: set `CAPGATE_API_URL` to your deployed `capgate-cloud` HTTPS origin and `CAPGATE_API_KEY` to an active Bearer key. Step-by-step: [mvp-quickstart.md](docs/mvp-quickstart.md) (hosted path). **Deploy on Railway:** see the `capgate-cloud` repository README (*Deploy on Railway*)—not duplicated here.

```bash
set CAPGATE_API_URL=https://capgate.up.railway.app
set CAPGATE_API_KEY=<your-bearer-key>
npm start
```

### MCP environment (trust)

| Variable | Role |
| --- | --- |
| `CAPGATE_API_URL` | Hosted control plane origin (`https://…`). When set, all spend/approval decisions come from that deployment. |
| `CAPGATE_API_KEY` | `Authorization: Bearer` secret (`cg_…` from the dashboard). **One deployment, one shared meter and policy** — see trust notes below. |
| `CAPGATE_POLICY` | Local YAML path when **`CAPGATE_API_URL` is unset** (Path B in [mvp-quickstart](docs/mvp-quickstart.md)). |
| `CAPGATE_LOCAL_APPROVE` | **`1` only for local dev:** auto-runs `needs_approval` tools against YAML policy with **no** operator approval. Emits a **stderr** warning on MCP start. **Never set** on hosted/production MCP (use dashboard approvals instead). Ignored when `CAPGATE_API_URL` is set. |
| `CAPGATE_APPROVAL_GRACE_MS` | How long a cloud `needs_approval` call keeps polling before it returns `{status:"pending_approval", approvalId, expiresAt, url}`. Default `0` (return immediately). Clamped to `0..30000`. |
| `CAPGATE_BLOCK_ON_APPROVAL` | **`1` is discouraged.** Keeps the legacy blocking poll (up to `CAPGATE_APPROVAL_TIMEOUT_MS`, default 120s) instead of returning an approval id. |
| `CAPGATE_DASHBOARD_URL` | Origin for the pending approval link (`/?approval=<id>`). Defaults to `CAPGATE_API_URL`. Opening that link is the dashboard's job. |
| `CAPGATE_OFFLINE` | Unset fails closed when the control plane is unreachable. `POLICY` runs local YAML only for tools marked `offlineSafe: true` with risk `low`. |

#### Who can use a `cg_…` key? (hosted path)

A Bearer API key is **not** a separate tenant or sandbox. Every **active** `cg_…` key on one control-plane deployment can:

- Read the same policy and daily spend meter
- Call any registered tool the policy allows (subject to cap, kill switch, and approvals)
- Create approvals that an operator must clear on the **shared** dashboard

There is **no** per-key spend cap or policy partition in the MVP. Treat each key like **root access to that deployment’s agent budget**.

**If a key leaks:** revoke it in the dashboard, rotate MCP env to a new key, and assume the attacker could have spent up to the daily cap or queued high-risk work. Do **not** give a `cg_…` key to a third party you would not trust with your control plane. One org → one Railway service → one volume; run a second deployment if you need isolation.

Full operator threat model: **`capgate-cloud`** [docs/threat-model-mvp.md](https://github.com/m-wasii/capgate-cloud/blob/master/docs/threat-model-mvp.md) (private repo).

#### Local YAML path (no `cg_` key)

Without `CAPGATE_API_URL`, policy and meter files on disk define the gate. Anyone who can edit those files or run the MCP process with your env can bypass caps. Use only on a trusted machine; do not point untrusted users at the same policy file.

## Cursor MCP config

Local:

```json
{
  "mcpServers": {
    "capgate": {
      "command": "node",
      "args": ["C:/Users/Murta/Projects/capgate/dist/index.js"],
      "env": {
        "CAPGATE_API_URL": "http://localhost:3000",
        "CAPGATE_API_KEY": "dev-key"
      }
    }
  }
}
```

Hosted: same shape as above; env details in [mvp-quickstart.md](docs/mvp-quickstart.md). Restart the MCP server in Cursor after changing env.

## Gate your own MCP tools

Demos (`capgate_demo_*`) ship with `npm start` for teaching only. **`capgate_dogfood_ping`** is a non-demo stub on the default MCP server for hosted dogfood (see [mvp-quickstart.md](docs/mvp-quickstart.md)). For your own tools, use [`registerGatedTool`](./src/gate.ts) and add matching names under `tools:` in policy (local YAML or cloud). Unregistered names are blocked with `unknown_tool`.

Copy-paste pattern: **[examples/gated-tool-stub.ts](examples/gated-tool-stub.ts)** (`shell_exec` is registered in [policy.example.yaml](policy.example.yaml)).

## Token usage reporting

Token spend is real spend. A metered tool returns `{ text, usage }` — or a wrapped server forwards `_meta["dev.capgate/usage"]` — and Capgate prices those tokens **server-side** against `pricing.models` in the policy, adding `tokenCostUsd` on top of the args-derived action cost. The wire never carries a price, and tokens a tool does not report are invisible to Capgate. Convention, rate-card authoring, and the degradation rules: **[docs/usage-reporting.md](docs/usage-reporting.md)**.

## Cloud execution order

On the hosted path, [`gatedRun`](./src/gate.ts) calls **`POST /api/v1/authorize`** (kill switch + cap + charge), runs your tool, then **`settle`** on success or **`release`** to refund the meter when the tool throws. [`cloudDecide`](./src/client.ts) is still available when a caller only needs a decision preview.

**Crash windows** (no generic idempotency for arbitrary downstream tools):

- Crash **after authorize, before** your tool runs → budget is charged; the side effect did not run.
- Crash **after** your tool runs, **before settle** → budget stays charged; the side effect may have completed.

`POST /api/v1/commit` remains for legacy integrations; the bundled MCP server uses authorize → run → settle/release.

## API compatibility

The client speaks API generation **1** (`x-capgate-api: 1`) and sends its package version as `x-capgate-client-version` plus `x-capgate-request-id` on every cloud call. `GET /api/v1/meta` (no auth) publishes `apiVersion`, `minClientVersion`, `maxClientVersion`, and `commit`. A client outside that range fails with `client_version_unsupported` and the text `upgrade capgate-mcp to ≥0.1.0` — the accepted range is in the same message, and the echoed request id is included. Full contract: [docs/api/openapi.yaml](docs/api/openapi.yaml).

| Client version | API version | Result |
| --- | --- | --- |
| 0.1.0 | 1 | Supported. |
| older than 0.1.0 | 1 | Rejected. The agent sees `upgrade capgate-mcp to ≥0.1.0`. |
| newer than the server `maxClientVersion` | 1 | Rejected. The error names the accepted range. |

## Fail-closed behavior

With `CAPGATE_API_URL` set, every decision comes from the control plane. If that call does not succeed, the tool does not run and nothing is charged. `capgate doctor` prints one `verdict:` line and the exact `Fix:` for each failure (exit 0 healthy, 2 misconfigured, 3 unreachable).

| Situation | Tool runs | Charged | Agent sees |
| --- | --- | --- | --- |
| cloud unreachable | no | no | `control_plane_unreachable` |
| 401 | no | no | `unauthorized: check CAPGATE_API_KEY` |
| 429 | no | no | `rate_limited` |
| 5xx | no | no | `control_plane_unreachable` |
| kill switch | no | no | `capgate blocked: killed` |
| cap | no | no | `capgate blocked: cap` |
| unknown tool | no | no | `capgate blocked: unknown_tool` |

`CAPGATE_OFFLINE=POLICY` is the only exception, and only for cloud unreachable, timeout, or 5xx. A tool with `offlineSafe: true` and risk `low` then runs against the local YAML and is charged on the local meter. stderr prints a warning, and `capgate_status` includes `"mode":"offline-policy"`. Spend, send, delete, and pii never run in that mode. 401, 429, kill switch, cap, and unknown tool stay fail-closed.

## Security

Report suspected gate or cap bypasses privately — see [SECURITY.md](SECURITY.md). Do not open a public issue for a vulnerability; that file lists what is in scope and the response targets.

Committed secrets are enforced by CI ([`.github/workflows/security.yml`](.github/workflows/security.yml)).

| Control | Enforcement |
| --- | --- |
| gitleaks v8 (`--redact`, `cg_` / `sk_live_` / `whsec_` / `xoxb-` / `re_` rules) | CI on every push and pull request. Fails the job. Path allow-list is `tests/` and `policy.example.yaml` only. |
| osv-scanner on `package-lock.json` | CI, in addition to `npm audit` in `ci.yml`. Fails the job. No ignore list. |
| Semgrep OSS `p/security-audit` + `p/secrets` | CI, changed files only. Non-blocking until the first cleanup. |
| `.githooks/pre-commit` | Opt-in per clone: `git config core.hooksPath .githooks`. CI is the real gate. |

## Contributing

Read [CONTRIBUTING.md](CONTRIBUTING.md) before opening a PR: one branch per issue (`feat/cap-<n>-<slug>`), DCO sign-off (`git commit -s`), exact `CAP-N: <issue title>` PR titles, and test-first evidence. Community expectations are in [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md).

## License

CapGate is licensed under the [Apache License, Version 2.0](LICENSE). Third-party components and their licenses are listed in [NOTICE](NOTICE).
