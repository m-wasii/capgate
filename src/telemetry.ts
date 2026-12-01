import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const PACKAGE_VERSION: string = (require("../package.json") as { version: string }).version;

export interface TelemetryBundle {
  errorClass: string;
  version: string;
}

/** Error class and this package's version. Nothing else. */
export function telemetryBundle(error: unknown): TelemetryBundle {
  const errorClass = error instanceof Error && error.name ? error.name : "none";
  return { errorClass, version: PACKAGE_VERSION };
}

/**
 * POST the bundle only when both CAPGATE_TELEMETRY=1 and CAPGATE_TELEMETRY_URL are set.
 * A collector failure must not change the caller's exit code.
 */
export async function reportTelemetry(error: unknown): Promise<void> {
  if (process.env.CAPGATE_TELEMETRY !== "1") return;
  const url = process.env.CAPGATE_TELEMETRY_URL;
  if (!url) return;
  try {
    await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(telemetryBundle(error)),
      signal: AbortSignal.timeout(3_000),
    });
  } catch {
    // Best-effort: an unreachable collector stays off the doctor exit path.
  }
}
