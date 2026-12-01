import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { CapgateError } from "./errors.js";
import { reportTelemetry, telemetryBundle } from "./telemetry.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const pkgVersion = (JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { version: string }).version;

const TOOL_NAME = "capgate_demo_refund";
const ARGS_TOKEN = "ord_secret_91";
const POLICY_TOKEN = "dailySpendCapUsd-secret";
const PATH_TOKEN = "C:\\Users\\Murta\\Projects\\capgate\\secret-policy.yaml";
const ENV_TOKEN = "sk_live_cap91_secret";

interface Hit {
  method: string;
  url: string;
  body: string;
  headers: string;
}

interface Mock {
  url: string;
  hits: Hit[];
  connections: number;
  close: () => Promise<void>;
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

async function startMock(): Promise<Mock> {
  const hits: Hit[] = [];
  let connections = 0;
  const server: Server = createServer(async (req, res) => {
    const body = await readBody(req);
    hits.push({
      method: req.method ?? "",
      url: req.url ?? "",
      body,
      headers: JSON.stringify(req.headers),
    });
    res.writeHead(204);
    res.end();
  });
  server.on("connection", () => {
    connections += 1;
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  return {
    url: `http://127.0.0.1:${address.port}/telemetry`,
    hits,
    get connections() {
      return connections;
    },
    close: () =>
      new Promise((resolve, reject) => {
        server.closeAllConnections();
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  };
}

async function withEnv(patch: Record<string, string | undefined>, fn: () => Promise<void>): Promise<void> {
  const saved = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(patch)) {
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

function leaked(payload: string): string | undefined {
  for (const secret of [TOOL_NAME, ARGS_TOKEN, POLICY_TOKEN, PATH_TOKEN, ENV_TOKEN, "telemetry.test"]) {
    if (payload.includes(secret)) return secret;
  }
  return undefined;
}

function secretError(): CapgateError {
  return new CapgateError({
    kind: "http",
    code: "unauthorized",
    message: `tool ${TOOL_NAME} args={"orderId":"${ARGS_TOKEN}"} policy ${POLICY_TOKEN} path ${PATH_TOKEN} env ${ENV_TOKEN}`,
  });
}

test("telemetry stays silent unless both env vars are set, then posts one safe bundle", async () => {
  const mock = await startMock();
  const original = globalThis.fetch;
  const fetches: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    fetches.push(String(input));
    return original(input, init);
  }) as typeof fetch;
  try {
    const error = secretError();
    await withEnv({ CAPGATE_TELEMETRY: undefined, CAPGATE_TELEMETRY_URL: undefined }, async () => {
      await reportTelemetry(error);
    });
    assert.equal(fetches.length, 0, "both unset must not call fetch");
    assert.equal(mock.hits.length, 0);
    assert.equal(mock.connections, 0);

    await withEnv({ CAPGATE_TELEMETRY: "1", CAPGATE_TELEMETRY_URL: undefined }, async () => {
      await reportTelemetry(error);
    });
    await withEnv({ CAPGATE_TELEMETRY: undefined, CAPGATE_TELEMETRY_URL: mock.url }, async () => {
      await reportTelemetry(error);
    });
    assert.equal(fetches.length, 0, "only one env var must not call fetch");
    assert.equal(mock.hits.length, 0);
    assert.equal(mock.connections, 0);

    await withEnv({ CAPGATE_TELEMETRY: "1", CAPGATE_TELEMETRY_URL: mock.url }, async () => {
      await reportTelemetry(error);
    });
    assert.equal(mock.hits.length, 1, "both set must post exactly once");
    assert.equal(fetches.length, 1);
    const hit = mock.hits[0];
    assert.equal(hit.method, "POST");
    assert.equal(hit.url, "/telemetry");
    const secret = leaked(`${hit.body}\n${hit.headers}\n${hit.url}`);
    assert.equal(secret, undefined, `payload leaked ${secret ?? ""}`);
    const posted = JSON.parse(hit.body) as { errorClass?: string; version?: string };
    assert.deepEqual(posted, { errorClass: "CapgateError", version: pkgVersion });
    assert.deepEqual(posted, telemetryBundle(error));
    assert.deepEqual(Object.keys(posted).sort(), ["errorClass", "version"]);
  } finally {
    globalThis.fetch = original;
    await mock.close();
  }
});

const POLICY = `dailySpendCapUsd: 5
killed: false
tools:
  safe_tool:
    risk: low
    costUsd: 0.01
`;

function runDoctor(args: string[], env: NodeJS.ProcessEnv): Promise<{ code: number; stdout: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [join(root, "dist", "cli.js"), ...args], {
      env,
      cwd: root,
    });
    let stdout = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code: code ?? 1, stdout }));
  });
}

test("capgate doctor --report prints the bundle and does not connect when telemetry is unset", async () => {
  const mock = await startMock();
  const dir = mkdtempSync(join(tmpdir(), "capgate-telemetry-"));
  const policyPath = join(dir, "policy.yaml");
  writeFileSync(policyPath, POLICY);
  const base: NodeJS.ProcessEnv = { ...process.env };
  delete base.CAPGATE_TELEMETRY;
  delete base.CAPGATE_TELEMETRY_URL;
  delete base.CAPGATE_API_URL;
  base.CAPGATE_POLICY = policyPath;
  base.CAPGATE_METER = join(dir, "meter.json");
  base.CAPGATE_OFFLINE = "";
  try {
    const unset = await runDoctor(["doctor", "--report"], base);
    assert.equal(unset.code, 0);
    assert.match(unset.stdout, /verdict: healthy/);
    const lines = unset.stdout.split(/\r?\n/).filter((line) => line.includes("\"errorClass\""));
    assert.equal(lines.length, 1);
    const printed = JSON.parse(lines[0]) as { errorClass?: string; version?: string };
    assert.deepEqual(printed, { errorClass: "none", version: pkgVersion });
    assert.deepEqual(printed, telemetryBundle(undefined));
    assert.equal(mock.hits.length, 0);
    assert.equal(mock.connections, 0);

    const urlOnly = await runDoctor(["doctor", "--report"], { ...base, CAPGATE_TELEMETRY_URL: mock.url });
    assert.equal(urlOnly.code, 0);
    assert.match(urlOnly.stdout, /"errorClass":"none"/);
    assert.equal(mock.hits.length, 0, "telemetry URL without CAPGATE_TELEMETRY=1 must not connect");
    assert.equal(mock.connections, 0);
  } finally {
    await mock.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
