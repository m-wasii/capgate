import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { test } from "node:test";
import { CapgateError, cloudAuthorize, cloudSettle } from "./client.js";
import { gatedRun } from "./gate.js";

// Retry backoff is jittered per attempt; zero keeps the retry tests fast.
process.env.CAPGATE_HTTP_RETRY_BASE_MS = "0";

const COST_USD = 0.01;
const POLICY = { dailySpendCapUsd: 5, killed: false, tools: {} };

interface Call {
  operation: string;
  idempotencyKey?: string;
}

interface MockPlane {
  baseUrl: string;
  calls: Call[];
  spentUsd: { value: number };
  /**
   * Charge + persist this many authorize calls, then return 503 as a lost response would.
   * A keyed replay must find the stored authorization and not charge again.
   */
  faults: { authorizeResponseLost: number };
  close: () => Promise<void>;
}

function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      resolve(raw ? (JSON.parse(raw) as Record<string, unknown>) : {});
    });
    req.on("error", reject);
  });
}

function idempotencyKey(req: IncomingMessage): string | undefined {
  const raw = req.headers["idempotency-key"];
  if (raw === undefined) return undefined;
  return Array.isArray(raw) ? raw[0] : raw;
}

function meter(spentUsd: number) {
  return { policy: POLICY, meter: { day: "2099-01-01", spentUsd } };
}

function round(value: number): number {
  return Math.round(value * 1e6) / 1e6;
}

function startMockPlane(): Promise<MockPlane> {
  const calls: Call[] = [];
  const spentUsd = { value: 0 };
  const auths = new Map<string, { status: "pending" | "settled" | "released"; toolName: string; argsJson: string }>();
  const authorizeByKey = new Map<
    string,
    { authorizationId: string; toolName: string; argsJson: string; response: unknown }
  >();
  const settleByKey = new Map<string, { authorizationId: string; response: unknown }>();
  const releaseByKey = new Map<string, { authorizationId: string }>();
  let nextId = 1;
  const faults = { authorizeResponseLost: 0 };

  const server = createServer(async (req, res: ServerResponse) => {
    const url = req.url ?? "";
    const body = await readJsonBody(req);
    const key = idempotencyKey(req);
    res.setHeader("content-type", "application/json");

    if (url === "/api/v1/decide" && req.method === "POST") {
      calls.push({ operation: "decide" });
      res.writeHead(200);
      res.end(JSON.stringify({ allow: true, costUsd: COST_USD }));
      return;
    }

    if (url === "/api/v1/authorize" && req.method === "POST") {
      calls.push({ operation: "authorize", idempotencyKey: key });
      const toolName = String(body.toolName ?? "");
      const argsJson = JSON.stringify(body.args ?? {});

      // A replayed key returns the authorization minted the first time, never a new charge.
      if (key !== undefined) {
        const prior = authorizeByKey.get(key);
        if (prior !== undefined) {
          if (prior.toolName !== toolName || prior.argsJson !== argsJson) {
            res.writeHead(409);
            res.end(JSON.stringify({ error: "idempotency_conflict" }));
            return;
          }
          res.writeHead(200);
          res.end(JSON.stringify(prior.response));
          return;
        }
      }

      const authorizationId = `auth-${nextId++}`;
      spentUsd.value = round(spentUsd.value + COST_USD);
      auths.set(authorizationId, { status: "pending", toolName, argsJson });
      const response = { authorizationId, ...meter(spentUsd.value) };
      if (key !== undefined) {
        authorizeByKey.set(key, { authorizationId, toolName, argsJson, response });
      }
      if (faults.authorizeResponseLost > 0) {
        faults.authorizeResponseLost -= 1;
        res.writeHead(503);
        res.end(JSON.stringify({ error: "control_plane_lost_response" }));
        return;
      }
      res.writeHead(200);
      res.end(JSON.stringify(response));
      return;
    }

    if (url === "/api/v1/settle" && req.method === "POST") {
      calls.push({ operation: "settle", idempotencyKey: key });
      const authorizationId = body.authorizationId as string;

      if (key !== undefined) {
        const prior = settleByKey.get(key);
        if (prior !== undefined) {
          if (prior.authorizationId !== authorizationId) {
            res.writeHead(409);
            res.end(JSON.stringify({ error: "idempotency_conflict" }));
            return;
          }
          // Recorded settlement replayed verbatim, not `already_consumed`.
          res.writeHead(200);
          res.end(JSON.stringify(prior.response));
          return;
        }
      }

      const record = auths.get(authorizationId);
      if (record === undefined || record.status !== "pending") {
        res.writeHead(400);
        res.end(JSON.stringify({ error: "already_consumed" }));
        return;
      }
      record.status = "settled";
      const response = meter(spentUsd.value);
      if (key !== undefined) settleByKey.set(key, { authorizationId, response });
      res.writeHead(200);
      res.end(JSON.stringify(response));
      return;
    }

    if (url === "/api/v1/release" && req.method === "POST") {
      calls.push({ operation: "release", idempotencyKey: key });
      const authorizationId = body.authorizationId as string;

      if (key !== undefined) {
        const prior = releaseByKey.get(key);
        if (prior !== undefined) {
          if (prior.authorizationId !== authorizationId) {
            res.writeHead(409);
            res.end(JSON.stringify({ error: "idempotency_conflict" }));
            return;
          }
          // Refunded once already; replay is a no-op, not a second refund.
          res.writeHead(200);
          res.end(JSON.stringify(meter(spentUsd.value)));
          return;
        }
      }

      const record = auths.get(authorizationId);
      if (record === undefined || record.status !== "pending") {
        res.writeHead(400);
        res.end(JSON.stringify({ error: "already_consumed" }));
        return;
      }
      record.status = "released";
      spentUsd.value = Math.max(0, round(spentUsd.value - COST_USD));
      if (key !== undefined) releaseByKey.set(key, { authorizationId });
      res.writeHead(200);
      res.end(JSON.stringify(meter(spentUsd.value)));
      return;
    }

    res.writeHead(404);
    res.end(JSON.stringify({ error: "not_found" }));
  });

  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      assert.ok(addr && typeof addr === "object");
      resolve({
        baseUrl: `http://127.0.0.1:${addr.port}`,
        calls,
        spentUsd,
        faults,
        close: () =>
          new Promise((done, err) => {
            server.close((e) => (e ? err(e) : done()));
          }),
      });
    });
  });
}

/** Run `fn` with `gatedRun` pointed at the mock plane, restoring both env vars after. */
async function withGatedPlane<T>(
  fn: (plane: MockPlane) => Promise<T>,
): Promise<T> {
  const plane = await startMockPlane();
  const prevUrl = process.env.CAPGATE_API_URL;
  const prevKey = process.env.CAPGATE_API_KEY;
  process.env.CAPGATE_API_URL = plane.baseUrl;
  process.env.CAPGATE_API_KEY = "test";
  try {
    return await fn(plane);
  } finally {
    if (prevUrl === undefined) delete process.env.CAPGATE_API_URL;
    else process.env.CAPGATE_API_URL = prevUrl;
    if (prevKey === undefined) delete process.env.CAPGATE_API_KEY;
    else process.env.CAPGATE_API_KEY = prevKey;
    await plane.close();
  }
}

test("authorize and its settle share one idempotency key", async () => {
  await withGatedPlane(async (plane) => {
    await gatedRun("capgate_demo_search", { query: "rockets" }, () => "ok");

    const authorize = plane.calls.filter((c) => c.operation === "authorize");
    const settle = plane.calls.filter((c) => c.operation === "settle");
    assert.equal(authorize.length, 1, "one logical call must authorize once");
    assert.equal(settle.length, 1, "one logical call must settle once");
    assert.ok(authorize[0].idempotencyKey, "authorize must carry an Idempotency-Key");
    assert.equal(
      settle[0].idempotencyKey,
      authorize[0].idempotencyKey,
      "authorize and settle must share one idempotency key",
    );
  });
});

test("release on the failure path reuses the call's key", async () => {
  await withGatedPlane(async (plane) => {
    await assert.rejects(
      () =>
        gatedRun("capgate_demo_search", { query: "boom" }, () => {
          throw new Error("tool failed");
        }),
      /tool failed/,
    );

    const authorize = plane.calls.filter((c) => c.operation === "authorize");
    const release = plane.calls.filter((c) => c.operation === "release");
    assert.equal(release.length, 1, "a thrown handler must release the authorization");
    assert.ok(authorize[0].idempotencyKey, "authorize must carry an Idempotency-Key");
    assert.ok(release[0].idempotencyKey, "release must carry an Idempotency-Key");
    assert.equal(
      release[0].idempotencyKey,
      authorize[0].idempotencyKey,
      "release must reuse the same key as its authorize, or the refund is a different logical call",
    );
    assert.equal(plane.spentUsd.value, 0, "the refund must leave the meter at zero");
  });
});

test("a retried authorize reuses the identical key and charges once", async () => {
  const plane = await startMockPlane();
  try {
    plane.faults.authorizeResponseLost = 1;
    const auth = await cloudAuthorize(plane.baseUrl, "test", "capgate_demo_search", {}, undefined, "call-1");

    const attempts = plane.calls.filter((c) => c.operation === "authorize");
    assert.equal(attempts.length, 2, "a keyed authorize is safe to retry; the first response was lost");
    assert.equal(attempts[1].idempotencyKey, attempts[0].idempotencyKey, "the retry must not mint a new key");
    assert.equal(attempts[1].idempotencyKey, "call-1", "the caller's key is passed through untouched");
    assert.equal(plane.spentUsd.value, COST_USD, "a keyed retry must cost exactly one charge");
    assert.equal(auth.authorizationId, "auth-1", "the retry replays the authorization the first attempt minted");
  } finally {
    await plane.close();
  }
});

test("an unkeyed authorize is not retried", async () => {
  const plane = await startMockPlane();
  try {
    plane.faults.authorizeResponseLost = 3;
    await assert.rejects(
      () => cloudAuthorize(plane.baseUrl, "test", "capgate_demo_search"),
      /authorize 503/,
    );
    const attempts = plane.calls.filter((c) => c.operation === "authorize");
    assert.equal(attempts.length, 1, "without a key a retry could double-charge, so it must not happen");
  } finally {
    await plane.close();
  }
});

test("a 409 idempotency_conflict is not retried and fails non-retryably", async () => {
  const plane = await startMockPlane();
  try {
    await cloudAuthorize(plane.baseUrl, "test", "capgate_demo_search", { query: "a" }, undefined, "same-key");

    await assert.rejects(
      () => cloudAuthorize(plane.baseUrl, "test", "capgate_demo_search", { query: "b" }, undefined, "same-key"),
      (e: unknown) => {
        assert.ok(e instanceof CapgateError, "a conflict must surface as a CapgateError");
        assert.equal(e.code, "idempotency_conflict", "the code must be stable for callers to switch on");
        assert.equal(e.status, 409);
        assert.equal(e.retryable, false, "a genuine conflict must never be retried");
        return true;
      },
    );

    const attempts = plane.calls.filter((c) => c.operation === "authorize");
    assert.equal(attempts.length, 2, "the conflicting call must be sent exactly once, not retried");
  } finally {
    await plane.close();
  }
});

test("a keyed settle replay is not an already_consumed error", async () => {
  const plane = await startMockPlane();
  try {
    const auth = await cloudAuthorize(plane.baseUrl, "test", "capgate_demo_search", {}, undefined, "settle-key");
    const first = await cloudSettle(plane.baseUrl, "test", auth.authorizationId, undefined, undefined, "settle-key");
    const replay = await cloudSettle(plane.baseUrl, "test", auth.authorizationId, undefined, undefined, "settle-key");
    assert.deepEqual(replay, first, "the recorded settlement must replay verbatim");
    assert.equal(plane.spentUsd.value, COST_USD, "replaying a settle must not touch the meter");
  } finally {
    await plane.close();
  }
});

test("the idempotency key is never logged or echoed in an error", async () => {
  const captured: string[] = [];
  const original = { log: console.log, error: console.error, warn: console.warn, debug: console.debug };
  const swallow = (...args: unknown[]) => {
    captured.push(args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" "));
  };
  console.log = swallow;
  console.error = swallow;
  console.warn = swallow;
  console.debug = swallow;
  try {
    await withGatedPlane(async (plane) => {
      await gatedRun("capgate_demo_search", { query: "quiet" }, () => "ok");
      const key = plane.calls.find((c) => c.operation === "authorize")?.idempotencyKey;
      assert.ok(key, "the call must have carried a key for this test to mean anything");

      const conflict = await cloudAuthorize(
        plane.baseUrl,
        "test",
        "capgate_demo_search",
        { query: "other" },
        undefined,
        key,
      ).then(
        () => undefined,
        (e: unknown) => e,
      );
      assert.ok(conflict instanceof CapgateError, "the reused key with different args must conflict");
      assert.ok(!conflict.message.includes(key), "the error message must not leak the idempotency key");

      const transcript = captured.join("\n");
      assert.ok(!transcript.includes(key), "the idempotency key must never be logged");
    });
  } finally {
    console.log = original.log;
    console.error = original.error;
    console.warn = original.warn;
    console.debug = original.debug;
  }
});
