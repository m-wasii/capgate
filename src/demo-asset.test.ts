import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { loadMeter, loadPolicy } from "./local.js";
import { computeCost } from "./policy.js";
// scripts/demo-asset.mjs is plain JavaScript and ships no declarations.
// @ts-expect-error TS7016
import { reviewStitchPlan, runDemoScenario } from "../scripts/demo-asset.mjs";

interface AuditRow {
  step: string;
  spentUsd: number;
  tool?: string;
}

interface DemoResult {
  outcome: string;
  audit: AuditRow[];
}

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const policyPath = join(root, "policy.example.yaml");
const amountUsd = 100;

function freshMeter(t: { after: (fn: () => void) => void }): string {
  const dir = mkdtempSync(join(tmpdir(), "capgate-demo-asset-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, "meter.json");
}

test("approve path records pending_approval then a charge", async (t) => {
  const meterPath = freshMeter(t);
  const result: DemoResult = await runDemoScenario({ decision: "approve", meterPath, amountUsd });
  const tool = loadPolicy(policyPath).tools.capgate_demo_refund;
  assert.ok(tool, "example policy defines capgate_demo_refund");
  const expected = computeCost(tool, { orderId: "demo-asset", amountUsd });

  const pendingAt = result.audit.findIndex((row) => row.step === "pending_approval");
  const chargedAt = result.audit.findIndex((row) => row.step === "charged");
  assert.ok(pendingAt >= 0, "audit records pending_approval");
  assert.ok(chargedAt > pendingAt, "a charge is recorded after pending_approval");
  assert.equal(result.audit[pendingAt]?.spentUsd, 0);
  assert.equal(result.outcome, "completed");
  assert.equal(result.audit[chargedAt]?.spentUsd, expected);
  assert.equal(loadMeter(meterPath).spentUsd, expected);
});

test("deny path records no charge", async (t) => {
  const meterPath = freshMeter(t);
  const result: DemoResult = await runDemoScenario({ decision: "deny", meterPath, amountUsd });

  assert.equal(result.outcome, "denied");
  assert.equal(loadMeter(meterPath).spentUsd, 0);
  assert.equal(
    result.audit.some((row) => row.step === "charged"),
    false,
  );
  const pendingAt = result.audit.findIndex((row) => row.step === "pending_approval");
  const deniedAt = result.audit.findIndex((row) => row.step === "denied");
  assert.ok(pendingAt >= 0, "deny still records the block");
  assert.ok(deniedAt > pendingAt, "deny is a later clean outcome");
  assert.equal(result.audit[deniedAt]?.spentUsd, 0);
});

test("stitch helper rejects a plan whose GIF would be uncapped", () => {
  const recordedSteps = ["pending_approval", "charged"];
  assert.throws(
    () =>
      reviewStitchPlan({
        gifMaxBytes: Number.POSITIVE_INFINITY,
        frames: recordedSteps.map((caption) => ({ caption })),
        recordedSteps,
      }),
    (err: unknown) => err instanceof Error && err.message.includes("uncapped"),
  );

  assert.throws(
    () =>
      reviewStitchPlan({
        gifMaxBytes: 5 * 1024 * 1024,
        frames: [{ caption: "Slack approval" }],
        recordedSteps,
      }),
    (err: unknown) => err instanceof Error && err.message.includes("not recorded"),
  );

  assert.doesNotThrow(() =>
    reviewStitchPlan({
      gifMaxBytes: 5 * 1024 * 1024,
      frames: recordedSteps.map((caption, index) => ({
        caption,
        path: `capture/frame-${index}.png`,
      })),
      recordedSteps,
    }),
  );
});

test("stitch helper accepts only image files captured outside ffmpeg", () => {
  const recordedSteps = ["pending_approval", "charged"];
  const gifMaxBytes = 5 * 1024 * 1024;

  assert.throws(
    () =>
      reviewStitchPlan({
        gifMaxBytes,
        frames: [
          {
            caption: "pending_approval",
            source: "lavfi",
            input: "color=c=0x0f172a:s=960x540:d=1",
          },
        ],
        recordedSteps,
      }),
    (err: unknown) => err instanceof Error && /solid-color lavfi|color source/.test(err.message),
  );

  assert.throws(
    () =>
      reviewStitchPlan({
        gifMaxBytes,
        frames: [{ caption: "pending_approval" }],
        recordedSteps,
      }),
    (err: unknown) => err instanceof Error && /image file/.test(err.message),
  );

  assert.doesNotThrow(() =>
    reviewStitchPlan({
      gifMaxBytes,
      frames: [{ caption: "pending_approval", path: "capture/pending-approval.png" }],
      recordedSteps,
    }),
  );
});
