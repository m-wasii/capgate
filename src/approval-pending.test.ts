import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import * as gate from "./gate.js";

/**
 * CAP-59: a needs_approval call returns immediately. The five cases are the brief's
 * contract — pending envelope, one replayed completion, denial, grace, and the
 * discouraged blocking flag.
 */

const EXPIRES = "2099-06-01T00:00:00.000Z";
const RESULT = '{"ok":true,"refunded":"o1"}';
const METER = {
  policy: { dailySpendCapUsd: 5, killed: false, tools: {} },
  meter: { day: "2099-01-01", spentUsd: 0.01 },
};

const ENV_KEYS = [
  "CAPGATE_API_URL",
  "CAPGATE_API_KEY",
  "CAPGATE_DASHBOARD_URL",
  "CAPGATE_APPROVAL_GRACE_MS",
  "CAPGATE_BLOCK_ON_APPROVAL",
  "CAPGATE_HTTP_RETRY_BASE_MS",
  "CAPGATE_HTTP_TIMEOUT_MS",
  "CAPGATE_APPROVAL_TIMEOUT_MS",
] as const;

interface ToolResult {
  content: { type: string; text: string }[];
  isError?: boolean;
}

type CallableHandler = (args: Record<string, unknown>, extra: unknown) => Promise<ToolResult>;

interface RouteResult {
  status?: number;
  body: unknown;
}

function operation(url: string, method: string): string {
  const path = new URL(url).pathname;
  if (path === "/api/v1/decide") return "decide";
  if (path === "/api/v1/approvals" && method === "POST") return "create";
  if (path.startsWith("/api/v1/approvals/")) return "get";
  if (path === "/api/v1/authorize") return "authorize";
  if (path === "/api/v1/settle") return "settle";
  if (path === "/api/v1/release") return "release";
  return `${method} ${path}`;
}

function approval(id: string, status: string) {
  return {
    id,
    toolName: "capgate_demo_refund",
    args: { orderId: "o1" },
    status,
    expiresAt: EXPIRES,
  };
}

function flow(trace: string[]): string[] {
  return trace.filter((op) => op === "decide" || op === "authorize" || op === "run" || op === "settle");
}

function textOf(result: ToolResult): string {
  return result.content[0]?.text ?? "";
}

function statusHandler(server: McpServer): CallableHandler | undefined {
  const register = (
    gate as unknown as {
      registerApprovalStatusTool?: (s: McpServer) => { handler: CallableHandler };
    }
  ).registerApprovalStatusTool;
  if (!register) return undefined;
  return register(server).handler as CallableHandler;
}

async function withCloud(
  overrides: Record<string, string | undefined>,
  route: (op: string) => RouteResult,
  fn: (ctx: { trace: string[]; keys: { authorize?: string; settle?: string } }) => Promise<void>,
): Promise<void> {
  const saved = new Map(ENV_KEYS.map((key) => [key, process.env[key]]));
  const originalFetch = globalThis.fetch;
  const trace: string[] = [];
  const keys: { authorize?: string; settle?: string } = {};

  process.env.CAPGATE_API_URL = "http://capgate.test";
  process.env.CAPGATE_API_KEY = "test";
  process.env.CAPGATE_HTTP_RETRY_BASE_MS = "0";
  process.env.CAPGATE_HTTP_TIMEOUT_MS = "1000";
  delete process.env.CAPGATE_DASHBOARD_URL;
  delete process.env.CAPGATE_APPROVAL_GRACE_MS;
  delete process.env.CAPGATE_BLOCK_ON_APPROVAL;
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }

  globalThis.fetch = async (input, init) => {
    const method = init?.method ?? "GET";
    const op = operation(String(input), method);
    const idempotencyKey = new Headers(init?.headers).get("idempotency-key") ?? undefined;
    if (op === "authorize") keys.authorize = idempotencyKey;
    if (op === "settle") keys.settle = idempotencyKey;
    trace.push(op);
    const result = route(op);
    return new Response(JSON.stringify(result.body), {
      status: result.status ?? 200,
      headers: { "content-type": "application/json" },
    });
  };

  try {
    await fn({ trace, keys });
  } finally {
    globalThis.fetch = originalFetch;
    for (const key of ENV_KEYS) {
      const value = saved.get(key);
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

function refundTool(trace: string[]): CallableHandler {
  const server = new McpServer({ name: "capgate-approval-test", version: "0.0.0" });
  const registered = gate.registerGatedTool(
    server,
    "capgate_demo_refund",
    "Needs approval.",
    { orderId: z.string() },
    () => {
      trace.push("run");
      return RESULT;
    },
  );
  return registered.handler as CallableHandler;
}

describe("non-blocking approvals", { concurrency: false }, () => {
  test("needs_approval returns pending_approval, an approval id, and a dashboard url in under 1s", async () => {
    await withCloud({ CAPGATE_DASHBOARD_URL: "https://dash.example" }, (op) => {
      if (op === "decide") return { body: { allow: false, reason: "needs_approval" } };
      if (op === "create") return { body: approval("ap_1", "pending") };
      return { status: 500, body: { error: "unexpected" } };
    }, async ({ trace }) => {
      const started = Date.now();
      const out = await refundTool(trace)({ orderId: "o1" }, {});
      const elapsed = Date.now() - started;

      assert.notEqual(out.isError, true, "pending approval is a result, not a tool error");
      const body = JSON.parse(textOf(out)) as { status?: string; approvalId?: string; expiresAt?: string; url?: string };
      assert.equal(body.status, "pending_approval");
      assert.equal(body.approvalId, "ap_1");
      assert.equal(body.expiresAt, EXPIRES);
      assert.equal(body.url, "https://dash.example/?approval=ap_1");
      assert.ok(body.url.endsWith("/?approval=ap_1"));
      assert.ok(elapsed < 1000, `returned in ${elapsed}ms`);
      assert.equal(trace.includes("authorize"), false);
    });
  });

  test("capgate_approval_status replays one decide, authorize, run, and settle", async () => {
    let approved = false;
    await withCloud({}, (op) => {
      if (op === "decide") return { body: { allow: false, reason: "needs_approval" } };
      if (op === "create") return { body: approval("ap_2", "pending") };
      if (op === "get") {
        return approved
          ? { body: approval("ap_2", "approved") }
          : { status: 500, body: { error: "still pending" } };
      }
      if (op === "authorize") return { body: { authorizationId: "auth-2", ...METER } };
      if (op === "settle") return { body: METER };
      return { status: 500, body: { error: "unexpected" } };
    }, async ({ trace, keys }) => {
      const server = new McpServer({ name: "capgate-approval-test", version: "0.0.0" });
      const registered = gate.registerGatedTool(
        server,
        "capgate_demo_refund",
        "Needs approval.",
        { orderId: z.string() },
        () => {
          trace.push("run");
          return RESULT;
        },
      );
      const out = await (registered.handler as CallableHandler)({ orderId: "o1" }, {});
      assert.notEqual(out.isError, true, "the original call returns pending");
      assert.equal(JSON.parse(textOf(out)).status, "pending_approval");

      const status = statusHandler(server);
      assert.ok(status, "capgate_approval_status must be registered");
      approved = true;
      const done = await status({ approvalId: "ap_2" }, {});
      assert.equal(textOf(done), RESULT);
      assert.notEqual(done.isError, true);
      assert.deepEqual(flow(trace), ["decide", "authorize", "run", "settle"]);
      assert.equal(trace.filter((op) => op === "authorize").length, 1);
      assert.equal(trace.filter((op) => op === "run").length, 1);
      assert.equal(trace.filter((op) => op === "settle").length, 1);
      assert.ok(keys.authorize, "authorize carries an idempotency key");
      assert.equal(keys.authorize, keys.settle, "settle replays the same idempotency key");

      const again = await status({ approvalId: "ap_2" }, {});
      const replay = JSON.parse(textOf(again)) as { status?: string; detail?: string };
      assert.equal(replay.status, "unknown");
      assert.equal(replay.detail, "original call is gone; run the tool again");
      assert.deepEqual(flow(trace), ["decide", "authorize", "run", "settle"]);
    });
  });

  test("denied is a non-retryable error and does not authorize", async () => {
    let check = false;
    await withCloud({}, (op) => {
      if (op === "decide") return { body: { allow: false, reason: "needs_approval" } };
      if (op === "create") return { body: approval("ap_3", "pending") };
      if (op === "get") {
        return check
          ? { body: approval("ap_3", "denied") }
          : { status: 500, body: { error: "not polled yet" } };
      }
      if (op === "authorize") return { body: { authorizationId: "auth-3", ...METER } };
      return { status: 500, body: { error: "unexpected" } };
    }, async ({ trace }) => {
      const server = new McpServer({ name: "capgate-approval-test", version: "0.0.0" });
      const registered = gate.registerGatedTool(
        server,
        "capgate_demo_refund",
        "Needs approval.",
        { orderId: z.string() },
        () => {
          trace.push("run");
          return RESULT;
        },
      );
      const out = await (registered.handler as CallableHandler)({ orderId: "o1" }, {});
      assert.notEqual(out.isError, true, "denial is observed by the status check, not a hung poll");
      const status = statusHandler(server);
      assert.ok(status, "capgate_approval_status must be registered");
      check = true;
      const denied = await status({ approvalId: "ap_3" }, {});
      assert.notEqual(denied.isError, true, "denied is terminal, not a retryable transport failure");
      const body = JSON.parse(textOf(denied)) as { status?: string };
      assert.equal(body.status, "denied");
      assert.equal(trace.includes("authorize"), false);
      assert.equal(trace.includes("run"), false);
      assert.equal(trace.includes("settle"), false);
    });
  });

  test("grace of 1000ms returns the tool result when approval lands after 300ms", async () => {
    const started = Date.now();
    let gets = 0;
    await withCloud({ CAPGATE_APPROVAL_GRACE_MS: "1000" }, (op) => {
      if (op === "decide") return { body: { allow: false, reason: "needs_approval" } };
      if (op === "create") return { body: approval("ap_4", "pending") };
      if (op === "get") {
        gets += 1;
        const ready = gets > 1 && Date.now() - started >= 300;
        return { body: approval("ap_4", ready ? "approved" : "pending") };
      }
      if (op === "authorize") return { body: { authorizationId: "auth-4", ...METER } };
      if (op === "settle") return { body: METER };
      return { status: 500, body: { error: "unexpected" } };
    }, async ({ trace }) => {
      const out = await refundTool(trace)({ orderId: "o1" }, {});
      const elapsed = Date.now() - started;
      assert.equal(textOf(out), RESULT);
      assert.equal(textOf(out).includes("pending_approval"), false);
      assert.notEqual(out.isError, true);
      assert.ok(elapsed < 1400, `grace returned in ${elapsed}ms, after the legacy 1500ms poll`);
      assert.deepEqual(flow(trace), ["decide", "authorize", "run", "settle"]);
    });
  });

  test("CAPGATE_BLOCK_ON_APPROVAL=1 blocks until the tool completes", async () => {
    let gets = 0;
    await withCloud({ CAPGATE_BLOCK_ON_APPROVAL: "1" }, (op) => {
      if (op === "decide") return { body: { allow: false, reason: "needs_approval" } };
      if (op === "create") return { body: approval("ap_5", "pending") };
      if (op === "get") {
        gets += 1;
        return { body: approval("ap_5", gets === 1 ? "pending" : "approved") };
      }
      if (op === "authorize") return { body: { authorizationId: "auth-5", ...METER } };
      if (op === "settle") return { body: METER };
      return { status: 500, body: { error: "unexpected" } };
    }, async ({ trace }) => {
      const out = await refundTool(trace)({ orderId: "o1" }, {});
      assert.equal(textOf(out), RESULT);
      assert.equal(textOf(out).includes("pending_approval"), false);
      assert.ok(gets >= 2, "blocking mode keeps polling until the approval is decided");
      assert.deepEqual(flow(trace), ["decide", "authorize", "run", "settle"]);
    });
  });
});
