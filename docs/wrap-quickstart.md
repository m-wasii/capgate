# Wrap quickstart (gate any MCP server in ~2 minutes)

`capgate wrap` puts CapGate between an MCP client and **any** upstream MCP server over stdio.
Upstream code is untouched: the proxy lists the server's tools, re-exposes them as
`<label>__<tool>`, and gates every call through `authorize → run → settle/release`.

> **Requires a control plane.** `--wrap` needs `CAPGATE_API_URL` (plus `CAPGATE_API_KEY`) because
> the cloud prices each call from its arguments. Local YAML policy mode is *not* supported for
> proxied tools — their policy ids are generated, not hand-written.

All proxied tools start as `risk: spend`, so every call asks for human approval until you
classify it in the dashboard.

---

## 1. Build

```bash
git clone <your-capgate-oss-remote> capgate
cd capgate
npm install
npm run build
```

The binary is `dist/cli.js` (also installed as `capgate` by `npm link`). The proxy itself is
reached through `dist/index.js --wrap …`.

---

## 2. Discover the upstream and print a policy

```bash
node dist/cli.js wrap --print-policy --label github -- npx @modelcontextprotocol/server-github
```

YAML goes to **stdout**, diagnostics to **stderr**:

```yaml
dailySpendCapUsd: 5
killed: false
tools:
  github__create_issue:
    risk: spend
    costUsd: 0.01
  github__get_file_contents:
    risk: spend
    costUsd: 0.01
```

Add each `github__*` tool in the **capgate-cloud dashboard → Tool policies** (or seed them through
your policy API), then classify risk and cost. Anything you leave out is blocked with
`unknown_tool`.

`--label` sets the prefix (default `wrap`). Policy ids must match `^[A-Za-z0-9_-]{1,128}$`; a
tool whose wrapped name breaks that (for example a dotted upstream name) makes discovery fail with
a message naming both sides.

---

## 3. Point Cursor at the proxy

```json
{
  "mcpServers": {
    "github": {
      "command": "node",
      "args": [
        "C:/path/to/capgate/dist/index.js",
        "--wrap",
        "npx @modelcontextprotocol/server-github"
      ],
      "env": {
        "CAPGATE_API_URL": "https://capgate.up.railway.app",
        "CAPGATE_API_KEY": "cg_...",
        "GITHUB_PERSONAL_ACCESS_TOKEN": "ghp_..."
      }
    }
  }
}
```

The agent now sees the upstream's real tool names and schemas (`create_issue`, …) under the
`github__` prefix. On a call:

1. The proxy asks the control plane to decide (`risk: spend` ⇒ `needs_approval`).
2. You approve in the dashboard; the proxy polls, authorizes, then forwards **one** upstream frame.
3. On success it settles; on an upstream `isError` or a crash it releases (no charge).

---

## Argument and environment rules

- **`--wrap` arguments are not inspected locally.** Everything after `--wrap` is the upstream
  command; arguments are forwarded as-is and priced by the cloud.
- **Command splitting.** `"--wrap", "npx @scope/server"` (one string) is split on whitespace.
  Use multiple argv entries, or `--`, when a token contains spaces or looks like a flag:

  ```bash
  node dist/index.js --wrap -- node "./server with spaces.js" --port 0
  ```

- **Environment.** The upstream inherits the proxy's environment **except every `CAPGATE_*`
  variable**, so tokens you put in the MCP `env` block reach the upstream while your CapGate key
  never does. Set upstream secrets explicitly; they are not guessed.
- **Windows.** `npx`, `npm`, `pnpm`, `yarn`, `bunx` and `uvx` are run through `cmd /c`
  automatically (`spawn` cannot execute `.cmd` shims directly). Prefer an absolute `node`
  path as `command` when you can.
- **Shutdown.** When the client closes stdin or the proxy gets `SIGINT`/`SIGTERM`, the upstream
  child is killed; nothing is left orphaned.

---

## Troubleshooting

| Symptom | Cause |
| --- | --- |
| `capgate blocked: unknown_tool (github__x)` | The policy id is not in the control plane. Run `--print-policy` again and add it. |
| `upstream_unavailable: …` | The upstream exited or its transport closed. The call was released, not charged. Restart the MCP server. |
| `invalid policy id …` on start | The upstream tool name contains characters outside `[A-Za-z0-9_-]`, or `--label` does. Rename the tool or use a different label. |
| `tool name collision on policy id …` | The upstream exposed two tools that map to the same policy id. Discovery refuses to start; fix the upstream (or wrap each server with a distinct label). |
| A tool is missing from `tools/list` | It declares `execution.taskSupport: "required"`; task-based execution is not proxied yet. |

See [compatibility.md](./compatibility.md) for the full support matrix.
