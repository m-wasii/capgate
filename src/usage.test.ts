import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { test } from "node:test";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { cloudSettle } from "./client.js";
import { gatedRun, registerGatedTool } from "./gate.js";
import {
  MAX_TOKENS_PER_CALL,
  priceUsage,
  validatePricingPolicy,
  validateToolPolicy,
  type PricingPolicy,
  type Usage,
} from "./policy.js";

/** Sonnet rate card; `pricey` exists only to trip the per-call clamp. */
const PRICING: PricingPolicy = {
  models: {
    "claude-sonnet-4-5": { inputPerMTokUsd: 3, outputPerMTokUsd: 15, cachedInputPerMTokUsd: 0.3 },
    "claude-haiku-4-5": { inputPerMTokUsd: 1, outputPerMTokUsd: 5 },
    pricey: { inputPerMTokUsd: 1_000, outputPerMTokUsd: 1_000 },
    "half-micro": { inputPerMTokUsd: 0.5, outputPerMTokUsd: 0 },
  },
  maxTokenCostUsdPerCall: 0.05,
};

const claim = (over: Record<string, unknown> = {}): Usage =>
  ({ model: "claude-sonnet-4-5", inputTokens: 0, outputTokens: 0, ...over }) as Usage;

test("cached input bills at the cached rate, the rest of the input at the input rate", () => {
  // 4,000 uncached input @ $3/M + 8,000 cached @ $0.30/M + 900 output @ $15/M.
  assert.deepEqual(
    priceUsage(
      claim({
        inputTokens: 12_000,
        outputTokens: 900,
        cachedInputTokens: 8_000,
        provider: "anthropic",
      }),
      PRICING,
    ),
    { kind: "priced", tokenCostUsd: 0.0279 },
  );
});

test("a model with no cached rate bills every input token at the input rate", () => {
  assert.deepEqual(
    priceUsage(claim({ model: "claude-haiku-4-5", inputTokens: 1_000, cachedInputTokens: 500 }), PRICING),
    { kind: "priced", tokenCostUsd: 0.001 },
  );
});

test("a token cost above maxTokenCostUsdPerCall is clamped, and says by how much", () => {
  assert.deepEqual(
    priceUsage(claim({ model: "pricey", inputTokens: 1_000 }), PRICING),
    { kind: "clamped", tokenCostUsd: 0.05, uncappedCostUsd: 1 },
  );
});

test(`more than ${MAX_TOKENS_PER_CALL} tokens is a rejected claim, exactly the maximum is not`, () => {
  assert.deepEqual(
    priceUsage(claim({ model: "claude-haiku-4-5", inputTokens: MAX_TOKENS_PER_CALL + 1 }), PRICING),
    { kind: "rejected", reason: "inputTokens must be an integer in 0..10000000" },
  );
  assert.equal(
    priceUsage(claim({ model: "claude-haiku-4-5", inputTokens: MAX_TOKENS_PER_CALL }), PRICING).kind,
    "clamped",
    "the boundary is priced, then clamped by the rate card",
  );
});

test("malformed token counts are rejected, never priced", () => {
  const cases: Array<[string, Record<string, unknown>]> = [
    ["negative input", { inputTokens: -1 }],
    ["fractional input", { inputTokens: 1.5 }],
    ["NaN output", { outputTokens: Number.NaN }],
    ["infinite output", { outputTokens: Number.POSITIVE_INFINITY }],
    ["string output", { outputTokens: "900" }],
    ["oversized output", { outputTokens: MAX_TOKENS_PER_CALL + 1 }],
    ["cached above total input", { inputTokens: 10, cachedInputTokens: 11 }],
  ];
  for (const [label, over] of cases) {
    const outcome = priceUsage(claim(over), PRICING);
    assert.equal(outcome.kind, "rejected", `${label} must be rejected, got ${JSON.stringify(outcome)}`);
  }
});

test("an unknown model is reported unpriced, never silently free", () => {
  assert.deepEqual(priceUsage(claim({ model: "gpt-9", inputTokens: 1, outputTokens: 1 }), PRICING), {
    kind: "unknown_model",
    model: "gpt-9",
  });
  assert.deepEqual(
    priceUsage(claim({ inputTokens: 1, outputTokens: 1 }), undefined),
    { kind: "unknown_model", model: "claude-sonnet-4-5" },
    "a policy without a pricing table cannot price anything",
  );
});

test("absent usage is missing, not rejected and not free", () => {
  assert.deepEqual(priceUsage(undefined, PRICING), { kind: "missing" });
  assert.deepEqual(priceUsage(null, PRICING), { kind: "missing" });
});

test("malformed usage metadata is rejected and never throws", () => {
  const garbage: unknown[] = [
    {},
    { model: "" },
    { model: 42, inputTokens: 1, outputTokens: 1 },
    { model: "x".repeat(200), inputTokens: 1, outputTokens: 1 },
    { model: "claude-sonnet-4-5", inputTokens: 1, outputTokens: 1, source: "bogus" },
    { model: "claude-sonnet-4-5", inputTokens: 1, outputTokens: 1, provider: 7 },
    "garbage",
    42,
    [],
    () => "nope",
  ];
  for (const value of garbage) {
    assert.equal(
      priceUsage(value as Usage, PRICING).kind,
      "rejected",
      `${JSON.stringify(value)} must be rejected`,
    );
  }
});

test("micro-USD arithmetic rounds half-up, never truncates", () => {
  // 1 token @ $0.50/M = 0.5 micro-USD -> 1 micro; 3 tokens = 1.5 -> 2 micros.
  assert.deepEqual(priceUsage(claim({ model: "half-micro", inputTokens: 1 }), PRICING), {
    kind: "priced",
    tokenCostUsd: 0.000001,
  });
  assert.deepEqual(priceUsage(claim({ model: "half-micro", inputTokens: 3 }), PRICING), {
    kind: "priced",
    tokenCostUsd: 0.000002,
  });
});

test("zero tokens is genuinely free, unlike an unknown model", () => {
  assert.deepEqual(priceUsage(claim({ model: "claude-haiku-4-5" }), PRICING), {
    kind: "priced",
    tokenCostUsd: 0,
  });
});

test("a malformed rate card throws loudly instead of under-billing to zero", () => {
  assert.throws(
    () =>
      priceUsage(claim({ inputTokens: 1 }), {
        models: { "claude-sonnet-4-5": { inputPerMTokUsd: -1, outputPerMTokUsd: 15 } },
      }),
    /inputPerMTokUsd/,
  );
});

test("validatePricingPolicy rejects a rate card that would silently mis-price", () => {
  validatePricingPolicy(PRICING);

  const invalid: Array<[string, unknown]> = [
    ["non-object", "cheap"],
    ["missing models", {}],
    ["models is not a record", { models: [] }],
    ["missing output rate", { models: { m: { inputPerMTokUsd: 1 } } }],
    ["negative rate", { models: { m: { inputPerMTokUsd: -1, outputPerMTokUsd: 1 } } }],
    ["non-finite rate", { models: { m: { inputPerMTokUsd: Number.NaN, outputPerMTokUsd: 1 } } }],
    ["empty model name", { models: { "": { inputPerMTokUsd: 1, outputPerMTokUsd: 1 } } }],
    [
      "typo'd rate key",
      { models: { m: { inputPerTokenUsd: 1, outputPerMTokUsd: 1 } } },
    ],
    [
      "negative clamp",
      {
        models: { m: { inputPerMTokUsd: 1, outputPerMTokUsd: 1 } },
        maxTokenCostUsdPerCall: -1,
      },
    ],
  ];
  for (const [label, value] of invalid) {
    assert.throws(
      () => validatePricingPolicy(value as PricingPolicy),
      /pricing|inputPerMTokUsd|outputPerMTokUsd|maxTokenCostUsdPerCall|model/,
      `${label} must be rejected`,
    );
  }
});

test("tokenMetered is a boolean on a tool policy, and existing entries stay valid", () => {
  validateToolPolicy("metered", { risk: "low", costUsd: 0.01, tokenMetered: true });
  validateToolPolicy("plain", { risk: "low", costUsd: 0.02 });
  assert.throws(
    () => validateToolPolicy("bad", { risk: "low", costUsd: 0.01, tokenMetered: "yes" as never }),
    /tokenMetered/,
  );
});

/** `RegisteredTool.handler` is a union of sync/task handlers; the tests only need the sync call. */
type CallableHandler = (args: Record<string, unknown>, extra: unknown) => Promise<unknown>;

/** Permissive control plane that records every request body it sees. */
interface StubCloud {
  baseUrl: string;
  bodies: Record<string, Record<string, unknown>[]>;
  open: () => Promise<void>;
  close: () => Promise<void>;
}

function stubCloud(): StubCloud {
  const state: StubCloud = {
    baseUrl: "",
    bodies: { decide: [], authorize: [], settle: [] },
    open: async () => {},
    close: async () => {},
  };
  let nextId = 1;
  const status = JSON.stringify({
    policy: { dailySpendCapUsd: 5, killed: false, tools: {} },
    meter: { day: "2099-01-01", spentUsd: 0.01 },
  });

  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      const body = (raw ? JSON.parse(raw) : {}) as Record<string, unknown>;
      const url = req.url ?? "";
      res.setHeader("content-type", "application/json");
      if (url === "/api/v1/decide") {
        state.bodies.decide.push(body);
        res.writeHead(200);
        res.end(JSON.stringify({ allow: true, costUsd: 0.01 }));
        return;
      }
      if (url === "/api/v1/authorize") {
        state.bodies.authorize.push(body);
        res.writeHead(200);
        res.end(JSON.stringify({ authorizationId: `auth-${nextId++}`, ...JSON.parse(status) }));
        return;
      }
      if (url === "/api/v1/settle") {
        state.bodies.settle.push(body);
        res.writeHead(200);
        res.end(status);
        return;
      }
      res.writeHead(404);
      res.end(JSON.stringify({ error: "not_found" }));
    });
  });

  state.open = () =>
    new Promise((resolve) => {
      server.listen(0, "127.0.0.1", () => {
        const addr = server.address();
        assert.ok(addr && typeof addr === "object");
        state.baseUrl = `http://127.0.0.1:${addr.port}`;
        resolve();
      });
    });
  state.close = () =>
    new Promise((done, err) => {
      server.closeAllConnections();
      server.close((e) => (e ? err(e) : done()));
    });
  return state;
}

async function withCloud<T>(fn: (cloud: StubCloud) => Promise<T>): Promise<T> {
  const cloud = stubCloud();
  await cloud.open();
  const saved = { url: process.env.CAPGATE_API_URL, key: process.env.CAPGATE_API_KEY };
  process.env.CAPGATE_API_URL = cloud.baseUrl;
  process.env.CAPGATE_API_KEY = "test";
  try {
    return await fn(cloud);
  } finally {
    const restore = (key: string, value: string | undefined) => {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    };
    restore("CAPGATE_API_URL", saved.url);
    restore("CAPGATE_API_KEY", saved.key);
    await cloud.close();
  }
}

test("cloudSettle omits usage entirely when none is reported, and sends it when there is", async () => {
  const cloud = stubCloud();
  await cloud.open();
  try {
    await cloudSettle(cloud.baseUrl, "test", "auth-a");
    assert.deepEqual(cloud.bodies.settle[0], { authorizationId: "auth-a" });

    await cloudSettle(cloud.baseUrl, "test", "auth-b", claim({ inputTokens: 7, outputTokens: 3 }));
    assert.deepEqual(cloud.bodies.settle[1], {
      authorizationId: "auth-b",
      usage: { model: "claude-sonnet-4-5", inputTokens: 7, outputTokens: 3 },
    });
  } finally {
    await cloud.close();
  }
});

test("a plain string tool result settles with the legacy body, unchanged", async () => {
  const { bodies } = await withCloud(async (cloud) => {
    const result = await gatedRun("capgate_demo_search", { query: "hi" }, () => "plain text");
    assert.equal(result, "plain text");
    return cloud;
  });

  assert.deepEqual(bodies.settle[0], { authorizationId: "auth-1" });
  assert.equal(bodies.settle.length, 1);
  assert.ok(
    !("usage" in bodies.authorize[0]) && !("usageMissing" in bodies.authorize[0]),
    "tokens are known only after the run, so authorize never carries them",
  );
});

test("reported usage rides the settle body with source tool and no price", async () => {
  const usage = claim({
    inputTokens: 12_000,
    outputTokens: 900,
    cachedInputTokens: 8_000,
    provider: "anthropic",
  });
  const { bodies } = await withCloud(async (cloud) => {
    const result = await gatedRun("capgate_demo_search", {}, () => ({ text: "ok", usage }));
    assert.deepEqual(result, { text: "ok", usage }, "the gate returns the tool's result untouched");
    return cloud;
  });

  assert.equal(bodies.settle.length, 1, "the token delta is a single settle-time true-up");
  assert.deepEqual(bodies.settle[0], {
    authorizationId: "auth-1",
    usage: { ...usage, source: "tool" },
  });
  const wire = JSON.stringify(bodies.settle[0]);
  assert.ok(!wire.includes("CostUsd") && !wire.includes("costUsd"), `the wire carries tokens, not a price: ${wire}`);
});

test("a tool that opts into the usage contract but reports nothing settles usageMissing", async () => {
  const { bodies } = await withCloud((cloud) =>
    gatedRun("capgate_demo_search", {}, () => ({ text: "no usage here" })).then(() => cloud),
  );

  assert.deepEqual(bodies.settle[0], { authorizationId: "auth-1", usageMissing: true });
});

test("a token-metered tool that returns a bare string settles usageMissing", async () => {
  const { bodies } = await withCloud((cloud) =>
    gatedRun("capgate_demo_search", {}, () => "bare", { tokenMetered: true }).then(() => cloud),
  );

  assert.deepEqual(bodies.settle[0], { authorizationId: "auth-1", usageMissing: true });
});

test("an explicit proxied source survives the gate", async () => {
  const { bodies } = await withCloud((cloud) =>
    gatedRun("capgate_demo_search", {}, () => ({
      text: "forwarded",
      usage: claim({ model: "claude-haiku-4-5", inputTokens: 10, source: "proxy" }),
    })).then(() => cloud),
  );

  const settled = bodies.settle[0]?.usage as Usage;
  assert.equal(settled.source, "proxy", "CAP-101 forwards upstream usage verbatim");
});

test("registerGatedTool keeps the string envelope byte-identical and stamps usage on results", async () => {
  const { bodies } = await withCloud(async (cloud) => {
    const server = new McpServer({ name: "capgate-usage-test", version: "0.0.0" });

    const plain = registerGatedTool(
      server,
      "capgate_usage_plain",
      "Plain text tool.",
      { query: z.string() },
      () => "hello",
    );
    const plainOut = await (plain.handler as CallableHandler)({ query: "hi" }, {});
    assert.deepEqual(plainOut, { content: [{ type: "text", text: "hello" }] });

    const metered = registerGatedTool(
      server,
      "capgate_usage_metered",
      "Metered tool.",
      { query: z.string() },
      () => ({ text: "metered", usage: claim({ inputTokens: 5, outputTokens: 5 }) }),
    );
    const meteredOut = await (metered.handler as CallableHandler)({ query: "hi" }, {});
    assert.deepEqual(meteredOut, {
      content: [{ type: "text", text: "metered" }],
      _meta: {
        "dev.capgate/usage": claim({ inputTokens: 5, outputTokens: 5, source: "tool" }),
      },
    });
    return cloud;
  });

  assert.equal(bodies.settle.length, 2, "both registered calls settle once each");
});
