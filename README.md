# ⚡ Routecast

**The cost intelligence layer for AI agents.** An analyzer, not a gateway.

Routecast reads the usage data you already have — Claude Code session logs, OpenTelemetry GenAI traces, or any JSONL — and tells you four things no dashboard does:

1. **What you'll spend** — month-end forecasts with p50/p90/p99 variance bands (token usage is right-skewed; a point estimate is useless)
2. **What should run cheaper** — small-first routing recommendations from a versioned pricing × capability matrix, with the quality justification attached
3. **Where your thinking tokens went** — reasoning-token attribution, the single largest source of underforecast spend on reasoning models
4. **What's silently overcharging you** — cache opportunities, long-context pricing cliffs (Gemini 3.1 Pro doubles input above 200K; GPT-5.5 reprices above 272K), and model deprecations

It also knows **how you pay**. On a Claude Pro/Max subscription your marginal cost per token is zero, so list-price totals are value received rather than money spent — and "switch to a cheaper model to save $78/mo" stops being a saving and becomes $78/mo of new spend. Routecast detects the difference and reframes accordingly. See [Billing modes](#billing-modes).

Zero proxying. Zero config to try. Your keys and logs never leave your machine.

```
$ npx routecast analyze

⚡ routecast · cost intelligence for AI agents
window 30d · 5,071 events · pricing as of 2026-04-28

SPEND     $469 computed   cache saved $1,858   reasoning $0.64
FORECAST  2026-06  $500 p50 · $1,531 p90 · $1,891 p99  (empirical, 23d observed)

BY MODEL
  Claude Opus 4.8                  $312  67%  ████████████████████████
  Claude Opus 4.7                  $133  28%  ██████████
  Claude Haiku 4.5                $9.59   2%  █

FINDINGS (11)
 ✦  save   Route agentic-loop traffic from Claude Opus 4.8 to GPT-5.4   ~$133/mo
 ✦  save   Cache opportunity: workspace on Claude Opus 4.8              ~$1.34/mo
 ℹ  info   Prompt caching is already saving you ~$1,858/mo
```

## Why an analyzer and not another gateway?

LiteLLM, Portkey, Bifrost, and Helicone already proxy requests well. But sitting in the request path means you only see traffic that opts in — and none of them answer the questions above:

| | LiteLLM | Helicone | Langfuse | Portkey | **Routecast** |
|---|:-:|:-:|:-:|:-:|:-:|
| Forecast with p50/p90/p99 bands | ✗ | ✗ | ✗ | ✗ | ✅ |
| Reasoning-token attribution | ✗ | ✗ | ✗ | ✗ | ✅ |
| Pricing-cliff alerts (200K/272K) | ✗ | ✗ | ✗ | ✗ | ✅ |
| Cache opportunity detection | ✗ | ✗ | ✗ | partial | ✅ |
| Routing recommendations w/ quality justification | ✗ | ✗ | ✗ | ✗ | ✅ |
| Works without touching your request path | ✗ | ✗ | partial | ✗ | ✅ |
| Agents can query it (MCP) | ✗ | ✗ | ✗ | ✗ | ✅ |

Routecast composes *with* gateways: point it at their logs.

## Quickstart

```bash
# zero-config: auto-detects Claude Code logs in ~/.claude/projects
npx routecast analyze

# the math behind every finding
npx routecast analyze --verbose

# on a Claude Pro/Max seat? price it as if you were paying per token instead
npx routecast analyze --assume-api-billing

# month-end projection only
npx routecast forecast

# what would this request cost? (and does it cross a pricing cliff?)
npx routecast estimate -m gemini-3.1-pro -i 250000 -o 2000

# the full pricing/capability matrix, ranked for a workload
npx routecast models --workload extraction

# what else exists at this price point? (live OpenRouter catalog, ~550 models)
npx routecast catalog list --max-price 0.50
npx routecast catalog list --output-modalities all --require-output image

# has the bundled pricing drifted from the live market?
npx routecast catalog refresh
```

Other data sources:

```bash
routecast ingest jsonl my-usage.jsonl     # documented generic format (docs/architecture.md)
routecast ingest otlp traces.json         # OTLP/JSON with gen_ai.* attributes (OpenLLMetry)
routecast ingest claude-code ~/some/dir   # explicit Claude Code transcripts
```

## Billing modes

Most cost tools assume every token is metered. That assumption is wrong for anyone on a Claude Pro/Max seat, an OpenAI ChatGPT plan, or any other flat-fee arrangement — and it fails in a way that produces *confidently wrong advice*, not just a mislabeled number.

Routecast detects how your traffic is actually billed and changes what it reports:

| | Detected `api` / `unknown` | Detected `subscription` |
|---|---|---|
| Header | `SPEND $260 computed` | `VALUE $260 at list price` |
| What the number means | Money that left your account | What these tokens would cost at list rates |
| Cross-provider routing recs | Shown | **Withheld** |
| Cache / cliff / reasoning findings | Shown | Shown — token efficiency is worth the same either way |

```
⚡ routecast · cost intelligence for AI agents
window 30d · 2,399 events · pricing as of 2026-04-28 (111d old)

billing Claude Max 5x — flat fee, no per-token cost. figures below are list-price value.
VALUE     $260 at list price   cache saved $1,238   reasoning $0.66
FORECAST  2026-08  $276 p50 · $710 p90 · $1,459 p99  (empirical, 17d observed)

 ℹ  info   Claude Max 5x: figures are list-price value, not money spent
      Against the Claude Max 5x list price of $100/mo, the $277/mo projected here is 2.8×
      the subscription price. Cross-provider routing recommendations are withheld: moving
      this traffic to a metered API would add real cost against a current marginal cost of zero.
```

**Why routing advice is withheld rather than re-scored.** "Route agentic-loop traffic from Claude Opus 5 to GPT-5.4 (~$78/mo)" is a real saving when you pay per token and an active loss when you don't — acting on it moves $78/mo from zero to a metered bill. Restating it with adjusted arithmetic would imply the two sides are comparable; one is metered and the other is already paid for. So the finding is suppressed and the reason is stated.

**How detection works.** An explicit `ANTHROPIC_API_KEY` means per-token billing regardless of any subscription on the account, and wins. Otherwise the OAuth plan tier in `~/.claude.json` identifies a Pro/Max seat. Anything unrecognized reports `unknown` and keeps the metered framing — a wrong billing mode silently inverts the advice, so Routecast never guesses.

**Overriding it.** `--assume-api-billing` forces the metered framing on a detected subscription. That's the honest way to answer "should I move to API billing?" — run it and compare the projection against your seat price. Above roughly 1× you're getting value from the subscription; below it, metered billing is cheaper.

The `billing` field is on the JSON report too, so MCP consumers and `--json` pipelines see the same distinction.

## Your agents can ask what they cost (MCP)

Routecast ships an MCP server, so agents can check costs *before* spending money — estimate a request, pick the cheapest fit model, or notice they're about to cross a pricing cliff mid-workflow.

```json
// .mcp.json
{
  "mcpServers": {
    "routecast": {
      "command": "npx",
      "args": ["-y", "routecast", "mcp"]
    }
  }
}
```

| Tool | What it answers |
|---|---|
| `get_spend_summary` | "What have I spent, on what, by model/project/workload?" |
| `forecast_month_end` | "Where does this month land? (p50/p90/p99)" |
| `recommend_model` | "Cheapest model that can handle this workload?" |
| `estimate_cost` | "What will this request cost before I send it?" |
| `check_pricing_cliff` | "Does 300K context cross a repricing threshold?" |
| `list_findings` | "Any cost problems I should fix?" |

## The pricing matrix is a community artifact

All recommendations key off [`packages/pricing/data/models.json`](packages/pricing/data/models.json): per-model price tiers (including long-context cliffs), cache read/write multipliers, batch discounts, Intelligence Index, workload fitness (0–3), and deprecation dates.

LLM pricing moves at multi-week cadence, so the matrix is built to be updated by pull request — it's pure JSON, validated by a Zod schema plus structural invariants in CI. **Honesty rules are enforced in the product:** every dollar figure shows its math, estimated prices are flagged (`pricingConfidence: "estimated"`), unknown models are surfaced as an explicit undercount warning (never silently $0), stale pricing (>45 days) warns loudly, and a dollar figure is never called "spend" when the billing mode says it isn't ([Billing modes](#billing-modes)). See [CONTRIBUTING.md](CONTRIBUTING.md).

`routecast catalog` does the legwork for that PR. It reads the live [OpenRouter model catalog](https://openrouter.ai/api/v1/models) — ~550 models, public, no auth — to answer "what else is out there?" and "what drifted?"

```bash
routecast catalog list --max-price 0.50                # what exists at this price point?
routecast catalog refresh                              # dry run — price/context drift and new models
routecast catalog refresh --write --prices --context   # apply, then review the diff and open a PR
```

Upstream only ever contributes prices, context windows, aliases and brand-new models, and only where you opt in. Curated judgment the feed cannot know — Intelligence Index, workload fitness, multi-tier context cliffs, deprecations — is always preserved; a curated model missing upstream is reported, never deleted; and adopting an upstream price downgrades its `pricingConfidence` to `estimated`, because a gateway list price is not a provider-doc price.

The refresh is opinionated about bad data, because the failure mode is a wrong recommendation rather than an error. Image, video, and speech models report `prompt: "0"` while billing on a different meter — imported naively, all 45 of them become *free text models* and get recommended as the cheapest way to generate text. Those are refused, along with `$0` multimodal models the feed never priced and the `openrouter/auto` meta-routers. Resolution order is treated as load-bearing too: a new model whose id falls under a broader curated glob is ordered ahead of it, so `gpt-5.5-pro` traffic isn't silently billed at `gpt-5.5` rates.

**Full reference: [`docs/catalog.md`](docs/catalog.md)** — every flag, the merge guarantees, the feed's quirks, and the programmatic API.

> One caveat worth internalizing: gateway feeds carry **promotional prices with no expiry field**. `claude-sonnet-5` currently lists at $2/$10 upstream — an introductory rate lapsing 2026-08-31, against a standing $3/$15. Check the provider's own pricing page before accepting a suspiciously low row.

## Architecture

```
                      ┌────────────────────────────── @routecast/core ───┐
 Claude Code logs ─┐  │                                                  │
 OTLP gen_ai.* ────┼──►  ingest adapters → normalized UsageEvents        │
 generic JSONL ────┘  │       │                                          │
                      │       ▼                                          │
 @routecast/pricing ──►  enrich (resolve model, compute cost, classify)  │
 (models.json + Zod)  │       │                                          │
                      │       ▼                                          │
                      │  analyzers: forecast · routing · reasoning       │
                      │             cache · cliffs                       │
                      │       │                                          │
                      │       ▼                                          │
                      │  Report (findings w/ severity + confidence)      │
                      └───────┬──────────────────────────────────────────┘
                              ▼
            routecast CLI (terminal/md/json) · @routecast/mcp (6 tools)
```

Monorepo: pnpm workspace · TypeScript · tsdown · Vitest · Biome · release-please · Apache-2.0.

## Roadmap

- Provider billing-API adapters (OpenAI `/v1/organization/usage`, Anthropic Admin usage report)
- LiteLLM / Helicone / Vercel AI Gateway log importers
- SDK shim: wrap an AI SDK client to append the generic JSONL format locally
- Tokenizer-change detection (same text, more tokens — e.g. Opus 4.7's tokenizer runs up to 35% hotter than 4.6)
- Budget circuit-breaker config generator (50/75/90/100/110% thresholds)

## Acknowledgments

- Methodology grounded in an April 2026 LLM cost-optimization research report (pricing matrix, variance multipliers, workload routing tables).
- The agent-cost problem framing owes a lot to StackOne's engineering posts on [MCP token optimization](https://www.stackone.com/blog/mcp-token-optimization/) and [agentic context engineering](https://www.stackone.com/blog/agent-suicide-by-context/) — if you're building agents that call real tools, read them.
- Example: [`examples/stackone-toolset-cost`](examples/stackone-toolset-cost) estimates the cost shape of a [stackone-ai-node](https://github.com/StackOneHQ/stackone-ai-node) ToolSet agent loop and shows why caching the tool schemas changes the unit economics.

## License

Apache-2.0
