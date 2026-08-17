import { writeFile } from "node:fs/promises";
import {
  defaultSnapshot,
  fetchOpenRouterModels,
  type Modality,
  mergeCatalog,
  type OpenRouterModel,
  summarizeChanges,
  toModelEntries,
} from "@routecast/pricing";
import type { Command } from "commander";
import pc from "picocolors";

const PER_MTOK = 1_000_000;

interface ListFlags {
  outputModalities: string;
  requireInput?: string;
  requireOutput?: string;
  maxPrice?: string;
  free?: boolean;
  sort: string;
  limit: string;
  json?: boolean;
}

interface RefreshFlags {
  outputModalities: string;
  write?: boolean;
  out: string;
  prices?: boolean;
  context?: boolean;
  new?: boolean;
  json?: boolean;
}

function parseModalities(value: string | undefined): Modality[] | undefined {
  if (!value) return undefined;
  const parts = value
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  return parts.length > 0 ? (parts as Modality[]) : undefined;
}

function num(pricing: Record<string, string> | undefined, field: string): number | null {
  const raw = pricing?.[field];
  if (raw === undefined) return null;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

/** Image/video/speech models still report `prompt: "0"` — their real meter is elsewhere. */
function billsPerToken(model: OpenRouterModel): boolean {
  const outs = model.architecture?.output_modalities ?? [];
  return outs.length === 0 || outs.includes("text");
}

/** Blended $/Mtok at a 3:1 input:output ratio, or null for models without token pricing. */
function blended(model: OpenRouterModel): number | null {
  if (!billsPerToken(model)) return null;
  const input = num(model.pricing, "prompt");
  const output = num(model.pricing, "completion");
  if (input === null || output === null) return null;
  return ((3 * input + output) / 4) * PER_MTOK;
}

function priceLabel(model: OpenRouterModel): string {
  const input = num(model.pricing, "prompt");
  const output = num(model.pricing, "completion");
  if (billsPerToken(model) && input !== null && output !== null) {
    return `${(input * PER_MTOK).toFixed(3).padStart(9)} ${(output * PER_MTOK).toFixed(3).padStart(9)}`;
  }
  const image = num(model.pricing, "image_output") ?? num(model.pricing, "image_token");
  if (image) return `${pc.dim("    img/M")} ${(image * PER_MTOK).toFixed(2).padStart(9)}`;
  const perRequest = num(model.pricing, "image") ?? num(model.pricing, "request");
  if (perRequest) return `${pc.dim("    ea/$ ")} ${perRequest.toFixed(4).padStart(9)}`;
  return pc.dim(`${"—".padStart(9)} ${"—".padStart(9)}`);
}

function modalityLabel(model: OpenRouterModel): string {
  const ins = model.architecture?.input_modalities ?? [];
  const outs = model.architecture?.output_modalities ?? [];
  return `${ins.map((m) => m[0]).join("") || "?"}→${outs.map((m) => m[0]).join("") || "?"}`;
}

async function load(outputModalities: string, filters: Partial<ListFlags> = {}) {
  const raw = outputModalities.trim().toLowerCase();
  return fetchOpenRouterModels({
    outputModalities: raw === "all" ? "all" : parseModalities(raw),
    requireInput: parseModalities(filters.requireInput),
    requireOutput: parseModalities(filters.requireOutput),
  });
}

export function registerCatalogCommand(program: Command): void {
  const catalog = program
    .command("catalog")
    .description(
      "browse the live OpenRouter model catalog (~550 models) by modality and price,\n" +
        "and refresh the bundled pricing matrix from it",
    );

  catalog
    .command("list", { isDefault: true })
    .description("list live catalog models, cheapest first")
    .option(
      "--output-modalities <list>",
      'server-side filter: text | image | audio | video | embeddings | "all"',
      "text",
    )
    .option("--require-input <list>", "keep only models accepting ALL of these inputs, e.g. image")
    .option("--require-output <list>", "keep only models emitting ALL of these outputs")
    .option("--max-price <usd>", "blended $/Mtok ceiling (3:1 input:output)")
    .option("--free", "only $0 models")
    .option("--sort <field>", "blend | in | out | context | name", "blend")
    .option("--limit <n>", "rows to print", "30")
    .option("--json", "emit the filtered catalog as JSON")
    .action(async (flags: ListFlags) => {
      const models = await load(flags.outputModalities, flags);
      const maxPrice = flags.maxPrice === undefined ? null : Number(flags.maxPrice);

      let rows = models.filter((m) => {
        const b = blended(m);
        if (flags.free) return b === 0;
        if (maxPrice !== null) return b !== null && b <= maxPrice;
        return true;
      });

      const key = flags.sort;
      // Models billed off the token meter have no comparable per-token price — treat it as
      // missing so they sort last instead of leading the table at a phantom $0.
      const tokenPrice = (m: OpenRouterModel, field: string) =>
        billsPerToken(m) ? num(m.pricing, field) : null;
      rows = rows.sort((a, b) => {
        if (key === "name") return a.id.localeCompare(b.id);
        if (key === "context") return (b.context_length ?? 0) - (a.context_length ?? 0);
        const field = key === "in" ? "prompt" : key === "out" ? "completion" : null;
        const av = field ? tokenPrice(a, field) : blended(a);
        const bv = field ? tokenPrice(b, field) : blended(b);
        return (av ?? Number.POSITIVE_INFINITY) - (bv ?? Number.POSITIVE_INFINITY);
      });

      const parsedLimit = Number(flags.limit);
      const limit = Number.isFinite(parsedLimit) && parsedLimit > 0 ? parsedLimit : 30;
      const shown = rows.slice(0, limit);

      if (flags.json) {
        process.stdout.write(`${JSON.stringify(shown, null, 2)}\n`);
        return;
      }

      console.log("");
      console.log(
        `${pc.bold(pc.cyan("⚡ openrouter catalog"))} ${pc.dim(
          `${rows.length} models match · showing ${shown.length} · sorted by ${key}`,
        )}`,
      );
      console.log(
        pc.dim(
          `  ${"model".padEnd(38)} ${"mode".padEnd(7)} ${"in $/M".padStart(9)} ${"out $/M".padStart(9)} ${"ctx".padStart(7)}`,
        ),
      );
      for (const m of shown) {
        const ctx = m.context_length ? `${Math.round(m.context_length / 1000)}k` : "—";
        console.log(
          `  ${m.id.slice(0, 38).padEnd(38)} ${modalityLabel(m).padEnd(7)} ${priceLabel(m)} ${ctx.padStart(7)}`,
        );
      }
      if (rows.length > shown.length) {
        console.log(pc.dim(`  … ${rows.length - shown.length} more — raise --limit`));
      }
      console.log(
        pc.dim("\n  prices are OpenRouter list prices; image rows are per output image-token\n"),
      );
    });

  catalog
    .command("refresh")
    .description("diff the bundled pricing matrix against the live catalog (write with --write)")
    .option("--output-modalities <list>", "modalities to pull from the catalog", "text")
    .option("--write", "write the merged snapshot instead of only reporting")
    .option("-o, --out <path>", "output file for --write", "packages/pricing/data/models.json")
    .option("--prices", "adopt upstream prices for existing models")
    .option("--context", "adopt upstream context windows for existing models")
    .option("--no-new", "do not append models missing from the matrix")
    .option("--json", "emit the change list as JSON")
    .action(async (flags: RefreshFlags) => {
      const today = new Date().toISOString().slice(0, 10);
      const models = await load(flags.outputModalities);
      const { entries, skipped } = toModelEntries(models, { sourcedOn: today });
      const { snapshot, changes } = mergeCatalog(defaultSnapshot, entries, {
        addNew: flags.new !== false,
        updatePrices: Boolean(flags.prices),
        updateContext: Boolean(flags.context),
        asOf: today,
      });
      const counts = summarizeChanges(changes);

      if (flags.json) {
        process.stdout.write(`${JSON.stringify({ counts, changes, skipped }, null, 2)}\n`);
      } else {
        console.log("");
        console.log(
          `${pc.bold(pc.cyan("⚡ catalog refresh"))} ${pc.dim(
            `${defaultSnapshot.models.length} curated vs ${entries.length} upstream (${skipped.length} upstream entries unpriceable by the schema)`,
          )}`,
        );
        console.log("");
        for (const c of changes) {
          if (c.kind === "unchanged") continue;
          const mark = c.applied ? pc.green("✓") : pc.yellow("·");
          console.log(
            `  ${mark} ${pc.bold(c.kind.padEnd(16))} ${c.key.padEnd(34)} ${pc.dim(c.detail)}`,
          );
        }
        console.log("");
        console.log(
          pc.dim(
            `  ${counts.added} new · ${counts["price-changed"]} price drift · ${counts["context-changed"]} context drift · ` +
              `${counts["cliff-preserved"]} cliffs preserved · ${counts.unshadowed} reordered · ` +
              `${counts["alias-conflict"]} id conflicts · ` +
              `${counts["not-upstream"]} curated-only · ${counts.unchanged} unchanged`,
          ),
        );
        console.log(
          pc.dim(`  ${pc.green("✓")} in the merged snapshot   ${pc.yellow("·")} reported only`),
        );
        if (!flags.write) {
          console.log(
            pc.dim(
              "  dry run — nothing written. re-run with --write --prices --context, then PR data/models.json\n",
            ),
          );
        }
      }

      if (flags.write) {
        await writeFile(flags.out, `${JSON.stringify(snapshot, null, 2)}\n`, "utf8");
        if (!flags.json) console.log(pc.green(`  wrote ${flags.out} (asOf ${snapshot.asOf})\n`));
      }
    });
}
