# Wrap compatibility

What `capgate wrap` forwards, what it intentionally does not, and what an operator must know
before putting it in front of a real MCP server.

## Supported

| Capability | Behavior |
| --- | --- |
| `initialize` / lifecycle | Handled by the SDK on both sides (client ↔ proxy, proxy ↔ upstream). |
| `tools/list` | Upstream schemas forwarded **verbatim**, including `inputSchema`, `outputSchema`, `annotations`, `icons`, `title`, and `_meta`. Only `name` changes: `<label>__<original>`. Pagination (`nextCursor`) is drained at startup. |
| `tools/call` | Gated: `decide → authorize → forward → settle`. Blocked calls throw before any upstream frame is written. |
| Result `_meta` and content blocks | Returned unchanged (text, images, audio, resource links, structured content). |
| Large results | 64 MB stdio read buffer on both sides; a 12 MB payload is exercised in the test suite. |
| Upstream `isError: true` | Returned unchanged; the authorization is **released** (no charge, no settle). |
| Upstream crash / closed transport | In-flight calls release and return `upstream_unavailable`; later calls fail before authorizing. |
| Upstream stderr | Forwarded to the proxy's stderr, so upstream diagnostics stay visible. |
| Client retry | Identical **in-flight** calls (same policy id + canonical args) share one authorize, one upstream frame, and one settle. |
| Shutdown | Closing the proxy's stdin, `SIGINT`, or `SIGTERM` kills the upstream child. |

## Not supported (by design, for now)

| Feature | Status |
| --- | --- |
| `prompts/*`, `resources/*`, `resources/templates/*` | Not proxied. Only tools are exposed, so a client sees a tools-only server. |
| Notifications (`tools/list_changed`, logging, progress) | Not forwarded. The tool list is captured once at startup. |
| `sampling/createMessage`, `elicitation/*`, roots | Not proxied; the upstream cannot call back into the client. |
| Task-based execution (`execution.taskSupport: "required"`) | Tools that require it are skipped at startup with a stderr warning. |
| Local YAML policy mode | Not supported for wrapped tools. `--wrap` requires `CAPGATE_API_URL`; local policy files cannot name generated `<label>__<tool>` ids sanely. |
| Recursive wrapping | Wrapping a proxy is accepted but adds a second namespace and a second gate; avoid it. |

## Names and collisions

- A policy id is `${label}__${name}`, default label `wrap`.
- Ids must match `^[A-Za-z0-9_-]{1,128}$`. Upstream tool names with `.`, spaces, or other
  characters fail discovery with an error naming the tool and the generated id.
- Two upstream tools that produce the same policy id abort startup with the policy id and both
  upstream names in the message — the proxy never silently shadows one tool with another.
- A wrapped upstream keeps its own prefix, so wrapping `github` and `slack` with different labels
  is collision-free.

## Charging semantics

- **Settle** only after the upstream result arrived and was not an error.
- **Release** when the upstream returned `isError`, threw, crashed, or the tool id was an
  authorization failure after authorize (settle failure keeps the charge, matching `gatedRun`).
- **Never authorize** for a call the control plane already blocked, or after the upstream is gone.
- Coalescing is limited to the in-flight window. Two sequential successful calls with identical
  args are two charges — the proxy cannot distinguish a legitimate repeat from a late retry.

## Environment

The upstream inherits the proxy process environment minus every `CAPGATE_*` variable. Upstream
secrets must be present in the MCP `env` block (they are forwarded); the CapGate API key is never
forwarded.

## Platform notes

- Windows: `npx`, `npm`, `pnpm`, `yarn`, `bunx`, and `uvx` are spawned through `cmd /c`. Other
  `.cmd`/`.bat` shims need an explicit `cmd /c` in the wrapped command.
- stdio only: HTTP/SSE upstream transports are not wrapped.
