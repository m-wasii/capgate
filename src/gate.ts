import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import {
  cloudAuthorize,
  cloudCreateApproval,
  cloudDecide,
  cloudGetApproval,
  cloudRelease,
  cloudSettle,
  sleep,
} from "./client.js";
import { loadPolicy, localCharge, localCommit, localRefund } from "./local.js";
import { USAGE_META_KEY, type Usage } from "./policy.js";

const here = dirname(fileURLToPath(import.meta.url));

if (process.env.CAPGATE_LOCAL_APPROVE === "1") {
  const scope = process.env.CAPGATE_API_URL
    ? "ignored while CAPGATE_API_URL is set — cloud approvals still apply"
    : "local YAML only: needs_approval tools run with no human approval";
  console.error(
    `[capgate] WARNING: CAPGATE_LOCAL_APPROVE=1 is active (${scope}). Never set this on managed or production MCP deployments.`,
  );
}

function gatePaths() {
  return {
    apiUrl: process.env.CAPGATE_API_URL?.replace(/\/$/, ""),
    apiKey: process.env.CAPGATE_API_KEY ?? "dev-key",
    policyPath: process.env.CAPGATE_POLICY ?? join(here, "..", "policy.example.yaml"),
    meterPath: process.env.CAPGATE_METER ?? join(here, "..", ".capgate", "meter.json"),
    approvalTimeoutMs: Number(process.env.CAPGATE_APPROVAL_TIMEOUT_MS ?? 120_000),
  };
}

interface Settlement {
  usage?: Usage;
  usageMissing: boolean;
}

function isGatedToolResult(value: unknown): value is GatedToolResult {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { text?: unknown }).text === "string"
  );
}

/** Tag an untagged claim with where it came from. A tool-set source (e.g. `proxy`) wins. */
function stampUsageSource(value: unknown): Usage {
  const usage = value as Usage;
  if (typeof value !== "object" || value === null || Array.isArray(value)) return usage;
  return usage.source === undefined ? { ...usage, source: "tool" } : usage;
}

/**
 * What the settle carries. The object result form is itself an opt-in to metering, so a silent
 * object result is `usageMissing`; a bare string counts only when the tool declares metering.
 */
function settlementFor(result: unknown, options: GateOptions): Settlement {
  if (isGatedToolResult(result)) {
    const usage = result.usage as unknown;
    if (usage !== undefined && usage !== null) {
      return { usage: stampUsageSource(usage), usageMissing: false };
    }
    return { usageMissing: true };
  }
  return { usageMissing: options.tokenMetered === true };
}

/**
 * One key per logical gated call, shared by its authorize, settle and release. Never logged
 * and never regenerated on retry: a new key is a new charge.
 */
function newIdempotencyKey(): string {
  return randomUUID();
}

async function runAfterAuthorize<T>(
  apiUrl: string,
  apiKey: string,
  toolName: string,
  args: Record<string, unknown>,
  approvalId: string | undefined,
  idempotencyKey: string,
  run: () => T | Promise<T>,
  options: GateOptions = {},
): Promise<T> {
  const auth = await cloudAuthorize(apiUrl, apiKey, toolName, args, approvalId, idempotencyKey);
  let out: T;
  try {
    out = await run();
  } catch (e) {
    try {
      await cloudRelease(apiUrl, apiKey, auth.authorizationId, idempotencyKey);
    } catch {
      // Best-effort refund; surface the tool failure.
    }
    throw e;
  }
  // Settle only after the handler resolved. Kept outside the handler's catch so a
  // settle failure propagates with the spend still charged — the tool already ran.
  // Tokens are a settle-time true-up on top of the authorized action cost.
  const settlement = settlementFor(out, options);
  await cloudSettle(
    apiUrl,
    apiKey,
    auth.authorizationId,
    settlement.usage,
    settlement.usageMissing,
    idempotencyKey,
  );
  return out;
}

/** A gated tool's result. Returning the object form opts into the token-usage contract. */
export interface GatedToolResult {
  text: string;
  usage?: Usage;
}

export interface GateOptions {
  /** Mirrors `tools[name].tokenMetered`: a silent run is reported as `usageMissing`. */
  tokenMetered?: boolean;
}

/** Decide + authorize, run, then settle (or release on throw). Unregistered names fail with unknown_tool. */
export async function gatedRun<T>(
  toolName: string,
  args: Record<string, unknown>,
  run: () => T | Promise<T>,
  options: GateOptions = {},
): Promise<T> {
  const { apiUrl, apiKey, policyPath, meterPath, approvalTimeoutMs } = gatePaths();

  if (apiUrl) {
    // One key for the whole logical call, so an approval wait or a transport retry replays
    // rather than charging twice.
    const idempotencyKey = newIdempotencyKey();
    const decision = await cloudDecide(apiUrl, apiKey, toolName, args);
    if (decision.allow) {
      return runAfterAuthorize(apiUrl, apiKey, toolName, args, undefined, idempotencyKey, run, options);
    }
    if (decision.reason === "needs_approval") {
      const approval = await cloudCreateApproval(apiUrl, apiKey, toolName, args);
      const deadline = Date.now() + approvalTimeoutMs;
      while (Date.now() < deadline) {
        const cur = await cloudGetApproval(apiUrl, apiKey, approval.id);
        if (cur.status === "approved") {
          return runAfterAuthorize(apiUrl, apiKey, toolName, args, approval.id, idempotencyKey, run, options);
        }
        if (cur.status === "denied") throw new Error(`capgate denied approval ${approval.id}`);
        await sleep(1500);
      }
      throw new Error(`capgate approval timed out (${approval.id})`);
    }
    throw new Error(`capgate blocked: ${decision.reason}`);
  }

  const policy = loadPolicy(policyPath);
  const { decision } = localCharge(policy, meterPath, toolName, { args });
  if (!decision.allow) {
    if (decision.reason === "needs_approval" && process.env.CAPGATE_LOCAL_APPROVE === "1") {
      // localCharge writes nothing for needs_approval; localCommit charges it under the lock.
      localCommit(policy, meterPath, toolName, args);
    } else {
      throw new Error(`capgate blocked: ${decision.reason}`);
    }
  }
  // Charged before the tool runs, so a call that lost the cap race never executed. A failure
  // afterwards refunds the charge and rethrows the handler's own error, never the refund's.
  try {
    return await run();
  } catch (e) {
    try {
      localRefund(policy, meterPath, toolName, new Date(), args);
    } catch {
      // Best effort: leave the charge in place rather than mask the handler failure.
    }
    throw e;
  }
}

/**
 * Register an MCP tool that always goes through Capgate spend + approval.
 * Add the same name under `tools:` in policy (or cloud) or calls fail with unknown_tool.
 */
export function registerGatedTool(
  server: McpServer,
  name: string,
  description: string,
  schema: z.ZodRawShape,
  run: (args: Record<string, unknown>) => string | GatedToolResult | Promise<string | GatedToolResult>,
  options: GateOptions = {},
) {
  return server.tool(name, description, schema, async (args) => {
    try {
      const out = await gatedRun(
        name,
        args as Record<string, unknown>,
        () => run(args as Record<string, unknown>),
        options,
      );
      // The plain-string envelope stays byte-identical; a metered result carries the same
      // frozen `_meta` key a wrapped server would, so downstream clients can read it.
      if (typeof out === "string") return { content: [{ type: "text", text: out }] };
      const usage = out.usage as unknown;
      return {
        content: [{ type: "text", text: out.text }],
        ...(usage === undefined || usage === null
          ? {}
          : { _meta: { [USAGE_META_KEY]: stampUsageSource(usage) } }),
      };
    } catch (e) {
      return {
        content: [{ type: "text", text: e instanceof Error ? e.message : String(e) }],
        isError: true,
      };
    }
  });
}
