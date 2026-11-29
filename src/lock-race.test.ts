import assert from "node:assert/strict";
import { existsSync, mkdtempSync, openSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { MeterLockError, withMeterLock } from "./local.js";

/**
 * Windows returns transient EPERM/EACCES/EBUSY from `open(..., "wx")` while an antivirus scanner or
 * indexer holds the handle. The acquire path must retry those the way it already retries EEXIST,
 * and must still fail closed with MeterLockError rather than leaking the filesystem error.
 */

function freshMeterPath(t: { after: (fn: () => void) => void }): string {
  const dir = mkdtempSync(join(tmpdir(), "capgate-lock-race-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, "meter.json");
}

function fsError(code: string): NodeJS.ErrnoException {
  const error = new Error(`${code}: injected by test`) as NodeJS.ErrnoException;
  error.code = code;
  return error;
}

function describe(error: unknown): string {
  if (error instanceof Error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code ? `${code}: ${error.message}` : `${error.name}: ${error.message}`;
  }
  return String(error);
}

/** Run `fn` inside the lock, failing with a readable message when the injected error escapes. */
function runLocked(meterPath: string, open: (path: string) => number, fn: () => void): void {
  try {
    withMeterLock(meterPath, fn, { open, timeoutMs: 2_000, retryMs: 1 });
  } catch (error) {
    assert.fail(`expected a retry, got ${describe(error)}`);
  }
}

function expectMeterLocked(run: () => void, message: string): MeterLockError {
  try {
    run();
  } catch (error) {
    if (error instanceof MeterLockError) return error;
    assert.fail(`${message}; expected MeterLockError, got ${describe(error)}`);
  }
  assert.fail(`${message}; expected a throw, but the call returned`);
}

for (const code of ["EPERM", "EACCES", "EBUSY"] as const) {
  test(`transient ${code} from open is retried, then the critical section runs and releases`, (t) => {
    const meterPath = freshMeterPath(t);
    let opens = 0;
    let ran = false;
    const open = (path: string): number => {
      opens += 1;
      if (opens <= 3) throw fsError(code);
      return openSync(path, "wx");
    };

    runLocked(meterPath, open, () => {
      ran = true;
    });

    assert.equal(ran, true, "fn should run once the transient lock failure clears");
    assert.equal(opens, 4, "the opener should be called until it succeeds");
    assert.equal(existsSync(`${meterPath}.lock`), false, "the lock file must be gone after release");
  });
}

test("persistent EPERM fails closed with MeterLockError, never the raw filesystem error", (t) => {
  const meterPath = freshMeterPath(t);
  let ran = false;
  const open = (): number => {
    throw fsError("EPERM");
  };

  const error = expectMeterLocked(
    () => withMeterLock(meterPath, () => { ran = true; }, { open, timeoutMs: 25, retryMs: 1 }),
    "persistent EPERM should exhaust the deadline",
  );

  assert.equal(error.code, "METER_LOCKED");
  assert.equal(ran, false, "fn must not run without the lock");
});

test("a non-retryable code (ENOSPC) throws immediately and is not swallowed", (t) => {
  const meterPath = freshMeterPath(t);
  let opens = 0;
  const open = (): number => {
    opens += 1;
    throw fsError("ENOSPC");
  };

  let caught: unknown;
  try {
    withMeterLock(meterPath, () => {}, { open, timeoutMs: 2_000, retryMs: 1 });
  } catch (error) {
    caught = error;
  }

  assert.equal((caught as NodeJS.ErrnoException | undefined)?.code, "ENOSPC");
  assert.equal(caught instanceof MeterLockError, false, "ENOSPC must not be converted to MeterLockError");
  assert.equal(opens, 1, "a non-retryable code must not be retried");
});

test("EEXIST still waits for the deadline and reports MeterLockError", (t) => {
  const meterPath = freshMeterPath(t);
  let ran = false;
  const open = (): number => {
    throw fsError("EEXIST");
  };

  const error = expectMeterLocked(
    () => withMeterLock(meterPath, () => { ran = true; }, { open, timeoutMs: 25, retryMs: 1 }),
    "a busy lock (EEXIST) should still time out",
  );

  assert.equal(error.code, "METER_LOCKED");
  assert.equal(ran, false, "fn must not run without the lock");
});
