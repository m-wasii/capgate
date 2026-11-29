## What changed and why

<!-- Short: the behaviour before, the behaviour after, and why it matters. Link the issue below. -->

## Issue

<!-- Linear: CAP-N. GitHub issue: #NNN. The PR title must be `CAP-N: <exact Linear issue title>`. -->

## TDD evidence

<!-- Docs-only PRs may replace this block with: "no test — docs only". -->

**Red** — command and the exact failure:

```text
$ <failing test command>
<AssertionError: …>
```

**Green** — command and the tally:

```text
$ <command>
ℹ tests N
ℹ pass N
ℹ fail 0
```

## Checklist

- [ ] `npm ci && npm test` passes locally (report the tally above), and `npm run self-check` prints `capgate self-check ok`
- [ ] No secrets, `cg_…` keys, real API URLs, or private control-plane details in the diff, logs, or fixtures
- [ ] PR title is exactly `CAP-N: <exact Linear issue title>` — the text matches Linear, not a paraphrase
- [ ] Scope is one issue; no unrelated reformatting
- [ ] Security impact considered — a gate or cap bypass must not be described in this public PR (see SECURITY.md)
