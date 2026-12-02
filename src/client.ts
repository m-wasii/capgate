import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import type { Decision, Meter, Policy, Usage } from "./policy.js";
import {
  CapgateError,
  clientVersionUnsupported,
  isCapgateError,
  mapHttpError,
  networkError,
  parseRetryAfter,
  timeoutError,
} from "./errors.js";

const require = createRequire(import.meta.url);
/** This package's version, sent as `x-capgate-client-version` on every cloud call. */
export const CLIENT_VERSION: string = (require("../package.json") as { version: string }).version;
/** API generation this client speaks. The server rejects anything else. */
export const API_VERSION = "1";

export { CapgateError, isCapgateError, type CapgateErrorCode, type CapgateErrorKind } from "./errors.js";

export interface CloudStatus {
  policy: Policy;
  meter: Meter;
}

export interface AuthorizeResult extends CloudStatus {
  authorizationId: string;
}

export interface ApprovalRecord {
  id: string;
  toolName: string;
  args: unknown;
  status: "pending" | "approved" | "denied";
  expiresAt?: string;
}

/** Per-request timeout. A paused Railway deployment must fail fast, not hang the agent. */
export const DEFAULT_HTTP_TIMEOUT_MS = 10_000;

/** Safe reads get at most this many attempts in total (1 try + 2 retries). */
export const MAX_ATTEMPTS = 3;

const DEFAULT_RETRY_BASE_MS = 200;
const MAX_BACKOFF_MS = 5_000;

/** Resolved per call so tests and operators can tune it without re-importing. */
export function httpTimeoutMs(): number {
  const raw = Number(process.env.CAPGATE_HTTP_TIMEOUT_MS);
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_HTTP_TIMEOUT_MS;
}

function retryBaseMs(): number {
  const raw = Number(process.env.CAPGATE_HTTP_RETRY_BASE_MS);
  return Number.isFinite(raw) && raw >= 0 ? raw : DEFAULT_RETRY_BASE_MS;
}

interface RequestOptions {
  method?: "GET" | "POST";
  body?: unknown;
  /**
   * Retries are safe for idempotent reads, and for spend calls only when they carry an
   * `Idempotency-Key`: the control plane replays the first result instead of charging again.
   * Without a key an unsafe call runs exactly once.
   */
  retryable?: boolean;
  /** Sent as `Idempotency-Key`. Never logged. */
  idempotencyKey?: string;
}

export function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/** Exponential backoff with full jitter, or the server's `Retry-After` when present. */
function backoffMs(attempt: number, retryAfterSec?: number): number {
  if (retryAfterSec !== undefined) return retryAfterSec * 1000;
  const ceiling = Math.min(MAX_BACKOFF_MS, retryBaseMs() * 2 ** (attempt - 1));
  return Math.floor(Math.random() * ceiling);
}

function isAbort(e: unknown): boolean {
  const name = typeof e === "object" && e !== null && "name" in e ? String(e.name) : "";
  return name === "TimeoutError" || name === "AbortError";
}

function contractHeaders(): Record<string, string> {
  return {
    "x-capgate-client-version": CLIENT_VERSION,
    "x-capgate-api": API_VERSION,
    "x-capgate-request-id": randomUUID(),
  };
}

async function readErrorBody(res: Response): Promise<Record<string, unknown>> {
  try {
    const text = await res.text();
    if (!text.trim()) return {};
    const parsed = JSON.parse(text) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
  } catch {
    // A non-JSON error body still maps from the status code.
  }
  return {};
}

async function requestOnce<T>(
  operation: string,
  url: string,
  apiKey: string,
  options: RequestOptions,
): Promise<T> {
  const timeoutMs = httpTimeoutMs();
  let res: Response;
  try {
    res = await fetch(url, {
      method: options.method ?? "GET",
      headers: {
        authorization: `Bearer ${apiKey}`,
        ...contractHeaders(),
        ...(options.body === undefined ? {} : { "content-type": "application/json" }),
        ...(options.idempotencyKey === undefined
          ? {}
          : { "Idempotency-Key": options.idempotencyKey }),
      },
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    if (isAbort(e)) throw timeoutError(operation, timeoutMs);
    throw networkError(operation, e);
  }

  if (!res.ok) {
    const requestId = res.headers.get("x-capgate-request-id");
    const body = await readErrorBody(res);
    if (body.error === "client_version_unsupported") {
      throw clientVersionUnsupported(res.status, body, requestId);
    }
    throw mapHttpError(operation, res.status, parseRetryAfter(res.headers.get("retry-after")), requestId);
  }

  try {
    return (await res.json()) as T;
  } catch (e) {
    throw isCapgateError(e) ? e : networkError(operation, e);
  }
}

/**
 * One request, optionally retried. Never logs the API key or the request body.
 */
async function request<T>(
  operation: string,
  url: string,
  apiKey: string,
  options: RequestOptions = {},
): Promise<T> {
  const attempts = options.retryable ? MAX_ATTEMPTS : 1;

  for (let attempt = 1; ; attempt++) {
    try {
      return await requestOnce<T>(operation, url, apiKey, options);
    } catch (e) {
      const err = isCapgateError(e) ? e : new CapgateError({
        kind: "network",
        code: "control_plane_unreachable",
        message: `${operation} failed`,
        cause: e,
      });
      if (!err.retryable || attempt >= attempts) throw err;
      await sleep(backoffMs(attempt, err.retryAfterSec));
    }
  }
}

export async function cloudStatus(baseUrl: string, apiKey: string): Promise<CloudStatus> {
  return request<CloudStatus>("status", `${baseUrl}/api/v1/status`, apiKey, { retryable: true });
}

export async function cloudDecide(
  baseUrl: string,
  apiKey: string,
  toolName: string,
  args: Record<string, unknown> = {},
): Promise<Decision & { approvalId?: string }> {
  return request<Decision & { approvalId?: string }>("decide", `${baseUrl}/api/v1/decide`, apiKey, {
    method: "POST",
    body: { toolName, args },
    // Pure policy read: replaying it cannot spend money. One key per logical call;
    // request() reuses these options, so a retry carries the same Idempotency-Key.
    retryable: true,
    idempotencyKey: randomUUID(),
  });
}

export async function cloudCreateApproval(
  baseUrl: string,
  apiKey: string,
  toolName: string,
  args: unknown,
): Promise<ApprovalRecord> {
  return request<ApprovalRecord>("approvals", `${baseUrl}/api/v1/approvals`, apiKey, {
    method: "POST",
    body: { toolName, args },
  });
}

export async function cloudGetApproval(
  baseUrl: string,
  apiKey: string,
  id: string,
): Promise<ApprovalRecord> {
  return request<ApprovalRecord>("approval", `${baseUrl}/api/v1/approvals/${id}`, apiKey, {
    retryable: true,
  });
}

export async function cloudCommit(
  baseUrl: string,
  apiKey: string,
  toolName: string,
  approvalId?: string,
): Promise<CloudStatus> {
  return request<CloudStatus>("commit", `${baseUrl}/api/v1/commit`, apiKey, {
    method: "POST",
    body: { toolName, approvalId },
  });
}

export async function cloudAuthorize(
  baseUrl: string,
  apiKey: string,
  toolName: string,
  args: Record<string, unknown> = {},
  approvalId?: string,
  idempotencyKey?: string,
): Promise<AuthorizeResult> {
  // A keyed authorize is safe to retry: the server replays the authorization it already
  // minted for this key, so the retry cannot double-charge. Unkeyed, it is unsafe.
  return request<AuthorizeResult>("authorize", `${baseUrl}/api/v1/authorize`, apiKey, {
    method: "POST",
    // The server prices the call from `args` and binds the approval to `hashArgs(args)`.
    body: { toolName, args, approvalId },
    retryable: idempotencyKey !== undefined,
    idempotencyKey,
  });
}

export async function cloudSettle(
  baseUrl: string,
  apiKey: string,
  authorizationId: string,
  usage?: Usage,
  usageMissing?: boolean,
  idempotencyKey?: string,
): Promise<CloudStatus> {
  // Tokens are known only after the run, so the token true-up rides settle, not authorize.
  const body: Record<string, unknown> = { authorizationId };
  if (usage !== undefined) body.usage = usage;
  if (usageMissing === true) body.usageMissing = true;
  // A keyed settle replays the recorded settlement, so a retry is safe. Unkeyed, a replay
  // is rejected as `already_consumed`, so the call runs exactly once.
  return request<CloudStatus>("settle", `${baseUrl}/api/v1/settle`, apiKey, {
    method: "POST",
    body,
    retryable: idempotencyKey !== undefined,
    idempotencyKey,
  });
}

export async function cloudRelease(
  baseUrl: string,
  apiKey: string,
  authorizationId: string,
  idempotencyKey?: string,
): Promise<CloudStatus> {
  // A keyed release refunds once and replays the first result, so a retry is safe. Unkeyed,
  // a replay would be rejected as `already_consumed`.
  return request<CloudStatus>("release", `${baseUrl}/api/v1/release`, apiKey, {
    method: "POST",
    body: { authorizationId },
    retryable: idempotencyKey !== undefined,
    idempotencyKey,
  });
}
