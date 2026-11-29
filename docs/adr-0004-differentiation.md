# ADR-0004: Differentiation — one ledger for priced tool calls and token spend

## Status

Accepted 2026-11-27. Rejected options recorded below. This file is the repo copy of the decision;
the original is the Linear document *ADR-0004: Differentiation* (same text, same date).

**Related:** [CAP-55](https://linear.app/mforge/issue/CAP-55) (args-derived cost),
[CAP-56](https://linear.app/mforge/issue/CAP-56) (client resilience),
[CAP-57](https://linear.app/mforge/issue/CAP-57) (local meter),
[CAP-101](https://linear.app/mforge/issue/CAP-101) (proxy mode),
[CAP-106](https://linear.app/mforge/issue/CAP-106) (idempotent settle),
[CAP-107](https://linear.app/mforge/issue/CAP-107) (`_meta.capgate.usage`),
[CAP-80](https://linear.app/mforge/issue/CAP-80) (pricing).

## Context

Parity work (`CAP-55`/`CAP-56`/`CAP-57`) makes the meter correct and the crash windows honest.
Correct is not different. WithHuman, Upivia, Spendmux, subKey and Fuse each already ship a correct
meter **for one surface**:

| Shape | Observes | Blind to |
| -- | -- | -- |
| HTTP/API proxy | provider calls, model, token usage | which tool, with which arguments, whether a human should have approved it |
| MCP gate | tool name and arguments, the actual invocation point | tokens — LLM turns never cross the MCP boundary |

The consequence is a customer buying **two** products for **one** agent run: two dashboards, two
budgets, and two audit stories that cannot be reconciled when finance asks what a workflow cost.
Reconciliation is the unmet job, not metering.

## Decision

Claim exactly this, and nothing more:

> **Capgate prices args-derived tool cost and reported token cost into one ledger row, under one
> budget, one approval path and one audit chain, at the MCP boundary, on infrastructure the
> customer runs.**

Four properties, each independently falsifiable:

1. **One row per gated action**, carrying both components and their provenance.
2. **One budget, one kill switch, one approval state machine** over the sum — not two meters
   sharing a display.
3. **In-path at** `tools/call`, so there is no second network hop that a direct SDK call can bypass.
4. **Self-hosted** — keys, arguments and usage are priced inside the customer's deployment, never
   shipped out for accounting.

## Why in-path rather than an egress proxy

An egress proxy must persuade every SDK, retry path and vendor client to route through it, and when
one doesn't it fails open without saying so. The MCP gate is the exact point at which the tool is
invoked — there is no silent bypass because there is no alternate path.

The trade-off must be stated, not hidden: **in-path means Capgate cannot observe tokens, only
receive them.** That single sentence is why this ADR has two prerequisites instead of none.

## Consequences

* `CAP-107` **is a prerequisite, not a feature.** Without a documented usage convention, token
  capture is incidental — scraped, guessed, or absent. The joined ledger is unreachable.
* `CAP-106` **is a prerequisite.** Tokens are only known after the tool ran, so token cost is a
  settle-time delta on the authorized action cost. A retried settle carrying a delta would invent
  money; idempotent settle is what makes the delta safe.
* `CAP-80` **should not price tokens.** Reselling tokens at a markup competes with the provider's
  own invoicing and turns a control plane into a reseller with margin risk. Price seats and
  retention; sell the unified record, not the tokens.
* **No HTTP egress proxy in v1.** It is a different product with its own interception and SDK-shim
  surface. Recorded as an explicit non-goal.
* **Provenance is mandatory in the ledger**, per row: `usageSource` (`tool` | `proxy` | `client`),
  plus `usageMissing` / `usagePriced: false` flags. A capability claim that conceals its own blind
  spots fails the first security review — and deserves to.

## What we must not claim

* That competitors **cannot** do this. Unverified. We know they do not *today*, per our review;
  re-verify quarterly and record the date.
* **Token accuracy.** The tokens are self-reported by a tool or a client; only the rate card is ours.
* **Coverage** for tools that do not report usage. Every surface — including the README headline —
  says **reported token spend**, or it is a lie.
* Granularity finer than one gated action.

## Acceptance test for the claim itself

One agent run, one `tools/call` that is both args-priced and token-consuming, must produce:

* one ledger row with `actionCostUsd > 0`, `tokenCostUsd > 0`, and a single `usageSource`;
* one budget charged by the **sum**, not by either component alone;
* one audit entry naming the tool, the args-priced amount, the tokens, the model, and the approver
  if any.

If any of the three is missing, the claim is false and marketing waits. No exceptions for a good
demo.

## Rejected options

* **"We have more integration surfaces than a proxy."** True but not differentiating; surface count
  is copied in a quarter.
* **"Cheapest meter."** Metering is commodity; competing on price against five incumbents with a
  self-hosted product means competing on support cost.
* **"Unified ledger for provider *and* self-hosted models."** Belongs to the same ADR, but only
  after `CAP-107` proves the reporting path works on real tools. Do not widen the claim before the
  base one is testable.

## Verification log

| Date | Check | Result |
| -- | -- | -- |
| 2026-11-27 | Claim shape recorded | Competitor surfaces taken from prior review, **not** re-verified this date |
| — | Re-verify competitor surfaces before `CAP-103` publishes the claim | pending |
| — | Joined-ledger acceptance test executed against a real tool | pending (`CAP-107` → `CAP-99`) |
