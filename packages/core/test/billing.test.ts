import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { detectBillingMode, planMonthlyUsd, runAnalysis, type UsageEvent } from "@routecast/core";
import { describe, expect, it } from "vitest";

async function configWith(body: unknown): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "routecast-billing-"));
  const path = join(dir, ".claude.json");
  await writeFile(path, JSON.stringify(body), "utf8");
  return path;
}

describe("detectBillingMode", () => {
  it("treats an explicit API key as per-token billing, subscription or not", async () => {
    const configPath = await configWith({
      oauthAccount: { organizationRateLimitTier: "default_claude_max_5x" },
    });
    const mode = await detectBillingMode({
      configPath,
      env: { ANTHROPIC_API_KEY: "sk-ant-xxx" },
    });
    expect(mode.type).toBe("api");
  });

  it("reads the plan out of an OAuth account", async () => {
    const configPath = await configWith({
      oauthAccount: {
        organizationRateLimitTier: "default_claude_max_5x",
        hasExtraUsageEnabled: false,
      },
    });
    const mode = await detectBillingMode({ configPath, env: {} });
    expect(mode.type).toBe("subscription");
    expect(mode.plan).toBe("Claude Max 5x");
    expect(mode.planTier).toBe("claude-max-5x");
    expect(mode.extraUsageEnabled).toBe(false);
  });

  it("recognizes Pro as well as Max", async () => {
    const configPath = await configWith({
      oauthAccount: { organizationRateLimitTier: "default_claude_pro" },
    });
    const mode = await detectBillingMode({ configPath, env: {} });
    expect(mode.plan).toBe("Claude Pro");
    expect(planMonthlyUsd(mode.planTier)).toBe(20);
  });

  it("reports unknown rather than guessing", async () => {
    const missing = await detectBillingMode({ configPath: "/nope/.claude.json", env: {} });
    expect(missing.type).toBe("unknown");

    const noAccount = await detectBillingMode({ configPath: await configWith({}), env: {} });
    expect(noAccount.type).toBe("unknown");

    const unrecognized = await detectBillingMode({
      configPath: await configWith({ oauthAccount: { organizationRateLimitTier: "enterprise_x" } }),
      env: {},
    });
    expect(unrecognized.type).toBe("unknown");
  });
});

/** Two events on a model in the bundled matrix, priced well above any routing threshold. */
function bigSpendEvents(): UsageEvent[] {
  return Array.from({ length: 40 }, (_, i) => ({
    id: `e${i}`,
    ts: new Date(Date.now() - i * 3_600_000).toISOString(),
    provider: "anthropic" as const,
    model: "claude-opus-4-8",
    tokens: {
      input: 200_000,
      cacheRead: 0,
      cacheWrite: 0,
      output: 20_000,
      reasoning: 0,
      reasoningEstimated: false,
    },
    costUsd: null,
    status: "ok" as const,
    feature: "proj",
    session: `s${i}`,
    source: "claude-code" as const,
  }));
}

describe("runAnalysis billing awareness", () => {
  it("withholds cross-provider routing advice on a subscription", () => {
    const events = bigSpendEvents();

    const api = runAnalysis(events, {
      billing: { type: "api", source: "test" },
    });
    expect(api.findings.some((f) => f.analyzer === "routing")).toBe(true);

    const sub = runAnalysis(events, {
      billing: {
        type: "subscription",
        plan: "Claude Max 5x",
        planTier: "claude-max-5x",
        source: "test",
      },
    });
    // Routing recommendations invert when marginal cost is zero — moving this traffic to a
    // metered API would ADD the amount the finding calls a saving.
    expect(sub.findings.some((f) => f.analyzer === "routing")).toBe(false);
    expect(sub.billing.type).toBe("subscription");
  });

  it("explains that totals are list-price value, and compares against the plan price", () => {
    const sub = runAnalysis(bigSpendEvents(), {
      billing: {
        type: "subscription",
        plan: "Claude Max 5x",
        planTier: "claude-max-5x",
        source: "test",
      },
    });
    const finding = sub.findings.find((f) => f.analyzer === "billing");
    expect(finding).toBeDefined();
    expect(finding?.title).toContain("list-price value");
    expect(finding?.detail).toContain("$100");
    expect(finding?.data?.planMonthlyUsd).toBe(100);
  });

  it("defaults to unknown billing, which keeps the spend framing and routing advice", () => {
    const report = runAnalysis(bigSpendEvents());
    expect(report.billing.type).toBe("unknown");
    expect(report.findings.some((f) => f.analyzer === "billing")).toBe(false);
    expect(report.findings.some((f) => f.analyzer === "routing")).toBe(true);
  });
});
