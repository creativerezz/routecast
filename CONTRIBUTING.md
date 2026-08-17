# Contributing to Routecast

## Updating pricing (the most valuable PR you can send)

LLM pricing moves at multi-week cadence. The entire matrix lives in one file:

```
packages/pricing/data/models.json
```

To update or add a model:

1. Edit the JSON — no code changes needed. Each entry needs:
   - `key` (`<provider>/<slug>`), `displayName`, `aliases` (glob patterns matched against raw log ids)
   - `tiers`: price tiers sorted ascending; the **last tier must have `upToContextTokens: null`**. Threshold semantics: the tier containing the total prompt size prices the whole request (this is how Gemini's 200K and GPT-5.5's 272K cliffs actually bill).
   - `cache`: `readMultiplier` (0.1 = 90% off), optional `writeMultiplier`, `minCacheableTokens`
   - `reasoningBilledAs`, optional `batchDiscount`, `intelligenceIndex`, `workloadFitness` (0–3 per workload)
   - `pricingConfidence`: `"confirmed"` only if you verified against provider docs — link the source in `notes`. Otherwise `"estimated"` (estimated prices are visibly flagged in every report).
2. Bump `asOf` and `version` if you re-verified the whole snapshot; leave them if you're patching one model. Bumping `asOf` after patching three entries tells every user that all of them were re-checked, and silences a staleness warning that should still be firing.
3. Run `pnpm test` — the schema and invariants (sorted tiers, unbounded last tier, unique keys) are enforced by CI, so a JSON-only PR that's green is safe to merge.

### Let the catalog find the drift for you

```bash
pnpm refresh:pricing     # build + dry-run: what drifted vs the live market?
```

This diffs the matrix against OpenRouter's public model feed and prints price changes, context changes, and models missing entirely. It writes nothing without `--write`. See [`docs/catalog.md`](docs/catalog.md) for the full flag set and merge semantics.

Three things to know before trusting a row:

- **Gateway feeds carry promotional prices with no expiry field.** A suspiciously low number is more often an introductory rate than a price cut — check the provider's own pricing page. Encode the rate that will outlive the promo.
- **A gateway list price is not a provider-doc price.** If you adopt one, leave `pricingConfidence: "estimated"` (the refresh does this for you). Set `"confirmed"` only when you verified against the provider's own docs, and cite the source in `notes`.
- **Watch for suffixed siblings at different prices.** `claude-opus-5-fast` is a distinct `$10/$50` model; a `claude-opus-5*` glob would price fast-mode traffic at half rate. Prefer an exact alias plus a dated-snapshot pattern (`["claude-opus-5", "claude-opus-5-2*"]`) over a trailing wildcard. An unmatched id becomes a visible undercount warning — the safe failure. A wrong price is not.

### Alias order matters

Model resolution is first-match-wins over the array, so **position is priority**. If you add a model whose id would also match an earlier entry's glob, put it *before* that entry — otherwise its traffic is silently costed at the other model's rate. `routecast catalog refresh` handles this automatically for models it appends and reports the reordering; when hand-editing, check it yourself.

## Development

```bash
pnpm install
pnpm build        # tsdown, all packages (topological)
pnpm test         # vitest
pnpm typecheck    # tsc --noEmit
pnpm lint:fix     # biome
```

Try your changes against real data: `node packages/cli/dist/index.js analyze --verbose`.

## Principles

- **Analyzer, not gateway.** Routecast never sits in the request path.
- **Show the math.** Every finding's `detail` must contain the formula behind any dollar claim.
- **Never fake precision.** Estimates carry `confidence` and are labeled (estimated reasoning tokens, heuristic workload classification, assumed cacheable share). Unknown models are an explicit warning, never silently $0.
- **Know what the number means before naming it.** The cost engine computes list-price cost; whether that is *spend* depends on how the user pays. On a flat-fee subscription it is value received, and a recommendation to route traffic to a cheaper metered model is a net loss, not a saving. Any new analyzer that compares costs across providers must check `report.billing` and withhold itself when the comparison isn't meaningful — see [`docs/architecture.md`](docs/architecture.md#billing-mode). Wrong advice is worse than no advice.
- **Skip, don't crash.** Ingest adapters must tolerate malformed lines and report skip counts.
