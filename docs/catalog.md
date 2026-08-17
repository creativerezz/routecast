# Catalog source reference

Routecast's recommendations are only as good as `packages/pricing/data/models.json`. That file is hand-curated on purpose — Intelligence Index, workload fitness, and context-price cliffs are judgment no feed publishes — but the *prices* in it go stale within weeks.

The catalog source closes that gap. It reads OpenRouter's [`/api/v1/models`](https://openrouter.ai/api/v1/models) feed (~550 models, public, no auth) and gives you two things:

- **`routecast catalog list`** — browse the live market by modality and price. "What exists under $0.50/Mtok?", "which models emit images?"
- **`routecast catalog refresh`** — diff the curated matrix against live list prices and report exactly what drifted, optionally writing the merge.

> **Routecast still never routes through OpenRouter.** This is a *catalog source* — one endpoint that happens to publish prices, context windows, and modalities for most of the market in a single request. Nothing about the analyzer changes.

---

## `routecast catalog list`

```bash
routecast catalog list [options]
```

| Flag | Default | Meaning |
|---|---|---|
| `--output-modalities <list>` | `text` | Server-side filter, passed to the API. Comma list of `text`, `image`, `audio`, `video`, `embeddings`, `rerank`, `speech`, `transcription` — or `all`. |
| `--require-input <list>` | — | Keep only models accepting **all** of these input modalities. |
| `--require-output <list>` | — | Keep only models emitting **all** of these output modalities. |
| `--max-price <usd>` | — | Ceiling on blended $/Mtok (3:1 input:output). |
| `--free` | — | Only $0 models. |
| `--sort <field>` | `blend` | `blend`, `in`, `out`, `context`, `name`. |
| `--limit <n>` | `30` | Rows to print. |
| `--json` | — | Emit the filtered raw feed entries as JSON. |

**The API defaults to text-only.** Anything multimodal is invisible unless you pass `--output-modalities all` (or name the modality). This is the single most common surprise with the endpoint.

```bash
# cheapest text models
routecast catalog list --max-price 0.10

# every image-capable model, by name
routecast catalog list --output-modalities all --require-output image --sort name

# vision-in, text-out — models that read images but answer in text
routecast catalog list --require-input image --require-output text

# long-context models, widest first
routecast catalog list --sort context --limit 10
```

`--require-*` is applied client-side, because the endpoint filters only on output modality and only coarsely. Both filters are *require-all*, not any-of: `--require-input text,image` means the model must accept both.

### Reading the output

```
⚡ openrouter catalog 413 models match · showing 4 · sorted by blend
  model                                  mode       in $/M   out $/M     ctx
  inclusionai/ling-2.6-flash             t→t         0.010     0.030    262k
  black-forest-labs/flux.2-klein-4b      ti→i        img/M      3.42     41k
```

The `mode` column abbreviates modalities by first letter: `ti→i` is text+image in, image out. Models billed off the token meter show `img/M` (per output image-token) or `ea/$` (per request) instead of a per-token price, and always sort last — see [Phantom-free models](#phantom-free-models) for why that matters.

---

## `routecast catalog refresh`

```bash
routecast catalog refresh [options]
```

Diffs the bundled matrix against the live catalog. **Dry run by default** — it writes nothing unless you pass `--write`.

| Flag | Default | Meaning |
|---|---|---|
| `--output-modalities <list>` | `text` | Which slice of the catalog to pull. |
| `--write` | off | Write the merged snapshot. Without this, report only. |
| `-o, --out <path>` | `packages/pricing/data/models.json` | Output file for `--write`. |
| `--prices` | off | Adopt upstream prices for models already in the matrix. |
| `--context` | off | Adopt upstream context windows. |
| `--no-new` | — | Do not append models missing from the matrix. |
| `--json` | — | Emit `{counts, changes, skipped}` as JSON. |

```bash
routecast catalog refresh                              # what drifted?
routecast catalog refresh --write --prices --context   # apply, then review the diff and PR
pnpm refresh:pricing                                   # build + dry-run, from the repo root
```

Each opt-in is separate because the three kinds of change carry different risk. Adopting **prices** is the point of the exercise. Adopting **context windows** mostly produces cosmetic churn (`1,000,000 → 1,048,576`). Appending **new models** adds entries with no Intelligence Index or workload fitness, which the routing recommender then can't rank — fine in bulk if you intend to curate them, noisy if you don't.

### Change kinds

Every line in the report is one of these. `✓` means it's in the merged snapshot; `·` means reported only.

| Kind | Meaning |
|---|---|
| `added` | Model not in the matrix. Applied unless `--no-new`. |
| `price-changed` | Curated and upstream prices disagree. Applied only with `--prices`. |
| `context-changed` | Context windows disagree. Applied only with `--context`. |
| `aliases-added` | Upstream ids the curated globs don't already cover. Always applied. |
| `cliff-preserved` | Upstream disagrees on price, but the curated entry has multi-tier pricing. **Never** applied — see below. |
| `unshadowed` | A new model was ordered ahead of a broader glob that would have captured its traffic. |
| `alias-conflict` | A new model's id is claimed exactly by a curated entry. Reported, never resolved automatically. |
| `not-upstream` | Curated model absent from the feed. Kept as-is, never deleted. |
| `unchanged` | No difference. |

---

## What the merge will not do

`mergeCatalog` treats the curated file as the source of truth for everything the feed cannot know. These are the guarantees, each covered by a test in `packages/pricing/test/openrouter.test.ts`.

**Curated judgment is never overwritten.** Intelligence Index, workload fitness, deprecations, display names. Upstream contributes prices, context windows, aliases, and brand-new models — nothing else, and only where you opt in.

**Nothing is ever deleted.** A curated model missing from the feed is reported as `not-upstream` and kept. Models disappear from gateways for reasons that have nothing to do with whether you still send traffic to them.

**Context-price cliffs survive.** The feed publishes one flat price per model, so adopting it for a model with curated multi-tier pricing would silently erase a cliff — exactly the thing Routecast exists to warn about. When upstream disagrees on a multi-tier model, the change is reported as `cliff-preserved` and never applied, even with `--prices`.

**Adopting a price downgrades its confidence.** A gateway list price is not a provider-doc price. Applying one sets `pricingConfidence: "estimated"` and stamps dated provenance into `notes`, so the product keeps flagging it. Re-running restamps the date in place rather than growing the note.

**One model never inherits another's id.** An alias is only added if no *other* curated entry already answers to it.

---

## Resolution order is load-bearing

`createResolver` is first-match-wins over the model list, so **array order is priority**. Appending a model whose id falls under an existing glob would silently route its traffic to the more general entry — and price it at the wrong rate.

Concretely: curated `openai/gpt-5-5` carries the alias `gpt-5.5*`. Upstream ships `openai/gpt-5.5-pro` as a distinct, more expensive model. Appended naively, every `gpt-5.5-pro` request costs at `gpt-5-5` rates forever, with nothing in the output to suggest anything is wrong.

The merge detects this and **inserts the newcomer ahead of the glob that would capture it**, reporting which ids changed hands:

```
✓ unshadowed  openai/gpt-5-5-pro
    now answers "gpt-5.5-pro", "gpt-5.5-pro-20260423", previously resolved by openai/gpt-5-5
```

Reordering only happens when the newcomer is *strictly more specific* than the glob's literal stem. An **exact** claim is not specificity: curated `deepseek-chat*` deliberately routes the raw id `deepseek-chat` to `deepseek/deepseek-v4-flash`, and a newcomer literally named `deepseek-chat` must not steal it. Those ties are reported as `alias-conflict` with the curated mapping intact, for a human to settle.

The same principle applies when hand-editing. Prefer exact aliases plus a dated-snapshot pattern over a trailing wildcard when a suffixed sibling exists at a different price:

```jsonc
// claude-opus-5-fast is a separate $10/$50 model —
// "claude-opus-5*" would price fast-mode traffic at half rate
"aliases": ["claude-opus-5", "claude-opus-5-2*"]
```

An unmatched id surfaces as an explicit undercount warning. That is the safe failure; a wrong price is not.

---

## Feed quirks the converter handles

### Phantom-free models

Models billed off the token meter still report `"prompt": "0"` and `"completion": "0"`, with the real price under `image_output`, `image_token`, `image`, or `request`. Imported naively, every image-capable model in the feed — 45 of them today — enters the matrix as a **free text model**, and the routing recommender then proposes them as the cheapest way to generate text.

Three classes are rejected, each with a distinct skip reason:

| Class | Example | Rule |
|---|---|---|
| Non-text output | `black-forest-labs/flux.2-pro` | Output modalities must include `text`. |
| Unpriced multimodal | `google/lyria-3-pro-preview` (text+audio, `$0/$0`, **no** other meter) | Reject `$0/$0` when any output modality isn't text. |
| Meta-routers | `openrouter/auto`, `openrouter/free` | Skip the whole `openrouter/` author — not models. |

The `$0/$0` rule is narrower than it looks: it only fires when a model's output includes a **non-text** modality. A genuinely free text-only model would convert normally.

In practice none currently do — every free text model in the feed (17 of them, as of 2026-08-16) ships as a `:free` variant, so it is skipped one step earlier by the one-model-one-entry rule below. Worth knowing when a skip report shows a model you expected to see.

### Other shape notes

- **Variant suffixes.** Ids carry `:free`, `:batch`, `:thinking` after a colon. `:batch` is a real ~50%-off billing variant and is folded into the base model's `batchDiscount`; every other variant is skipped so one model yields one entry.
- **Cache prices are absolute, not multipliers.** `input_cache_read` / `input_cache_write` are per-token USD; the schema wants ratios, so the converter divides by `prompt` and validates the result lands in range.
- **No cliffs.** The feed has no concept of context-tier pricing — one flat price per model. Converted entries always carry a single unbounded tier.
- **`"-1"` means variable/unpriced**, not free.
- **Promotional prices carry no expiry field.** See below.

### Promotional prices are a real hazard

Verified against Anthropic's published rates on 2026-08-16, OpenRouter matched exactly on 7 of 8 Claude models, and the derived multipliers — cache read `0.1×`, cache write `1.25×`, batch `0.50` — matched exactly. The feed is accurate.

The exception: `anthropic/claude-sonnet-5` reads **$2/$10**, an *introductory* rate lapsing 2026-08-31. The standing rate is **$3/$15**. Nothing in the feed marks it as temporary.

So `--prices` will happily import a promo that dies in two weeks and silently under-forecast that model from then on. **Check the provider's own pricing page before accepting a suspiciously low row.** The matrix deliberately encodes $3/$15 for that model.

---

## Programmatic API

Everything the CLI does is exported from `@routecast/pricing`.

```ts
import {
  fetchOpenRouterModels,
  toModelEntries,
  mergeCatalog,
  summarizeChanges,
  defaultSnapshot,
} from "@routecast/pricing";

const models = await fetchOpenRouterModels({
  outputModalities: "all",
  requireOutput: ["text"],
});

const { entries, skipped } = toModelEntries(models, { sourcedOn: "2026-08-16" });

const { snapshot, changes } = mergeCatalog(defaultSnapshot, entries, {
  updatePrices: true,
  asOf: "2026-08-16",
});

console.log(summarizeChanges(changes));
```

| Export | Purpose |
|---|---|
| `OPENROUTER_MODELS_URL` | The feed endpoint. |
| `buildModelsUrl(opts)` | Feed URL for a modality filter. |
| `fetchOpenRouterModels(opts)` | Fetch + filter. Takes `fetchImpl` and `signal` for tests and cancellation. |
| `filterByModality(models, filter)` | Client-side require-all narrowing. |
| `toModelEntry(model, opts)` | One feed entry → `ModelEntry`, or `null` if unrepresentable. |
| `toModelEntries(models, opts)` | Whole feed → `{entries, skipped}`, with `:batch` folded in and duplicates dropped. |
| `mergeCatalog(base, incoming, opts)` | Fold a catalog into a snapshot → `{snapshot, changes}`. Validates before returning. |
| `summarizeChanges(changes)` | Counts per change kind. |
| `aliasMatches(glob, rawId)` | Does this alias glob cover this raw model id? |

`MergeOptions`: `addNew` (default `true`), `updatePrices` (default `false`), `updateContext` (default `false`), `addAliases` (default `true`), `asOf`, `version`.

Nothing here touches the network unless you call `fetchOpenRouterModels`, and nothing writes to disk — `mergeCatalog` returns a validated snapshot and leaves persistence to the caller.

---

## Recommended workflow

1. **`routecast catalog refresh`** — read the drift report. Price changes on models you actually use are the signal; the rest is noise.
2. **Spot-check anything surprising** against the provider's own pricing page. A large drop is more often a promo than a price cut.
3. **`routecast catalog refresh --write --prices`** — or hand-edit a few entries, which is usually the better move when only a handful of models matter to you.
4. **Resolve any `alias-conflict` lines by hand.**
5. **Set `pricingConfidence: "confirmed"`** only where you verified against provider docs, and cite the source in `notes`.
6. **`pnpm test`** — schema and structural invariants are enforced in CI, so a green JSON-only PR is safe to merge.
7. **Leave `asOf` alone unless you re-verified the whole snapshot.** Bumping it after patching three models tells every user that all 28 were re-checked, and silences the staleness warning that should still be firing.

See [CONTRIBUTING.md](../CONTRIBUTING.md) for the matrix schema itself.
