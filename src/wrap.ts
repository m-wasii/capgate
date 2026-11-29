/**
 * Transparent MCP proxy (CAP-101).
 *
 * Sits between an MCP client and an upstream MCP server: lists the upstream's tools, re-exposes
 * them under `<label>__<name>`, and gates every call through `gatedRun` before forwarding it.
 * Tool definitions are passed through verbatim so the agent sees the real schemas.
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  CompatibilityCallToolResultSchema,
  ListToolsRequestSchema,
  type CallToolResult,
  type Tool,
} from "@modelcontextprotocol/sdk/types.js";
import { approvalPendingContent, approvalStatus, ApprovalPendingError, gatedRun } from "./gate.js";
import { hashArgs } from "./policy.js";

/** The SDK's default read buffer is 10 MB; upstreams legitimately return larger payloads. */
const MAX_BUFFER_BYTES = 64 * 1024 * 1024;
const POLICY_ID = /^[A-Za-z0-9_-]{1,128}$/;
const DEFAULT_LABEL = "wrap";

const APPROVAL_STATUS_TOOL: Tool = {
  name: "capgate_approval_status",
  description: "Finish a gated call once its approval is decided. Reuses the original idempotency key.",
  inputSchema: {
    type: "object",
    properties: { approvalId: { type: "string" } },
    required: ["approvalId"],
  },
};

export interface WrapUpstream {
  command: string;
  args?: string[];
  /** Merged over the inherited environment (CapGate secrets are never forwarded). */
  env?: Record<string, string>;
}

export interface WrapOptions extends WrapUpstream {
  /** Prefix for policy ids. Defaults to `wrap`, so tools read `wrap__<name>`. */
  label?: string;
}

export interface WrapHandle {
  label: string;
  /** Policy id (`<label>__<name>`) to upstream tool name. */
  policyIds: Map<string, string>;
  /** Resolves once the downstream client disconnects and the upstream is shut down. */
  closed: Promise<void>;
  close(): Promise<void>;
}

export interface UpstreamSession {
  client: Client;
  transport: StdioClientTransport;
  tools: Tool[];
  close(): Promise<void>;
}

export function policyIdFor(label: string, toolName: string): string {
  return `${label}__${toolName}`;
}

/**
 * Map policy ids to upstream names. Refuses duplicates and ids outside the policy charset,
 * naming both sides so an operator can see exactly which upstream tools clash.
 */
export function buildToolMap(label: string, tools: Array<{ name: string }>): Map<string, string> {
  const map = new Map<string, string>();
  for (const tool of tools) {
    const id = policyIdFor(label, tool.name);
    if (!POLICY_ID.test(id)) {
      throw new Error(
        `capgate wrap: upstream tool "${tool.name}" produces an invalid policy id "${id}" (must match ${POLICY_ID})`,
      );
    }
    const previous = map.get(id);
    if (previous !== undefined) {
      throw new Error(
        `capgate wrap: tool name collision on policy id "${id}": upstream tools "${previous}" and "${tool.name}"`,
      );
    }
    map.set(id, tool.name);
  }
  return map;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** npm-style runners on Windows are `.cmd` shims that spawn() cannot execute without `cmd /c`. */
const WINDOWS_SHIMS = /^(npx|npm|pnpm|yarn|bunx|uvx)$/i;

function resolveSpawn(command: string, args: string[]): { command: string; args: string[] } {
  if (process.platform === "win32" && WINDOWS_SHIMS.test(command)) {
    return { command: process.env.ComSpec ?? "cmd.exe", args: ["/c", command, ...args] };
  }
  return { command, args };
}

/** Inherit the launch environment so upstream tokens work, minus every CapGate secret. */
function upstreamEnv(explicit?: Record<string, string>): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined || key.startsWith("CAPGATE_")) continue;
    env[key] = value;
  }
  return { ...env, ...explicit };
}

async function listAllTools(client: Client): Promise<Tool[]> {
  const tools: Tool[] = [];
  let cursor: string | undefined;
  do {
    const page = await client.listTools(cursor === undefined ? undefined : { cursor });
    tools.push(...(page.tools as Tool[]));
    cursor = page.nextCursor;
  } while (cursor !== undefined);
  return tools;
}

/** Spawn the upstream over stdio, connect the SDK client, and page through `tools/list`. */
export async function openUpstream(options: WrapUpstream): Promise<UpstreamSession> {
  const spawnSpec = resolveSpawn(options.command, options.args ?? []);
  const transport = new StdioClientTransport({
    command: spawnSpec.command,
    args: spawnSpec.args,
    env: upstreamEnv(options.env),
    stderr: "pipe",
    maxBufferSize: MAX_BUFFER_BYTES,
  });
  // Forward child stderr to ours instead of dropping it; an unconsumed pipe would fill and block.
  transport.stderr?.on("data", (chunk) => process.stderr.write(chunk));

  const client = new Client({ name: "capgate-wrap", version: "0.1.0" });
  try {
    await client.connect(transport);
  } catch (e) {
    await transport.close().catch(() => {});
    throw new Error(`capgate wrap: cannot start upstream "${options.command}": ${messageOf(e)}`);
  }

  try {
    const tools = (await listAllTools(client)).filter((tool) => {
      if (tool.execution?.taskSupport !== "required") return true;
      console.error(
        `[capgate] wrap: skipping "${tool.name}" — it requires task-based execution, which the proxy does not support`,
      );
      return false;
    });
    return { client, transport, tools, close: () => client.close() };
  } catch (e) {
    await client.close().catch(() => {});
    throw new Error(`capgate wrap: tools/list failed: ${messageOf(e)}`);
  }
}

class UpstreamToolError extends Error {
  constructor(readonly result: CallToolResult) {
    super("upstream tool returned isError");
    this.name = "UpstreamToolError";
  }
}

class UpstreamUnavailableError extends Error {
  constructor(detail: string) {
    super(detail);
    this.name = "UpstreamUnavailableError";
  }
}

function toolError(text: string): CallToolResult {
  return { content: [{ type: "text", text }], isError: true };
}

/**
 * Start the proxy: connect to the upstream, then serve the client over stdio on this process's
 * stdin/stdout. Resolves after the downstream transport is connected, so a caller can await it
 * before handing control of stdio to the client.
 */
export async function startWrapProxy(options: WrapOptions): Promise<WrapHandle> {
  const label = options.label ?? DEFAULT_LABEL;
  if (!process.env.CAPGATE_API_URL) {
    console.error(
      "[capgate] wrap: CAPGATE_API_URL is not set — `--wrap` needs a control plane to price proxied calls; without one most calls fail with unknown_tool",
    );
  }

  const session = await openUpstream(options);
  let policyIds: Map<string, string>;
  try {
    policyIds = buildToolMap(label, session.tools);
  } catch (e) {
    await session.close().catch(() => {});
    throw e;
  }

  let unavailable: Error | null = null;
  let rejectGone!: (error: Error) => void;
  const gone = new Promise<never>((_, reject) => {
    rejectGone = reject;
  });
  // Idle proxies have no call to reject; keep Node from treating the rejection as unhandled.
  gone.catch(() => {});

  const markUnavailable = (error: Error) => {
    if (unavailable !== null) return;
    unavailable = error;
    rejectGone(error);
  };

  // A closed transport must fail in-flight calls immediately (so they release) instead of
  // waiting for the SDK's request timeout.
  session.transport.onclose = () =>
    markUnavailable(new UpstreamUnavailableError("upstream transport closed"));
  session.transport.onerror = (e) => markUnavailable(e);

  async function forwardCall(
    upstreamName: string,
    args: Record<string, unknown>,
    meta: Record<string, unknown> | undefined,
  ): Promise<CallToolResult> {
    if (unavailable !== null) throw unavailable;
    let result: unknown;
    try {
      result = await Promise.race([
        session.client.callTool(
          meta === undefined
            ? { name: upstreamName, arguments: args }
            : { name: upstreamName, arguments: args, _meta: meta },
          CompatibilityCallToolResultSchema,
        ),
        gone,
      ]);
    } catch (e) {
      throw e instanceof UpstreamUnavailableError
        ? e
        : new UpstreamUnavailableError(messageOf(e));
    }
    const call = result as CallToolResult;
    // A tool-level error must not settle (no charge): throw so gatedRun releases, then return the
    // original result unchanged outside the gate.
    if (call.isError) throw new UpstreamToolError(call);
    return call;
  }

  /**
   * Identical in-flight calls (same policy id and args) share one authorize, one upstream frame,
   * and one settle. A client that retries before the first response arrives is not charged twice.
   */
  const inFlight = new Map<string, Promise<CallToolResult>>();

  function gatedCall(
    policyId: string,
    upstreamName: string,
    args: Record<string, unknown>,
    meta: Record<string, unknown> | undefined,
  ): Promise<CallToolResult> {
    const key = `${policyId}\u0000${hashArgs(args)}`;
    const existing = inFlight.get(key);
    if (existing !== undefined) return existing;

    const promise = (async () => {
      try {
        return await gatedRun(policyId, args, () => forwardCall(upstreamName, args, meta));
      } catch (e) {
        if (e instanceof UpstreamToolError) return e.result;
        if (e instanceof UpstreamUnavailableError) {
          return toolError(`upstream_unavailable: ${e.message}`);
        }
        if (e instanceof ApprovalPendingError) return approvalPendingContent(e);
        return toolError(messageOf(e));
      }
    })().finally(() => {
      inFlight.delete(key);
    });
    inFlight.set(key, promise);
    return promise;
  }

  const server = new Server(
    { name: `capgate-wrap-${label}`, version: "0.1.0" },
    { capabilities: { tools: {} } },
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [
      ...session.tools.map((tool) => ({ ...tool, name: policyIdFor(label, tool.name) })),
      APPROVAL_STATUS_TOOL,
    ],
  }));

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, _meta } = request.params;
    const args = (request.params.arguments ?? {}) as Record<string, unknown>;
    if (name === "capgate_approval_status") {
      const approvalId = args.approvalId;
      if (typeof approvalId !== "string" || approvalId.length === 0) {
        return toolError("capgate_approval_status requires approvalId");
      }
      return approvalStatus(approvalId);
    }
    const upstreamName = policyIds.get(name);
    if (upstreamName === undefined) return toolError(`capgate blocked: unknown_tool (${name})`);
    if (unavailable !== null) return toolError(`upstream_unavailable: ${unavailable.message}`);
    return gatedCall(name, upstreamName, args, _meta);
  });

  const downstream = new StdioServerTransport();
  let resolveClosed!: () => void;
  const closed = new Promise<void>((resolve) => {
    resolveClosed = resolve;
  });
  let closing = false;

  async function close(): Promise<void> {
    if (closing) return;
    closing = true;
    await session.close().catch(() => {});
    resolveClosed();
  }

  server.onclose = () => {
    console.error("[capgate] wrap: downstream closed; stopping upstream");
    void close();
  };
  const onSignal = () => {
    void close().then(() => process.exit(0));
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  // A client that closes our stdin has gone away; never leave the upstream orphaned.
  process.stdin.once("end", () => void close());
  process.stdin.once("close", () => void close());

  await server.connect(downstream);
  console.error(
    `[capgate] wrap: exposing ${policyIds.size} tool(s) from "${options.command}" as "${label}__*"`,
  );

  return { label, policyIds, closed, close };
}

/**
 * Parse `--label <label>` plus the upstream command. A single argument containing whitespace
 * (`--wrap "npx @scope/server"`) is split on whitespace; use `--` to pass tokens verbatim
 * (including paths with spaces or arguments that look like flags).
 */
export function parseWrapArgv(argv: string[]): {
  label?: string;
  command: string;
  args: string[];
} {
  const rest = [...argv];
  let label: string | undefined;
  // `--label` is a proxy flag only before the `--` separator; after it, it belongs to the upstream.
  const separatorBefore = rest.indexOf("--");
  const optionEnd = separatorBefore === -1 ? rest.length : separatorBefore;
  const labelIndex = optionEnd === 0 ? -1 : rest.lastIndexOf("--label", optionEnd - 1);
  if (labelIndex !== -1) {
    label = rest[labelIndex + 1];
    if (!label) throw new Error("capgate wrap: --label requires a value");
    rest.splice(labelIndex, 2);
  }

  const separator = rest.indexOf("--");
  let tokens: string[];
  if (separator !== -1) tokens = rest.slice(separator + 1);
  else if (rest.length === 1 && /\s/.test(rest[0])) tokens = rest[0].trim().split(/\s+/);
  else tokens = rest;

  if (tokens.length === 0) throw new Error("capgate wrap: missing upstream command");
  const [command, ...args] = tokens;
  return { label, command, args };
}

/** Entry point used by `dist/index.js --wrap …` and `capgate wrap …`. */
export async function runWrapFromArgv(argv: string[]): Promise<void> {
  const parsed = parseWrapArgv(argv);
  const handle = await startWrapProxy(parsed);
  await handle.closed;
}
