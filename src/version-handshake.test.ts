import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import { CapgateError, cloudAuthorize, cloudStatus } from "./client.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

interface SeenRequest {
  method: string;
  url: string;
  headers: IncomingMessage["headers"];
}

function readJsonBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        resolve({});
      }
    });
    req.on("error", reject);
  });
}

async function startMock(
  handler: (req: IncomingMessage, res: ServerResponse, seen: SeenRequest) => void,
): Promise<{ baseUrl: string; seen: SeenRequest[]; close: () => Promise<void> }> {
  const seen: SeenRequest[] = [];
  const server = createServer(async (req, res) => {
    const record = { method: req.method ?? "", url: req.url ?? "", headers: req.headers };
    seen.push(record);
    await readJsonBody(req);
    handler(req, res, record);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    seen,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections();
        server.close((e) => (e ? reject(e) : resolve()));
      }),
  };
}

function expectCapgate(e: unknown): CapgateError {
  assert.ok(e instanceof CapgateError, `expected CapgateError, got ${String(e)}`);
  return e;
}

test("every cloud request sends the client version, API version, and a request id", async () => {
  const mock = await startMock((_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ policy: { tools: {} }, meter: { day: "2026-12-01", spentUsd: 0 } }));
  });
  try {
    await cloudStatus(mock.baseUrl, "test-key");
    assert.equal(mock.seen.length, 1);
    const headers = mock.seen[0].headers;
    const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { version: string };
    assert.equal(headers["x-capgate-client-version"], pkg.version);
    assert.equal(headers["x-capgate-api"], "1");
    assert.match(String(headers["x-capgate-request-id"] ?? ""), /^[0-9a-f-]{36}$/i);
  } finally {
    await mock.close();
  }
});

test("a version mismatch names the required range instead of a raw 400", async () => {
  const mock = await startMock((req, res) => {
    const requestId = String(req.headers["x-capgate-request-id"] ?? "req-missing");
    res.writeHead(400, {
      "content-type": "application/json",
      "x-capgate-request-id": requestId,
    });
    res.end(
      JSON.stringify({
        error: "client_version_unsupported",
        minClientVersion: "0.2.0",
        maxClientVersion: "0.2.0",
        requestId,
        detail: "upgrade capgate-mcp to ≥0.2.0 (accepted 0.2.0–0.2.0)",
      }),
    );
  });
  try {
    await assert.rejects(
      () => cloudAuthorize(mock.baseUrl, "test-key", "capgate_demo_refund", { amountUsd: 5 }),
      (e) => {
        const err = expectCapgate(e);
        assert.equal(err.code, "client_version_unsupported");
        assert.equal(err.retryable, false);
        assert.match(err.message, /upgrade capgate-mcp to ≥0\.2\.0/);
        assert.match(err.message, /0\.2\.0–0\.2\.0/);
        assert.doesNotMatch(err.message, /^authorize 400$/);
        const sent = mock.seen[0].headers["x-capgate-request-id"];
        assert.equal(typeof sent, "string");
        assert.match(err.message, new RegExp(String(sent)));
        return true;
      },
    );
    assert.equal(mock.seen.length, 1, "a version mismatch is not retried");
  } finally {
    await mock.close();
  }
});

test("the server-echoed request id is included in other error messages", async () => {
  const mock = await startMock((req, res) => {
    const requestId = String(req.headers["x-capgate-request-id"]);
    res.writeHead(401, {
      "content-type": "application/json",
      "x-capgate-request-id": requestId,
    });
    res.end(JSON.stringify({ error: "unauthorized", requestId }));
  });
  try {
    await assert.rejects(
      () => cloudStatus(mock.baseUrl, "bad-key"),
      (e) => {
        const err = expectCapgate(e);
        assert.equal(err.code, "unauthorized");
        const sent = mock.seen[0].headers["x-capgate-request-id"];
        assert.equal(typeof sent, "string", "client must send x-capgate-request-id");
        assert.ok(err.message.includes(String(sent)), `error message must include request id, got ${err.message}`);
        return true;
      },
    );
  } finally {
    await mock.close();
  }
});

test("docs/api/openapi.yaml is OpenAPI 3.1 and covers the v1 contract", () => {
  const specPath = join(root, "docs", "api", "openapi.yaml");
  assert.equal(existsSync(specPath), true, "docs/api/openapi.yaml must exist");
  const doc = parse(readFileSync(specPath, "utf8")) as {
    openapi?: string;
    paths?: Record<string, Record<string, unknown>>;
    components?: { schemas?: Record<string, { enum?: string[] }> };
  };
  assert.equal(doc.openapi, "3.1.0");
  const paths = doc.paths ?? {};
  for (const path of [
    "/api/v1/meta",
    "/api/v1/status",
    "/api/v1/authorize",
    "/api/v1/settle",
    "/api/v1/release",
    "/api/v1/decide",
    "/api/v1/commit",
    "/api/v1/approvals",
    "/api/v1/approvals/{id}",
  ]) {
    assert.ok(paths[path], `missing path ${path}`);
  }
  assert.ok(paths["/api/v1/meta"].get, "GET /api/v1/meta");
  assert.ok(paths["/api/v1/authorize"].post, "POST /api/v1/authorize");
  assert.ok(paths["/api/v1/settle"].post, "POST /api/v1/settle");
  assert.ok(paths["/api/v1/release"].post, "POST /api/v1/release");
  const codes = doc.components?.schemas?.ErrorCode?.enum ?? [];
  for (const code of [
    "invalid_request",
    "rate_limited",
    "already_consumed",
    "approval_expired",
    "unknown_tool",
    "cap",
    "killed",
    "client_version_unsupported",
  ]) {
    assert.ok(codes.includes(code), `error code ${code} missing from spec`);
  }
});

test("README and quickstart publish a client ↔ API compatibility table", () => {
  const readme = readFileSync(join(root, "README.md"), "utf8");
  const quickstart = readFileSync(join(root, "docs", "mvp-quickstart.md"), "utf8");
  for (const doc of [readme, quickstart]) {
    assert.match(doc, /\| Client version \| API version \|/);
    assert.match(doc, /0\.1\.0/);
    assert.match(doc, /upgrade capgate-mcp to ≥0\.1\.0/);
  }
});
