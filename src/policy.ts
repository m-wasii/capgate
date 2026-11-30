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
  /**
   * When `CAPGATE_OFFLINE=POLICY` and the control plane is unreachable, a `low` risk tool
   * may run on the local YAML. Ignored for spend, send, delete, and pii.
   */
  offlineSafe?: boolean;
}

/** A full-string glob. `*` is the only wildcard; the pattern is never compiled. */
export interface PatternRule extends ToolPolicy {
  match: string;
}

export interface PolicyDefaults {
  /** `"deny"` is today's unknown_tool. A tool policy prices every name that nothing else matched. */
  unknownTool: "deny" | ToolPolicy;
}

export type BudgetWindow = "day" | "month";
/** `all`, `tool:<name>`, or `key:<id>`. Unknown prefixes are skipped at decide time. */
export type BudgetScope = "all" | `tool:${string}` | `key:${string}`;

export interface BudgetSpec {
  scope: BudgetScope;
  window: BudgetWindow;
  capUsd: number;
}

export interface Policy {
  /** Sugar for `{ scope: "all", window: "day" }`. Always evaluated, even when `budgets` is set. */
  dailySpendCapUsd: number;
  /** Extra caps. The applicable budget with the smallest remaining headroom binds. */
  budgets?: BudgetSpec[];
  killed: boolean;
  tools: Record<string, ToolPolicy>;
  /** Token rate card. Absent means no token can be priced; the action cost is unchanged. */
  pricing?: PricingPolicy;
  /** Checked after an exact name misses. Longer literal wins; equal length keeps the earlier rule. */
  patterns?: PatternRule[];
  defaults?: PolicyDefaults;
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
  /** Authoritative all/day counter. Cloud and CAP-60 clients send this shape. */
  day: string;
  spentUsd: number;
  /**
   * Other windows. Keys: `month:YYYY-MM`, `tool:<name>|day:YYYY-MM-DD`,
   * `tool:<name>|month:YYYY-MM`, `key:<id>|day:YYYY-MM-DD`, `key:<id>|month:YYYY-MM`.
   */
  windows?: Record<string, number>;
}

export interface BudgetHit {
  scope: string;
  window: BudgetWindow;
  capUsd: number;
  spentUsd: number;
}

export type Decision =
  | { allow: true; costUsd: number }
  | {
      allow: false;
      reason: "killed" | "unknown_tool" | "cap" | "needs_approval" | "invalid_cost";
      /** Closest registered names for `unknown_tool`. Omitted when none are close. */
      suggestions?: string[];
      /** Set when an explicit budget, not the daily-cap sugar alone, is what binds. */
      budget?: BudgetHit;
      remainingUsd?: number;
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

const MAX_MATCH = 128;
// shortcut: suggestions stop at edit distance 3, widen if operators need a looser "did you mean"
const SUGGESTION_DISTANCE = 3;

function matchProblem(match: unknown): string | undefined {
  if (typeof match !== "string" || match.length === 0 || match.length > MAX_MATCH) {
    return `pattern match must be 1..${MAX_MATCH} characters`;
  }
  let literals = 0;
  for (let i = 0; i < match.length; i++) {
    const ch = match[i];
    const code = match.charCodeAt(i);
    if (ch === "?" || ch === "[" || ch === "{" || code < 0x20 || code === 0x7f) {
      return `pattern match contains a forbidden character ${JSON.stringify(ch)}`;
    }
    if (ch !== "*") literals += 1;
  }
  if (literals === 0) return "pattern match must contain a non-* character";
  return undefined;
}

/** Two pointers. Policy text is never compiled: a `RegExp` built from a match is an attack. */
function globMatch(pattern: string, name: string): boolean {
  let patternIndex = 0;
  let nameIndex = 0;
  let star = -1;
  let mark = 0;
  while (nameIndex < name.length) {
    if (patternIndex < pattern.length && pattern[patternIndex] === "*") {
      star = patternIndex;
      mark = nameIndex;
      patternIndex += 1;
      continue;
    }
    if (patternIndex < pattern.length && pattern[patternIndex] === name[nameIndex]) {
      patternIndex += 1;
      nameIndex += 1;
      continue;
    }
    if (star === -1) return false;
    patternIndex = star + 1;
    mark += 1;
    nameIndex = mark;
  }
  while (patternIndex < pattern.length && pattern[patternIndex] === "*") patternIndex += 1;
  return patternIndex === pattern.length;
}

function specificity(match: string): number {
  let literals = 0;
  for (let i = 0; i < match.length; i++) if (match[i] !== "*") literals += 1;
  return literals;
}

/** Shape of one pattern, including the same `costUsd === minimum` rule as an exact tool. */
export function validatePatternRule(rule: PatternRule): void {
  if (rule === null || typeof rule !== "object") throw new Error("pattern must be an object");
  const problem = matchProblem(rule.match);
  if (problem) throw new Error(problem);
  validateToolPolicy(rule.match, rule);
}

/** `"deny"`, or a tool policy that can price a call. A bad cost spec cannot become a default. */
export function validateUnknownDefault(unknownTool: PolicyDefaults["unknownTool"]): void {
  if (unknownTool === "deny") return;
  if (unknownTool === null || typeof unknownTool !== "object" || Array.isArray(unknownTool)) {
    throw new Error('defaults.unknownTool must be "deny" or a tool policy');
  }
  validateToolPolicy("defaults.unknownTool", unknownTool);
}

export interface ResolvedTool {
  tool: ToolPolicy;
  via: "exact" | "pattern" | "default";
}

/**
 * Exact name, then the most specific matching pattern, then `defaults.unknownTool`.
 * `undefined` means deny. Unsafe matches (including `*` alone) are ignored, not applied.
 */
export function resolveToolPolicy(policy: Policy, name: string): ResolvedTool | undefined {
  if (Object.hasOwn(policy.tools, name)) return { tool: policy.tools[name], via: "exact" };

  let best: { tool: ToolPolicy; specificity: number; index: number } | undefined;
  const patterns = policy.patterns ?? [];
  for (let index = 0; index < patterns.length; index++) {
    const rule = patterns[index];
    if (rule === null || typeof rule !== "object") continue;
    if (matchProblem(rule.match) !== undefined) continue;
    if (!globMatch(rule.match, name)) continue;
    const score = specificity(rule.match);
    if (best === undefined || score > best.specificity || (score === best.specificity && index < best.index)) {
      best = { tool: rule, specificity: score, index };
    }
  }
  if (best) return { tool: best.tool, via: "pattern" };

  const unknown = policy.defaults?.unknownTool;
  if (unknown !== undefined && unknown !== "deny") return { tool: unknown, via: "default" };
  return undefined;
}

function editDistance(left: string, right: string, max: number): number {
  if (left === right) return 0;
  if (Math.abs(left.length - right.length) > max) return max + 1;
  let previous = new Array<number>(right.length + 1);
  let current = new Array<number>(right.length + 1);
  for (let column = 0; column <= right.length; column++) previous[column] = column;
  for (let row = 1; row <= left.length; row++) {
    current[0] = row;
    let rowBest = current[0];
    const leftChar = left[row - 1];
    for (let column = 1; column <= right.length; column++) {
      const replace = leftChar === right[column - 1] ? 0 : 1;
      const distance = Math.min(previous[column] + 1, current[column - 1] + 1, previous[column - 1] + replace);
      current[column] = distance;
      if (distance < rowBest) rowBest = distance;
    }
    if (rowBest > max) return max + 1;
    const swap = previous;
    previous = current;
    current = swap;
  }
  return previous[right.length];
}

/** Registered tool names within edit distance 3, nearest first, then lexicographic. */
export function closestToolNames(policy: Policy, name: string, limit = 5): string[] {
  if (limit <= 0) return [];
  const ranked: { candidate: string; distance: number }[] = [];
  for (const candidate of Object.keys(policy.tools)) {
    const distance = editDistance(name, candidate, SUGGESTION_DISTANCE);
    if (distance <= SUGGESTION_DISTANCE) ranked.push({ candidate, distance });
  }
  ranked.sort((a, b) => a.distance - b.distance || (a.candidate < b.candidate ? -1 : 1));
  return ranked.slice(0, limit).map((row) => row.candidate);
}

/** Validate one tool entry at policy load: spec shape and the `costUsd === minimum` invariant. */
export function validateToolPolicy(name: string, tool: ToolPolicy): void {
  if (tool === null || typeof tool !== "object") throw new Error(`tool ${name} must be an object`);
  if (tool.offlineSafe !== undefined && typeof tool.offlineSafe !== "boolean") {
    throw new Error(`tool ${name} offlineSafe must be a boolean`);
  }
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

export function utcMonth(now = new Date()): string {
  return now.toISOString().slice(0, 7);
}

function roundUsd(amount: number): number {
  return Math.round(amount * 1e6) / 1e6;
}

function knownBudgetScope(scope: string): scope is BudgetScope {
  if (scope === "all") return true;
  if ((scope.startsWith("tool:") || scope.startsWith("key:")) && !scope.includes("|")) {
    return scope.length > scope.indexOf(":") + 1;
  }
  return false;
}

/** Load-time check. Positive finite cap, known scope prefix, day|month, no duplicate pair. */
export function validateBudgets(budgets: unknown): asserts budgets is BudgetSpec[] {
  if (!Array.isArray(budgets)) throw new Error("budgets must be a list");
  const seen = new Set<string>();
  for (const budget of budgets) {
    if (budget === null || typeof budget !== "object" || Array.isArray(budget)) {
      throw new Error("budget must be an object");
    }
    const { scope, window, capUsd } = budget as Partial<BudgetSpec>;
    if (typeof scope !== "string" || !knownBudgetScope(scope)) {
      throw new Error(`budget scope ${JSON.stringify(scope)} must be all, tool:<name>, or key:<id>`);
    }
    if (window !== "day" && window !== "month") {
      throw new Error(`budget window ${JSON.stringify(window)} must be day or month`);
    }
    if (typeof capUsd !== "number" || !Number.isFinite(capUsd) || capUsd <= 0) {
      throw new Error("budget capUsd must be a positive finite number");
    }
    const pair = `${scope}\0${window}`;
    if (seen.has(pair)) throw new Error(`duplicate budget ${scope} ${window}`);
    seen.add(pair);
  }
}

/** `undefined` for the all/day counter, which stays on `{ day, spentUsd }`. */
export function budgetWindowKey(scope: string, window: BudgetWindow, now: Date): string | undefined {
  if (scope === "all" && window === "day") return undefined;
  const period = window === "day" ? utcDay(now) : utcMonth(now);
  if (scope === "all") return `${window}:${period}`;
  return `${scope}|${window}:${period}`;
}

function scopeApplies(scope: string, toolName: string, keyId: string | undefined): boolean {
  if (!knownBudgetScope(scope)) return false;
  if (scope === "all") return true;
  if (scope.startsWith("tool:")) return scope.slice(5) === toolName;
  return keyId !== undefined && scope.slice(4) === keyId;
}

function windowSpend(meter: Meter, scope: string, window: BudgetWindow, now: Date): number {
  if (scope === "all" && window === "day") return meter.spentUsd;
  const key = budgetWindowKey(scope, window, now);
  if (!key) return 0;
  return meter.windows?.[key] ?? 0;
}

const MONTH_KEY = /^(?:.+\|)?month:(\d{4}-\d{2})$/;
const DAY_KEY = /^.+\|day:(\d{4}-\d{2}-\d{2})$/;

function rollWindows(windows: Record<string, number> | undefined, now: Date): Record<string, number> | undefined {
  if (!windows) return undefined;
  const day = utcDay(now);
  const month = utcMonth(now);
  const next: Record<string, number> = {};
  for (const [key, spent] of Object.entries(windows)) {
    const monthMatch = MONTH_KEY.exec(key);
    if (monthMatch) {
      if (monthMatch[1] === month) next[key] = spent;
      continue;
    }
    const dayMatch = DAY_KEY.exec(key);
    if (dayMatch) {
      if (dayMatch[1] === day) next[key] = spent;
      continue;
    }
    next[key] = spent;
  }
  return Object.keys(next).length > 0 ? next : undefined;
}

function sameWindows(left: Record<string, number> | undefined, right: Record<string, number> | undefined): boolean {
  if (left === right) return true;
  if (!left || !right) return !left && !right;
  const keys = Object.keys(left);
  if (keys.length !== Object.keys(right).length) return false;
  return keys.every((key) => left[key] === right[key]);
}

export function rollMeter(meter: Meter, now = new Date()): Meter {
  const day = utcDay(now);
  const windows = rollWindows(meter.windows, now);
  if (meter.day === day && sameWindows(meter.windows, windows)) return meter;
  const next: Meter = { day, spentUsd: meter.day === day ? meter.spentUsd : 0 };
  if (windows) next.windows = windows;
  return next;
}

interface BudgetCandidate {
  scope: string;
  window: BudgetWindow;
  capUsd: number;
  spentUsd: number;
  explicit: boolean;
}

function bindingBudget(
  policy: Policy,
  rolled: Meter,
  toolName: string,
  costUsd: number,
  now: Date,
  keyId: string | undefined,
): BudgetCandidate | undefined {
  const candidates: BudgetCandidate[] = [
    {
      scope: "all",
      window: "day",
      capUsd: policy.dailySpendCapUsd,
      spentUsd: rolled.spentUsd,
      explicit: false,
    },
  ];
  for (const budget of policy.budgets ?? []) {
    if (!scopeApplies(budget.scope, toolName, keyId)) continue;
    if (budget.window !== "day" && budget.window !== "month") continue;
    candidates.push({
      scope: budget.scope,
      window: budget.window,
      capUsd: budget.capUsd,
      spentUsd: windowSpend(rolled, budget.scope, budget.window, now),
      explicit: true,
    });
  }
  const exceeded = candidates.filter((candidate) => candidate.spentUsd + costUsd > candidate.capUsd);
  if (exceeded.length === 0) return undefined;
  return exceeded.reduce((best, candidate) => {
    const slack = candidate.capUsd - candidate.spentUsd;
    const bestSlack = best.capUsd - best.spentUsd;
    if (slack < bestSlack) return candidate;
    if (slack > bestSlack) return best;
    return candidate.explicit && !best.explicit ? candidate : best;
  });
}

export interface DecideContext {
  keyId?: string;
}

export function decide(
  policy: Policy,
  meter: Meter,
  toolName: string,
  now = new Date(),
  args: Record<string, unknown> = {},
  context: DecideContext = {},
): Decision {
  if (policy.killed) return { allow: false, reason: "killed" };
  const resolved = resolveToolPolicy(policy, toolName);
  if (!resolved) {
    const suggestions = closestToolNames(policy, toolName);
    return suggestions.length > 0
      ? { allow: false, reason: "unknown_tool", suggestions }
      : { allow: false, reason: "unknown_tool" };
  }
  const tool = resolved.tool;

  let costUsd: number;
  try {
    costUsd = computeCost(tool, args);
  } catch (e) {
    if (e instanceof InvalidCostError) return { allow: false, reason: "invalid_cost" };
    throw e;
  }

  const rolled = rollMeter(meter, now);
  const binding = bindingBudget(policy, rolled, toolName, costUsd, now, context.keyId);
  if (binding) {
    if (!binding.explicit) return { allow: false, reason: "cap" };
    return {
      allow: false,
      reason: "cap",
      budget: {
        scope: binding.scope,
        window: binding.window,
        capUsd: binding.capUsd,
        spentUsd: binding.spentUsd,
      },
      remainingUsd: roundUsd(binding.capUsd - binding.spentUsd),
    };
  }
  if (tool.risk !== "low") return { allow: false, reason: "needs_approval" };
  return { allow: true, costUsd };
}

export interface SpendContext {
  toolName?: string;
  keyId?: string;
  policy?: Policy;
}

function accrueWindows(
  existing: Record<string, number> | undefined,
  costUsd: number,
  now: Date,
  context: SpendContext,
): Record<string, number> | undefined {
  const budgets = context.policy?.budgets;
  const toolName = context.toolName;
  if (!budgets || !toolName) return existing;
  const next: Record<string, number> = { ...(existing ?? {}) };
  for (const budget of budgets) {
    if (!scopeApplies(budget.scope, toolName, context.keyId)) continue;
    if (budget.window !== "day" && budget.window !== "month") continue;
    const key = budgetWindowKey(budget.scope, budget.window, now);
    if (!key) continue;
    next[key] = roundUsd((next[key] ?? 0) + costUsd);
  }
  return Object.keys(next).length > 0 ? next : undefined;
}

export function applySpend(meter: Meter, costUsd: number, now = new Date(), context: SpendContext = {}): Meter {
  const rolled = rollMeter(meter, now);
  const windows = accrueWindows(rolled.windows, costUsd, now, context);
  const next: Meter = { day: rolled.day, spentUsd: roundUsd(rolled.spentUsd + costUsd) };
  if (windows) next.windows = windows;
  return next;
}

/**
 * Undo a charge. The all/day counter still refuses to cross a UTC day. A month window
 * in the same month is decremented anyway, which is the point of a month cap.
 * Returns undefined when nothing on this meter belongs to the charge.
 */
export function releaseSpend(
  meter: Meter,
  costUsd: number,
  now = new Date(),
  context: SpendContext = {},
): Meter | undefined {
  const sameDay = meter.day === utcDay(now);
  const budgets = context.policy?.budgets;
  const toolName = context.toolName;
  const windows = meter.windows ? { ...meter.windows } : undefined;
  let changedWindows = false;
  if (windows && budgets && toolName) {
    for (const budget of budgets) {
      if (!scopeApplies(budget.scope, toolName, context.keyId)) continue;
      if (budget.window !== "day" && budget.window !== "month") continue;
      if (budget.window === "day" && !sameDay) continue;
      const key = budgetWindowKey(budget.scope, budget.window, now);
      if (!key || windows[key] === undefined) continue;
      windows[key] = roundUsd(Math.max(0, windows[key] - costUsd));
      changedWindows = true;
    }
  }
  if (!sameDay && !changedWindows) return undefined;
  const next: Meter = {
    day: meter.day,
    spentUsd: sameDay ? roundUsd(Math.max(0, meter.spentUsd - costUsd)) : meter.spentUsd,
  };
  if (windows && Object.keys(windows).length > 0) next.windows = windows;
  return next;
}

/** Appended to `capgate blocked: cap` when an explicit budget binds. Empty for the daily-cap sugar. */
export function budgetBlockSuffix(decision: Decision): string {
  if (decision.allow || decision.reason !== "cap" || !decision.budget) return "";
  const { scope, capUsd, window } = decision.budget;
  const kind =
    scope === "all" ? "all" : scope.startsWith("tool:") ? "tool" : scope.startsWith("key:") ? "key" : scope;
  const amount = Number.isInteger(capUsd) ? String(capUsd) : String(capUsd);
  return ` (${kind} cap $${amount}/${window})`;
}

export interface BudgetStatus {
  scope: string;
  window: BudgetWindow;
  capUsd: number;
  spentUsd: number;
  remainingUsd: number;
}

/** Every configured budget plus the daily-cap sugar, with spend so far. */
export function budgetReport(policy: Policy, meter: Meter, now = new Date()): BudgetStatus[] {
  const rolled = rollMeter(meter, now);
  const rows: BudgetStatus[] = [
    {
      scope: "all",
      window: "day",
      capUsd: policy.dailySpendCapUsd,
      spentUsd: rolled.spentUsd,
      remainingUsd: roundUsd(policy.dailySpendCapUsd - rolled.spentUsd),
    },
  ];
  for (const budget of policy.budgets ?? []) {
    if (!knownBudgetScope(budget.scope)) continue;
    if (budget.window !== "day" && budget.window !== "month") continue;
    const spentUsd = windowSpend(rolled, budget.scope, budget.window, now);
    rows.push({
      scope: budget.scope,
      window: budget.window,
      capUsd: budget.capUsd,
      spentUsd,
      remainingUsd: roundUsd(budget.capUsd - spentUsd),
    });
  }
  return rows;
}
