import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";

/**
 * Branch ruleset 28263019 on m-wasii/capgate requires a status check whose context is
 * exactly `verify`, with an empty bypass list. A matrix job is reported as
 * `verify (ubuntu-latest)` / `verify (windows-latest)`, so the literal `verify` has to come
 * from a separate aggregate job whose id is `verify`. If that job disappears or is renamed,
 * master and every PR pointing at it become unmergeable.
 */

interface Job {
  needs?: string | string[];
  if?: string;
  "runs-on"?: string;
  strategy?: { matrix?: Record<string, unknown> };
  steps?: Array<{ uses?: string; run?: string; env?: Record<string, string>; with?: Record<string, unknown> }>;
}

interface Workflow {
  jobs?: Record<string, Job>;
}

interface PackageManifest {
  engines?: { node?: string };
  scripts?: Record<string, string>;
}

function readText(relative: string): string {
  return readFileSync(fileURLToPath(new URL(`../${relative}`, import.meta.url)), "utf8");
}

function ciJobs(): Record<string, Job> {
  const workflow = parse(readText(".github/workflows/ci.yml")) as Workflow;
  return workflow.jobs ?? {};
}

function matrixJobIds(jobs: Record<string, Job>): string[] {
  return Object.keys(jobs).filter((id) => jobs[id].strategy?.matrix !== undefined);
}

function needsOf(job: Job | undefined): string[] {
  const needs = job?.needs;
  if (needs === undefined) return [];
  return Array.isArray(needs) ? needs : [needs];
}

test("ci.yml keeps a required-check job whose id is exactly `verify`", () => {
  const verify = ciJobs().verify;
  assert.ok(
    verify,
    "ci.yml must define a job whose id is exactly `verify`: ruleset 28263019 requires that status context",
  );
  assert.equal(
    verify.strategy,
    undefined,
    "`verify` must not be a matrix job: the check would be reported as `verify (<os>)` and the required context `verify` would never post",
  );
  assert.equal(verify["runs-on"], "ubuntu-latest", "the aggregate is a cheap gate, not an OS leg");
});

test("`verify` needs the OS matrix job", () => {
  const jobs = ciJobs();
  const needs = needsOf(jobs.verify);
  assert.ok(
    needs.length > 0,
    "`verify` must depend on the OS matrix job; without `needs` it can pass while a Windows leg is still red",
  );
  const matrixIds = matrixJobIds(jobs);
  assert.equal(matrixIds.length, 1, "ci.yml must define exactly one OS matrix job");
  assert.notEqual(matrixIds[0], "verify", "the matrix job must not reuse the id `verify`");
  assert.deepEqual(needs, matrixIds, "`verify` must need the matrix job by id");
});

test("the matrix job runs both legs on the pinned Node version", () => {
  const jobs = ciJobs();
  const entry = Object.entries(jobs).find(([, job]) => job.strategy?.matrix !== undefined);
  assert.ok(entry, "ci.yml must define an OS matrix job");
  const [, job] = entry;

  const os = job.strategy?.matrix?.os;
  assert.ok(Array.isArray(os), "the matrix must list `os` as a sequence");
  assert.deepEqual(
    [...(os as string[])].sort(),
    ["ubuntu-latest", "windows-latest"],
    "the matrix must run on ubuntu-latest and windows-latest",
  );

  const setupNode = job.steps?.find((step) => step.uses?.startsWith("actions/setup-node@"));
  assert.ok(setupNode, "the matrix job must set up Node");
  assert.equal(setupNode.with?.["node-version-file"], ".nvmrc", "CI pins Node from .nvmrc");
  assert.equal(
    setupNode.with?.["node-version"],
    undefined,
    "setup-node must not receive both node-version and node-version-file",
  );

  assert.ok(
    job.steps?.some((step) => step.run === "npm run verify"),
    "the matrix job must run `npm run verify`",
  );
});

test("`verify` is never skipped and fails when a leg fails", () => {
  const verify = ciJobs().verify;
  assert.ok(verify, "ci.yml must define the `verify` aggregate job");
  assert.equal(verify.if, "always()", "a skipped aggregate never posts the required `verify` context");
  assert.ok(
    (verify.steps ?? []).some((step) => /needs\.[\w-]+\.result/.test(JSON.stringify(step))),
    "`verify` must read the matrix job's result, otherwise it always succeeds",
  );
});

test("package.json declares the Node floor and a `verify` script", () => {
  const pkg = JSON.parse(readText("package.json")) as PackageManifest;
  assert.equal(pkg.engines?.node, ">=22", "engines.node must state the supported floor");
  const verify = pkg.scripts?.verify;
  assert.ok(verify, "package.json must expose `npm run verify`; CI and CONTRIBUTING call it");
  assert.match(verify, /\bnpm\s+(?:run\s+)?test\b/, "`verify` must run the test suite");
  assert.match(verify, /self-check/, "`verify` must run the self-check");
  assert.equal(readText(".nvmrc").trim(), "26", ".nvmrc must pin the current LTS line for CI");
});

test("CONTRIBUTING.md matches the declared Node floor", () => {
  const contributing = readText("CONTRIBUTING.md");
  assert.match(contributing, /Node 22 or newer/, "setup docs must not claim a floor above engines.node");
  assert.match(contributing, /\.nvmrc/, "setup docs must say where CI pins Node from");
  assert.match(contributing, /npm run verify/, "the command table must document the CI entry point");
});
