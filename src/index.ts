#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { readCapgateStatus } from "./doctor.js";
import { registerApprovalStatusTool, registerGatedTool } from "./gate.js";

// Transparent proxy mode: `--wrap <command>` hands stdio to the upstream server behind the gate.
const wrapIndex = process.argv.indexOf("--wrap");
if (wrapIndex !== -1) {
  const { runWrapFromArgv } = await import("./wrap.js");
  await runWrapFromArgv(process.argv.slice(wrapIndex + 1));
  process.exit(0);
}

const server = new McpServer({ name: "capgate", version: "0.1.0" });

registerApprovalStatusTool(server);

server.tool("capgate_status", "Show Capgate kill switch, daily cap, and spend so far.", {}, async () => {
  const status = await readCapgateStatus();
  return { content: [{ type: "text", text: JSON.stringify(status, null, 2) }] };
});

registerGatedTool(
  server,
  "capgate_demo_search",
  "Low-risk demo tool. Auto-allows under the daily spend cap.",
  { query: z.string() },
  ({ query }) => JSON.stringify({ ok: true, results: [`fake hit for: ${query}`] }),
);

registerGatedTool(
  server,
  "capgate_demo_refund",
  "High-risk demo tool (spend). Requires cloud approval, or CAPGATE_LOCAL_APPROVE=1 locally.",
  { orderId: z.string(), amountUsd: z.number() },
  ({ orderId, amountUsd }) => JSON.stringify({ ok: true, refunded: { orderId, amountUsd } }),
);

registerGatedTool(
  server,
  "capgate_dogfood_ping",
  "Non-demo dogfood stub: read-only echo behind the same gate as real tools.",
  { message: z.string().optional() },
  ({ message }) =>
    JSON.stringify({
      ok: true,
      tool: "capgate_dogfood_ping",
      echoed: message ?? "pong",
      at: new Date().toISOString(),
    }),
);

const transport = new StdioServerTransport();
await server.connect(transport);
console.error("capgate mcp on stdio");