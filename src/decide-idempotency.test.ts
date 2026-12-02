import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { test } from "node:test";
import { cloudDecide } from "./client.js";

// Retry backoff is jittered per attempt; zero keeps the retry test fast.
process.env.CAPGATE_HTTP_RETRY_BASE_MS = "0";

function readJsonBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      resolve(raw ? JSON.parse(raw) : {});
    });
    req.on("error", reject);
  });
}

function idempotencyKey(req: IncomingMessage): string | undefined {
  const raw = req.headers["idempotency-key"];
  if (raw === undefined) return undefined;
  return Array.isArray(raw) ? raw[0] : raw;
}

test("a retried decide sends the same Idempotency-Key on every attempt", async () => {
  const keys: Array<string | undefined> = [];
  const server = createServer(async (req, res: ServerResponse) => {
    await readJsonBody(req);
    if (req.url !== "/api/v1/decide" || req.method !== "POST") {
      res.writeHead(404);
      res.end();
      return;
    }
    keys.push(idempotencyKey(req));
    res.setHeader("content-type", "application/json");
    if (keys.length === 1) {
      res.writeHead(429);
      res.end(JSON.stringify({ error: "rate_limited" }));
      return;
    }
    res.writeHead(200);
    res.end(JSON.stringify({ allow: true, costUsd: 0 }));
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const baseUrl = `http://127.0.0.1:${address.port}`;

  try {
    const decision = await cloudDecide(baseUrl, "test-key", "capgate_demo_search", { q: "retry" });
    assert.equal(decision.allow, true);
    assert.equal(keys.length, 2, "a 429 must be retried");
    assert.ok(keys[0], "Idempotency-Key header is missing");
    assert.ok(keys[1], "Idempotency-Key header is missing");
    assert.equal(keys[1], keys[0], "the retry must reuse the same Idempotency-Key");
    assert.ok(keys[0].length > 0 && keys[0].length <= 255, "Idempotency-Key must be 1..255 characters");
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.closeAllConnections();
      server.close((e) => (e ? reject(e) : resolve()));
    });
  }
});
