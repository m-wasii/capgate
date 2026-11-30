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
  type ApprovalRecord,
} from "./client.js";
import { isCapgateError } from "./errors.js";
import { loadPolicy, localCharge, localCommit, localRefund } from "./local.js";
import { budgetBlockSuffix, USAGE_META_KEY, type Decision, type ToolPolicy, type Usage } from "./policy.js";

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

/** Discouraged: holds the tool call for CAPGATE_APPROVAL_TIMEOUT_MS (default 120s). */
function blockOnApproval(): boolean {
  return process.env.CAPGATE_BLOCK_ON_APPROVAL === "1";
}

/** Default 0 so a needs_approval call returns immediately. Clamped to 0..30s. */
function approvalGraceMs(): number {
  const raw = process.env.CAPGATE_APPROVAL_GRACE_MS;
  if (raw === undefined || raw.trim() === "") return 0;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return 0;
  return Math.min(30_000, Math.max(0, parsed));
}

function blockedMessage(decision: Decision, toolName: string): string {
  if (decision.allow) return "capgate blocked";
  let message = `capgate blocked: ${decision.reason}${budgetBlockSuffix(decision)}`;
  if (decision.reason === "unknown_tool" && decision.suggestions && decision.suggestions.length > 0) {
    message += ` — did you mean ${decision.suggestions.join(", ")}?`;
  }
  if (decision.reason === "unknown_tool") {
    const dashboard = process.env.CAPGATE_DASHBOARD_URL?.trim();
    if (dashboard) {
      message += ` ${dashboard.replace(/\/$/, "")}/?tool=${encodeURIComponent(toolName)}`;
    }
  }
  return message;
}

function dashboardUrl(apiUrl: string, approvalId: string): string {
  const base = (process.env.CAPGATE_DASHBOARD_URL?.trim() || apiUrl).replace(/\/$/, "");
  return `${base}/?approval=${encodeURIComponent(approvalId)}`;
}

function expiryOf(record: ApprovalRecord, timeoutMs: number): { expiresAt: string; deadlineMs: number } {
  const parsed = record.expiresAt === undefined ? Number.NaN : Date.parse(record.expiresAt);
  if (Number.isFinite(parsed)) return { expiresAt: new Date(parsed).toISOString(), deadlineMs: parsed };
  const deadlineMs = Date.now() + timeoutMs;
  return { expiresAt: new Date(deadlineMs).toISOString(), deadlineMs };
}

const GRACE_POLL_MS = 100;
const BLOCK_POLL_MS = 1_500;
const MAX_PENDING = 20;

interface PendingCall {
  run: () => unknown;
  args: Record<string, unknown>;
  options: GateOptions;
  idempotencyKey: string;
  toolName: string;
  deadlineMs: number;
  expiresAt: string;
  url: string;
}

const pendingCalls = new Map<string, PendingCall>();
const completing = new Map<string, Promise<ToolContent>>();

function prunePending(now = Date.now()): void {
  for (const [id, call] of pendingCalls) {
    if (call.deadlineMs <= now) pendingCalls.delete(id);
  }
}

function rememberPending(id: string, call: PendingCall): void {
  prunePending();
  if (pendingCalls.has(id)) pendingCalls.delete(id);
  pendingCalls.set(id, call);
  while (pendingCalls.size > MAX_PENDING) {
    const oldest = pendingCalls.keys().next().value;
    if (oldest === undefined) break;
    pendingCalls.delete(oldest);
  }
}

/** Thrown instead of blocking. `registerGatedTool` turns it into a pending envelope. */
export class ApprovalPendingError extends Error {
  readonly approvalId: string;
  readonly expiresAt: string;
  readonly url: string;
  readonly toolName: string;
  readonly args: Record<string, unknown>;

  constructor(detail: {
    approvalId: string;
    expiresAt: string;
    url: string;
    toolName: string;
    args: Record<string, unknown>;
  }) {
    super(`capgate approval pending ${detail.approvalId}`);
    this.name = "ApprovalPendingError";
    this.approvalId = detail.approvalId;
    this.expiresAt = detail.expiresAt;
    this.url = detail.url;
    this.toolName = detail.toolName;
    this.args = detail.args;
  }
}

interface ToolContent {
  content: { type: "text"; text: string }[];
  isError?: boolean;
  _meta?: Record<string, unknown>;
  [key: string]: unknown;
}

function textResult(text: string, isError = false): ToolContent {
  return isError
    ? { content: [{ type: "text", text }], isError: true }
    : { content: [{ type: "text", text }] };
}

export function approvalPendingContent(error: ApprovalPendingError): ToolContent {
  return textResult(
    JSON.stringify({
      status: "pending_approval",
      approvalId: error.approvalId,
      expiresAt: error.expiresAt,
      url: error.url,
    }),
  );
}

function toolSuccess(out: unknown): ToolContent {
  if (typeof out === "string") return textResult(out);
  if (!isGatedToolResult(out)) return textResult(JSON.stringify(out));
  const usage = out.usage as unknown;
  return {
    content: [{ type: "text", text: out.text }],
    ...(usage === undefined || usage === null
      ? {}
      : { _meta: { [USAGE_META_KEY]: stampUsageSource(usage) } }),
  };
}

async function pollApproval(
  apiUrl: string,
  apiKey: string,
  approvalId: string,
  waitMs: number,
  pollMs: number,
): Promise<ApprovalRecord | undefined> {
  const deadline = Date.now() + waitMs;
  let latest: ApprovalRecord | undefined;
  while (Date.now() < deadline) {
    latest = await cloudGetApproval(apiUrl, apiKey, approvalId);
    const status = latest.status as string;
    if (status === "approved" || status === "denied" || status === "expired") return latest;
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    await sleep(Math.min(pollMs, remaining));
  }
  return latest;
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

function offlineEligible(tool: ToolPolicy | undefined): boolean {
  return tool?.offlineSafe === true && tool.risk === "low";
}

/**
 * Local YAML fallback. The original unreachable error is rethrown unless this tool is
 * explicitly offlineSafe and low risk — spend, send, delete, and pii never run here.
 */
async function runOffline<T>(
  toolName: string,
  args: Record<string, unknown>,
  run: () => T | Promise<T>,
  cause: unknown,
): Promise<T> {
  const { policyPath, meterPath } = gatePaths();
  const policy = loadPolicy(policyPath);
  if (!offlineEligible(policy.tools[toolName])) throw cause;
  console.error(
    `[capgate] WARNING: CAPGATE_OFFLINE=POLICY — control plane unreachable. Running "${toolName}" from the local YAML policy because it is offlineSafe. spend, send, delete, and pii never run in this mode.`,
  );
  const { decision } = localCharge(policy, meterPath, toolName, { args });
  if (!decision.allow) throw new Error(blockedMessage(decision, toolName));
  try {
    return await run();
  } catch (e) {
    try {
      localRefund(policy, meterPath, toolName, new Date(), args);
    } catch {
      // Best effort: leave the local charge in place rather than mask the handler failure.
    }
    throw e;
  }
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
    let decision: Decision & { approvalId?: string };
    try {
      decision = await cloudDecide(apiUrl, apiKey, toolName, args);
    } catch (e) {
      // 401, 429, kill, cap, and unknown_tool are answers. Only a dead control plane can fall back.
      if (process.env.CAPGATE_OFFLINE === "POLICY" && isCapgateError(e) && e.code === "control_plane_unreachable") {
        return runOffline(toolName, args, run, e);
      }
      throw e;
    }
    if (decision.allow) {
      return runAfterAuthorize(apiUrl, apiKey, toolName, args, undefined, idempotencyKey, run, options);
    }
    if (decision.reason === "needs_approval") {
      const approval = await cloudCreateApproval(apiUrl, apiKey, toolName, args);
      const { expiresAt, deadlineMs } = expiryOf(approval, approvalTimeoutMs);
      const url = dashboardUrl(apiUrl, approval.id);
      const blocking = blockOnApproval();
      const waitMs = blocking ? approvalTimeoutMs : approvalGraceMs();
      const polled =
        waitMs > 0
          ? await pollApproval(apiUrl, apiKey, approval.id, waitMs, blocking ? BLOCK_POLL_MS : GRACE_POLL_MS)
          : undefined;
      const polledStatus = polled?.status as string | undefined;
      if (polledStatus === "approved") {
        return runAfterAuthorize(apiUrl, apiKey, toolName, args, approval.id, idempotencyKey, run, options);
      }
      if (polledStatus === "denied") throw new Error(`capgate denied approval ${approval.id}`);
      if (blocking || polledStatus === "expired") {
        throw new Error(`capgate approval timed out (${approval.id})`);
      }
      rememberPending(approval.id, {
        run,
        args,
        options,
        idempotencyKey,
        toolName,
        deadlineMs,
        expiresAt,
        url,
      });
      throw new ApprovalPendingError({ approvalId: approval.id, expiresAt, url, toolName, args });
    }
    throw new Error(blockedMessage(decision, toolName));
  }

  const policy = loadPolicy(policyPath);
  const { decision } = localCharge(policy, meterPath, toolName, { args });
  if (!decision.allow) {
    if (decision.reason === "needs_approval" && process.env.CAPGATE_LOCAL_APPROVE === "1") {
      // localCharge writes nothing for needs_approval; localCommit charges it under the lock.
      localCommit(policy, meterPath, toolName, args);
    } else {
      throw new Error(blockedMessage(decision, toolName));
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
      return toolSuccess(out);
    } catch (e) {
      if (e instanceof ApprovalPendingError) return approvalPendingContent(e);
      return textResult(e instanceof Error ? e.message : String(e), true);
    }
  });
}

/** Check one approval and, once it is approved, finish the original call in this process. */
export async function approvalStatus(approvalId: string): Promise<ToolContent> {
  const existing = completing.get(approvalId);
  if (existing) return existing;
  const promise = finishApproval(approvalId).finally(() => {
    completing.delete(approvalId);
  });
  completing.set(approvalId, promise);
  return promise;
}

async function finishApproval(approvalId: string): Promise<ToolContent> {
  const { apiUrl, apiKey } = gatePaths();
  if (!apiUrl) return textResult("capgate approval status requires CAPGATE_API_URL", true);

  const cur = await cloudGetApproval(apiUrl, apiKey, approvalId);
  prunePending();
  const status = cur.status as string;

  if (status === "denied" || status === "expired") {
    pendingCalls.delete(approvalId);
    return textResult(JSON.stringify({ status, approvalId }));
  }

  if (status !== "approved") {
    const call = pendingCalls.get(approvalId);
    return textResult(
      JSON.stringify({
        status: "pending_approval",
        approvalId,
        expiresAt: call?.expiresAt ?? cur.expiresAt ?? "",
        url: call?.url ?? dashboardUrl(apiUrl, approvalId),
      }),
    );
  }

  const call = pendingCalls.get(approvalId);
  if (call === undefined || call.deadlineMs <= Date.now()) {
    pendingCalls.delete(approvalId);
    return textResult(
      JSON.stringify({ status: "unknown", detail: "original call is gone; run the tool again" }),
    );
  }

  pendingCalls.delete(approvalId);
  let started = false;
  try {
    const out = await runAfterAuthorize(
      apiUrl,
      apiKey,
      call.toolName,
      call.args,
      approvalId,
      call.idempotencyKey,
      () => {
        started = true;
        return call.run();
      },
      call.options,
    );
    return toolSuccess(out);
  } catch (e) {
    if (!started) rememberPending(approvalId, call);
    return textResult(e instanceof Error ? e.message : String(e), true);
  }
}

export function registerApprovalStatusTool(server: McpServer) {
  return server.tool(
    "capgate_approval_status",
    "Finish a gated call once its approval is decided. Reuses the original idempotency key.",
    { approvalId: z.string() },
    async ({ approvalId }) => {
      try {
        return await approvalStatus(String(approvalId));
      } catch (e) {
        return textResult(e instanceof Error ? e.message : String(e), true);
      }
    },
  );
}
