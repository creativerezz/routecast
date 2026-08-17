import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

/**
 * How the user actually pays for the traffic in their logs.
 *
 * This matters more than it looks. The cost engine prices tokens at provider list rates,
 * which is the right number for API billing and the *wrong* number for a subscription:
 * a Claude Max seat has zero marginal cost per token, so list-price totals describe value
 * received, not money spent. Reporting them as "spend" overstates outlay, and — worse —
 * makes "route this traffic to a cheaper provider" advice actively harmful, since the
 * cheaper provider bills real dollars against a baseline of zero.
 */
export type BillingType = "subscription" | "api" | "unknown";

export interface BillingMode {
  type: BillingType;
  /** Human label for the plan, e.g. "Claude Max 5x". */
  plan?: string;
  /** Raw tier string from the local config, for debugging. */
  planTier?: string;
  /** True when usage beyond the plan's limits bills per-token on top of the flat fee. */
  extraUsageEnabled?: boolean;
  /** Where the determination came from, so the report can cite it. */
  source: string;
}

/** Published monthly list prices for Claude subscription tiers (USD). */
const PLAN_MONTHLY_USD: Record<string, number> = {
  "claude-pro": 20,
  "claude-max-5x": 100,
  "claude-max-20x": 200,
};

/** `default_claude_max_5x` → `{ label: "Claude Max 5x", slug: "claude-max-5x" }`. */
function parsePlanTier(tier: string): { label: string; slug: string } | null {
  const m = /claude[_-](max|pro)(?:[_-](\d+x))?/i.exec(tier);
  if (!m) return null;
  const family = m[1]?.toLowerCase() === "max" ? "Max" : "Pro";
  const multiplier = m[2]?.toLowerCase();
  return {
    label: `Claude ${family}${multiplier ? ` ${multiplier}` : ""}`,
    slug: `claude-${family.toLowerCase()}${multiplier ? `-${multiplier}` : ""}`,
  };
}

/** Published monthly price for a plan slug, or null when we don't have one. */
export function planMonthlyUsd(slug: string | undefined): number | null {
  if (!slug) return null;
  return PLAN_MONTHLY_USD[slug] ?? null;
}

export interface DetectBillingOptions {
  /** Override the Claude Code config path (tests, non-standard installs). */
  configPath?: string;
  /** Override env lookup (tests). */
  env?: NodeJS.ProcessEnv;
}

/**
 * Determine how local Claude Code traffic is billed.
 *
 * An explicit `ANTHROPIC_API_KEY` wins: that is per-token API billing regardless of any
 * subscription on the account. Otherwise an OAuth account with a Claude Pro/Max tier in
 * `~/.claude.json` means a subscription. Anything else is reported as unknown rather than
 * guessed — a wrong billing mode silently inverts the routing advice.
 */
export async function detectBillingMode(opts: DetectBillingOptions = {}): Promise<BillingMode> {
  const env = opts.env ?? process.env;
  if (env.ANTHROPIC_API_KEY) {
    return { type: "api", source: "ANTHROPIC_API_KEY is set" };
  }

  const path = opts.configPath ?? join(homedir(), ".claude.json");
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch {
    return { type: "unknown", source: `no readable config at ${path}` };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { type: "unknown", source: `unparseable config at ${path}` };
  }

  const account = (parsed as { oauthAccount?: Record<string, unknown> }).oauthAccount;
  if (!account) return { type: "unknown", source: `no oauthAccount in ${path}` };

  const tier =
    typeof account.organizationRateLimitTier === "string"
      ? account.organizationRateLimitTier
      : typeof account.organizationType === "string"
        ? account.organizationType
        : undefined;
  const plan = tier ? parsePlanTier(tier) : null;
  if (!plan) return { type: "unknown", source: `no recognizable plan tier in ${path}` };

  return {
    type: "subscription",
    plan: plan.label,
    planTier: plan.slug,
    extraUsageEnabled: account.hasExtraUsageEnabled === true,
    source: `${path} (oauthAccount, tier "${tier}")`,
  };
}
