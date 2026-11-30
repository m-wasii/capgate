import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { gatedRun } from "./gate.js";
import { loadMeter, loadPolicy, localCharge, localRefund } from "./local.js";
import { applySpend, decide, utcDay, type BudgetSpec, type Meter, type Policy } from "./policy.js";
import * as policyMod from "./policy.js";

const here = dirname(fileURLToPath(import.meta.url));

function freshDir(t: { after: (fn: () => void) => void }): string {
  const dir = mkdtempSync(join(tmpdir(), "capgate-budgets-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function windowSpend(meter: Meter): Record<string, number> | undefined {
  return (meter as Meter & { windows?: Record<string, number> }).windows;
}

function bindingOf(decision: { allow: boolean }): { scope?: string; window?: string; capUsd?: number; spentUsd?: number } | undefined {
  return (decision as { budget?: { scope?: string; window?: string; capUsd?: number; spentUsd?: number } }).budget;
}

function policyWith(budgets: BudgetSpec[], dailySpendCapUsd = 100, costUsd = 10) {
  return {
    dailySpendCapUsd,
    killed: false,
    tools: {
      spend: { risk: "low" as const, costUsd },
      refund: { risk: "low" as const, costUsd },
    },
    budgets,
  };
}

test("month window rolls from 2026-12-31 to 2027-01-01", (t) => {
  const dir = freshDir(t);
  const meterPath = join(dir, "meter.json");
  const policy = policyWith([{ scope: "all", window: "month", capUsd: 40 }], 100, 30);

  const december = localCharge(policy, meterPath, "spend", { now: new Date("2026-12-31T23:00:00Z") });
  assert.equal(december.decision.allow, true);
  assert.equal(december.meter.day, "2026-12-31");
  assert.equal(december.meter.spentUsd, 30);
  assert.equal(windowSpend(december.meter)?.["month:2026-12"], 30);

  // 30 + 30 would exceed the $40 month cap if December spend were still in force.
  const january = localCharge(policy, meterPath, "spend", { now: new Date("2027-01-01T00:30:00Z") });
  assert.equal(january.decision.allow, true);
  assert.equal(january.meter.day, "2027-01-01");
  assert.equal(january.meter.spentUsd, 30);
  assert.equal(windowSpend(january.meter)?.["month:2027-01"], 30);
  assert.equal(windowSpend(january.meter)?.["month:2026-12"], undefined);
  assert.equal(windowSpend(loadMeter(meterPath))?.["month:2026-12"], undefined);
});

test("a tighter tool cap binds before the global cap", () => {
  const policy = policyWith([{ scope: "tool:refund", window: "day", capUsd: 200 }], 5_000, 10);
  const meter = {
    day: "2026-12-01",
    spentUsd: 10,
    windows: { "tool:refund|day:2026-12-01": 195 },
  };
  const decision = decide(policy, meter, "refund", new Date("2026-12-01T12:00:00Z"));
  assert.equal(decision.allow, false);
  assert.equal(decision.reason, "cap");
  const budget = bindingOf(decision);
  assert.equal(budget?.scope, "tool:refund");
  assert.equal(budget?.window, "day");
  assert.equal(budget?.capUsd, 200);
  assert.equal(budget?.spentUsd, 195);
});

test("key A spend does not move key B's window", (t) => {
  const dir = freshDir(t);
  const meterPath = join(dir, "meter.json");
  const now = new Date("2026-12-15T12:00:00Z");
  const policy = policyWith(
    [
      { scope: "key:A", window: "month", capUsd: 100 },
      { scope: "key:B", window: "month", capUsd: 100 },
    ],
    10_000,
    40,
  );

  const charge = (keyId: string) => {
    const options = { now, keyId };
    return localCharge(policy, meterPath, "spend", options);
  };

  const first = charge("A");
  assert.equal(first.decision.allow, true);
  assert.equal(windowSpend(first.meter)?.["key:A|month:2026-12"], 40);
  assert.equal(windowSpend(first.meter)?.["key:B|month:2026-12"], undefined);

  const second = charge("A");
  assert.equal(windowSpend(second.meter)?.["key:A|month:2026-12"], 80);
  assert.equal(windowSpend(second.meter)?.["key:B|month:2026-12"], undefined);

  const blocked = charge("A");
  assert.equal(blocked.decision.allow, false);
  assert.equal(blocked.decision.reason, "cap");
  assert.equal(bindingOf(blocked.decision)?.scope, "key:A");
  assert.equal(windowSpend(loadMeter(meterPath))?.["key:A|month:2026-12"], 80);

  const other = charge("B");
  assert.equal(other.decision.allow, true);
  assert.equal(windowSpend(other.meter)?.["key:B|month:2026-12"], 40);
  assert.equal(windowSpend(other.meter)?.["key:A|month:2026-12"], 80);
});

test("an existing single-cap config keeps the master decision shape", () => {
  const policy: Policy = {
    dailySpendCapUsd: 1,
    killed: false,
    tools: {
      search: { risk: "low", costUsd: 0.01 },
      refund: { risk: "spend", costUsd: 0.05 },
    },
  };
  const meter: Meter = { day: "2099-01-01", spentUsd: 0 };
  const now = new Date("2099-01-01T12:00:00Z");

  assert.deepEqual(decide(policy, meter, "search", now), { allow: true, costUsd: 0.01 });
  assert.deepEqual(decide(policy, meter, "refund", now), { allow: false, reason: "needs_approval" });
  assert.deepEqual(decide(policy, { day: "2099-01-01", spentUsd: 0.995 }, "search", now), {
    allow: false,
    reason: "cap",
  });
  assert.deepEqual(decide({ ...policy, killed: true }, meter, "search", now), {
    allow: false,
    reason: "killed",
  });
  assert.deepEqual(decide(policy, meter, "not_registered", now), {
    allow: false,
    reason: "unknown_tool",
  });
  assert.deepEqual(applySpend({ day: "2099-01-01", spentUsd: 0.5 }, 0.01, new Date("2099-01-02T00:00:00Z")), {
    day: "2099-01-02",
    spentUsd: 0.01,
  });
});

test("refund across a UTC day inside the month decrements the month window", (t) => {
  const dir = freshDir(t);
  const meterPath = join(dir, "meter.json");
  const policy = policyWith([{ scope: "all", window: "month", capUsd: 80 }], 100, 10);

  const charged = localCharge(policy, meterPath, "spend", { now: new Date("2026-12-15T12:00:00Z") });
  assert.equal(charged.meter.spentUsd, 10);
  assert.equal(windowSpend(charged.meter)?.["month:2026-12"], 10);

  const refunded = localRefund(policy, meterPath, "spend", new Date("2026-12-16T12:00:00Z"));
  assert.equal(refunded.day, "2026-12-15");
  assert.equal(refunded.spentUsd, 10);
  assert.equal(windowSpend(refunded)?.["month:2026-12"], 0);
  assert.equal(windowSpend(loadMeter(meterPath))?.["month:2026-12"], 0);
  assert.equal(loadMeter(meterPath).spentUsd, 10);
});

test("loadPolicy rejects duplicate, non-positive, and unknown budgets", (t) => {
  const dir = freshDir(t);
  const write = (name: string, budgets: string) => {
    const path = join(dir, name);
    writeFileSync(
      path,
      `dailySpendCapUsd: 5\nkilled: false\nbudgets:\n${budgets}\ntools:\n  search:\n    risk: low\n    costUsd: 0.01\n`,
    );
    return path;
  };

  assert.throws(
    () =>
      loadPolicy(
        write(
          "dup.yaml",
          "  - { scope: all, window: day, capUsd: 5 }\n  - { scope: all, window: day, capUsd: 1 }\n",
        ),
      ),
    /duplicate budget/,
  );
  assert.throws(
    () => loadPolicy(write("zero.yaml", "  - { scope: all, window: month, capUsd: 0 }\n")),
    /positive finite/,
  );
  assert.throws(
    () => loadPolicy(write("scope.yaml", "  - { scope: user:abc, window: day, capUsd: 1 }\n")),
    /scope/,
  );
  assert.throws(
    () => loadPolicy(write("window.yaml", "  - { scope: all, window: week, capUsd: 1 }\n")),
    /window/,
  );
});

test("blocked message names the binding tool cap", async (t) => {
  const dir = freshDir(t);
  const policyPath = join(dir, "policy.yaml");
  const meterPath = join(dir, "meter.json");
  const day = utcDay();
  writeFileSync(
    policyPath,
    `dailySpendCapUsd: 5000
killed: false
budgets:
  - scope: tool:refund
    window: day
    capUsd: 200
tools:
  refund:
    risk: low
    costUsd: 10
`,
  );
  writeFileSync(
    meterPath,
    `${JSON.stringify({ day, spentUsd: 0, windows: { [`tool:refund|day:${day}`]: 195 } })}\n`,
  );

  const prevPolicy = process.env.CAPGATE_POLICY;
  const prevMeter = process.env.CAPGATE_METER;
  const prevApi = process.env.CAPGATE_API_URL;
  const prevApprove = process.env.CAPGATE_LOCAL_APPROVE;
  t.after(() => {
    if (prevPolicy === undefined) delete process.env.CAPGATE_POLICY;
    else process.env.CAPGATE_POLICY = prevPolicy;
    if (prevMeter === undefined) delete process.env.CAPGATE_METER;
    else process.env.CAPGATE_METER = prevMeter;
    if (prevApi === undefined) delete process.env.CAPGATE_API_URL;
    else process.env.CAPGATE_API_URL = prevApi;
    if (prevApprove === undefined) delete process.env.CAPGATE_LOCAL_APPROVE;
    else process.env.CAPGATE_LOCAL_APPROVE = prevApprove;
  });
  process.env.CAPGATE_POLICY = policyPath;
  process.env.CAPGATE_METER = meterPath;
  delete process.env.CAPGATE_API_URL;
  delete process.env.CAPGATE_LOCAL_APPROVE;

  await assert.rejects(
    () => gatedRun("refund", {}, () => "ran"),
    (err: unknown) => err instanceof Error && err.message === "capgate blocked: cap (tool cap $200/day)",
  );
});

test("capgate_status lists every budget with spend and remaining", () => {
  const budgetReport = (policyMod as { budgetReport?: (policy: Policy, meter: Meter, now?: Date) => unknown }).budgetReport;
  assert.equal(typeof budgetReport, "function");
  const policy = policyWith([{ scope: "tool:refund", window: "day", capUsd: 200 }], 5_000, 10);
  const meter = {
    day: "2026-12-01",
    spentUsd: 10,
    windows: { "tool:refund|day:2026-12-01": 50 },
  };
  assert.deepEqual(budgetReport!(policy, meter, new Date("2026-12-01T00:00:00Z")), [
    { scope: "all", window: "day", capUsd: 5000, spentUsd: 10, remainingUsd: 4990 },
    { scope: "tool:refund", window: "day", capUsd: 200, spentUsd: 50, remainingUsd: 150 },
  ]);

  const source = readFileSync(join(here, "..", "src", "index.ts"), "utf8");
  assert.match(source, /"capgate_status", "kill switch, budgets and spend so far"/);
});
