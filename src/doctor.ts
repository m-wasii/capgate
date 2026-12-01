import { randomUUID } from "node:crypto";
import { mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { cloudStatus, isCapgateError } from "./client.js";
import { loadMeter, loadPolicy } from "./local.js";
import { reportTelemetry, telemetryBundle } from "./telemetry.js";

const here = dirname(fileURLToPath(import.meta.url));
const MIN_NODE = 20;

export interface DoctorOptions {
  env: NodeJS.ProcessEnv;
  nodeVersion: string;
  stdout?: (line: string) => void;
}

export interface DoctorReport {
  code: number;
  stdout: string;
}

function policyPathOf(env: NodeJS.ProcessEnv): string {
  return env.CAPGATE_POLICY || join(here, "..", "policy.example.yaml");
}

function meterPathOf(env: NodeJS.ProcessEnv): string {
  return env.CAPGATE_METER || join(here, "..", ".capgate", "meter.json");
}

function applyEnv(env: NodeJS.ProcessEnv): () => void {
  const saved = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(env)) {
    saved.set(key, process.env[key]);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  return () => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
}

function meterWritable(meterPath: string): boolean {
  try {
    const dir = dirname(meterPath);
    mkdirSync(dir, { recursive: true });
    const probe = join(dir, `.doctor-${randomUUID()}`);
    writeFileSync(probe, "ok");
    unlinkSync(probe);
    return true;
  } catch {
    return false;
  }
}

/** What `capgate_status` returns, including `mode` when the gate is degraded. */
export async function readCapgateStatus(): Promise<Record<string, unknown>> {
  const apiUrl = process.env.CAPGATE_API_URL?.replace(/\/$/, "") || "";
  const policyPath = policyPathOf(process.env);
  const meterPath = meterPathOf(process.env);
  if (!apiUrl) {
    return { mode: "local", policy: loadPolicy(policyPath), meter: loadMeter(meterPath) };
  }
  try {
    const status = await cloudStatus(apiUrl, process.env.CAPGATE_API_KEY ?? "dev-key");
    return { ...status, mode: "cloud" };
  } catch (e) {
    if (process.env.CAPGATE_OFFLINE === "POLICY" && isCapgateError(e) && e.code === "control_plane_unreachable") {
      console.error(
        "[capgate] WARNING: CAPGATE_OFFLINE=POLICY — control plane unreachable. capgate_status is serving the local policy. spend, send, delete, and pii never run in this mode.",
      );
      return { mode: "offline-policy", policy: loadPolicy(policyPath), meter: loadMeter(meterPath) };
    }
    throw e;
  }
}

/** Exit 0 healthy, 2 misconfigured, 3 unreachable. */
export async function runDoctor(options: DoctorOptions): Promise<DoctorReport> {
  const lines: string[] = [];
  const write = (line: string) => {
    lines.push(line);
  };
  const restore = applyEnv(options.env);
  let misconfigured = false;
  let unreachable = false;
  try {
    const major = Number(options.nodeVersion.split(".")[0]);
    if (!Number.isInteger(major) || major < MIN_NODE) {
      misconfigured = true;
      write(`node: fail (${options.nodeVersion}). Fix: install Node.js >= 20`);
    } else {
      write(`node: ok (${options.nodeVersion})`);
    }

    const apiUrl = options.env.CAPGATE_API_URL?.replace(/\/$/, "") || "";
    let mode = apiUrl ? "cloud" : "local";
    if (!apiUrl) {
      write("reachability: skipped — CAPGATE_API_URL is not set");
      write("auth: skipped — local mode");
    } else {
      try {
        await cloudStatus(apiUrl, options.env.CAPGATE_API_KEY ?? "");
        write("reachability: ok");
        write("auth: ok");
      } catch (e) {
        if (isCapgateError(e) && e.code === "unauthorized") {
          write("reachability: ok");
          misconfigured = true;
          write("auth: fail. Fix: set CAPGATE_API_KEY to an active key");
        } else if (isCapgateError(e) && e.code === "client_version_unsupported") {
          write("reachability: ok");
          misconfigured = true;
          write(`auth: fail. Fix: ${e.message}`);
        } else if (isCapgateError(e) && e.code === "rate_limited") {
          misconfigured = true;
          write(`reachability: limited. Fix: wait for the rate limit to clear (${e.message})`);
          write("auth: skipped — rate limited");
        } else {
          unreachable = true;
          write("reachability: fail. Fix: confirm CAPGATE_API_URL points at a running control plane");
          write("auth: skipped — control plane unreachable");
          if (options.env.CAPGATE_OFFLINE === "POLICY") mode = "offline-policy";
        }
      }
    }

    try {
      loadPolicy(policyPathOf(options.env));
      write(`policy: ok (${policyPathOf(options.env)})`);
    } catch (e) {
      misconfigured = true;
      const detail = e instanceof Error ? e.message : String(e);
      write(`policy: fail — ${detail}. Fix: correct the policy file`);
    }

    const meterPath = meterPathOf(options.env);
    if (meterWritable(meterPath)) write(`meter: ok (${meterPath})`);
    else {
      misconfigured = true;
      write(`meter: fail (${meterPath}). Fix: make the meter directory writable`);
    }

    const code = unreachable ? 3 : misconfigured ? 2 : 0;
    const verdict = code === 3 ? "unreachable" : code === 2 ? "misconfigured" : "healthy";
    const reportLines = [`verdict: ${verdict}`, `mode: ${mode}`, ...lines];
    if (process.argv.includes("--report")) reportLines.push(JSON.stringify(telemetryBundle(undefined)));
    for (const line of reportLines) options.stdout?.(line);
    if (process.argv.includes("--report")) await reportTelemetry(undefined);
    return { code, stdout: reportLines.join("\n") };
  } finally {
    restore();
  }
}
