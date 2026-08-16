import {
  buildModelsUrl,
  createResolver,
  defaultSnapshot,
  fetchOpenRouterModels,
  filterByModality,
  type ModelEntry,
  mergeCatalog,
  type OpenRouterModel,
  pricingSnapshotSchema,
  toModelEntries,
  toModelEntry,
} from "@routecast/pricing";
import { describe, expect, it } from "vitest";

const textModel: OpenRouterModel = {
  id: "anthropic/claude-sonnet-4-6",
  canonical_slug: "anthropic/claude-sonnet-4-6-20250929",
  name: "Anthropic: Claude Sonnet 4.6",
  context_length: 1_000_000,
  architecture: { input_modalities: ["text", "image"], output_modalities: ["text"] },
  pricing: {
    prompt: "0.000003",
    completion: "0.000015",
    input_cache_read: "0.0000003",
    input_cache_write: "0.00000375",
    internal_reasoning: "0.000015",
  },
  supported_parameters: ["reasoning", "tools"],
};

const batchVariant: OpenRouterModel = {
  ...textModel,
  id: "anthropic/claude-sonnet-4-6:batch",
  pricing: { prompt: "0.0000015", completion: "0.0000075" },
};

const imageModel: OpenRouterModel = {
  id: "black-forest-labs/flux.2-pro",
  name: "Black Forest Labs: FLUX.2 Pro",
  context_length: 4096,
  architecture: { input_modalities: ["text", "image"], output_modalities: ["image"] },
  pricing: { image_output: "0.00000732" },
};

const cheapModel: OpenRouterModel = {
  id: "qwen/qwen3.7-flash",
  name: "Qwen: Qwen3.7 Flash",
  context_length: 1_000_000,
  architecture: { input_modalities: ["text"], output_modalities: ["text"] },
  pricing: { prompt: "0.00000003", completion: "0.00000013" },
  supported_parameters: ["tools"],
};

describe("buildModelsUrl", () => {
  it("maps the modality filter onto the endpoint's query param", () => {
    expect(buildModelsUrl()).toBe("https://openrouter.ai/api/v1/models");
    expect(buildModelsUrl({ outputModalities: "all" })).toBe(
      "https://openrouter.ai/api/v1/models?output_modalities=all",
    );
    expect(buildModelsUrl({ outputModalities: ["text", "image"] })).toBe(
      "https://openrouter.ai/api/v1/models?output_modalities=text%2Cimage",
    );
  });
});

describe("filterByModality", () => {
  const all = [textModel, imageModel, cheapModel];

  it("requires every listed modality to be present", () => {
    expect(filterByModality(all, { requireOutput: ["image"] }).map((m) => m.id)).toEqual([
      imageModel.id,
    ]);
    expect(filterByModality(all, { requireInput: ["image"] }).map((m) => m.id)).toEqual([
      textModel.id,
      imageModel.id,
    ]);
    expect(
      filterByModality(all, { requireInput: ["image"], requireOutput: ["text"] }).map((m) => m.id),
    ).toEqual([textModel.id]);
  });

  it("passes everything through when no filter is set", () => {
    expect(filterByModality(all, {})).toHaveLength(3);
  });
});

describe("fetchOpenRouterModels", () => {
  it("filters client-side on top of the server-side modality param", async () => {
    let seen = "";
    const fetchImpl = (async (url: string | URL) => {
      seen = String(url);
      return new Response(JSON.stringify({ data: [textModel, imageModel] }), { status: 200 });
    }) as unknown as typeof fetch;

    const models = await fetchOpenRouterModels({
      outputModalities: "all",
      requireOutput: ["image"],
      fetchImpl,
    });
    expect(seen).toContain("output_modalities=all");
    expect(models.map((m) => m.id)).toEqual([imageModel.id]);
  });

  it("throws with the status on a failed fetch", async () => {
    const fetchImpl = (async () =>
      new Response("nope", { status: 502, statusText: "Bad Gateway" })) as unknown as typeof fetch;
    await expect(fetchOpenRouterModels({ fetchImpl })).rejects.toThrow(/502/);
  });
});

describe("toModelEntry", () => {
  it("maps prices, cache multipliers and aliases onto the pricing schema", () => {
    const entry = toModelEntry(textModel);
    expect(entry).not.toBeNull();
    if (!entry) return;
    expect(entry.key).toBe("anthropic/claude-sonnet-4-6");
    expect(entry.provider).toBe("anthropic");
    expect(entry.displayName).toBe("Claude Sonnet 4.6");
    expect(entry.tiers).toEqual([{ upToContextTokens: null, inputPerMtok: 3, outputPerMtok: 15 }]);
    expect(entry.cache).toEqual({
      readMultiplier: 0.1,
      writeMultiplier: 1.25,
      minCacheableTokens: 1024,
    });
    expect(entry.reasoningBilledAs).toBe("output");
    expect(entry.pricingConfidence).toBe("estimated");
    expect(entry.aliases).toContain("claude-sonnet-4-6-20250929");
  });

  it("slugifies dotted ids and maps feed authors onto the provider enum", () => {
    const entry = toModelEntry(cheapModel);
    expect(entry?.key).toBe("alibaba/qwen3-7-flash");
    expect(entry?.provider).toBe("alibaba");
    expect(entry?.reasoningBilledAs).toBe("none");
    // Aliases are stored in normalized form, which is what the resolver matches against.
    expect(entry?.aliases).toContain("qwen3.7-flash");
    expect(
      createResolver({ ...defaultSnapshot, models: [entry as ModelEntry] }).resolve(
        "qwen/qwen3.7-flash",
      )?.key,
    ).toBe("alibaba/qwen3-7-flash");
  });

  it("returns null for models the schema cannot price", () => {
    expect(toModelEntry(imageModel)).toBeNull();
    expect(toModelEntry(batchVariant)).toBeNull();
  });

  it("rejects $0 multimodal models the feed simply never priced", () => {
    // google/lyria-* reports prompt/completion "0" with no meter of its own; importing it
    // would advertise a music model as the cheapest way to generate text.
    const unpriced: OpenRouterModel = {
      id: "google/lyria-3-pro-preview",
      name: "Google: Lyria 3 Pro",
      context_length: 1_048_576,
      architecture: { input_modalities: ["text"], output_modalities: ["text", "audio"] },
      pricing: { prompt: "0", completion: "0" },
    };
    expect(toModelEntry(unpriced)).toBeNull();
    expect(toModelEntries([unpriced]).skipped[0]?.reason).toContain("unpriced");

    // A genuinely free text-only model still converts.
    const free: OpenRouterModel = {
      ...unpriced,
      id: "liquid/lfm-2.5-2.6b",
      architecture: { input_modalities: ["text"], output_modalities: ["text"] },
    };
    expect(toModelEntry(free)?.tiers[0]).toEqual({
      upToContextTokens: null,
      inputPerMtok: 0,
      outputPerMtok: 0,
    });
  });

  it("rejects the openrouter/* meta-routers", () => {
    const router: OpenRouterModel = {
      id: "openrouter/auto",
      name: "Auto Router",
      context_length: 2_000_000,
      architecture: { input_modalities: ["text"], output_modalities: ["text"] },
      pricing: { prompt: "0", completion: "0" },
    };
    expect(toModelEntry(router)).toBeNull();
    expect(toModelEntries([router]).skipped[0]?.reason).toContain("meta-router");
  });

  it("produces entries that satisfy the snapshot schema", () => {
    const { entries } = toModelEntries([textModel, cheapModel]);
    expect(() =>
      pricingSnapshotSchema.parse({ asOf: "2026-08-15", version: "2026.08.15", models: entries }),
    ).not.toThrow();
  });
});

describe("toModelEntries", () => {
  it("folds :batch variants into the base model's batchDiscount", () => {
    const { entries, skipped } = toModelEntries([textModel, batchVariant, imageModel]);
    expect(entries).toHaveLength(1);
    expect(entries[0]?.batchDiscount).toBe(0.5);
    expect(skipped.map((s) => s.id)).toEqual([batchVariant.id, imageModel.id]);
  });

  it("keeps one entry per canonical key", () => {
    const twin: OpenRouterModel = { ...cheapModel, id: "qwen/qwen3_7-flash" };
    const { entries, skipped } = toModelEntries([cheapModel, twin]);
    expect(entries).toHaveLength(1);
    expect(skipped[0]?.reason).toContain("duplicate canonical key");
  });
});

describe("mergeCatalog", () => {
  const base = defaultSnapshot;

  it("reports price drift without applying it by default", () => {
    const drifted = toModelEntry({
      ...textModel,
      pricing: { prompt: "0.000009", completion: "0.000045" },
    });
    if (!drifted) throw new Error("fixture failed to convert");
    const { snapshot, changes } = mergeCatalog(base, [drifted]);
    const change = changes.find((c) => c.key === drifted.key && c.kind === "price-changed");
    expect(change?.applied).toBe(false);
    expect(snapshot.models.find((m) => m.key === drifted.key)?.tiers[0]?.inputPerMtok).toBe(
      base.models.find((m) => m.key === drifted.key)?.tiers[0]?.inputPerMtok,
    );
  });

  it("applies price drift when asked", () => {
    const drifted = toModelEntry({
      ...textModel,
      pricing: { prompt: "0.000009", completion: "0.000045" },
    });
    if (!drifted) throw new Error("fixture failed to convert");
    const { snapshot } = mergeCatalog(base, [drifted], { updatePrices: true });
    expect(snapshot.models.find((m) => m.key === drifted.key)?.tiers[0]).toEqual({
      upToContextTokens: null,
      inputPerMtok: 9,
      outputPerMtok: 45,
    });
  });

  it("never overwrites a curated multi-tier cliff with a flat upstream price", () => {
    const tiered = base.models.find((m) => m.tiers.length > 1);
    if (!tiered) return; // no cliffs in the bundled snapshot
    const flat = {
      ...tiered,
      tiers: [{ upToContextTokens: null, inputPerMtok: 0.01, outputPerMtok: 0.02 }],
    };
    const { snapshot, changes } = mergeCatalog(base, [flat], { updatePrices: true });
    expect(changes.find((c) => c.key === tiered.key)?.kind).toBe("cliff-preserved");
    expect(snapshot.models.find((m) => m.key === tiered.key)?.tiers).toHaveLength(
      tiered.tiers.length,
    );
  });

  it("preserves curated intelligence/fitness metadata on refreshed models", () => {
    const curated = base.models.find((m) => m.intelligenceIndex !== undefined);
    if (!curated) throw new Error("expected a curated model with an intelligence index");
    const upstream = { ...curated, intelligenceIndex: undefined, workloadFitness: undefined };
    const { snapshot } = mergeCatalog(base, [upstream], { updatePrices: true });
    const merged = snapshot.models.find((m) => m.key === curated.key);
    expect(merged?.intelligenceIndex).toBe(curated.intelligenceIndex);
    expect(merged?.workloadFitness).toEqual(curated.workloadFitness);
  });

  it("appends new models and keeps curated-only models", () => {
    const fresh = toModelEntry(cheapModel);
    if (!fresh) throw new Error("fixture failed to convert");
    const { snapshot, changes } = mergeCatalog(base, [fresh], { asOf: "2026-08-15" });
    expect(snapshot.models).toHaveLength(base.models.length + 1);
    expect(snapshot.asOf).toBe("2026-08-15");
    expect(snapshot.version).toBe("2026.08.15");
    expect(changes.filter((c) => c.kind === "not-upstream")).toHaveLength(base.models.length);
    expect(changes.find((c) => c.key === fresh.key)?.kind).toBe("added");
  });

  it("downgrades confidence and stamps provenance when it adopts an upstream price", () => {
    const curated = base.models.find((m) => m.pricingConfidence === "confirmed");
    if (!curated) throw new Error("expected a confirmed-price model in the snapshot");
    const tier = curated.tiers[0];
    if (!tier) throw new Error("expected a priced model");
    const upstream: ModelEntry = {
      ...curated,
      tiers: [{ ...tier, inputPerMtok: tier.inputPerMtok * 2 }],
    };
    const { snapshot } = mergeCatalog(base, [upstream], {
      updatePrices: true,
      asOf: "2026-08-16",
    });
    const merged = snapshot.models.find((m) => m.key === curated.key);
    expect(merged?.pricingConfidence).toBe("estimated");
    expect(merged?.notes).toContain("price refreshed from the openrouter catalog 2026-08-16");

    // A later refresh restamps the date in place instead of growing the note forever.
    const driftedAgain: ModelEntry = {
      ...upstream,
      tiers: [{ ...tier, inputPerMtok: tier.inputPerMtok * 3 }],
    };
    const twice = mergeCatalog(snapshot, [driftedAgain], {
      updatePrices: true,
      asOf: "2026-09-01",
    });
    const note = twice.snapshot.models.find((m) => m.key === curated.key)?.notes ?? "";
    expect(note).toContain("2026-09-01");
    expect(note.match(/price refreshed/g)).toHaveLength(1);
  });

  it("orders a new model ahead of a broader glob that would capture its traffic", () => {
    // "gpt-5-5*"-style curated globs swallow genuinely distinct models like "gpt-5.5-pro".
    const shadower = base.models.find((m) => m.aliases.some((a) => a.endsWith("*")));
    if (!shadower) throw new Error("expected a wildcard alias in the snapshot");
    const stem = shadower.aliases.find((a) => a.endsWith("*"))?.slice(0, -1) ?? "";
    const newcomer: ModelEntry = {
      ...shadower,
      key: `${shadower.key}-pro`,
      displayName: `${shadower.displayName} Pro`,
      aliases: [`${stem}-pro`],
    };
    const { snapshot, changes } = mergeCatalog(base, [newcomer]);
    expect(changes.find((c) => c.key === newcomer.key && c.kind === "unshadowed")).toBeDefined();
    // The specific model wins its own id; the general one keeps everything else.
    const resolver = createResolver(snapshot);
    expect(resolver.resolve(`${stem}-pro`)?.key).toBe(newcomer.key);
    expect(resolver.resolve(stem.replace(/-$/, ""))?.key).toBe(shadower.key);
  });

  it("leaves an exact curated id claim alone and reports the conflict", () => {
    // "deepseek-chat*" deliberately routes the raw id to v4-flash; a newcomer literally
    // named "deepseek-chat" must not inherit it just because it is new.
    const curated = base.models.find((m) => m.aliases.some((a) => a.endsWith("*")));
    if (!curated) throw new Error("expected a wildcard alias in the snapshot");
    const claimed = curated.aliases.find((a) => a.endsWith("*"))?.slice(0, -1) ?? "";
    const newcomer: ModelEntry = {
      ...curated,
      key: `other/${claimed}`,
      aliases: [claimed],
    };
    const { snapshot, changes } = mergeCatalog(base, [newcomer]);
    const conflict = changes.find((c) => c.key === newcomer.key && c.kind === "alias-conflict");
    expect(conflict?.applied).toBe(false);
    expect(conflict?.detail).toContain(curated.key);
    expect(createResolver(snapshot).resolve(claimed)?.key).toBe(curated.key);
  });

  it("refuses to hand one model an alias another model already answers to", () => {
    const [first, second] = base.models;
    if (!first || !second) throw new Error("expected at least two curated models");
    const upstream: ModelEntry = { ...second, aliases: [...second.aliases, ...first.aliases] };
    const { snapshot } = mergeCatalog(base, [upstream]);
    const merged = snapshot.models.find((m) => m.key === second.key);
    expect(merged?.aliases).toEqual(second.aliases);
  });

  it("can skip appending new models", () => {
    const fresh = toModelEntry(cheapModel);
    if (!fresh) throw new Error("fixture failed to convert");
    const { snapshot, changes } = mergeCatalog(base, [fresh], { addNew: false });
    expect(snapshot.models).toHaveLength(base.models.length);
    expect(changes.find((c) => c.key === fresh.key)?.applied).toBe(false);
  });
});
