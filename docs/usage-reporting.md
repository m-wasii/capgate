# Token usage reporting

Status: **frozen 2026-11-29** against MCP revision **`2026-07-28`**. One key, one payload shape,
one place to price it.

The gate has always priced a call from its arguments (`costUsd`, CAP-55). That misses the
largest cost of an LLM tool call: the tokens. This document defines how a tool reports token
usage, and how Capgate turns those tokens into money **server-side**.

**Unreported tokens are invisible to Capgate.** If a tool does not report usage, the gate charges
only the args-derived action cost and cannot recover the rest from the provider bill.

## Wire shape

Usage travels in the MCP result's `_meta` under one key:

```json
{
  "content": [{ "type": "text", "text": "…" }],
  "_meta": {
    "dev.capgate/usage": {
      "model": "claude-sonnet-4-5",
      "inputTokens": 12000,
      "outputTokens": 900,
      "cachedInputTokens": 8000,
      "provider": "anthropic"
    }
  }
}
```

**Frozen key: `dev.capgate/usage`.** It is a namespaced `_meta` key — a reverse-domain prefix
(`dev.capgate`) ending in `/`, then the name. Under MCP `2026-07-28` that form is legal and
collision-safe; the second label `modelcontextprotocol` / `mcp` is reserved for the spec, and a
bare `capgate` first label is legal but not a registered prefix, so it is not used here. (The
nested `_meta.capgate.usage` sketch in CAP-107 is the same payload addressed by this key.)

The wire carries **tokens, never a price**. A tool cannot choose what its tokens cost.

| Field | Required | Rule |
| --- | --- | --- |
| `model` | yes | Non-empty string, ≤ 128 chars. The rate-card lookup key. |
| `inputTokens` | yes | Integer, `0..10,000,000`. **Total** input, cache hits included. |
| `outputTokens` | yes | Integer, `0..10,000,000`. |
| `cachedInputTokens` | no | Integer, `0..10,000,000`, and **≤ `inputTokens`** (it is a subset). |
| `provider` | no | String. Recorded for attribution only. |
| `source` | no | `tool` \| `proxy` \| `client`. Stamped by the gate when absent. |

A claim that breaks a rule is **rejected**, not repaired: the action charge stands, the token
charge does not apply, and the row is audited (`usage_rejected`). A rate card with a negative
rate, a missing output rate, an unknown key, or an invalid clamp is a policy-load error and
pricing throws rather than under-billing.

## Sources

Every ledger row records where the tokens came from. The three values are never equal, so an
audit can tell a first-party tool from a forwarded upstream from a self-reported client claim.

| Source | Meaning | Trust |
| --- | --- | --- |
| `tool` | A registered handler returned `{ text, usage }`. | Highest: first-party code. |
| `proxy` | A wrapped server's `_meta` was forwarded verbatim (CAP-101). | Upstream's word. |
| `client` | A caller attached `_meta` itself. | Lowest: cap it hardest. |

A source set by the producing tool wins; the gate stamps `tool` only when the source is absent.
`pricing.maxTokenCostUsdPerCall` is the per-call clamp and applies to every source — set it
tightest on any deployment that accepts `client` claims.

## Registered tools

Return the object form to opt into metering:

```ts
import { z } from "zod";
import { registerGatedTool } from "../src/gate.js";

registerGatedTool(
  server,
  "summarize",
  "Summarize a document.",
  { docId: z.string() },
  async ({ docId }) => {
    const res = await callModel(String(docId));
    return {
      text: res.text,
      usage: {
        model: "claude-sonnet-4-5",
        inputTokens: res.usage.input_tokens,
        outputTokens: res.usage.output_tokens,
        cachedInputTokens: res.usage.cache_read_input_tokens,
        provider: "anthropic",
      },
    };
  },
);
```

The plain-string return still works and its MCP envelope is byte-identical to before Capgate knew
about usage. A tool declared `tokenMetered: true` in policy that returns a bare string — or the
object form with no `usage` — settles with `usageMissing: true` and is audited as `usage_missing`.
The action cost still applies.

## Wrapped servers (CAP-101)

A proxy forwards the upstream result's `_meta` verbatim and passes the claim to the gate; it does
not re-price or rewrite tokens:

```ts
const upstream = await upstreamClient.callTool({ name, arguments: args });
const usage = upstream._meta?.["dev.capgate/usage"];
return { text: textOf(upstream), usage: usage ? { ...usage, source: "proxy" } : undefined };
```

## Pricing (server-side rate card)

Policy gains an optional `pricing` table:

```yaml
pricing:
  maxTokenCostUsdPerCall: 0.5
  models:
    claude-sonnet-4-5:
      inputPerMTokUsd: 3
      outputPerMTokUsd: 15
      cachedInputPerMTokUsd: 0.3
    claude-haiku-4-5:
      inputPerMTokUsd: 1
      outputPerMTokUsd: 5
```

Rates are **USD per million tokens**. Cached input bills at `cachedInputPerMTokUsd`; when that
key is absent, cached tokens bill at the full `inputPerMTokUsd` — never cheaper. All arithmetic is
integer micro-USD (BigInt) with half-up rounding, so a rate like $0.50/M bills 3 tokens as
$0.000002, not $0.0000015 truncated.

`priceUsage(usage, pricing)` is the pure, exported implementation the control plane calls. It
returns a discriminated outcome and never throws on bad usage metadata:

| Outcome | Meaning | Ledger effect |
| --- | --- | --- |
| `priced` | Priced within the clamp. | `usagePriced: true`, `tokenCostUsd` added. |
| `clamped` | Uncapped cost exceeded `maxTokenCostUsdPerCall`. | Charge the clamp, audit `usage_clamped`. |
| `unknown_model` | No rate for that model (or no rate card). | `usagePriced: false`, audit `usage_unknown_model`. Never $0 as if priced. |
| `missing` | No usage reported. | `usageMissing: true`, audit `usage_missing`. Action cost stands. |
| `rejected` | Malformed, negative, fractional, or > 10,000,000 tokens. | Audit `usage_rejected`; the action charge stands. |

A policy with no `pricing` table leaves every existing tool's cost exactly as it was.

## Composition

Token cost is added to the action cost, never substituted for it:

```text
totalCostUsd = costUsd (from args, CAP-55) + tokenCostUsd (from usage, CAP-107)
```

Both count against the same daily budget and produce **one** audit entry per call.

## Settle-time true-up

Tokens are known only after the tool runs, so `authorize` charges the action cost and `settle`
carries the token delta:

```http
POST /api/v1/settle
{ "authorizationId": "auth-1", "usage": { "model": "claude-sonnet-4-5", … } }
```

`settle` is single-use today, so the delta cannot double-apply. CAP-106 makes settle idempotent
and must replay the recorded settlement rather than re-deriving it from the body.

## Local mode

`pricing` is **cloud-only for now**. The local YAML path (`src/local.ts`) has no token accounting:
a token-metered tool still charges its action cost, and its usage is ignored. Point the MCP server
at a control plane (`CAPGATE_API_URL`) to price tokens.
