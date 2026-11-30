import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { readCapgateStatus, runDoctor } from "./doctor.js";
import { isCapgateError } from "./errors.js";
import { gatedRun } from "./gate.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

const POLICY = `dailySpendCapUsd: 5
killed: false
tools:
  safe_tool:
    risk: low
    costUsd: 0.01
    offlineSafe: true
  spend_tool:
    risk: spend
    costUsd: 0.05
    offlineSafe: true
`;

type CloudMode = "401" | "429" | "500" | "timeout" | "kill" | "cap" | "unknown" | "down";

interface Mock {
  baseUrl: string;
  authorizeHits: number;
  close: () => Promise<void>;
}

function readBody(req: IncomingMessage): Promise<void> {
  return new Promise((resolve, reject) => {
    req.on("data", () => {});
    req.on("end", () => resolve());
    req.on("error", reject);
  });
}

async function startMock(mode: CloudMode): Promise<Mock> {
  if (mode === "down") {
    const server = createServer((_req, res) => res.end());
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    assert.ok(address && typeof address === "object");
    const baseUrl = `http://127.0.0.1:${address.port}`;
    await new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())));
    return { baseUrl, authorizeHits: 0, close: async () => {} };
  }

  let authorizeHits = 0;
  const server = createServer(async (req, res: ServerResponse) => {
    await readBody(req);
    const url = req.url ?? "";
    if (url.endsWith("/authorize")) authorizeHits += 1;
    if (mode === "timeout") return;
    if (mode === "401") {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "unauthorized" }));
      return;
    }
    if (mode === "429") {
      res.writeHead(429, { "content-type": "application/json", "retry-after": "0" });
      res.end(JSON.stringify({ error: "rate_limited" }));
      return;
    }
    if (mode === "500") {
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "unavailable" }));
      return;
    }
    const reason = mode === "kill" ? "killed" : mode === "cap" ? "cap" : "unknown_tool";
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ allow: false, reason }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    get authorizeHits() {
      return authorizeHits;
    },
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections();
        server.close((e) => (e ? reject(e) : resolve()));
      }),
  };
}

async function withEnv(env: Record<string, string | undefined>, fn: () => Promise<void>): Promise<void> {
  const saved = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(env)) {
    saved.set(key, process.env[key]);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    await fn();
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

const ROWS: Array<{ mode: CloudMode; seen: RegExp }> = [
  { mode: "down", seen: /control_plane_unreachable|network error/ },
  { mode: "401", seen: /unauthorized: check CAPGATE_API_KEY/ },
  { mode: "429", seen: /rate_limited/ },
  { mode: "500", seen: /control_plane_unreachable| 500/ },
  { mode: "timeout", seen: /timeout/ },
  { mode: "kill", seen: /capgate blocked: killed/ },
  { mode: "cap", seen: /capgate blocked: cap/ },
  { mode: "unknown", seen: /capgate blocked: unknown_tool/ },
];

for (const row of ROWS) {
  test(`fail closed: ${row.mode} does not run or charge the tool`, async () => {
    const mock = await startMock(row.mode);
    const dir = mkdtempSync(join(tmpdir(), "capgate-doctor-"));
    const policyPath = join(dir, "policy.yaml");
    writeFileSync(policyPath, POLICY);
    let ran = 0;
    try {
      await withEnv(
        {
          CAPGATE_API_URL: mock.baseUrl,
          CAPGATE_API_KEY: "test-key",
          CAPGATE_POLICY: policyPath,
          CAPGATE_METER: join(dir, "meter.json"),
          CAPGATE_OFFLINE: undefined,
          CAPGATE_HTTP_TIMEOUT_MS: row.mode === "timeout" ? "200" : "1000",
          CAPGATE_HTTP_RETRY_BASE_MS: "0",
        },
        async () => {
          await assert.rejects(
            () =>
              gatedRun("safe_tool", {}, () => {
                ran += 1;
                return "ran";
              }),
            (e: unknown) => {
              const message = e instanceof Error ? e.message : String(e);
              assert.match(message, row.seen);
              return true;
            },
          );
        },
      );
    } finally {
      await mock.close();
      rmSync(dir, { recursive: true, force: true });
    }
    assert.equal(ran, 0, "tool must not run");
    assert.equal(mock.authorizeHits, 0, "cloud must not charge");
  });
}

test("CAPGATE_OFFLINE=POLICY runs only an offlineSafe low-risk tool when the cloud is down", async () => {
  const mock = await startMock("down");
  const dir = mkdtempSync(join(tmpdir(), "capgate-offline-"));
  const policyPath = join(dir, "policy.yaml");
  const meterPath = join(dir, "meter.json");
  writeFileSync(policyPath, POLICY);
  const warnings: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => {
    warnings.push(args.map(String).join(" "));
  };
  let ran = 0;
  try {
    await withEnv(
      {
        CAPGATE_API_URL: mock.baseUrl,
        CAPGATE_API_KEY: "test-key",
        CAPGATE_POLICY: policyPath,
        CAPGATE_METER: meterPath,
        CAPGATE_OFFLINE: "POLICY",
        CAPGATE_HTTP_TIMEOUT_MS: "300",
        CAPGATE_HTTP_RETRY_BASE_MS: "0",
      },
      async () => {
        const out = await gatedRun("safe_tool", {}, () => {
          ran += 1;
          return "local-ok";
        });
        assert.equal(out, "local-ok");
        const status = await readCapgateStatus();
        assert.equal(status.mode, "offline-policy");
        let spendRan = 0;
        await assert.rejects(
          () =>
            gatedRun("spend_tool", {}, () => {
              spendRan += 1;
              return "nope";
            }),
          (e: unknown) => {
            assert.equal(isCapgateError(e), true);
            assert.equal(spendRan, 0, "spend must not run offline");
            return true;
          },
        );
        assert.equal(ran, 1);
        assert.match(warnings.join("\n"), /CAPGATE_OFFLINE=POLICY/);
        const meter = JSON.parse(readFileSync(meterPath, "utf8")) as { spentUsd: number };
        assert.equal(meter.spentUsd, 0.01);
      },
    );
  } finally {
    console.error = original;
    await mock.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("README and quickstart publish the fail-closed matrix", () => {
  for (const file of ["README.md", "docs/mvp-quickstart.md"]) {
    const text = readFileSync(join(root, file), "utf8");
    assert.match(text, /\| Situation \| Tool runs \| Charged \| Agent sees \|/);
    for (const row of [
      "cloud unreachable",
      "401",
      "429",
      "5xx",
      "kill switch",
      "cap",
      "unknown tool",
    ]) {
      assert.match(text, new RegExp(`\\| ${row} \\|`));
    }
  }
});

test("runDoctor reports an old Node and a 401 as misconfigured", async () => {
  const old = await runDoctor({
    env: { CAPGATE_API_URL: undefined, CAPGATE_POLICY: join(root, "policy.example.yaml"), CAPGATE_METER: join(tmpdir(), "unused", "meter.json") },
    nodeVersion: "18.19.0",
    stdout: () => {},
  });
  assert.equal(old.code, 2);
  assert.match(old.stdout, /verdict: misconfigured/);
  assert.match(old.stdout, /Fix: install Node.js >= 20/);

  const dir = mkdtempSync(join(tmpdir(), "capgate-doctor-401-"));
  const server = createServer((_req, res) => {
    res.writeHead(401, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "unauthorized" }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  try {
    const auth = await runDoctor({
      env: {
        CAPGATE_API_URL: `http://127.0.0.1:${address.port}`,
        CAPGATE_API_KEY: "bad",
        CAPGATE_POLICY: join(root, "policy.example.yaml"),
        CAPGATE_METER: join(dir, "meter.json"),
        CAPGATE_HTTP_TIMEOUT_MS: "1000",
        CAPGATE_HTTP_RETRY_BASE_MS: "0",
      },
      nodeVersion: "22.14.0",
      stdout: () => {},
    });
    assert.equal(auth.code, 2);
    assert.match(auth.stdout, /Fix: set CAPGATE_API_KEY to an active key/);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())));
    rmSync(dir, { recursive: true, force: true });
  }
});

test("package.json exposes npm run doctor", () => {
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { scripts?: Record<string, string> };
  assert.match(pkg.scripts?.doctor ?? "", /doctor/);
});

function runCli(args: string[], env: Record<string, string | undefined>): Promise<{ code: number; stdout: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [join(root, "dist", "cli.js"), ...args], {
      env: { ...process.env, ...env },
      cwd: root,
    });
    let stdout = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code: code ?? 1, stdout }));
  });
}

test("capgate doctor is healthy in local mode and unreachable without a control plane", async () => {
  const dir = mkdtempSync(join(tmpdir(), "capgate-doctor-cli-"));
  const policyPath = join(dir, "policy.yaml");
  writeFileSync(
    policyPath,
    "dailySpendCapUsd: 5\nkilled: false\ntools:\n  safe_tool:\n    risk: low\n    costUsd: 0.01\n",
  );
  const baseEnv = {
    CAPGATE_POLICY: policyPath,
    CAPGATE_METER: join(dir, "meter.json"),
    CAPGATE_OFFLINE: "",
    CAPGATE_HTTP_TIMEOUT_MS: "300",
    CAPGATE_HTTP_RETRY_BASE_MS: "0",
  };
  try {
    const healthy = await runCli(["doctor"], { ...baseEnv, CAPGATE_API_URL: "" });
    assert.equal(healthy.code, 0);
    assert.match(healthy.stdout, /verdict: healthy/);
    assert.match(healthy.stdout, /mode: local/);

    const down = await runCli(["doctor"], { ...baseEnv, CAPGATE_API_URL: "http://127.0.0.1:1" });
    assert.equal(down.code, 3);
    assert.match(down.stdout, /verdict: unreachable/);
    assert.match(down.stdout, /Fix: confirm CAPGATE_API_URL points at a running control plane/);

    const badPolicy = await runCli(["doctor"], { ...baseEnv, CAPGATE_API_URL: "", CAPGATE_POLICY: join(dir, "missing.yaml") });
    assert.equal(badPolicy.code, 2);
    assert.match(badPolicy.stdout, /verdict: misconfigured/);
    assert.match(badPolicy.stdout, /Fix: correct the policy file/);

    writeFileSync(join(dir, "not-a-dir"), "x");
    const badMeter = await runCli(["doctor"], {
      ...baseEnv,
      CAPGATE_API_URL: "",
      CAPGATE_METER: join(dir, "not-a-dir", "meter.json"),
    });
    assert.equal(badMeter.code, 2);
    assert.match(badMeter.stdout, /Fix: make the meter directory writable/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
