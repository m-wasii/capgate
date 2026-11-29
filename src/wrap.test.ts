import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { parse } from "yaml";
import { buildToolMap } from "./wrap.js";

const execFileAsync = promisify(execFile);

const distDir = fileURLToPath(new URL(".", import.meta.url));
const indexJs = join(distDir, "index.js");
const cliJs = join(distDir, "cli.js");
const fixtureJs = join(distDir, "wrap-fixture.js");

/** Must match `BIG_BYTES` in wrap-fixture.ts; 12 MB exceeds the SDK's 10 MB default read buffer. */
const BIG_BYTES = 12 * 1024 * 1024;
const COST_USD = 0.01;

interface MockCloud {
  baseUrl: string;
  spentUsd: number;
  settleCalls: number;
  releaseCalls: number;
  authorizeCalls: number;
  /** Ordered record of control-plane calls, for in-process assertions. */
  events: string[];
  close: () => Promise<void>;
}

interface MockCloudOptions {
  /** Shared JSONL log: cloud events and upstream calls land in one causally ordered file. */
  eventsPath?: string;
  /** Policy ids the fake control plane refuses with `killed`. */
  blocked?: Set<string>;
}

function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      try {
        resolve(raw ? (JSON.parse(raw) as Record<string, unknown>) : {});
      } catch (e) {
        reject(e);
      }
    });
    req.on("error", reject);
  });
}

/** Minimal control plane mirroring `gate-async.test.ts`, plus an optional shared event log. */
function startMockCloud(options: MockCloudOptions = {}): Promise<MockCloud> {
  const state: MockCloud = {
    baseUrl: "",
    spentUsd: 0,
    settleCalls: 0,
    releaseCalls: 0,
    authorizeCalls: 0,
    events: [],
    close: async () => {},
  };
  const auths = new Map<string, "pending" | "settled" | "released">();
  let nextId = 1;

  const record = (event: string) => {
    state.events.push(event);
    if (options.eventsPath) {
      appendFileSync(options.eventsPath, `${JSON.stringify({ event })}\n`);
    }
  };

  const server = createServer(async (req, res: ServerResponse) => {
    const url = req.url ?? "";
    const body = await readJsonBody(req);
    res.setHeader("content-type", "application/json");

    if (url === "/api/v1/decide" && req.method === "POST") {
      const toolName = String(body.toolName ?? "");
      record("decide");
      if (options.blocked?.has(toolName)) {
        res.writeHead(200);
        res.end(JSON.stringify({ allow: false, reason: "killed" }));
        return;
      }
      res.writeHead(200);
      res.end(JSON.stringify({ allow: true, costUsd: COST_USD }));
      return;
    }
    if (url === "/api/v1/authorize" && req.method === "POST") {
      const id = `auth-${nextId++}`;
      state.spentUsd = Math.round((state.spentUsd + COST_USD) * 1e6) / 1e6;
      state.authorizeCalls += 1;
      record("authorize");
      auths.set(id, "pending");
      res.writeHead(200);
      res.end(
        JSON.stringify({
          authorizationId: id,
          policy: { dailySpendCapUsd: 5, killed: false, tools: {} },
          meter: { day: "2099-01-01", spentUsd: state.spentUsd },
        }),
      );
      return;
    }
    if (url === "/api/v1/settle" && req.method === "POST") {
      state.settleCalls += 1;
      record("settle");
      const recordState = auths.get(body.authorizationId as string);
      if (recordState !== "pending") {
        res.writeHead(400);
        res.end(JSON.stringify({ error: "already_consumed" }));
        return;
      }
      auths.set(body.authorizationId as string, "settled");
      res.writeHead(200);
      res.end(
        JSON.stringify({
          policy: { dailySpendCapUsd: 5, killed: false, tools: {} },
          meter: { day: "2099-01-01", spentUsd: state.spentUsd },
        }),
      );
      return;
    }
    if (url === "/api/v1/release" && req.method === "POST") {
      state.releaseCalls += 1;
      record("release");
      const recordState = auths.get(body.authorizationId as string);
      if (recordState !== "pending") {
        res.writeHead(400);
        res.end(JSON.stringify({ error: "already_consumed" }));
        return;
      }
      auths.set(body.authorizationId as string, "released");
      state.spentUsd = Math.max(0, Math.round((state.spentUsd - COST_USD) * 1e6) / 1e6);
      res.writeHead(200);
      res.end(
        JSON.stringify({
          policy: { dailySpendCapUsd: 5, killed: false, tools: {} },
          meter: { day: "2099-01-01", spentUsd: state.spentUsd },
        }),
      );
      return;
    }
    res.writeHead(404);
    res.end(JSON.stringify({ error: "not_found" }));
  });

  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      assert.ok(addr && typeof addr === "object");
      state.baseUrl = `http://127.0.0.1:${addr.port}`;
      state.close = () =>
        new Promise((done, err) => {
          server.close((e) => (e ? err(e) : done()));
        });
      resolve(state);
    });
  });
}

function readEvents(path: string): string[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .trim()
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => (JSON.parse(line) as { event: string }).event);
}

function upstreamEvents(events: string[]): string[] {
  return events.filter((event) => event.startsWith("upstream:"));
}

function textOf(result: unknown): string {
  const content = ((result as { content?: unknown }).content ?? []) as Array<{
    type?: string;
    text?: string;
  }>;
  return content
    .filter((block) => block.type === "text")
    .map((block) => block.text ?? "")
    .join("\n");
}

interface Harness {
  client: Client;
  cloud: MockCloud;
  eventsPath: string;
  stderr: () => string;
  close: () => Promise<void>;
}

/** Spawns `dist/index.js --wrap node dist/wrap-fixture.js` and connects a real MCP client. */
async function startHarness(options: MockCloudOptions = {}): Promise<Harness> {
  const dir = mkdtempSync(join(tmpdir(), "capgate-wrap-"));
  const eventsPath = join(dir, "events.jsonl");
  const cloud = await startMockCloud({ ...options, eventsPath });
  const chunks: string[] = [];
  const childEnv: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) childEnv[key] = value;
  }
  childEnv.CAPGATE_API_URL = cloud.baseUrl;
  childEnv.CAPGATE_API_KEY = "test";
  childEnv.WRAP_FIXTURE_LOG = eventsPath;

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [indexJs, "--wrap", process.execPath, fixtureJs],
    env: childEnv,
    stderr: "pipe",
    maxBufferSize: 64 * 1024 * 1024,
  });
  transport.stderr?.on("data", (chunk) => chunks.push(String(chunk)));

  const client = new Client({ name: "capgate-wrap-test", version: "0.0.0" });
  try {
    await client.connect(transport);
  } catch (e) {
    await cloud.close();
    rmSync(dir, { recursive: true, force: true });
    throw new Error(
      `proxy failed to start: ${e instanceof Error ? e.message : String(e)}\nstderr:\n${chunks.join("")}`,
    );
  }

  return {
    client,
    cloud,
    eventsPath,
    stderr: () => chunks.join(""),
    close: async () => {
      await client.close().catch(() => {});
      await cloud.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test("tools/list forwards upstream schemas verbatim and namespaces policy ids", async (t) => {
  const h = await startHarness();
  t.after(async () => h.close());

  const { tools } = await h.client.listTools();
  assert.deepEqual(
    tools.map((tool) => tool.name).sort(),
    ["capgate_approval_status", "wrap__big", "wrap__boom", "wrap__crash", "wrap__echo"],
  );

  const echo = tools.find((tool) => tool.name === "wrap__echo");
  assert.ok(echo, "wrap__echo must be exposed");
  assert.equal(echo.description, "Echo the message back.");
  assert.deepEqual(echo.inputSchema, {
    type: "object",
    properties: { message: { type: "string" } },
    required: ["message"],
  });
});

test("a blocked call never reaches upstream", async (t) => {
  const h = await startHarness({ blocked: new Set(["wrap__echo"]) });
  t.after(async () => h.close());

  const result = await h.client.callTool({ name: "wrap__echo", arguments: { message: "hi" } });

  const reached = upstreamEvents(readEvents(h.eventsPath));
  assert.deepEqual(
    reached,
    [],
    `blocked call reached upstream: expected [], got ${JSON.stringify(reached)}`,
  );
  assert.equal(result.isError, true);
  assert.match(textOf(result), /capgate blocked: killed/);
  assert.equal(h.cloud.authorizeCalls, 0, "a blocked call must never authorize");
});

test("an allowed call is gated in order: decide, authorize, upstream, settle", async (t) => {
  const h = await startHarness();
  t.after(async () => h.close());

  const result = await h.client.callTool({ name: "wrap__echo", arguments: { message: "hello" } });

  assert.equal(result.isError, undefined);
  assert.equal(textOf(result), "echo:hello");
  assert.deepEqual((result as { _meta?: unknown })._meta, { fixture: "echo" });
  assert.deepEqual(readEvents(h.eventsPath), ["decide", "authorize", "upstream:echo", "settle"]);
  assert.equal(h.cloud.spentUsd, COST_USD);
});

test("upstream isError releases without charging and returns the upstream result unchanged", async (t) => {
  const h = await startHarness();
  t.after(async () => h.close());

  const result = await h.client.callTool({ name: "wrap__boom", arguments: {} });

  assert.equal(result.isError, true);
  assert.equal(textOf(result), "boom: upstream tool failed");
  assert.equal(h.cloud.settleCalls, 0, "a tool-level upstream error must not settle");
  assert.equal(h.cloud.releaseCalls, 1, "a tool-level upstream error must release");
  assert.equal(h.cloud.spentUsd, 0);
  assert.deepEqual(readEvents(h.eventsPath), [
    "decide",
    "authorize",
    "upstream:boom",
    "release",
  ]);
});

test("an upstream crash releases and reports upstream_unavailable without charging", async (t) => {
  const h = await startHarness();
  t.after(async () => h.close());

  const result = await h.client.callTool({ name: "wrap__crash", arguments: {} });

  assert.equal(result.isError, true);
  assert.match(textOf(result), /upstream_unavailable/);
  assert.equal(h.cloud.settleCalls, 0);
  assert.equal(h.cloud.releaseCalls, 1);
  assert.equal(h.cloud.spentUsd, 0);

  // Once the upstream is gone, later calls must fail before authorizing.
  const authorizesBefore = h.cloud.authorizeCalls;
  const after = await h.client.callTool({ name: "wrap__echo", arguments: { message: "late" } });
  assert.equal(after.isError, true);
  assert.match(textOf(after), /upstream_unavailable/);
  assert.equal(h.cloud.authorizeCalls, authorizesBefore, "a dead upstream must not authorize again");
});

test("a large result is forwarded byte-identically", { timeout: 60_000 }, async (t) => {
  const h = await startHarness();
  t.after(async () => h.close());

  const result = await h.client.callTool({ name: "wrap__big", arguments: { size: BIG_BYTES } });
  const text = textOf(result);

  assert.equal(text.length, BIG_BYTES, "the large payload lost or gained bytes");
  assert.equal(text, "x".repeat(BIG_BYTES));
  assert.equal(h.cloud.settleCalls, 1);
});

test("two identical concurrent calls share one authorize and one upstream frame", async (t) => {
  const h = await startHarness();
  t.after(async () => h.close());

  const [a, b] = await Promise.all([
    h.client.callTool({ name: "wrap__echo", arguments: { message: "same" } }),
    h.client.callTool({ name: "wrap__echo", arguments: { message: "same" } }),
  ]);

  assert.equal(textOf(a), "echo:same");
  assert.equal(textOf(b), "echo:same");
  assert.equal(h.cloud.authorizeCalls, 1, "in-flight retries must not double-charge");
  assert.equal(upstreamEvents(readEvents(h.eventsPath)).length, 1, "the upstream must see one call");
  assert.equal(h.cloud.settleCalls, 1);
});

test("upstream stderr is forwarded to our stderr", async (t) => {
  const h = await startHarness();
  t.after(async () => h.close());

  await h.client.listTools();
  const deadline = Date.now() + 5_000;
  while (!h.stderr().includes("[fixture] ready") && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.match(h.stderr(), /\[fixture\] ready/);
});

test("buildToolMap refuses name collisions and invalid policy ids", () => {
  assert.throws(
    () => buildToolMap("wrap", [{ name: "echo" }, { name: "echo" }]),
    /collision/i,
  );
  assert.throws(() => buildToolMap("wrap", [{ name: "bad name" }]), /invalid policy id/i);
  assert.throws(() => buildToolMap("bad label!", [{ name: "echo" }]), /invalid policy id/i);
});

test("capgate wrap --print-policy emits a spend policy for every discovered tool", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "capgate-wrap-policy-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const { stdout } = await execFileAsync(process.execPath, [
    cliJs,
    "wrap",
    "--print-policy",
    "--label",
    "gh",
    "--",
    process.execPath,
    fixtureJs,
  ]);

  const doc = parse(stdout) as {
    dailySpendCapUsd: number;
    killed: boolean;
    tools: Record<string, { risk: string; costUsd: number }>;
  };
  assert.deepEqual(Object.keys(doc.tools).sort(), [
    "gh__big",
    "gh__boom",
    "gh__crash",
    "gh__echo",
  ]);
  for (const entry of Object.values(doc.tools)) {
    assert.deepEqual(entry, { risk: "spend", costUsd: 0.01 });
  }
  assert.equal(doc.killed, false);
  assert.equal(typeof doc.dailySpendCapUsd, "number");
});
