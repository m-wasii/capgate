import {
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { dirname } from "node:path";
import { parse as parseYaml } from "yaml";
import {
  applySpend,
  budgetBlockSuffix,
  computeCost,
  decide,
  releaseSpend,
  resolveToolPolicy,
  utcDay,
  validateBudgets,
  validatePatternRule,
  validateToolPolicy,
  validateUnknownDefault,
  type Decision,
  type Meter,
  type Policy,
} from "./policy.js";

export function loadPolicy(path: string): Policy {
  const raw = parseYaml(readFileSync(path, "utf8")) as Policy;
  if (typeof raw.dailySpendCapUsd !== "number" || !raw.tools) {
    throw new Error(`invalid policy at ${path}`);
  }
  const invalid = (error: unknown) =>
    new Error(`invalid policy at ${path}: ${error instanceof Error ? error.message : String(error)}`);
  for (const [name, tool] of Object.entries(raw.tools)) {
    try {
      validateToolPolicy(name, tool);
    } catch (e) {
      throw invalid(e);
    }
  }
  if (raw.patterns !== undefined) {
    if (!Array.isArray(raw.patterns)) throw new Error(`invalid policy at ${path}: patterns must be a list`);
    for (const rule of raw.patterns) {
      try {
        validatePatternRule(rule);
      } catch (e) {
        throw invalid(e);
      }
    }
  }
  if (raw.defaults !== undefined) {
    try {
      if (raw.defaults === null || typeof raw.defaults !== "object" || Array.isArray(raw.defaults)) {
        throw new Error("defaults must be an object");
      }
      validateUnknownDefault(raw.defaults.unknownTool);
    } catch (e) {
      throw invalid(e);
    }
  }
  if (raw.budgets !== undefined) {
    try {
      validateBudgets(raw.budgets);
    } catch (e) {
      throw invalid(e);
    }
  }
  return {
    dailySpendCapUsd: raw.dailySpendCapUsd,
    killed: Boolean(raw.killed),
    tools: raw.tools,
    ...(raw.patterns === undefined ? {} : { patterns: raw.patterns }),
    ...(raw.defaults === undefined ? {} : { defaults: raw.defaults }),
    ...(raw.budgets === undefined ? {} : { budgets: raw.budgets }),
  };
}

/** The meter exists but cannot be trusted. We fail closed rather than reset the spend to zero. */
export class MeterCorruptError extends Error {
  readonly code = "METER_CORRUPT";
  constructor(
    readonly meterPath: string,
    detail: string,
  ) {
    super(
      `capgate: meter ${meterPath} is unreadable (${detail}). ` +
        "Refusing to run so the daily cap cannot be bypassed by a reset. " +
        `Inspect the file, then restore it from a backup or delete ${meterPath} to start today's meter at $0 ` +
        "(deleting it resets today's spend, so check your provider bill first).",
    );
    this.name = "MeterCorruptError";
  }
}

/** Another process holds the meter lock for too long. Never proceeds without it. */
export class MeterLockError extends Error {
  readonly code = "METER_LOCKED";
  constructor(
    readonly lockPath: string,
    detail: string,
    recovery: string,
  ) {
    super(`capgate: could not acquire meter lock ${lockPath} (${detail}). ${recovery}`);
    this.name = "MeterLockError";
  }
}

export interface MeterLockOptions {
  /** Give up waiting for the lock after this many ms. Default 10s, or CAPGATE_LOCK_TIMEOUT_MS. */
  timeoutMs?: number;
  /** Take over a lock whose file is older than this many ms. Default 30s, or CAPGATE_LOCK_STALE_MS. */
  staleMs?: number;
  /** Initial retry backoff in ms; doubles up to 100ms. Default 5ms. */
  retryMs?: number;
  /** Test seam: opens the lock file exclusively. Default `openSync(path, "wx")`. */
  open?: (path: string) => number;
}

function errorCode(e: unknown): string | undefined {
  return (e as NodeJS.ErrnoException | undefined)?.code;
}

function sleepSync(ms: number): void {
  if (ms <= 0) return;
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function msFromEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

let tempCounter = 0;

function tempPathFor(target: string): string {
  return `${target}.tmp-${process.pid}-${tempCounter++}`;
}

/**
 * Windows lets an antivirus scanner or indexer hold the target for a few ms, so a rename can fail
 * with EPERM/EACCES/EBUSY. Retry briefly; rename is atomic once it succeeds.
 */
function renameWithRetry(from: string, to: string): void {
  const deadline = Date.now() + 2_000;
  for (let delay = 5; ; delay = Math.min(delay * 2, 100)) {
    try {
      renameSync(from, to);
      return;
    } catch (e) {
      const code = errorCode(e);
      const transient = code === "EPERM" || code === "EACCES" || code === "EBUSY";
      if (!transient || Date.now() >= deadline) throw e;
      sleepSync(delay);
    }
  }
}

/** Write `<meter>.tmp-<pid>-<n>`, fsync it, then rename over the meter. Never writes the meter in place. */
export function saveMeter(path: string, meter: Meter): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = tempPathFor(path);
  const body = `${JSON.stringify(meter, null, 2)}\n`;
  const fd = openSync(tmp, "wx");
  try {
    writeSync(fd, body);
    fsyncSync(fd);
  } catch (e) {
    try {
      closeSync(fd);
    } catch {
      // fall through to the cleanup below
    }
    try {
      unlinkSync(tmp);
    } catch {
      // best effort; the temp name is unique
    }
    throw e;
  }
  closeSync(fd);
  try {
    renameWithRetry(tmp, path);
  } catch (e) {
    try {
      unlinkSync(tmp);
    } catch {
      // best effort; the temp name is unique
    }
    throw e;
  }
}

function parseMeter(path: string, raw: string): Meter {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.replace(/^\uFEFF/, ""));
  } catch (e) {
    throw new MeterCorruptError(path, `invalid JSON: ${e instanceof Error ? e.message : String(e)}`);
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new MeterCorruptError(path, "expected a JSON object");
  }
  const { day, spentUsd, windows } = parsed as Partial<Meter>;
  if (typeof day !== "string" || day.length === 0) {
    throw new MeterCorruptError(path, `"day" must be a non-empty string, got ${JSON.stringify(day)}`);
  }
  if (typeof spentUsd !== "number" || !Number.isFinite(spentUsd) || spentUsd < 0) {
    throw new MeterCorruptError(path, `"spentUsd" must be a non-negative number, got ${JSON.stringify(spentUsd)}`);
  }
  const meter: Meter = { day, spentUsd };
  const parsedWindows = parseWindows(path, windows);
  if (parsedWindows) meter.windows = parsedWindows;
  return meter;
}

function parseWindows(path: string, value: unknown): Record<string, number> | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new MeterCorruptError(path, `"windows" must be an object, got ${JSON.stringify(value)}`);
  }
  const windows: Record<string, number> = {};
  for (const [key, spent] of Object.entries(value)) {
    if (typeof spent !== "number" || !Number.isFinite(spent) || spent < 0) {
      throw new MeterCorruptError(
        path,
        `"windows[${JSON.stringify(key)}]" must be a non-negative number, got ${JSON.stringify(spent)}`,
      );
    }
    windows[key] = spent;
  }
  return Object.keys(windows).length > 0 ? windows : undefined;
}

/** Missing meter starts at zero; an unparseable or malformed meter throws MeterCorruptError. */
export function loadMeter(path: string): Meter {
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch (e) {
    if (errorCode(e) === "ENOENT") return { day: utcDay(), spentUsd: 0 };
    throw e;
  }
  return parseMeter(path, raw);
}

function lockPathFor(meterPath: string): string {
  return `${meterPath}.lock`;
}

function readHolder(lockPath: string): { ageMs: number; holder: string } | undefined {
  let mtimeMs: number;
  try {
    mtimeMs = statSync(lockPath).mtimeMs;
  } catch (e) {
    if (errorCode(e) === "ENOENT") return undefined;
    throw e;
  }
  let holder = "unknown holder";
  try {
    const parsed = JSON.parse(readFileSync(lockPath, "utf8")) as { pid?: unknown; at?: unknown };
    holder = `pid ${String(parsed.pid)} since ${String(parsed.at)}`;
  } catch {
    // A holder that has created but not yet written its lock is still fresh by mtime.
  }
  return { ageMs: Date.now() - mtimeMs, holder };
}

/** Rename the stale lock aside so exactly one waiter wins the takeover; the rest race cleanly on `wx`. */
function stealStaleLock(lockPath: string): void {
  const graveyard = `${lockPath}.stale-${process.pid}-${tempCounter++}`;
  try {
    renameSync(lockPath, graveyard);
  } catch (e) {
    const code = errorCode(e);
    if (code === "ENOENT" || code === "EPERM" || code === "EACCES" || code === "EBUSY") return;
    throw e;
  }
  try {
    unlinkSync(graveyard);
  } catch {
    // best effort; it is a uniquely named corpse
  }
}

function acquireLock(meterPath: string, options: MeterLockOptions): string {
  const lockPath = lockPathFor(meterPath);
  mkdirSync(dirname(lockPath), { recursive: true });
  const timeoutMs = options.timeoutMs ?? msFromEnv("CAPGATE_LOCK_TIMEOUT_MS", 10_000);
  const staleMs = options.staleMs ?? msFromEnv("CAPGATE_LOCK_STALE_MS", 30_000);
  const retryMs = Math.max(1, options.retryMs ?? 5);
  const deadline = Date.now() + timeoutMs;
  let delay = retryMs;
  const openFile = options.open ?? ((path: string): number => openSync(path, "wx"));

  for (;;) {
    try {
      const fd = openFile(lockPath);
      try {
        writeSync(fd, JSON.stringify({ pid: process.pid, at: new Date().toISOString() }));
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      return lockPath;
    } catch (e) {
      const code = errorCode(e);
      // Windows returns transient EPERM/EACCES/EBUSY from `open(..., "wx")` while an antivirus
      // scanner or indexer holds the handle. They mean "busy", exactly like EEXIST, so the same
      // deadline, stale takeover and backoff apply instead of leaking a raw filesystem error.
      if (code !== "EEXIST" && code !== "EPERM" && code !== "EACCES" && code !== "EBUSY") throw e;

      const holder = readHolder(lockPath);
      if (holder && holder.ageMs > staleMs) {
        stealStaleLock(lockPath);
        continue;
      }
      if (Date.now() >= deadline) {
        throw new MeterLockError(
          lockPath,
          `${holder?.holder ?? "unknown holder"}, held for ${Math.round(holder?.ageMs ?? 0)}ms, waited ${timeoutMs}ms`,
          `Another capgate process is still updating the meter; try again. If none is running, delete ${lockPath} ` +
            `(locks older than ${staleMs}ms are taken over automatically).`,
        );
      }
      sleepSync(Math.min(delay, Math.max(0, deadline - Date.now())));
      delay = Math.min(delay * 2, 100);
    }
  }
}

function releaseLock(lockPath: string): void {
  for (let attempt = 0; ; attempt++) {
    try {
      unlinkSync(lockPath);
      return;
    } catch (e) {
      const code = errorCode(e);
      if (code === "ENOENT") return;
      if ((code !== "EPERM" && code !== "EACCES" && code !== "EBUSY") || attempt >= 20) {
        process.emitWarning(`capgate: could not release meter lock ${lockPath} (${code ?? e}); it will go stale.`);
        return;
      }
      sleepSync(5);
    }
  }
}

/**
 * Cross-process lock around the meter: `open(..., "wx")` with the holder's pid + timestamp,
 * exponential backoff, stale-lock takeover, and release in `finally`.
 */
export function withMeterLock<T>(meterPath: string, fn: () => T, options: MeterLockOptions = {}): T {
  const lockPath = acquireLock(meterPath, options);
  try {
    return fn();
  } finally {
    releaseLock(lockPath);
  }
}

export function localDecide(
  policy: Policy,
  meterPath: string,
  toolName: string,
  args: Record<string, unknown> = {},
  keyId?: string,
) {
  const meter = loadMeter(meterPath);
  return { decision: decide(policy, meter, toolName, new Date(), args, { keyId }), meter };
}

/**
 * Charge the tool inside the lock, re-checking the cap against the meter as it is *right now*.
 * Throws `capgate blocked: cap` instead of writing when a concurrent call took the headroom first,
 * so N parallel callers can never push total spend past the daily cap.
 */
export function localCommit(
  policy: Policy,
  meterPath: string,
  toolName: string,
  args: Record<string, unknown> = {},
  keyId?: string,
): Meter {
  return withMeterLock(meterPath, () => {
    const resolved = resolveToolPolicy(policy, toolName);
    if (!resolved) throw new Error(`unknown tool ${toolName}`);
    const tool = resolved.tool;
    const meter = loadMeter(meterPath);
    const now = new Date();
    const decision = decide(policy, meter, toolName, now, args, { keyId });
    // The caller has already authorized needs_approval tools; only the cap and the kill switch
    // are re-checked here, which is exactly what a concurrent caller can change.
    if (!decision.allow && decision.reason !== "needs_approval") {
      throw new Error(`capgate blocked: ${decision.reason}${budgetBlockSuffix(decision)}`);
    }
    const next = applySpend(meter, computeCost(tool, args), now, { policy, toolName, keyId });
    saveMeter(meterPath, next);
    return next;
  });
}

export interface LocalChargeResult {
  decision: Decision;
  meter: Meter;
}

export interface LocalChargeOptions extends MeterLockOptions {
  now?: Date;
  /** Raw call arguments: the derived price and the approval identity both come from these. */
  args?: Record<string, unknown>;
  /** Per-key budgets apply only when the caller names the key. */
  keyId?: string;
}

/**
 * Read → decide → apply → write in one lock-protected critical section. Nothing can interleave
 * between the cap check and the charge, so this is the race-free replacement for
 * `localDecide` + `localCommit`. gate.ts uses it on the allowed path and charges before running;
 * `localCommit` remains for the externally-approved `needs_approval` path.
 */
export function localCharge(
  policy: Policy,
  meterPath: string,
  toolName: string,
  options: LocalChargeOptions = {},
): LocalChargeResult {
  const now = options.now ?? new Date();
  return withMeterLock(
    meterPath,
    () => {
      const meter = loadMeter(meterPath);
      const args = options.args ?? {};
      const decision = decide(policy, meter, toolName, now, args, { keyId: options.keyId });
      if (!decision.allow) return { decision, meter };
      const next = applySpend(meter, decision.costUsd, now, { policy, toolName, keyId: options.keyId });
      saveMeter(meterPath, next);
      return { decision, meter: next };
    },
    options,
  );
}

/**
 * Undo a `localCharge`/`localCommit` for a call that failed after being charged.
 *
 * Lock-held like `localCommit`, floored at $0 so a refund can never write a negative
 * `spentUsd`. The all/day counter is still a no-op when the meter row belongs to another
 * day — refunding then would corrupt the new day's spend — but a month window in the same
 * UTC month is decremented. Best-effort by contract: an unknown tool or an unwritable
 * meter leaves the charge in place rather than throwing, so a refund can never mask the
 * handler's original error.
 */
export function localRefund(
  policy: Policy,
  meterPath: string,
  toolName: string,
  now = new Date(),
  args: Record<string, unknown> = {},
  keyId?: string,
): Meter {
  // Advisory only: the gate ignores it. On a refund failure the meter file is what matters,
  // and it is left exactly as it was charged.
  let observed: Meter | undefined;
  try {
    return withMeterLock(meterPath, () => {
      const meter = loadMeter(meterPath);
      observed = meter;
      const resolved = resolveToolPolicy(policy, toolName);
      if (!resolved) return meter;
      const tool = resolved.tool;
      const costUsd = computeCost(tool, args);
      const refunded = releaseSpend(meter, costUsd, now, { policy, toolName, keyId });
      // A different UTC day still protects the day counter. A month window in the same month moves.
      if (!refunded) return meter;
      saveMeter(meterPath, refunded);
      return refunded;
    });
  } catch {
    // Best effort: leave the charge in place. The caller rethrows the handler's own error.
    try {
      return loadMeter(meterPath);
    } catch {
      return observed ?? { day: utcDay(now), spentUsd: 0 };
    }
  }
}
