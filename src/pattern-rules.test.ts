import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { gatedRun } from "./gate.js";
import { loadPolicy, localCharge, localCommit, localRefund } from "./local.js";
import {
  closestToolNames,
  decide,
  resolveToolPolicy,
  validatePatternRule,
  type Meter,
  type PatternRule,
  type Policy,
} from "./policy.js";

const now = new Date("2099-01-01T12:00:00Z");
const meter: Meter = { day: "2099-01-01", spentUsd: 0 };

function policy(over: Partial<Policy> = {}): Policy {
  return {
    dailySpendCapUsd: 1,
    killed: false,
    tools: {
      search: { risk: "low", costUsd: 0.01 },
      refund: { risk: "spend", costUsd: 0.05 },
    },
    ...over,
  };
}

function rule(match: string, costUsd: number, risk: PatternRule["risk"] = "low"): PatternRule {
  return { match, risk, costUsd };
}

test("exact tool beats a matching pattern", () => {
  const priced = policy({
    tools: { "mcp__github__list_issues": { risk: "spend", costUsd: 0.05 } },
    patterns: [rule("mcp__github__*", 0.01)],
  });
  assert.deepEqual(resolveToolPolicy(priced, "mcp__github__list_issues"), {
    tool: priced.tools["mcp__github__list_issues"],
    via: "exact",
  });
  assert.deepEqual(decide(priced, meter, "mcp__github__list_issues", now), {
    allow: false,
    reason: "needs_approval",
  });
});

test("longer literal wins when patterns overlap", () => {
  const priced = policy({
    tools: {},
    patterns: [rule("mcp__*", 0.01), rule("mcp__github__*", 0.09)],
  });
  const resolved = resolveToolPolicy(priced, "mcp__github__list_issues");
  assert.equal(resolved?.via, "pattern");
  assert.equal(resolved?.tool.costUsd, 0.09);
  assert.deepEqual(decide(priced, meter, "mcp__github__list_issues", now), {
    allow: true,
    costUsd: 0.09,
  });
});

test("equal specificity keeps the earlier pattern", () => {
  const first = policy({
    tools: {},
    patterns: [rule("ab*", 0.03), rule("a*b", 0.08)],
  });
  const second = policy({
    tools: {},
    patterns: [rule("a*b", 0.08), rule("ab*", 0.03)],
  });
  assert.equal(resolveToolPolicy(first, "ab")?.tool.costUsd, 0.03);
  assert.equal(resolveToolPolicy(second, "ab")?.tool.costUsd, 0.08);
  assert.deepEqual(decide(first, meter, "ab", now), { allow: true, costUsd: 0.03 });
  assert.deepEqual(decide(second, meter, "ab", now), { allow: true, costUsd: 0.08 });
});

test("explicit unknownTool deny is unknown_tool", () => {
  const priced = policy({
    tools: {},
    patterns: [rule("mcp__github__*", 0.01)],
    defaults: { unknownTool: "deny" },
  });
  assert.equal(resolveToolPolicy(priced, "mcp__nothing__x"), undefined);
  assert.deepEqual(decide(priced, meter, "mcp__nothing__x", now), {
    allow: false,
    reason: "unknown_tool",
  });
});

test("unknownTool tool policy allows and prices", () => {
  const fixed = policy({
    tools: {},
    defaults: { unknownTool: { risk: "low", costUsd: 0.07 } },
  });
  assert.equal(resolveToolPolicy(fixed, "mcp__nothing__x")?.via, "default");
  assert.deepEqual(decide(fixed, meter, "mcp__nothing__x", now), { allow: true, costUsd: 0.07 });

  const percent = policy({
    tools: {},
    defaults: {
      unknownTool: {
        risk: "low",
        costUsd: 0,
        cost: { kind: "percent", arg: "amountUsd", pct: 0.02, floorUsd: 0 },
      },
    },
  });
  assert.deepEqual(decide(percent, meter, "mcp__nothing__x", now, { amountUsd: 5 }), {
    allow: true,
    costUsd: 0.1,
  });
});

test("existing exact matches are unchanged beside patterns and a default", () => {
  const original = policy();
  assert.deepEqual(decide(original, meter, "search", now), { allow: true, costUsd: 0.01 });
  assert.deepEqual(decide(original, meter, "refund", now), { allow: false, reason: "needs_approval" });
  assert.deepEqual(decide(original, { day: "2099-01-01", spentUsd: 0.995 }, "search", now), {
    allow: false,
    reason: "cap",
  });
  assert.deepEqual(decide({ ...original, killed: true }, meter, "search", now), {
    allow: false,
    reason: "killed",
  });
  assert.deepEqual(decide(original, meter, "not_registered", now), {
    allow: false,
    reason: "unknown_tool",
  });

  const crowded = policy({
    patterns: [rule("zzz__*", 9)],
    defaults: { unknownTool: { risk: "low", costUsd: 9 } },
  });
  assert.deepEqual(decide(crowded, meter, "search", now), { allow: true, costUsd: 0.01 });
  assert.deepEqual(decide(crowded, meter, "refund", now), { allow: false, reason: "needs_approval" });
  assert.deepEqual(decide(crowded, { day: "2099-01-01", spentUsd: 0.995 }, "search", now), {
    allow: false,
    reason: "cap",
  });
  assert.deepEqual(decide({ ...crowded, killed: true }, meter, "search", now), {
    allow: false,
    reason: "killed",
  });
});

test("star-only patterns are rejected and a star-only name does not hang", () => {
  const stars = "*".repeat(64);
  assert.throws(() => validatePatternRule(rule(stars, 0.01)), /non-\*/);
  for (const match of ["", "a".repeat(129), "bad?name", "bad[name", "bad{name", "bad\nname"]) {
    assert.throws(() => validatePatternRule(rule(match, 0.01)), Error, match);
  }
  assert.throws(
    () =>
      validatePatternRule({
        match: "mcp__*",
        risk: "low",
        costUsd: 1,
        cost: { kind: "fixed", usd: 0.01 },
      }),
    /must equal the minimum charge/,
  );

  const sneaky = policy({
    tools: {},
    patterns: [rule(stars, 0.01)],
  });
  assert.equal(resolveToolPolicy(sneaky, "anything"), undefined);
  assert.equal(resolveToolPolicy(sneaky, stars), undefined);

  const heavy = policy({
    tools: {},
    patterns: [rule(`${"*a".repeat(64)}`, 0.02)],
  });
  const started = Date.now();
  const missed = decide(heavy, meter, stars, now);
  const hit = decide(heavy, meter, "a".repeat(64), now);
  assert.ok(Date.now() - started < 250, "glob match ran away");
  assert.deepEqual(missed, { allow: false, reason: "unknown_tool" });
  assert.deepEqual(hit, { allow: true, costUsd: 0.02 });
});

test("suggestions are the closest names, capped at 5", () => {
  const tools: Policy["tools"] = {};
  for (const suffix of ["a", "b", "c", "d", "e", "f"]) {
    tools[`tool${suffix}`] = { risk: "low", costUsd: 0.01 };
  }
  const priced = policy({ tools });
  const names = closestToolNames(priced, "tool");
  assert.deepEqual(names, ["toola", "toolb", "toolc", "toold", "toole"]);
  assert.equal(closestToolNames(priced, "tool", 5).length, 5);
  const decision = decide(priced, meter, "tool", now);
  assert.equal(decision.allow, false);
  if (!decision.allow) assert.deepEqual(decision.suggestions, names);
});

test("loadPolicy keeps a valid pattern and rejects a hostile one", () => {
  const dir = mkdtempSync(join(tmpdir(), "capgate-patterns-"));
  try {
    const path = join(dir, "policy.yaml");
    writeFileSync(
      path,
      `dailySpendCapUsd: 1
killed: false
tools: {}
patterns:
  - match: mcp__github__*
    risk: low
    costUsd: 0.04
`,
    );
    const loaded = loadPolicy(path);
    assert.equal(resolveToolPolicy(loaded, "mcp__github__list_issues")?.tool.costUsd, 0.04);
    assert.deepEqual(decide(loaded, meter, "mcp__github__list_issues", now), {
      allow: true,
      costUsd: 0.04,
    });

    writeFileSync(
      path,
      `dailySpendCapUsd: 1
killed: false
tools: {}
patterns:
  - match: "*"
    risk: low
    costUsd: 0.01
`,
    );
    assert.throws(() => loadPolicy(path), /non-\*/);

    writeFileSync(
      path,
      `dailySpendCapUsd: 1
killed: false
tools: {}
defaults:
  unknownTool:
    risk: low
    costUsd: 1
    cost:
      kind: fixed
      usd: 0.01
`,
    );
    assert.throws(() => loadPolicy(path), /must equal the minimum charge/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a pattern price is what local mode charges and refunds", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "capgate-pattern-meter-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const meterPath = join(dir, "meter.json");
  const priced = policy({
    dailySpendCapUsd: 5,
    tools: {},
    patterns: [rule("mcp__github__*", 0.04, "low")],
  });
  assert.equal(localCharge(priced, meterPath, "mcp__github__list_issues", { now }).meter.spentUsd, 0.04);
  assert.equal(localRefund(priced, meterPath, "mcp__github__list_issues", now).spentUsd, 0);

  const spend = policy({
    dailySpendCapUsd: 5,
    tools: {},
    patterns: [rule("mcp__github__*", 0.04, "spend")],
  });
  assert.equal(localCommit(spend, meterPath, "mcp__github__list_issues").spentUsd, 0.04);
});

test("unknown_tool names a close tool and the dashboard when set", async () => {
  const dir = mkdtempSync(join(tmpdir(), "capgate-pattern-gate-"));
  const policyPath = join(dir, "policy.yaml");
  const meterPath = join(dir, "meter.json");
  writeFileSync(
    policyPath,
    `dailySpendCapUsd: 5
killed: false
tools:
  capgate_demo_search:
    risk: low
    costUsd: 0.01
`,
  );
  const saved = {
    url: process.env.CAPGATE_API_URL,
    policy: process.env.CAPGATE_POLICY,
    meter: process.env.CAPGATE_METER,
    dashboard: process.env.CAPGATE_DASHBOARD_URL,
    approve: process.env.CAPGATE_LOCAL_APPROVE,
  };
  const restore = (key: string, value: string | undefined) => {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  };
  delete process.env.CAPGATE_API_URL;
  delete process.env.CAPGATE_LOCAL_APPROVE;
  process.env.CAPGATE_POLICY = policyPath;
  process.env.CAPGATE_METER = meterPath;
  try {
    delete process.env.CAPGATE_DASHBOARD_URL;
    await assert.rejects(
      () => gatedRun("capgate_demo_serch", {}, () => "no"),
      (error: unknown) => {
        assert.equal(
          error instanceof Error ? error.message : "",
          "capgate blocked: unknown_tool — did you mean capgate_demo_search?",
        );
        return true;
      },
    );

    process.env.CAPGATE_DASHBOARD_URL = "https://dash.example/";
    await assert.rejects(
      () => gatedRun("capgate_demo_serch", {}, () => "no"),
      (error: unknown) => {
        assert.equal(
          error instanceof Error ? error.message : "",
          "capgate blocked: unknown_tool — did you mean capgate_demo_search? https://dash.example/?tool=capgate_demo_serch",
        );
        return true;
      },
    );

    await assert.rejects(
      () => gatedRun("zzzzzzzzzzzzzzzz", {}, () => "no"),
      (error: unknown) => {
        assert.equal(
          error instanceof Error ? error.message : "",
          "capgate blocked: unknown_tool https://dash.example/?tool=zzzzzzzzzzzzzzzz",
        );
        return true;
      },
    );
  } finally {
    restore("CAPGATE_API_URL", saved.url);
    restore("CAPGATE_POLICY", saved.policy);
    restore("CAPGATE_METER", saved.meter);
    restore("CAPGATE_DASHBOARD_URL", saved.dashboard);
    restore("CAPGATE_LOCAL_APPROVE", saved.approve);
    rmSync(dir, { recursive: true, force: true });
  }
});
