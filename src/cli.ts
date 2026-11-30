#!/usr/bin/env node
/**
 * `capgate` CLI (CAP-101): discover an upstream MCP server's tools and print a policy for the
 * transparent proxy, or run the proxy itself.
 */
import { stringify } from "yaml";
import { buildToolMap, openUpstream, parseWrapArgv, runWrapFromArgv } from "./wrap.js";

/** Unclassified tools must price above zero: `risk: spend` requires a `costUsd`. */
const DEFAULT_WRAP_COST_USD = 0.01;
const DEFAULT_DAILY_CAP_USD = 5;

const USAGE = `capgate <command>

Commands:
  doctor
      Check Node, control-plane reachability, auth, policy, meter, and the resolved mode.
  wrap [--print-policy] [--label <label>] -- <command> [args...]
      Run a transparent Capgate proxy in front of an upstream MCP server over stdio.
        --print-policy   print a YAML policy for every discovered tool, then exit
        --label <label>  policy id prefix (default: wrap), so tools become <label>__<tool>

Examples:
  capgate wrap --label github -- npx @modelcontextprotocol/server-github
  capgate wrap --print-policy --label github -- npx @modelcontextprotocol/server-github
`;

async function printPolicy(argv: string[]): Promise<void> {
  const parsed = parseWrapArgv(argv);
  const label = parsed.label ?? "wrap";
  const upstream = await openUpstream(parsed);
  try {
    const policyIds = buildToolMap(label, upstream.tools);
    // Every tool starts at `risk: spend` until an operator classifies it: unknown tools must
    // require approval, never silently allow.
    const tools = Object.fromEntries(
      [...policyIds.keys()].map((id) => [id, { risk: "spend", costUsd: DEFAULT_WRAP_COST_USD }]),
    );
    const doc = { dailySpendCapUsd: DEFAULT_DAILY_CAP_USD, killed: false, tools };
    process.stdout.write(stringify(doc));
    console.error(
      `[capgate] wrap: printed policy for ${policyIds.size} tool(s) from "${parsed.command}"`,
    );
  } finally {
    await upstream.close().catch(() => {});
  }
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  if (argv[0] === "doctor") {
    const { runDoctor } = await import("./doctor.js");
    const report = await runDoctor({
      env: process.env,
      nodeVersion: process.versions.node,
      stdout: (line) => process.stdout.write(`${line}\n`),
    });
    process.exitCode = report.code;
    return;
  }
  if (argv[0] !== "wrap") {
    process.stderr.write(USAGE);
    if (argv.length !== 0 && argv[0] !== "--help" && argv[0] !== "-h") process.exitCode = 1;
    return;
  }

  const rest = argv.slice(1);
  const separator = rest.indexOf("--");
  const printIndex = rest.indexOf("--print-policy");
  if (printIndex !== -1 && (separator === -1 || printIndex < separator)) {
    rest.splice(printIndex, 1);
    await printPolicy(rest);
    return;
  }

  await runWrapFromArgv(rest);
  process.exit(0);
}

await main();
