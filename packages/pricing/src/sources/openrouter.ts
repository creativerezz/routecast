import { normalizeModelId } from "../resolve.js";
import type { CacheConfig, ModelEntry, Provider } from "../schema.js";

/**
 * OpenRouter's /api/v1/models feed. Routecast never routes through OpenRouter —
 * this is a *catalog source*: one endpoint that lists ~550 models with list
 * prices, context windows and modalities, used to refresh data/models.json and
 * to answer "what exists at this price point" without hand-editing JSON.
 */
export const OPENROUTER_MODELS_URL = "https://openrouter.ai/api/v1/models";

/** Modality values the feed uses on both sides of the arrow. */
export type Modality =
  | "text"
  | "image"
  | "audio"
  | "video"
  | "file"
  | "embeddings"
  | "rerank"
  | "speech"
  | "transcription";

/** Raw feed entry. Only the fields Routecast reads are typed; the feed carries more. */
export interface OpenRouterModel {
  id: string;
  canonical_slug?: string | null;
  name: string;
  created?: number;
  description?: string;
  context_length?: number | null;
  architecture?: {
    modality?: string;
    input_modalities?: string[];
    output_modalities?: string[];
    tokenizer?: string | null;
  };
  /** Per-token USD prices as decimal strings. "0" = free, "-1" = variable/unpriced. */
  pricing?: Record<string, string>;
  top_provider?: {
    context_length?: number | null;
    max_completion_tokens?: number | null;
    is_moderated?: boolean;
  };
  supported_parameters?: string[];
}

export interface ModalityFilter {
  /**
   * Value for the endpoint's `output_modalities` query param. The API defaults to
   * text-only, so pass `"all"` to see image/audio/video/embedding models too.
   */
  outputModalities?: Modality[] | "all";
  /** Keep only models whose input modalities include every one of these. */
  requireInput?: Modality[];
  /** Keep only models whose output modalities include every one of these. */
  requireOutput?: Modality[];
}

export interface FetchOptions extends ModalityFilter {
  baseUrl?: string;
  /** Injectable for tests / proxies. */
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
}

/** Build the feed URL for a modality filter (the `output_modalities` param is server-side). */
export function buildModelsUrl(opts: ModalityFilter & { baseUrl?: string } = {}): string {
  const url = new URL(opts.baseUrl ?? OPENROUTER_MODELS_URL);
  const out = opts.outputModalities;
  if (out === "all") url.searchParams.set("output_modalities", "all");
  else if (out?.length) url.searchParams.set("output_modalities", out.join(","));
  return url.toString();
}

function modalities(model: OpenRouterModel, side: "input" | "output"): string[] {
  const arch = model.architecture;
  return (side === "input" ? arch?.input_modalities : arch?.output_modalities) ?? [];
}

/** Client-side modality narrowing (the endpoint filters output only, and only coarsely). */
export function filterByModality(models: OpenRouterModel[], f: ModalityFilter): OpenRouterModel[] {
  const wantIn = f.requireInput ?? [];
  const wantOut = f.requireOutput ?? [];
  if (wantIn.length === 0 && wantOut.length === 0) return models;
  return models.filter((m) => {
    const ins = modalities(m, "input");
    const outs = modalities(m, "output");
    return wantIn.every((x) => ins.includes(x)) && wantOut.every((x) => outs.includes(x));
  });
}

/** Fetch the live catalog, applying both the server-side and client-side modality filters. */
export async function fetchOpenRouterModels(opts: FetchOptions = {}): Promise<OpenRouterModel[]> {
  const doFetch = opts.fetchImpl ?? globalThis.fetch;
  const url = buildModelsUrl(opts);
  const res = await doFetch(url, {
    signal: opts.signal,
    headers: { accept: "application/json" },
  });
  if (!res.ok) {
    throw new Error(`OpenRouter catalog fetch failed: ${res.status} ${res.statusText} (${url})`);
  }
  const body = (await res.json()) as { data?: OpenRouterModel[] };
  if (!Array.isArray(body.data)) throw new Error(`OpenRouter catalog returned no "data" array`);
  return filterByModality(body.data, opts);
}

/** Feed author prefix → Routecast provider enum. Unmapped authors become "other". */
const PROVIDER_BY_AUTHOR: Record<string, Provider> = {
  alibaba: "alibaba",
  amazon: "amazon",
  anthropic: "anthropic",
  cohere: "cohere",
  deepseek: "deepseek",
  google: "google",
  meta: "meta",
  "meta-llama": "meta",
  mistral: "mistral",
  mistralai: "mistral",
  moonshot: "moonshot",
  moonshotai: "moonshot",
  openai: "openai",
  qwen: "alibaba",
  "x-ai": "xai",
  xai: "xai",
};

/** Suffixes after ":" that describe a billing/serving variant rather than a distinct model. */
const BATCH_VARIANT = "batch";

/** Meta-routers ("openrouter/auto", "openrouter/free") — no fixed model, no fixed price. */
const ROUTER_AUTHOR = "openrouter";

interface ParsedId {
  author: string;
  slug: string;
  /** ":batch", ":free", ":thinking"… or null for the base model. */
  variant: string | null;
}

function parseId(id: string): ParsedId {
  const [path = "", variant] = id.split(":");
  const slash = path.indexOf("/");
  const author = slash === -1 ? "other" : path.slice(0, slash);
  const slug = slash === -1 ? path : path.slice(slash + 1);
  return { author: author.toLowerCase(), slug, variant: variant ?? null };
}

/** "gpt-5.5" → "gpt-5-5" — matches the dash-only slug convention already in data/models.json. */
function slugify(slug: string): string {
  return slug
    .toLowerCase()
    .replace(/[._]/g, "-")
    .replace(/[^a-z0-9-]/g, "")
    .replace(/-{2,}/g, "-")
    .replace(/^-|-$/g, "");
}

/** "Qwen: Qwen3.8 27B" → "Qwen3.8 27B" (the author is already in the key). */
function displayName(model: OpenRouterModel, fallback: string): string {
  const name = (model.name ?? "").trim();
  if (!name) return fallback;
  const colon = name.indexOf(": ");
  return colon === -1 ? name : name.slice(colon + 2);
}

function price(pricing: Record<string, string> | undefined, field: string): number | null {
  const raw = pricing?.[field];
  if (raw === undefined) return null;
  const n = Number(raw);
  // "-1" marks variable/unpriced in the feed.
  return Number.isFinite(n) && n >= 0 ? n : null;
}

const PER_MTOK = 1_000_000;

function round(n: number, digits: number): number {
  const f = 10 ** digits;
  return Math.round(n * f) / f;
}

export interface ConvertOptions {
  /**
   * The feed does not publish provider minimum cacheable prefixes; this is used for
   * every model that exposes a cache-read price. 1024 matches Anthropic/OpenAI floors.
   */
  minCacheableTokens?: number;
  /** Stamped into `notes` so a refreshed entry says where its numbers came from. */
  sourcedOn?: string;
}

export interface ConversionResult {
  entries: ModelEntry[];
  /** Models the pricing schema cannot express (image/audio-priced, unpriced, variants). */
  skipped: Array<{ id: string; reason: string }>;
}

function deriveCache(
  pricing: Record<string, string> | undefined,
  promptPerToken: number,
  minCacheableTokens: number,
): CacheConfig | null {
  const read = price(pricing, "input_cache_read");
  if (promptPerToken <= 0 || read === null || read <= 0) return null;
  const readMultiplier = round(read / promptPerToken, 4);
  if (!(readMultiplier > 0 && readMultiplier < 1)) return null;
  const write = price(pricing, "input_cache_write");
  const writeMultiplier = write !== null && write > 0 ? round(write / promptPerToken, 4) : null;
  return {
    readMultiplier,
    ...(writeMultiplier !== null && writeMultiplier > 0 && writeMultiplier <= 2
      ? { writeMultiplier }
      : {}),
    minCacheableTokens,
  };
}

function deriveReasoningBilling(model: OpenRouterModel): ModelEntry["reasoningBilledAs"] {
  const params = model.supported_parameters ?? [];
  const reasons = params.includes("reasoning") || params.includes("include_reasoning");
  if (!reasons) return "none";
  const internal = price(model.pricing, "internal_reasoning");
  const completion = price(model.pricing, "completion");
  if (internal !== null && internal > 0 && completion !== null && internal !== completion) {
    return "separate";
  }
  return "output";
}

/**
 * Map one feed entry onto a `ModelEntry`, or null when the schema cannot represent it.
 *
 * Deliberately lossy: the feed has no Intelligence Index, no workload fitness and no
 * context-tier cliffs, so converted entries carry a single unbounded tier and are marked
 * `pricingConfidence: "estimated"`. `mergeCatalog` preserves those curated fields.
 */
export function toModelEntry(model: OpenRouterModel, opts: ConvertOptions = {}): ModelEntry | null {
  const { author, slug, variant } = parseId(model.id);
  if (variant || author === ROUTER_AUTHOR) return null;

  // Image/video/speech models report `prompt: "0"` and bill per image/second instead.
  // Admitting them would plant $0 "free text models" in the matrix, so require text out.
  const outs = modalities(model, "output");
  if (outs.length > 0 && !outs.includes("text")) return null;

  const prompt = price(model.pricing, "prompt");
  const completion = price(model.pricing, "completion");
  if (prompt === null || completion === null) return null;

  // A $0/$0 model that also emits audio or image is unpriced, not free: the feed simply
  // does not publish its meter (google/lyria-*). Genuinely free text models emit text only.
  if (prompt === 0 && completion === 0 && outs.some((o) => o !== "text")) return null;

  const contextWindow = model.context_length ?? model.top_provider?.context_length ?? null;
  if (!contextWindow || contextWindow <= 0) return null;

  const canonicalSlug = slugify(slug);
  if (!canonicalSlug) return null;
  const key = `${PROVIDER_BY_AUTHOR[author] ?? "other"}/${canonicalSlug}`;
  // Aliases are matched against normalized log ids, so store them normalized. For authors
  // the normalizer already strips ("anthropic/…") the full id and the bare slug collapse to
  // one pattern; for the rest both forms are kept so raw gateway ids still resolve.
  const aliases = new Set<string>([normalizeModelId(model.id), normalizeModelId(slug)]);
  if (model.canonical_slug) {
    aliases.add(normalizeModelId(model.canonical_slug));
    aliases.add(normalizeModelId(parseId(model.canonical_slug).slug));
  }

  // A model nobody can name is worse than no entry: it would fail schema validation
  // (aliases: min 1) and take the whole refresh down with it.
  const patterns = [...aliases].filter(Boolean);
  if (patterns.length === 0) return null;

  return {
    key,
    provider: PROVIDER_BY_AUTHOR[author] ?? "other",
    displayName: displayName(model, slug),
    aliases: patterns,
    contextWindow: Math.trunc(contextWindow),
    tiers: [
      {
        upToContextTokens: null,
        // 6dp, not 4: sub-$0.01/Mtok models exist and must not round to "free".
        inputPerMtok: round(prompt * PER_MTOK, 6),
        outputPerMtok: round(completion * PER_MTOK, 6),
      },
    ],
    cache: deriveCache(model.pricing, prompt, opts.minCacheableTokens ?? 1024),
    reasoningBilledAs: deriveReasoningBilling(model),
    pricingConfidence: "estimated",
    notes:
      `openrouter list price (${model.id})${opts.sourcedOn ? ` · ${opts.sourcedOn}` : ""}` +
      // Multimodal models bill image output on a separate meter the token engine can't see.
      (price(model.pricing, "image_output")
        ? " · image output billed separately, not modeled"
        : ""),
  };
}

/**
 * Convert a whole feed. `:batch` variants are folded into their base model as
 * `batchDiscount`; every other `:variant` id is skipped so one model yields one entry.
 */
export function toModelEntries(
  models: OpenRouterModel[],
  opts: ConvertOptions = {},
): ConversionResult {
  const batchRatioById = new Map<string, number>();
  const byId = new Map(models.map((m) => [m.id, m]));
  for (const m of models) {
    const { variant } = parseId(m.id);
    if (variant !== BATCH_VARIANT) continue;
    const baseId = m.id.slice(0, m.id.length - BATCH_VARIANT.length - 1);
    const base = byId.get(baseId);
    const basePrompt = price(base?.pricing, "prompt");
    const batchPrompt = price(m.pricing, "prompt");
    if (basePrompt && batchPrompt && batchPrompt > 0 && batchPrompt < basePrompt) {
      batchRatioById.set(baseId, round(batchPrompt / basePrompt, 4));
    }
  }

  const entries: ModelEntry[] = [];
  const skipped: ConversionResult["skipped"] = [];
  const seenKeys = new Set<string>();

  for (const m of models) {
    const { variant } = parseId(m.id);
    if (variant) {
      skipped.push({ id: m.id, reason: `":${variant}" variant` });
      continue;
    }
    const entry = toModelEntry(m, opts);
    if (!entry) {
      const outs = modalities(m, "output");
      const label = outs.join("+") || "unknown";
      let reason = `no per-token prompt/completion price (outputs: ${label})`;
      if (parseId(m.id).author === ROUTER_AUTHOR) reason = "meta-router, not a model";
      else if (outs.length > 0 && !outs.includes("text"))
        reason = `non-text output (${label}) — priced off the token meter`;
      else if (outs.some((o) => o !== "text"))
        reason = `unpriced by the feed (outputs: ${label}) — $0 would be a phantom free model`;
      skipped.push({ id: m.id, reason });
      continue;
    }
    if (seenKeys.has(entry.key)) {
      skipped.push({ id: m.id, reason: `duplicate canonical key "${entry.key}"` });
      continue;
    }
    seenKeys.add(entry.key);
    const batchDiscount = batchRatioById.get(m.id);
    entries.push(batchDiscount ? { ...entry, batchDiscount } : entry);
  }

  return { entries, skipped };
}
