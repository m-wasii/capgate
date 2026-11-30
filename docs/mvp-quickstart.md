# MVP quickstart (zero → gated MCP call)

Get from a fresh clone to a **gated tool call** in Cursor—either against a **hosted control plane** (Railway) or **fully local** YAML policy.

| Piece | Repo / role |
| --- | --- |
| MCP server (this repo) | Gates tool calls; talks to cloud or local policy |
| Control plane (`capgate-cloud`, private) | Caps, kill switch, approvals, audit (hosted path only) |

Demo tools in `policy.example.yaml` match the cloud seed policy (`capgate_demo_search` @ $0.01, `capgate_demo_refund` @ $0.05 spend/approval). The MCP server also registers **`capgate_dogfood_ping`** (non-demo); add it in the cloud dashboard before calling it on Path A.

## API compatibility

Every cloud request sends `x-capgate-client-version`, `x-capgate-api: 1`, and `x-capgate-request-id`. The server echoes the request id and includes it in error messages. A mismatch is `client_version_unsupported`, not a raw HTTP 400. Contract: [api/openapi.yaml](api/openapi.yaml). `GET /api/v1/meta` returns the range the deployment accepts.

| Client version | API version | Result |
| --- | --- | --- |
| 0.1.0 | 1 | Supported. |
| older than 0.1.0 | 1 | Rejected. The agent sees `upgrade capgate-mcp to ≥0.1.0`. |
| newer than the server `maxClientVersion` | 1 | Rejected. The error names the accepted range. |

## Fail-closed behavior

With `CAPGATE_API_URL` set, a control-plane failure does not run the tool and does not charge it. `npm run doctor` (or `capgate doctor`) prints `verdict: healthy`, `verdict: misconfigured` (exit 2), or `verdict: unreachable` (exit 3), plus a `Fix:` line for each problem.

| Situation | Tool runs | Charged | Agent sees |
| --- | --- | --- | --- |
| cloud unreachable | no | no | `control_plane_unreachable` |
| 401 | no | no | `unauthorized: check CAPGATE_API_KEY` |
| 429 | no | no | `rate_limited` |
| 5xx | no | no | `control_plane_unreachable` |
| kill switch | no | no | `capgate blocked: killed` |
| cap | no | no | `capgate blocked: cap` |
| unknown tool | no | no | `capgate blocked: unknown_tool` |

`CAPGATE_OFFLINE=POLICY` reuses the local YAML only when the control plane is unreachable (network, timeout, or 5xx) and the tool is `offlineSafe: true` with risk `low`. The local meter is charged, stderr warns, and `capgate_status` reports `"mode":"offline-policy"`. Spend, send, delete, and pii never run. 401, 429, kill switch, cap, and unknown tool stay fail-closed.

---

## 0. Clone and build (both paths)

```bash
git clone <your-capgate-oss-remote> capgate
cd capgate
npm install
npm run self-check
```

`self-check` exercises policy + gating with `policy.example.yaml`. Keep the absolute path to `dist/index.js` for Cursor (below).

---

## Path A — Hosted (control plane on Railway)

### 1. Deploy or use a control plane

**Run your own:** use the private **`capgate-cloud`** repo. Railway deploy, volumes, and env vars are documented there under **Deploy on Railway**—do not duplicate that guide here. Ongoing releases: connect GitHub on `master` with **Wait for CI** (see **GitHub auto-deploy** and **Auto deploy unavailable** in that README).

**Dogfood instance (if you have a Bearer key):** `https://capgate.up.railway.app` (health: `GET /api/health`).

You need one **active API key** (`Authorization: Bearer …`)—from the dashboard **API keys**, or the one-time seed from `CAPGATE_DEV_KEY` on a fresh volume.

### 2. Cursor MCP (stdio → cloud)

**Cursor Settings → MCP** (or `.cursor/mcp.json`), adjust paths and secrets:

```json
{
  "mcpServers": {
    "capgate": {
      "command": "node",
      "args": ["C:/path/to/capgate/dist/index.js"],
      "env": {
        "CAPGATE_API_URL": "https://capgate.up.railway.app",
        "CAPGATE_API_KEY": "<your-bearer-key>"
      }
    }
  }
}
```

Omit `CAPGATE_API_URL` only for the local path (Path B). Restart the MCP server after env changes.

### 3. First gated calls

In a Cursor chat with **capgate** tools enabled:

1. **`capgate_status`** — confirms kill switch, budgets, and spend so far. `dailySpendCapUsd` in `policy.example.yaml` is the global day cap; `budgets` adds a monthly cap and a per-tool cap. The tightest remaining headroom binds.
2. **`capgate_demo_search`** — low risk; should **allow** and charge **$0.01** against the daily meter.
3. **`capgate_demo_refund`** — spend risk; returns immediately with `pending_approval`, an approval id, and a url ending `/?approval=<id>`. Approve it in the **capgate-cloud dashboard**, then call **`capgate_approval_status`** with that id to finish the refund. `CAPGATE_BLOCK_ON_APPROVAL=1` keeps the old blocking poll and is discouraged.
4. **`capgate_dogfood_ping`** — non-demo stub (registered in OSS `src/index.ts`). In the dashboard **Tool policies**, add `capgate_dogfood_ping` with risk **low** and cost **0.005** USD, then call it from Cursor with an optional `message`. It should **allow** without approval and charge against the daily meter.

If a tool name is not in policy, Capgate returns **`unknown_tool`**—that is intentional.

---

## Path B — Local only (YAML, no cloud)

No Railway required. Policy and meter live on disk next to this repo.

### 1. Run MCP with local policy

```bash
set CAPGATE_POLICY=./policy.example.yaml
set CAPGATE_LOCAL_APPROVE=1
npm start
```

`CAPGATE_LOCAL_APPROVE=1` auto-approves local `needs_approval` tools (demo refund) so you can feel the gate without a dashboard. The MCP server prints a **stderr** warning on start. **Do not set this** on any machine where agents run against a real control plane or untrusted users — use Path A and dashboard approvals instead. It has **no effect** when `CAPGATE_API_URL` is set.

### 2. Cursor MCP (no `CAPGATE_API_URL`)

```json
{
  "mcpServers": {
    "capgate": {
      "command": "node",
      "args": ["C:/path/to/capgate/dist/index.js"],
      "env": {
        "CAPGATE_POLICY": "C:/path/to/capgate/policy.example.yaml",
        "CAPGATE_LOCAL_APPROVE": "1"
      }
    }
  }
}
```

Optional: set `CAPGATE_METER` to a writable file (default `.capgate/meter.json` under the repo).

### 3. First gated calls

Same tool sequence as Path A:

1. **`capgate_status`** — prints local policy + meter JSON.
2. **`capgate_demo_search`** — allows; meter increases by $0.01.
3. **`capgate_demo_refund`** — would need approval in cloud; locally it runs when `CAPGATE_LOCAL_APPROVE=1` and adds $0.05.

---

## Crash safety: idempotency keys

Every gated call mints **one** idempotency key and reuses it for that call's authorize, settle and release. The key travels as the `Idempotency-Key` header and is never logged.

- **Scope:** a key is unique per `(apiKeyId, key)`. The control plane replays the original authorization, settlement or refund for a key it has already seen, so a transport retry or a client crash between authorize and settle cannot charge twice.
- **Conflict:** the same key with a different tool name or args is rejected with **`409 idempotency_conflict`** (`CapgateError` code `idempotency_conflict`, never retried). Failing loudly is intentional — silently charging a different call would hide the bug.
- **Lifetime:** the key lives as long as its authorization row. Audit retention prunes old rows, and **after the row is pruned the same key is a new charge** — keys are a crash-safety window, not a permanent dedupe ledger.
- **No key:** a client that sends no `Idempotency-Key` keeps the old one-shot semantics — unkeyed calls are not retried, and an unkeyed settle replay is rejected as `already_consumed`.

So the retry rule is: **a spend call is safe to retry only when it carries a key**. Unkeyed, it runs exactly once.

---

## Gate your own tools next

`capgate_demo_*` tools are teaching stubs. Register real MCP tools with `registerGatedTool` and add matching entries under `tools:` in policy (local YAML or cloud dashboard). See [examples/gated-tool-stub.ts](../examples/gated-tool-stub.ts) and [README](../README.md#gate-your-own-mcp-tools).

Contributor workflow (worktrees, Linear, PR titles): [parallel-agents.md](./parallel-agents.md).