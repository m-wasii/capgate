# ADR-0001: Package identity — defer publishing, target `capgate-mcp`, keep the `capgate-mcp` bin

## Status

**Accepted — 2026-11-29.** The decision under "Decision" below is settled by the project owner. The
**name is not cleared**: no trademark search has been run (see [Trademark](#trademark-what-was-not-checked)).
"Accepted" here means *defer publishing*, not *publish under this name*.

- This issue: [CAP-51](https://linear.app/mforge/issue/CAP-51/oss-settle-the-npm-package-identity-after-the-name-conflict) (the decision).
- Blocks: [CAP-52](https://linear.app/mforge/issue/CAP-52/oss-release-pipeline-npm-publish-ghcr-image-provenance) (release pipeline — `npm publish`, GHCR, provenance).
- Reopens on: [CAP-100](https://linear.app/mforge/issue/CAP-100/validation-five-interviews-on-agent-spend-and-approval-pain) (design-partner interviews), [CAP-99](https://linear.app/mforge/issue/CAP-99) (first real design-partner deployment).

Sibling-repo ADRs, for a reader following the numbering: the private `capgate-cloud` repo carries
`docs/adr-0002-tenancy.md` (tenancy) and `docs/adr-0003-pricing.md` (pricing). That repo is **private**, so
those paths resolve only for members — this ADR refers to them by number rather than pretending they are public
links. Numbering is **per repository, not contiguous across repositories**: "0001" here does not imply a
`docs/adr-0002-*.md` in this repo, and none exists. Neither repo has an ADR index today; when one is wanted it
belongs at `docs/README.md` in the repo that owns the ADRs. This ADR does not create it.

## Context

CapGate is an MCP gate in front of an agent's tools. The gate itself is Apache-2.0 OSS in this repository;
the hosted control plane (approvals, meter, audit, policy, keys) is the private sibling `capgate-cloud`,
which consumes the gate as a `file:../capgate` dependency rather than duplicating `policy.ts`.

The npm name `capgate` **is already taken by an unrelated project**, and taken in an adjacent conceptual
space — an MCP/policy tooling collision rather than a random one. `npm i capgate` therefore installs someone
else's sandbox-policy compiler, not this gate.

### Current distribution state — measured, not assumed

| Fact | How it was checked |
| --- | --- |
| No git tags | `git tag` → empty |
| No GitHub releases | `gh release list --repo m-wasii/capgate` → empty |
| No publish pipeline | `git grep -n -i 'npm publish\|registry-url'` → no matches |
| No registry artifact of this project | Nothing has been published — there is no publish pipeline (row above), and the target name returns `E404` (`E2`) |
| `package.json` name is `capgate`; bin is `capgate-mcp` | `package.json:2`, `package.json:6-8` |

So the product is **internal / clone-and-build today**. `npm install` in a clone, then `npm run self-check`,
then `npm start` — that is the whole install story, and it works.

### The false promise, stated precisely

The issue and the working summary for this ADR both claim *"everything the README promises about
install (`npx capgate`, `npm i capgate`) is currently false."* **That claim does not survive verification,
and this ADR corrects the record rather than repeating it.**

- The strings `npx capgate`, `npm i capgate`, and `npm install capgate` appear **nowhere** in the repository
  at `956d783`, and appear nowhere in the repository's entire git history
  (`git log -S"npx capgate" --all` and `git log -S"npm i capgate" --all` both return no commits).
- `README.md` already documents clone-and-build. Lines 12–18 are the heading `## Install`, then a fenced
  `bash` block containing `npm install`, `npm run self-check`, and `npm start` — in that order, with no
  registry install anywhere.

  `docs/mvp-quickstart.md:15-21` says the same and adds the `git clone` step explicitly.

The false promise that **does** remain is narrower and lives in `package.json:2`:

```json
"name": "capgate",
```

A reader who sees `# Capgate (OSS)` and `## Install` has no reason to know that `npm i capgate` in *their own*
project resolves to a different project. Nothing in `README.md` or `docs/mvp-quickstart.md` warns them. That
is a real, if low-severity, harm: a user following the obvious guess installs an unrelated package, and the
`capgate-mcp` bin, MCP config snippet, or expected tool names are simply absent from what they get.

### One more thing the rename must not break

The CLI binary is already `capgate-mcp` (`package.json:6-8` → `./dist/index.js`). That name is the stable
identifier an MCP client configuration points at, and **it must not change when the npm `name` changes**. Today
no published artifact exists, so no external config can depend on it yet; the constraint exists to keep that
true on the day CAP-52 publishes.

## Decision

**1. Defer npm publishing. No rename now, no publish now.** The project stays internal / clone-and-build
until [CAP-100](https://linear.app/mforge/issue/CAP-100) shows external demand that justifies the rename work.

**2. Target name for a future publish: `capgate-mcp`.** It is available on npm at the time of writing
(Evidence, `E2`), it matches the existing bin name, and it keeps the brand the repository already uses.

**3. The npm `name` must change; the `bin` must not.** A future release sets `"name": "capgate-mcp"` and leaves
`"bin": { "capgate-mcp": "./dist/index.js" }` untouched.

**4. `package.json` `"name"` stays `capgate` for now, and that is recorded as accepted, tracked debt.** It is a
known false promise in an otherwise accurate README. It is cleared by
[CAP-52](https://linear.app/mforge/issue/CAP-52) — the issue that performs the first `npm publish` and therefore
cannot avoid the rename. It is not silently ignored; it is named here, with an owner.

**5. Trademark is a gate on publishing, not a blocker on this ADR.** npm name availability is not trademark
clearance. See [Trademark](#trademark-what-was-not-checked).

## Consequences

### Blast radius of the future rename — measured

A rename changes the imports, so `capgate-cloud` must move in lockstep **at the commit where it bumps its OSS
pin**. Measured from `capgate-cloud` at `a0d4578` (2026-11-29):

| File:line | Reference | Breaks a rename? |
| --- | --- | --- |
| `capgate-cloud/package.json:17` | `"capgate": "file:../capgate"` | Yes — dependency key must become the new package name |
| `capgate-cloud/package-lock.json:12` | same, in the lockfile | Yes — regenerated by `npm install` |
| `capgate-cloud/lib/store.ts:14` | `import { applySpend, decide, rollMeter, utcDay, type Meter, type Policy, type Risk } from "capgate"` | Yes — runtime import specifier |
| `capgate-cloud/lib/types.ts:10` | `export type { Meter, Policy, Risk } from "capgate"` | Yes — re-export specifier |
| `capgate-cloud/next.config.ts:9` | `transpilePackages: ["capgate"]` | Yes — silently drops transpilation for the package |
| `capgate-cloud/scripts/self-check.mjs:15` | `require.resolve("capgate")` | Yes — `self-check` fails with `MODULE_NOT_FOUND` |
| `capgate-cloud/tests/approvals-ttl.test.mjs:10` | `require.resolve("capgate")` | Yes — same |
| `capgate-cloud/tests/concurrency.test.mjs:10` | `require.resolve("capgate")` | Yes — same |
| `capgate-cloud/tests/dashboard-auth.test.mjs:17` | `require.resolve("capgate")` | Yes — same |
| `capgate-cloud/.github/dependabot.yml:9` | `dependency-name: capgate` (ignore rule) | Yes, silently — the stale rule stops matching, so Dependabot may PR a bogus version for the new name |
| `capgate/src/index.ts:17` | `new McpServer({ name: "capgate", version: "0.1.0" })` | Cosmetic — client-visible server name; decide deliberately |

**Correction to the issue's stated blast radius.** The claim that `capgate-cloud` imports the package in exactly
two places, and that `app/dashboard.tsx` was a stale third site, is itself out of date:

- The two import sites are confirmed: `lib/store.ts:14` and `lib/types.ts:10`.
- `app/dashboard.tsx` **no longer exists**. [CAP-65](https://linear.app/mforge/issue/CAP-65) split it into
  `app/dashboard-view.tsx` and `app/components/dashboard-*.tsx`; a search for the string `capgate` in those
  files returns nothing. It is not a third import site, and there is no file at that path to fix.
- The measured list is **ten name-coupled sites**, plus the generated `package-lock.json` and one cosmetic site —
  not two. The four `require.resolve("capgate")` calls, `next.config.ts`, and the Dependabot ignore rule are easy
  to miss because they are not `import` statements, and two of them (`next.config.ts:9`, `dependabot.yml:9`) fail
  *silently* rather than at build time.

**What does not need to change.** `.capgate-oss-ref` and the Dockerfile ARG
(`capgate-cloud/Dockerfile:10-14`, `ARG CAPGATE_OSS_REF=2687c34…`) pin a commit SHA, not a name. The clone
directory stays `capgate`; only the dependency *key* in `package.json` must match the new package name, so
`"capgate-mcp": "file:../capgate"` is a valid post-rename state. The real constraint is ordering: cloud keeps
building against an old pinned commit under the old name, so the break arrives at the **bump**, and the bump
must land both sides together.

### Trademark: what was not checked

**No trademark search has been run. `capgate-mcp` is not cleared for commercial use.**

| Question | Status |
| --- | --- |
| Is `capgate-mcp` free on the npm registry? | **Checked** — `E404`, Evidence `E2`. |
| Is `@capgate/mcp` free on the npm registry? | **Checked** — `E404`, Evidence `E3`. |
| Is `capgate-mcp` free as a USPTO / EUIPO word mark? | **Not checked.** |
| Is a `capgate-mcp` domain available? | **Not checked.** |
| Is a GitHub org / repo name squatted? | **Not checked.** |
| Is the `@capgate` npm scope obtainable? | **Not checked** — an E404 on one path says nothing about scope ownership. |

The consequence is plain: **npm name availability is not trademark clearance.** Publishing a package under a
name, and selling a product under it, are separate acts from registering the name in a package registry. The
first is what the E404 above permits; the second is an unassessed risk.

**Prerequisite, recorded on the release issue:** the trademark / DBA question must be settled **before the first
`npm publish` in [CAP-52](https://linear.app/mforge/issue/CAP-52)**, not after. This ADR is not blocked on it,
because the ADR publishes nothing. CAP-52 is blocked on it, because CAP-52 does.

### Consequences of deferring

**Positive**

- No rename churn across ten coupled sites in a second repository for a product with no external demand
  proven yet. [CAP-100](https://linear.app/mforge/issue/CAP-100) is still in progress.
- No `npm publish` under an unverified name — the one irreversible act in this whole area is postponed.
- The decision is written down, so the next agent or contributor does not re-litigate it or accidentally
  publish under `capgate`.

**Negative**

- `package.json` keeps a name that resolves to a different project. Anyone who guesses `npm i capgate` gets an
  unrelated sandbox-policy compiler. Low severity, real harm, and **accepted for now** with CAP-52 as the owner
  of the fix.
- The rename cost does not go away; it accrues interest. Every new file in `capgate-cloud` that imports the
  package adds a site to the table above.
- `package.json` has no `repository` or `keywords` field today, so npm metadata stays incomplete until the
  rename issue fills it in.

**Neutral**

- No code changes in this ADR. It records a decision.

### Reopening this decision

The deferral is not permanent. It reopens when **any** of these becomes true:

1. [CAP-100](https://linear.app/mforge/issue/CAP-100) interviews show external demand for the gate beyond the
   current design-partner pipeline.
2. A design partner asks to install it via npm — that is a concrete request the current distribution cannot
   satisfy.
3. [CAP-52](https://linear.app/mforge/issue/CAP-52) release work starts. It cannot start without a name.

Item 3 is the hard trigger: CAP-52 is blocked by this issue, so the moment the release pipeline is scheduled,
the rename and the trademark search are scheduled with it.

## Smallest future fix for the docs

The install instructions are **already** correct for a clone-and-build product, so no rewrite is needed. The
residual gap is one sentence in `README.md`'s `## Install` section saying that the package is not published on
npm and that `npm i capgate` resolves to an unrelated project. That is the whole fix: one sentence, no
restructure.

Owner: [CAP-51](https://linear.app/mforge/issue/CAP-51)'s remaining scope explicitly lists *"Every install
instruction: README.md, docs/mvp-quickstart.md, examples"*, so this is inside that issue rather than outside it.
**If CAP-51 is closed on merge of this ADR without doing it, it needs an issue** — a search of the CAP team for
`package.json` / `npm publish` / `package name` / `rename` returned no other issue, and CAP-52 is a
release-pipeline issue, not a docs one.

## Alternatives considered

**Scoped package, `@capgate/mcp` — rejected for now, kept as a fallback.** A scope preserves the brand and
dodges the flat-name collision entirely. But it requires owning an npm org, and *whether the `@capgate` scope is
obtainable was not checked* — an `E404` on `@capgate/mcp` (Evidence `E3`) proves only that this one path is
unpublished, not that the scope is unowned or that we could claim it. Presenting it as available would be
inventing a fact. It also adds a scope to every install instruction and every `import` specifier. If `capgate-mcp`
later turns out to be untrademarkable, this is the first alternative to re-test, with the scope's ownership
verified rather than assumed.

**Immediate rename to a new name — rejected.** Renaming now pays the full ten-site blast radius and a second
repository's lockstep bump for a product whose external demand is exactly the thing
[CAP-100](https://linear.app/mforge/issue/CAP-100) is still measuring. It also picks a name before the trademark
question is answerable. Churn with no demand proven.

**Publish under `capgate` anyway — rejected as impossible.** The name is taken (Evidence `E1`). There is no
version of this option that ships; it exists in the list only to be ruled out explicitly.

**Never publish, permanently clone-and-build — rejected.** It is the current state, and it is honest today, but
it makes every install a toolchain exercise and leaves `package.json` declaring a `capgate-mcp` bin that nothing
can install. CAP-52 exists to fix that, so "never" would contradict an accepted issue.

**Rename and publish in one step, with no ADR — rejected.** The rename would then be invisible, done as a side
effect of a release PR, with no record of the trademark question or the blast radius. This ADR exists so the
next person inherits the reasoning and the list, not just a diff.

## Evidence

Session date **2026-11-29** (UTC `2026-11-29T14:32Z`). Commands run from the OSS worktree
`feat/cap-51-package-identity` at `956d783`, against the public npm registry via the default configuration.

### E1 — `capgate` is taken, by an unrelated project

```
$ npm view capgate version description repository.url time.modified
version = '0.0.4'
description = 'Compile MCP tool manifests into sandbox policies (bwrap, egress rules, and more).'
repository.url = 'git+https://github.com/razukc/capgate.git'
time.modified = '2026-06-17T12:28:03.968Z'
```

Exit code `0`. A different project, a different repository, and a description that is adjacent to CapGate's
problem space (MCP + policy) — which is what makes the collision worse than a random one.

### E2 — `capgate-mcp` is unpublished

```
$ npm view capgate-mcp version
npm error code E404
npm error 404 Not Found - GET https://registry.npmjs.org/capgate-mcp - Not found
npm error 404 The requested resource 'capgate-mcp@*' could not be found or you do not have permission to access it.
```

Exit code `1`. **This is the evidence that the name is free**, and it is the only claim about the name that
this ADR makes. It is npm-registry availability, nothing more.

### E3 — `@capgate/mcp` is unpublished

```
$ npm view @capgate/mcp version
npm error code E404
npm error 404 Not Found - GET https://registry.npmjs.org/@capgate%2fmcp - Not found
npm error 404 The requested resource '@capgate/mcp@*' could not be found or you do not have permission to access it.
```

Exit code `1`. Unpublished **path**. This says nothing about who owns the `@capgate` scope — see the scoped
alternative above.

### E4 — the docs claim, tested

All tracked files were searched for the three registry-install strings:

```
$ git grep -n -E 'npx capgate|npm i capgate|npm install capgate'
(no matches, exit 1)

$ git log -S"npx capgate" --oneline --all
(no output, exit 0)

$ git log -S"npm i capgate" --oneline --all
(no output, exit 0)
```

No matches at `956d783`, and `-S` on the full history reports no commit that ever added or removed either
string. The "README promises `npx capgate`" claim in the issue is corrected above.

### E5 — `capgate-cloud` coupling, tested

Six searches, because the coupling is not all `import` statements.

> PowerShell strips embedded double quotes from native arguments, so these literal searches were run with a
> pattern that does not rely on passing `"` through the shell. Each row is a verbatim result.

| Search target | Result |
| --- | --- |
| `from "capgate"` | `lib/store.ts:14`, `lib/types.ts:10` |
| `require.resolve("capgate")` | `scripts/self-check.mjs:15`, `tests/approvals-ttl.test.mjs:10`, `tests/concurrency.test.mjs:10`, `tests/dashboard-auth.test.mjs:17` |
| `"capgate": "file:../capgate"` | `package.json:17`, `package-lock.json:12` (plus prose in `README.md:11`, `docs/parallel-agents.md:36`) |
| `transpilePackages` | `next.config.ts:9` → `transpilePackages: ["capgate"]` |
| `dependency-name: capgate` | `.github/dependabot.yml:9` |
| `capgate` in `app/` | no import of the package; `app/dashboard.tsx` does not exist (`Test-Path` → `False`, split in CAP-65) |

`capgate-cloud` at `a0d4578`.
