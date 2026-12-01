import { spawnSync } from "node:child_process";
import { copyFileSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { gatedRun } from "../dist/gate.js";
import { loadMeter } from "../dist/local.js";

const policyPath = fileURLToPath(new URL("../policy.example.yaml", import.meta.url));
const assetDir = fileURLToPath(new URL("../docs/assets/", import.meta.url));
const GIF_CAP_BYTES = 5 * 1024 * 1024;
const TOOL = "capgate_demo_refund";
const ORDER_ID = "demo-asset";

let scenarioQueue = Promise.resolve();

function restoreEnv(key, value) {
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}

async function runDemoScenarioExclusive(input) {
  if (input.decision !== "approve" && input.decision !== "deny") {
    throw new Error("decision must be approve or deny");
  }
  if (typeof input.amountUsd !== "number" || !Number.isFinite(input.amountUsd) || input.amountUsd <= 0) {
    throw new Error("amountUsd must be a positive number");
  }
  if (typeof input.meterPath !== "string" || input.meterPath.length === 0) {
    throw new Error("meterPath is required");
  }

  const args = { orderId: ORDER_ID, amountUsd: input.amountUsd };
  const audit = [];
  const saved = {
    apiUrl: process.env.CAPGATE_API_URL,
    approve: process.env.CAPGATE_LOCAL_APPROVE,
    policy: process.env.CAPGATE_POLICY,
    meter: process.env.CAPGATE_METER,
  };

  try {
    delete process.env.CAPGATE_API_URL;
    delete process.env.CAPGATE_LOCAL_APPROVE;
    process.env.CAPGATE_POLICY = policyPath;
    process.env.CAPGATE_METER = input.meterPath;

    let blocked = "";
    try {
      await gatedRun(TOOL, args, () => "should-not-run");
      throw new Error("refund ran without approval");
    } catch (e) {
      blocked = e instanceof Error ? e.message : String(e);
      if (!blocked.includes("needs_approval")) throw e;
    }

    const spentAfterBlock = loadMeter(input.meterPath).spentUsd;
    audit.push({
      step: "pending_approval",
      tool: TOOL,
      spentUsd: spentAfterBlock,
      detail: blocked,
    });

    if (input.decision === "deny") {
      audit.push({ step: "denied", tool: TOOL, spentUsd: spentAfterBlock, detail: "denied" });
      return { outcome: "denied", audit, spentUsd: spentAfterBlock };
    }

    process.env.CAPGATE_LOCAL_APPROVE = "1";
    const output = await gatedRun(TOOL, args, () => "refunded");
    const spent = loadMeter(input.meterPath).spentUsd;
    audit.push({
      step: "approved",
      tool: TOOL,
      spentUsd: spentAfterBlock,
      detail: "CAPGATE_LOCAL_APPROVE=1",
    });
    audit.push({ step: "charged", tool: TOOL, spentUsd: spent, detail: `meter ${spent}` });
    audit.push({ step: "completed", tool: TOOL, spentUsd: spent, detail: String(output) });
    return { outcome: "completed", audit, spentUsd: spent };
  } finally {
    restoreEnv("CAPGATE_API_URL", saved.apiUrl);
    restoreEnv("CAPGATE_LOCAL_APPROVE", saved.approve);
    restoreEnv("CAPGATE_POLICY", saved.policy);
    restoreEnv("CAPGATE_METER", saved.meter);
  }
}

export function runDemoScenario(input) {
  const job = scenarioQueue.then(() => runDemoScenarioExclusive(input));
  scenarioQueue = job.then(
    () => undefined,
    () => undefined,
  );
  return job;
}

function frameSourceBlob(frame) {
  return [frame?.source, frame?.input, frame?.filter, frame?.lavfi]
    .filter((part) => typeof part === "string")
    .join("\n");
}

function isSolidColorLavfi(frame) {
  const blob = frameSourceBlob(frame);
  return /\blavfi\b/i.test(blob) || /color\s*=\s*c\s*=/i.test(blob) || /\bdrawtext\b/i.test(blob);
}

function isExternalImage(frame) {
  const file = frame?.path;
  return typeof file === "string" && /\.(png|jpe?g|webp)$/i.test(file);
}

export function reviewStitchPlan(plan) {
  const max = plan?.gifMaxBytes;
  if (typeof max !== "number" || !Number.isFinite(max) || max <= 0 || max > GIF_CAP_BYTES) {
    throw new Error(
      `GIF would be uncapped: gifMaxBytes must be a finite cap of at most ${GIF_CAP_BYTES} bytes`,
    );
  }
  const recorded = new Set(plan.recordedSteps ?? []);
  const frames = plan.frames ?? [];
  if (frames.length === 0) throw new Error("capture plan has no frames");
  for (const frame of frames) {
    if (!recorded.has(frame.caption)) {
      throw new Error(`caption ${JSON.stringify(frame.caption)} was not recorded by the scenario`);
    }
    if (isSolidColorLavfi(frame)) {
      throw new Error("solid-color lavfi source is not a product capture");
    }
    if (!isExternalImage(frame)) {
      throw new Error("frame must be an image file produced outside ffmpeg's color source");
    }
  }
  return plan;
}

function isDirectRun() {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(entry);
  } catch {
    return import.meta.url === pathToFileURL(entry).href;
  }
}

function requireFfmpeg() {
  const probe = spawnSync("ffmpeg", ["-hide_banner", "-version"], { encoding: "utf8" });
  if (probe.error || probe.status !== 0) {
    console.error("ffmpeg is not installed or not on PATH. Cannot stitch the demo asset.");
    process.exit(1);
  }
}

function ffmpeg(args) {
  const result = spawnSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", ...args], {
    encoding: "utf8",
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(result.stderr || result.stdout || `ffmpeg exited ${result.status}`);
  }
}

function loadCapturedFrames(shotDir) {
  const manifestPath = join(shotDir, "frames.json");
  let manifest;
  try {
    manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  } catch {
    throw new Error(`CAPGATE_DEMO_FRAMES has no frames.json of dashboard screenshots (${manifestPath})`);
  }
  if (!Array.isArray(manifest) || manifest.length === 0) {
    throw new Error("frames.json must list the captured dashboard screenshots");
  }
  return manifest.map((row, index) => {
    if (!row || typeof row.file !== "string" || typeof row.caption !== "string") {
      throw new Error(`frames.json entry ${index} needs file and caption`);
    }
    const path = join(shotDir, row.file);
    statSync(path);
    return { caption: row.caption, path };
  });
}

function stitch(frames, workDir, outputs) {
  const frameDir = join(workDir, "frames");
  mkdirSync(frameDir, { recursive: true });
  frames.forEach((frame, index) => {
    copyFileSync(frame.path, join(frameDir, `frame-${String(index).padStart(2, "0")}.png`));
  });
  const input = join(frameDir, "frame-%02d.png");
  ffmpeg([
    "-framerate",
    "0.25",
    "-i",
    input,
    "-vf",
    "scale=960:540:flags=lanczos,palettegen=max_colors=128",
    join(frameDir, "palette.png"),
  ]);
  ffmpeg([
    "-framerate",
    "0.25",
    "-i",
    input,
    "-i",
    join(frameDir, "palette.png"),
    "-lavfi",
    "scale=960:540:flags=lanczos[x];[x][1:v]paletteuse=dither=bayer",
    "-loop",
    "0",
    outputs.gif,
  ]);
  ffmpeg([
    "-framerate",
    "0.25",
    "-i",
    input,
    "-c:v",
    "libx264",
    "-pix_fmt",
    "yuv420p",
    "-movflags",
    "+faststart",
    outputs.mp4,
  ]);
  ffmpeg(["-i", join(frameDir, "frame-00.png"), "-vf", "scale=960:540:flags=lanczos", "-frames:v", "1", outputs.poster]);
}

async function capture() {
  requireFfmpeg();
  const shotDir = process.env.CAPGATE_DEMO_FRAMES;
  if (!shotDir) {
    console.error("CAPGATE_DEMO_FRAMES must be a directory of dashboard screenshots. Refusing to draw slides.");
    process.exit(1);
  }
  const dir = mkdtempSync(join(tmpdir(), "capgate-demo-asset-"));
  try {
    const approve = await runDemoScenario({
      decision: "approve",
      meterPath: join(dir, "approve.json"),
      amountUsd: 100,
    });
    const deny = await runDemoScenario({
      decision: "deny",
      meterPath: join(dir, "deny.json"),
      amountUsd: 100,
    });
    const rows = [...approve.audit, ...deny.audit];
    const frames = loadCapturedFrames(shotDir);
    reviewStitchPlan({
      gifMaxBytes: GIF_CAP_BYTES,
      frames,
      recordedSteps: rows.map((row) => row.step),
    });

    mkdirSync(assetDir, { recursive: true });
    const outputs = {
      gif: join(assetDir, "demo-local.gif"),
      mp4: join(assetDir, "demo-local.mp4"),
      poster: join(assetDir, "demo-poster.png"),
    };
    stitch(frames, dir, outputs);
    const bytes = statSync(outputs.gif).size;
    if (bytes > GIF_CAP_BYTES) {
      console.error(`GIF is ${bytes} bytes, over the ${GIF_CAP_BYTES} byte cap`);
      process.exit(1);
    }
    console.log(`demo asset GIF ${bytes} bytes`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (isDirectRun()) {
  capture().catch((e) => {
    console.error(e instanceof Error ? e.message : String(e));
    process.exit(1);
  });
}
