import { aliasMatches } from "../resolve.js";
import type { ModelEntry, PricingSnapshot } from "../schema.js";
import { pricingSnapshotSchema } from "../schema.js";

export type CatalogChangeKind =
  | "added"
  | "price-changed"
  | "context-changed"
  | "aliases-added"
  | "cliff-preserved"
  | "unshadowed"
  | "alias-conflict"
  | "unchanged"
  | "not-upstream";

export interface CatalogChange {
  key: string;
  kind: CatalogChangeKind;
  detail: string;
  /** True when the change was written into the returned snapshot (vs. reported only). */
  applied: boolean;
}

export interface MergeOptions {
  /** Append models the curated snapshot does not have yet. Default true. */
  addNew?: boolean;
  /** Overwrite curated prices with upstream prices. Default false — report only. */
  updatePrices?: boolean;
  /** Overwrite curated context windows with upstream values. Default false. */
  updateContext?: boolean;
  /** Union upstream aliases into curated entries so raw gateway ids resolve. Default true. */
  addAliases?: boolean;
  /** `asOf` for the merged snapshot (YYYY-MM-DD). Defaults to the base snapshot's. */
  asOf?: string;
  /** `version` for the merged snapshot. Defaults to `asOf` with dots. */
  version?: string;
}

export interface MergeResult {
  snapshot: PricingSnapshot;
  changes: CatalogChange[];
}

const EPSILON = 1e-9;

function samePrice(a: number, b: number): boolean {
  return Math.abs(a - b) < EPSILON;
}

/** Append the provenance of a refreshed price once, however often the refresh is re-run. */
const REFRESH_MARK = "price refreshed from the openrouter catalog";

function stampRefreshedNotes(notes: string | undefined, asOf: string): string {
  const mark = `${REFRESH_MARK} ${asOf}`;
  if (!notes) return mark;
  return notes.includes(REFRESH_MARK)
    ? notes.replace(/price refreshed from the openrouter catalog [\d-]+/, mark)
    : `${notes} · ${mark}`;
}

/**
 * True when `glob` swallows `alias` only by way of its wildcard — i.e. the incoming id is
 * strictly more specific than what the glob literally spells out ("gpt-5.5*" vs "gpt-5.5-pro").
 *
 * An exact claim is not specificity: a curated `deepseek-chat*` deliberately routes the raw id
 * "deepseek-chat" somewhere, and a newcomer literally called "deepseek-chat" must not steal it.
 */
function capturedByWildcard(glob: string, alias: string): boolean {
  if (!aliasMatches(glob, alias)) return false;
  return glob.replaceAll("*", "") !== alias;
}

/**
 * Index of the first entry whose glob would capture `entry`'s more specific id.
 *
 * `createResolver` is first-match-wins, so a broad curated glob sitting ahead of a genuinely
 * distinct model would price the newcomer's traffic at the general model's rate.
 * Returns -1 when nothing shadows it.
 */
function shadowedBy(models: ModelEntry[], entry: ModelEntry): number {
  return models.findIndex(
    (m) =>
      m.key !== entry.key &&
      entry.aliases.some((a) => m.aliases.some((g) => capturedByWildcard(g, a))),
  );
}

/** Entries that claim exactly the same id as `entry` — a genuine tie a human has to break. */
function exactClaimants(models: ModelEntry[], entry: ModelEntry): ModelEntry[] {
  return models.filter(
    (m) =>
      m.key !== entry.key &&
      entry.aliases.some((a) =>
        m.aliases.some((g) => aliasMatches(g, a) && g.replaceAll("*", "") === a),
      ),
  );
}

/**
 * Fold a fetched catalog into the curated snapshot.
 *
 * The curated data is the source of truth for everything the feed cannot know —
 * Intelligence Index, workload fitness, context-price cliffs, deprecations, display
 * names, `pricingConfidence`. Upstream only ever contributes prices, context windows,
 * aliases and brand-new models, and only where the caller opts in. Nothing is deleted:
 * a curated model missing upstream is reported as `not-upstream`, never dropped.
 */
export function mergeCatalog(
  base: PricingSnapshot,
  incoming: ModelEntry[],
  opts: MergeOptions = {},
): MergeResult {
  const addNew = opts.addNew ?? true;
  const addAliases = opts.addAliases ?? true;
  const incomingByKey = new Map(incoming.map((m) => [m.key, m]));
  const changes: CatalogChange[] = [];

  const models = base.models.map((curated) => {
    const upstream = incomingByKey.get(curated.key);
    if (!upstream) {
      changes.push({
        key: curated.key,
        kind: "not-upstream",
        detail: "not in the fetched catalog — curated entry kept as-is",
        applied: false,
      });
      return curated;
    }

    let next = curated;
    const curatedTier = curated.tiers[0];
    const upstreamTier = upstream.tiers[0];

    if (curatedTier && upstreamTier) {
      const drifted =
        !samePrice(curatedTier.inputPerMtok, upstreamTier.inputPerMtok) ||
        !samePrice(curatedTier.outputPerMtok, upstreamTier.outputPerMtok);
      const money = (t: { inputPerMtok: number; outputPerMtok: number }) =>
        `$${t.inputPerMtok}/$${t.outputPerMtok} per Mtok`;

      if (drifted && curated.tiers.length > 1) {
        // Upstream publishes one flat price; overwriting would erase a curated cliff.
        changes.push({
          key: curated.key,
          kind: "cliff-preserved",
          detail: `curated ${curated.tiers.length}-tier pricing kept (upstream flat ${money(upstreamTier)})`,
          applied: false,
        });
      } else if (drifted) {
        const apply = opts.updatePrices === true;
        changes.push({
          key: curated.key,
          kind: "price-changed",
          detail: `${money(curatedTier)} → ${money(upstreamTier)}`,
          applied: apply,
        });
        if (apply) {
          // A gateway list price is not a provider-doc price: adopting it downgrades the
          // entry's confidence so the product keeps flagging it, per the honesty rules.
          next = {
            ...next,
            tiers: upstream.tiers,
            pricingConfidence: "estimated",
            notes: stampRefreshedNotes(next.notes, opts.asOf ?? base.asOf),
          };
        }
      }
    }

    if (upstream.contextWindow !== curated.contextWindow) {
      const apply = opts.updateContext === true;
      changes.push({
        key: curated.key,
        kind: "context-changed",
        detail: `${curated.contextWindow.toLocaleString("en-US")} → ${upstream.contextWindow.toLocaleString("en-US")} tokens`,
        applied: apply,
      });
      if (apply) next = { ...next, contextWindow: upstream.contextWindow };
    }

    if (addAliases) {
      // Skip aliases an existing glob already covers ("claude-opus-4-8*" needs no help), and
      // never hand one model an id another model already answers to.
      const fresh = upstream.aliases.filter(
        (a) =>
          !curated.aliases.some((existing) => aliasMatches(existing, a)) &&
          !base.models.some(
            (other) => other.key !== curated.key && other.aliases.some((g) => aliasMatches(g, a)),
          ),
      );
      if (fresh.length > 0) {
        changes.push({
          key: curated.key,
          kind: "aliases-added",
          detail: fresh.join(", "),
          applied: true,
        });
        next = { ...next, aliases: [...curated.aliases, ...fresh] };
      }
    }

    if (next === curated && !changes.some((c) => c.key === curated.key)) {
      changes.push({ key: curated.key, kind: "unchanged", detail: "", applied: false });
    }
    return next;
  });

  const curatedKeys = new Set(base.models.map((m) => m.key));
  for (const upstream of incoming) {
    if (curatedKeys.has(upstream.key)) continue;
    const tier = upstream.tiers[0];
    changes.push({
      key: upstream.key,
      kind: "added",
      detail: tier ? `$${tier.inputPerMtok}/$${tier.outputPerMtok} per Mtok` : "",
      applied: addNew,
    });
    if (!addNew) continue;

    // A curated entry that claims this exact id keeps it — that mapping is an editorial
    // decision ("deepseek-chat" → v4-flash), so the tie is reported rather than resolved.
    const claimants = exactClaimants(models, upstream);
    if (claimants.length > 0) {
      changes.push({
        key: upstream.key,
        kind: "alias-conflict",
        detail: `id already claimed by ${claimants.map((c) => c.key).join(", ")} — curated mapping kept, resolve by hand`,
        applied: false,
      });
      models.push(upstream);
      continue;
    }

    // Order is resolution priority. A newcomer covered by a broader glob has to sit ahead of
    // it, or every request to the specific model would be costed at the general model's rate.
    const shadow = shadowedBy(models, upstream);
    if (shadow === -1) {
      models.push(upstream);
    } else {
      const shadower = models[shadow];
      models.splice(shadow, 0, upstream);
      // Name the ids that change hands: this moves traffic off a curated entry, so it is a
      // review item, not a silent repair.
      const moved = upstream.aliases.filter((a) =>
        (shadower?.aliases ?? []).some((g) => capturedByWildcard(g, a)),
      );
      changes.push({
        key: upstream.key,
        kind: "unshadowed",
        detail: `now answers ${moved.map((m) => `"${m}"`).join(", ")}, previously resolved by ${shadower?.key}`,
        applied: true,
      });
    }
  }

  const asOf = opts.asOf ?? base.asOf;
  const snapshot = pricingSnapshotSchema.parse({
    asOf,
    version: opts.version ?? asOf.replaceAll("-", "."),
    models,
  });
  return { snapshot, changes };
}

/** Group changes by kind for reporting. */
export function summarizeChanges(changes: CatalogChange[]): Record<CatalogChangeKind, number> {
  const counts = {
    added: 0,
    "price-changed": 0,
    "context-changed": 0,
    "aliases-added": 0,
    "cliff-preserved": 0,
    unshadowed: 0,
    "alias-conflict": 0,
    unchanged: 0,
    "not-upstream": 0,
  } satisfies Record<CatalogChangeKind, number>;
  for (const c of changes) counts[c.kind] += 1;
  return counts;
}
