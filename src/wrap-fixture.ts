#!/usr/bin/env node
/**
 * Test-only upstream MCP server for CAP-101.
 *
 * It exposes a tiny tool set over stdio and appends every received `tools/call` to the JSONL
 * file in `WRAP_FIXTURE_LOG`, so a test can assert what actually reached the upstream. The same
 * file is written by the mock control plane in `wrap.test.ts`, which makes cross-process ordering
 * observable: append order is causal order.
 */
import { appendFileSync } from "node:fs";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";

const LOG_PATH = process.env.WRAP_FIXTURE_LOG;
/** Larger than the SDK's default 10 MB read buffer, so a proxy that forgets maxBufferSize fails. */
export const BIG_BYTES = 12 * 1024 * 1024;

function record(event: string): void {
  if (LOG_PATH) appendFileSync(LOG_PATH, `${JSON.stringify({ event })}\n`);
}

const TOOLS = [
  {
    name: "echo",
    description: "Echo the message back.",
    inputSchema: {
      type: "object" as const,
      properties: { message: { type: "string" } },
      required: ["message"],
    },
  },
  {
    name: "big",
    description: "Return a large text payload.",
    inputSchema: {
      type: "object" as const,
      properties: { size: { type: "number" } },
    },
  },
  {
    name: "boom",
    description: "Return a tool-level error (isError).",
    inputSchema: { type: "object" as const, properties: {} },
  },
  {
    name: "crash",
    description: "Kill the upstream process before answering.",
    inputSchema: { type: "object" as const, properties: {} },
  },
];

const server = new Server(
  { name: "capgate-wrap-fixture", version: "0.0.0" },
  { capabilities: { tools: {} } },
);

server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }));

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const name = request.params.name;
  const args = (request.params.arguments ?? {}) as Record<string, unknown>;
  record(`upstream:${name}`);

  switch (name) {
    case "echo":
      return {
        content: [{ type: "text" as const, text: `echo:${String(args.message ?? "")}` }],
        _meta: { fixture: "echo" },
      };
    case "big": {
      const size = typeof args.size === "number" ? args.size : BIG_BYTES;
      return { content: [{ type: "text" as const, text: "x".repeat(size) }] };
    }
    case "boom":
      return {
        content: [{ type: "text" as const, text: "boom: upstream tool failed" }],
        isError: true,
      };
    case "crash":
      process.exit(1);
    default:
      throw new Error(`unknown fixture tool: ${name}`);
  }
});

await server.connect(new StdioServerTransport());
console.error("[fixture] ready");
