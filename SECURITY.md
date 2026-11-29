# Security policy

CapGate sits in front of agent tool calls: it decides whether a call may run, charges it against a
daily spend cap (local YAML meter or hosted control plane), and requires operator approval for
higher-risk tools. A defect in that decision path is a security issue — it means an agent can spend
or act when the operator meant to block it.

## Report a vulnerability privately

**Do not open a public issue, pull request, or discussion for a suspected vulnerability.**

1. **Preferred:** GitHub private vulnerability reporting — [Security → Report a vulnerability](https://github.com/m-wasii/capgate/security/advisories/new).
   This opens an advisory visible only to you and the maintainers.
2. **If private vulnerability reporting is unavailable** (for example a fork or a mirror without
   advisories), email **security@capgate.example**.

   > OPERATOR ACTION: `security@capgate.example` is a placeholder. Replace it with a monitored
   > maintainer address before relying on email as a fallback channel.

Include the affected version or commit, whether you are on the local YAML path or the hosted control
plane, the tool name and arguments involved, and the smallest reproduction you can share. Redact
`cg_…` API keys and any real secrets.

## Supported versions

| Version                    | Supported                              |
| -------------------------- | -------------------------------------- |
| `0.1.x` (latest release)   | Yes                                    |
| any earlier `0.1.x`        | No — upgrade to the latest `0.1.x` first |

Only the latest `0.1.x` release is supported. There are no backports to earlier releases during the
MVP.

## Response targets

- **Acknowledgement within 72 hours** of a private report.
- **Fix or documented mitigation within 30 days** for high severity (gate bypass, cap bypass, tenant
  isolation), and best effort for lower severity.
- We will tell you when a fix ships and credit you unless you ask us not to. Please give us a
  reasonable window before public disclosure — 90 days by default, sooner by agreement.

## In scope

A report is in scope when it lets someone do something the policy or the control plane was supposed
to prevent:

- **Policy bypass** — a call that policy blocks (`killed`, `unknown_tool`, `cap`, `needs_approval`,
  `invalid_cost`) runs anyway, or the tool's side effect completes after a negative decision.
- **Cap bypass** — the daily spend cap (`dailySpendCapUsd`) is exceeded, skipped, or dodged, including
  by undercharging a call through the `cost` / `costUsd` derivation.
- **Local meter tampering** — editing, truncating, or replacing `.capgate/meter.json` (or its lock)
  so spent value is lost or rolled back, when the attacker is *not* the machine owner. The owner
  editing their own meter is out of scope; a bypass that survives normal operation is in scope.
- **Approval replay / reuse** — an approval granted for one tool and argument set is redeemed for
  different arguments or a different tool, or is consumed twice. Approval identity is the tool name
  plus canonicalized arguments; anything that breaks that binding is in scope.
- **API key leakage** — the MCP client logging, echoing, or otherwise disclosing `CAPGATE_API_KEY` /
  a `cg_…` key to a party that should not have it.
- **Cross-tenant data exposure** — anything that lets one tenant read another tenant's policy,
  meter, approvals, or tool output on a shared control-plane deployment.
- **Availability of the gate** — a request that makes the gate fail open, or wedges the meter lock so
  calls proceed without a decision.

## Out of scope

- A machine owner editing their own local YAML policy or meter file. The local path trusts the
  filesystem by design; that is an admin action, not a bypass.
- Self-hosted misconfiguration by the operator — no cap configured, `CAPGATE_LOCAL_APPROVE=1` on a
  managed deployment, an unauthenticated control plane, or handing a `cg_…` key to a third party.
- Anything that requires the attacker to already be the machine owner or the control-plane operator.
- Vulnerabilities in dependencies with no exploit path through CapGate. Report those upstream, or
  open a normal issue — Dependabot also tracks them here.
- Automated-scanner output with no demonstrated impact.

## Threat model (public summary)

The full operator threat model lives in the private `capgate-cloud` repository, so it is not
reproduced here. This is the public, non-sensitive summary of what this repository assumes:

- **The agent is untrusted; the operator is trusted.** The gate assumes the model driving the tools
  may attempt anything, and must be stopped by policy rather than by good behaviour.
- **The policy is the authority.** A tool name absent from `tools:` is blocked (`unknown_tool`), any
  risk other than `low` requires approval, and the daily cap is checked before a call is authorized.
- **Local mode trusts the machine.** With `CAPGATE_POLICY` and no `CAPGATE_API_URL`, the YAML policy
  and `.capgate/meter.json` on disk are the entire security boundary. The meter is written atomically
  under a lock and fails closed when corrupt, but anything that can edit those files already owns the
  machine.
- **Hosted mode trusts the control plane and the key.** With `CAPGATE_API_URL` set, every spend and
  approval decision comes from that deployment, and one `cg_…` Bearer key is effectively root over
  that deployment's shared meter and approvals. See [README](README.md).
- **Charges are taken before the tool runs and settled after it resolves.** A crash between
  authorize and settle can leave spend charged without a completed side effect. That is a documented
  trade-off, not a cap bypass.
- **Approval identity is the tool name plus canonicalized arguments**, so an approval is not a
  reusable token for other calls.
- **Outside this repo's boundary:** the MCP transport and host process, the operator's dashboard
  authentication, and the downstream tool's own authorization. Report those in the repository that
  owns them.

## Safe harbour

We consider good-faith security research to be authorized under this policy, and we will not pursue
or support legal action for it. Please stay inside these lines: use your own deployment or a
throwaway one, do not access data that is not yours, do not pivot to other systems, do not run
destructive or money-spending tools against a shared deployment, and stop and report at the first
evidence of a real issue.
