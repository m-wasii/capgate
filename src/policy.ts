import { createHash } from "node:crypto";

export type Risk = "low" | "spend" | "send" | "delete" | "pii";

/** Integer micro-USD per dollar. Money arithmetic never leaves `BigInt` until the boundary. */
export const MICROS_PER_USD = 1_000_000;
/** Largest single-argument value we will price. 1e9 USD * 1e6 = 1e15 < 2^53. */
export const MAX_COST_ARG_USD = 1_000_000_000;

const MAX_MICROS = BigInt(MAX_COST_ARG_USD) * BigInt(MICROS_PER_USD);
const PCT_ONE = BigInt(MICROS_PER_USD);

/**
 * Declarative per-call price. `percent` scales with a top-level numeric argument;
 * `fixed` is a constant. Both are optional: a tool with no `cost` uses `costUsd`.
 */
export type CostSpec =
  | { kind: "fixed"; usd: number | string }
  | {
      kind: "percent";
      /** Top-level argument name, own property only. `pct` is a fraction: 0.02 = 2%. */
      arg: string;
      pct: number | string;
      floorUsd?: number | string;
      maxUsd?: number | string;
    };

export interface ToolPolicy {
  risk: Risk;
  /** Authoritative when `cost` is absent; must equal the minimum charge when it is present. */
  costUsd: number;
  cost?: CostSpec;
  /** The tool promises token usage; a silent run is audited as `usage_missing`. */
  tokenMetered?: boolean;
}

export interface Policy {
  dailySpendCapUsd: number;
  killed: boolean;
  tools: Record<string, ToolPolicy>;
  /** Token rate card. Absent means no token can be priced; the action cost is unchanged. */
  pricing?: PricingPolicy;
}

export type UsageSource = "tool" | "proxy" | "client";

export interface Usage {
  model: string;
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens?: number;
  provider?: string;
  source?: UsageSource;
}

export interface ModelPricing {
  inputPerMTokUsd: number | string;
  outputPerMTokUsd: number | string;
  cachedInputPerMTokUsd?: number | string;
}

export interface PricingPolicy {
  models: Record<string, ModelPricing>;
  maxTokenCostUsdPerCall?: number | string;
}

export type UsagePricing =
  | { kind: "priced"; tokenCostUsd: number }
  | { kind: "clamped"; tokenCostUsd: number; uncappedCostUsd: number }
  | { kind: "missing" }
  | { kind: "unknown_model"; model: string }
  | { kind: "rejected"; reason: string };

/** A claim above this many tokens in one field is not credible and is rejected, not priced. */
export const MAX_TOKENS_PER_CALL = 10_000_000;
/** Frozen wire key for result `_meta`; see docs/usage-reporting.md. */
export const USAGE_META_KEY = "dev.capgate/usage";

const MAX_MODEL_NAME = 128;
const USAGE_SOURCES = new Set<string>(["tool", "proxy", "client"]);
const FORBIDDEN_MODEL_NAMES = new Set(["__proto__", "constructor", "prototype"]);
const MODEL_CARD_KEYS = new Set(["inputPerMTokUsd", "outputPerMTokUsd", "cachedInputPerMTokUsd"]);

/**
 * Validate a token rate card at policy load. Strict on purpose: a typo'd key or a missing
 * output rate would otherwise under-bill every call that uses the card.
 */
export function validatePricingPolicy(pricing: PricingPolicy): void {
  if (pricing === null || typeof pricing !== "object" || Array.isArray(pricing)) {
    throw new InvalidCostError("pricing must be an object");
  }
  for (const key of Object.keys(pricing)) {
    if (key !== "models" && key !== "maxTokenCostUsdPerCall") {
      throw new InvalidCostError(`pricing has an unknown key ${JSON.stringify(key)}`);
    }
  }
  const { models } = pricing;
  if (models === null || typeof models !== "object" || Array.isArray(models)) {
    throw new InvalidCostError("pricing.models must be an object keyed by model name");
  }
  if (pricing.maxTokenCostUsdPerCall !== undefined) {
    microsFromDecimal(pricing.maxTokenCostUsdPerCall, "pricing.maxTokenCostUsdPerCall");
  }
  for (const [model, card] of Object.entries(models)) {
    if (typeof model !== "string" || model.length === 0 || model.length > MAX_MODEL_NAME) {
      throw new InvalidCostError(`pricing.models has an invalid model name ${JSON.stringify(model)}`);
    }
    if (FORBIDDEN_MODEL_NAMES.has(model)) {
      throw new InvalidCostError(`pricing.models model name ${JSON.stringify(model)} is reserved`);
    }
    if (card === null || typeof card !== "object" || Array.isArray(card)) {
      throw new InvalidCostError(`pricing.models[${JSON.stringify(model)}] must be an object`);
    }
    for (const key of Object.keys(card)) {
      if (!MODEL_CARD_KEYS.has(key)) {
        throw new InvalidCostError(
          `pricing.models[${JSON.stringify(model)}] has an unknown key ${JSON.stringify(key)}`,
        );
      }
    }
    const label = `pricing.models[${JSON.stringify(model)}]`;
    microsFromDecimal(card.inputPerMTokUsd, `${label}.inputPerMTokUsd`);
    microsFromDecimal(card.outputPerMTokUsd, `${label}.outputPerMTokUsd`);
    if (card.cachedInputPerMTokUsd !== undefined) {
      microsFromDecimal(card.cachedInputPerMTokUsd, `${label}.cachedInputPerMTokUsd`);
    }
  }
}

function tokenRejection(value: unknown, label: string): string | undefined {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || value > MAX_TOKENS_PER_CALL) {
    return `${label} must be an integer in 0..${MAX_TOKENS_PER_CALL}`;
  }
  return undefined;
}

/**
 * Price a usage claim from the wire against a rate card, in integer micro-USD with half-up
 * rounding. Pure and total: malformed usage metadata yields a `rejected` outcome, never a throw.
 * Only a malformed rate card (operator error, caught at load) throws `InvalidCostError`.
 *
 * `inputTokens` is the total input; `cachedInputTokens` is the subset served from cache.
 */
export function priceUsage(
  usage: Usage | null | undefined,
  pricing: PricingPolicy | undefined,
): UsagePricing {
  if (usage === null || usage === undefined) return { kind: "missing" };
  if (typeof usage !== "object" || Array.isArray(usage)) {
    return { kind: "rejected", reason: "usage must be an object" };
  }

  const claim = usage as Partial<Usage>;
  const { model } = claim;
  if (
    typeof model !== "string" ||
    model.length === 0 ||
    model.length > MAX_MODEL_NAME ||
    FORBIDDEN_MODEL_NAMES.has(model)
  ) {
    return { kind: "rejected", reason: `model must be a non-empty name of at most ${MAX_MODEL_NAME} characters` };
  }

  const badInput = tokenRejection(claim.inputTokens, "inputTokens");
  if (badInput) return { kind: "rejected", reason: badInput };
  const badOutput = tokenRejection(claim.outputTokens, "outputTokens");
  if (badOutput) return { kind: "rejected", reason: badOutput };

  const inputTokens = claim.inputTokens as number;
  let cachedInputTokens = 0;
  if (claim.cachedInputTokens !== undefined) {
    const badCached = tokenRejection(claim.cachedInputTokens, "cachedInputTokens");
    if (badCached) return { kind: "rejected", reason: badCached };
    cachedInputTokens = claim.cachedInputTokens as number;
    if (cachedInputTokens > inputTokens) {
      return { kind: "rejected", reason: "cachedInputTokens cannot exceed inputTokens" };
    }
  }
  if (claim.provider !== undefined && typeof claim.provider !== "string") {
    return { kind: "rejected", reason: "provider must be a string" };
  }
  if (claim.source !== undefined && !USAGE_SOURCES.has(String(claim.source))) {
    return { kind: "rejected", reason: "source must be tool, proxy, or client" };
  }

  // No rate card at all is not "free": the model is simply unpriced.
  if (pricing === undefined) return { kind: "unknown_model", model };
  validatePricingPolicy(pricing);
  if (!Object.hasOwn(pricing.models, model)) return { kind: "unknown_model", model };

  const card = pricing.models[model];
  const label = `pricing.models[${JSON.stringify(model)}]`;
  const inputMicros = microsFromDecimal(card.inputPerMTokUsd, `${label}.inputPerMTokUsd`);
  const outputMicros = microsFromDecimal(card.outputPerMTokUsd, `${label}.outputPerMTokUsd`);
  // No cached rate configured means cached tokens bill at the full input rate, never cheaper.
  const cachedMicros =
    card.cachedInputPerMTokUsd === undefined
      ? inputMicros
      : microsFromDecimal(card.cachedInputPerMTokUsd, `${label}.cachedInputPerMTokUsd`);

  // Rates are micro-USD per million tokens, so the sum divides by 1e6 and rounds half-up.
  const totalMicros =
    BigInt(inputTokens - cachedInputTokens) * inputMicros +
    BigInt(cachedInputTokens) * cachedMicros +
    BigInt(claim.outputTokens as number) * outputMicros;
  const tokenMicros = (totalMicros + 500_000n) / 1_000_000n;

  const maxMicros =
    pricing.maxTokenCostUsdPerCall === undefined
      ? undefined
      : microsFromDecimal(pricing.maxTokenCostUsdPerCall, "pricing.maxTokenCostUsdPerCall");

  if (maxMicros !== undefined && tokenMicros > maxMicros) {
    return {
      kind: "clamped",
      tokenCostUsd: Number(maxMicros) / MICROS_PER_USD,
      uncappedCostUsd: Number(tokenMicros) / MICROS_PER_USD,
    };
  }
  return { kind: "priced", tokenCostUsd: Number(tokenMicros) / MICROS_PER_USD };
}

export interface Meter {
  day: string;
  spentUsd: number;
}

export type Decision =
  | { allow: true; costUsd: number }
  | {
      allow: false;
      reason: "killed" | "unknown_tool" | "cap" | "needs_approval" | "invalid_cost";
    };

/** A cost that cannot be derived from the args. Always blocks; never charges zero silently. */
export class InvalidCostError extends Error {
  readonly code = "invalid_cost";
  constructor(message: string) {
    super(message);
    this.name = "InvalidCostError";
  }
}

const DECIMAL = /^\+?(\d+)(?:\.(\d*))?(?:[eE]([+-]?\d+))?$/;
const ARG_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const FORBIDDEN_ARG_NAMES = new Set(["__proto__", "constructor", "prototype"]);

/** Parse a non-negative number or decimal string into integer micro-USD, rounding half-up. */
function microsFromDecimal(value: unknown, label: string): bigint {
  let text: string;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new InvalidCostError(`${label} must be a finite number`);
    if (value < 0) throw new InvalidCostError(`${label} must be >= 0`);
    text = value.toString();
  } else if (typeof value === "string") {
    text = value.trim();
    if (text.startsWith("-")) throw new InvalidCostError(`${label} must be >= 0`);
  } else {
    throw new InvalidCostError(`${label} must be a number, got ${typeof value}`);
  }

  const match = DECIMAL.exec(text);
  if (!match) throw new InvalidCostError(`${label} is not a decimal number: ${JSON.stringify(value)}`);

  const over = () => new InvalidCostError(`${label} exceeds the maximum of ${MAX_COST_ARG_USD} USD`);
  const fraction = match[2] ?? "";
  const exponent = match[3] === undefined ? 0 : Number(match[3]);
  if (!Number.isSafeInteger(exponent)) throw new InvalidCostError(`${label} exponent is out of range`);

  const digits = BigInt(match[1] + fraction);
  if (digits === 0n) return 0n;

  const shift = exponent + 6 - fraction.length;
  const digitCount = digits.toString().length;
  let micros: bigint;
  if (shift >= 0) {
    // A positive power beyond 16 digits is already above MAX_MICROS (1e15); refuse before
    // materialising a giant BigInt from an attacker-controlled exponent.
    if (digitCount + shift > 16) throw over();
    micros = digits * 10n ** BigInt(shift);
  } else {
    const drop = -shift;
    // Strictly below 0.1 micro-USD rounds to zero; avoid a giant divisor.
    if (drop > digitCount) return 0n;
    const divisor = 10n ** BigInt(drop);
    const quotient = digits / divisor;
    micros = (digits % divisor) * 2n >= divisor ? quotient + 1n : quotient;
  }

  if (micros > MAX_MICROS) throw over();
  return micros;
}

function assertArgName(arg: unknown): asserts arg is string {
  if (typeof arg !== "string" || !ARG_NAME.test(arg) || FORBIDDEN_ARG_NAMES.has(arg)) {
    throw new InvalidCostError(
      `cost.arg must be a safe top-level argument name, got ${JSON.stringify(arg)}`,
    );
  }
}

/** Validate a spec without call args: shape, ranges, and floor/max ordering. */
export function validateCostSpec(spec: CostSpec): void {
  if (spec === null || typeof spec !== "object") throw new InvalidCostError("cost must be an object");

  if (spec.kind === "fixed") {
    microsFromDecimal(spec.usd, "cost.usd");
    return;
  }

  if (spec.kind === "percent") {
    assertArgName(spec.arg);
    const pct = microsFromDecimal(spec.pct, "cost.pct");
    if (pct <= 0n || pct > PCT_ONE) throw new InvalidCostError("cost.pct must satisfy 0 < pct <= 1");
    const floor = spec.floorUsd === undefined ? 0n : microsFromDecimal(spec.floorUsd, "cost.floorUsd");
    const max = spec.maxUsd === undefined ? MAX_MICROS : microsFromDecimal(spec.maxUsd, "cost.maxUsd");
    if (max < floor) throw new InvalidCostError("cost.maxUsd must be >= cost.floorUsd");
    return;
  }

  throw new InvalidCostError(`unknown cost.kind ${JSON.stringify((spec as { kind?: unknown }).kind)}`);
}

/** Validate one tool entry at policy load: spec shape and the `costUsd === minimum` invariant. */
export function validateToolPolicy(name: string, tool: ToolPolicy): void {
  if (tool === null || typeof tool !== "object") throw new Error(`tool ${name} must be an object`);
  if (tool.tokenMetered !== undefined && typeof tool.tokenMetered !== "boolean") {
    throw new Error(`tool ${name} tokenMetered must be a boolean`);
  }
  if (tool.cost === undefined) {
    microsFromDecimal(tool.costUsd, `tool ${name} costUsd`);
    return;
  }

  validateCostSpec(tool.cost);
  const minimum =
    tool.cost.kind === "fixed"
      ? microsFromDecimal(tool.cost.usd, `tool ${name} cost.usd`)
      : tool.cost.floorUsd === undefined
        ? 0n
        : microsFromDecimal(tool.cost.floorUsd, `tool ${name} cost.floorUsd`);
  const advertised = microsFromDecimal(tool.costUsd, `tool ${name} costUsd`);
  if (advertised !== minimum) {
    throw new Error(
      `tool ${name} costUsd (${tool.costUsd}) must equal the minimum charge of its cost spec`,
    );
  }
}

/**
 * The single source of truth for what a call costs, in integer micro-USD.
 * Throws `InvalidCostError` for a missing, non-numeric, non-finite, negative, or too-large
 * argument, and for a malformed spec.
 */
export function costMicroUsd(tool: ToolPolicy, args: Record<string, unknown> = {}): bigint {
  const spec = tool.cost;
  if (spec === undefined) return microsFromDecimal(tool.costUsd, "costUsd");

  validateCostSpec(spec);
  if (spec.kind === "fixed") return microsFromDecimal(spec.usd, "cost.usd");

  if (!Object.hasOwn(args, spec.arg)) {
    throw new InvalidCostError(`cost.arg "${spec.arg}" is missing from args`);
  }
  const amount = microsFromDecimal(args[spec.arg], `args.${spec.arg}`);
  const pct = microsFromDecimal(spec.pct, "cost.pct");
  const raw = (amount * pct + 500_000n) / 1_000_000n;
  const floor = spec.floorUsd === undefined ? 0n : microsFromDecimal(spec.floorUsd, "cost.floorUsd");
  const max = spec.maxUsd === undefined ? MAX_MICROS : microsFromDecimal(spec.maxUsd, "cost.maxUsd");
  return raw < floor ? floor : raw > max ? max : raw;
}

/** `costMicroUsd` at the wire boundary. The only place micros become a JS number. */
export function computeCost(tool: ToolPolicy, args: Record<string, unknown> = {}): number {
  return Number(costMicroUsd(tool, args)) / MICROS_PER_USD;
}

/** Deterministic JSON with sorted keys. Must stay byte-identical to the cloud's canonical form. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const obj = value as Record<string, unknown>;
  return `{${Object.keys(obj)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(obj[key])}`)
    .join(",")}}`;
}

/**
 * Approval identity: sha256 over the canonical args. Stable under key insertion order at every
 * nesting level, so an approval granted for one call cannot be redeemed with different args.
 */
export function hashArgs(args: unknown): string {
  return createHash("sha256").update(canonicalJson(args), "utf8").digest("hex");
}

/** Existing cloud name for `hashArgs`; keeps stored approvals comparable across the rename. */
export const hashApprovalArgs = hashArgs;

export function utcDay(now = new Date()): string {
  return now.toISOString().slice(0, 10);
}

export function rollMeter(meter: Meter, now = new Date()): Meter {
  const day = utcDay(now);
  if (meter.day !== day) return { day, spentUsd: 0 };
  return meter;
}

export function decide(
  policy: Policy,
  meter: Meter,
  toolName: string,
  now = new Date(),
  args: Record<string, unknown> = {},
): Decision {
  if (policy.killed) return { allow: false, reason: "killed" };
  if (!Object.hasOwn(policy.tools, toolName)) return { allow: false, reason: "unknown_tool" };
  const tool = policy.tools[toolName];

  let costUsd: number;
  try {
    costUsd = computeCost(tool, args);
  } catch (e) {
    if (e instanceof InvalidCostError) return { allow: false, reason: "invalid_cost" };
    throw e;
  }

  const rolled = rollMeter(meter, now);
  if (rolled.spentUsd + costUsd > policy.dailySpendCapUsd) return { allow: false, reason: "cap" };
  if (tool.risk !== "low") return { allow: false, reason: "needs_approval" };
  return { allow: true, costUsd };
}

export function applySpend(meter: Meter, costUsd: number, now = new Date()): Meter {
  const rolled = rollMeter(meter, now);
  return { day: rolled.day, spentUsd: Math.round((rolled.spentUsd + costUsd) * 1e6) / 1e6 };
}
