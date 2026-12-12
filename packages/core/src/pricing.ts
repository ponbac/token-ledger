import { createHash } from "node:crypto";

import {
  Clock,
  DateTime,
  Effect,
  FileSystem,
  Match,
  Option,
  Path,
  Predicate,
  Schema,
} from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";

import { type CopilotRateCard, copilotPrice, copilotRates } from "./copilot-rates.ts";
import { httpCause, platformCause, schemaCause } from "./errors.ts";
import {
  ModelPrice,
  PriceBook,
  type PriceTier,
  PricingBasis,
  Rates,
  type Speed,
  type SpeedRates,
  type Tokens,
  type UsageRecord,
  addTokens,
  zeroTokens,
} from "./model.ts";
import { antigravityRateModel } from "./providers/antigravity.ts";

const ratesUrl =
  "https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json";

const PerToken = Schema.optionalKey(Schema.Finite);

const OptionalUnknown = Schema.optionalKey(Schema.Unknown);

const NonNegativePerToken = Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0));

/**
 * The standard LiteLLM fields Token Ledger reads, each by its exact name. Matching names by
 * pattern would misread compound keys: `cache_creation_input_token_cost_above_12hr_above_272k_tokens`
 * is OpenAI's twelve-hour cache write above 272K, not the 272K tier's write rate, and is not read,
 * because clients never report twelve-hour writes. `_above_1hr` is Anthropic's one-hour cache
 * write, not a context tier. Speed-tier fields and `provider_specific_entry` are decoded apart
 * from base rates so one malformed speed schedule never drops valid standard or sibling schedules.
 */
const RawPrice = Schema.Struct({
  litellm_provider: Schema.optionalKey(Schema.String),
  provider_specific_entry: OptionalUnknown,
  input_cost_per_token: PerToken,
  output_cost_per_token: PerToken,
  cache_read_input_token_cost: PerToken,
  cache_creation_input_token_cost: PerToken,
  cache_creation_input_token_cost_above_1hr: PerToken,
  input_cost_per_token_above_100k_tokens: PerToken,
  output_cost_per_token_above_100k_tokens: PerToken,
  cache_read_input_token_cost_above_100k_tokens: PerToken,
  cache_creation_input_token_cost_above_100k_tokens: PerToken,
  cache_creation_input_token_cost_above_1hr_above_100k_tokens: PerToken,
  input_cost_per_token_above_128k_tokens: PerToken,
  output_cost_per_token_above_128k_tokens: PerToken,
  cache_read_input_token_cost_above_128k_tokens: PerToken,
  cache_creation_input_token_cost_above_128k_tokens: PerToken,
  cache_creation_input_token_cost_above_1hr_above_128k_tokens: PerToken,
  input_cost_per_token_above_200k_tokens: PerToken,
  output_cost_per_token_above_200k_tokens: PerToken,
  cache_read_input_token_cost_above_200k_tokens: PerToken,
  cache_creation_input_token_cost_above_200k_tokens: PerToken,
  cache_creation_input_token_cost_above_1hr_above_200k_tokens: PerToken,
  input_cost_per_token_above_272k_tokens: PerToken,
  output_cost_per_token_above_272k_tokens: PerToken,
  cache_read_input_token_cost_above_272k_tokens: PerToken,
  cache_creation_input_token_cost_above_272k_tokens: PerToken,
  cache_creation_input_token_cost_above_1hr_above_272k_tokens: PerToken,
  input_cost_per_token_above_512k_tokens: PerToken,
  output_cost_per_token_above_512k_tokens: PerToken,
  cache_read_input_token_cost_above_512k_tokens: PerToken,
  cache_creation_input_token_cost_above_512k_tokens: PerToken,
  cache_creation_input_token_cost_above_1hr_above_512k_tokens: PerToken,
});

type RawPrice = typeof RawPrice.Type;

/** Each long-context threshold LiteLLM publishes, paired with its exact key suffix. */
const contextTiers = [
  { above: 100_000, suffix: "_above_100k_tokens" },
  { above: 128_000, suffix: "_above_128k_tokens" },
  { above: 200_000, suffix: "_above_200k_tokens" },
  { above: 272_000, suffix: "_above_272k_tokens" },
  { above: 512_000, suffix: "_above_512k_tokens" },
] as const;

type TierSuffix = (typeof contextTiers)[number]["suffix"];

type ContextSuffix = "" | TierSuffix;

type SpeedSuffix = "_priority" | "_ultrafast";

function tierFieldEntry<const Above extends number, const Suffix extends TierSuffix>(
  above: Above,
  suffix: Suffix,
) {
  return {
    above,
    suffix,
    input: `input_cost_per_token${suffix}`,
    output: `output_cost_per_token${suffix}`,
    cacheRead: `cache_read_input_token_cost${suffix}`,
    cacheWrite: `cache_creation_input_token_cost${suffix}`,
    cacheWrite1h: `cache_creation_input_token_cost_above_1hr${suffix}`,
  } as const;
}

/** Exact standard rate keys for every LiteLLM long-context tier, typed per metric slot. */
const tierFields: ReadonlyArray<{
  readonly above: number;
  readonly suffix: TierSuffix;
  readonly input: `input_cost_per_token${TierSuffix}` & keyof RawPrice;
  readonly output: `output_cost_per_token${TierSuffix}` & keyof RawPrice;
  readonly cacheRead: `cache_read_input_token_cost${TierSuffix}` & keyof RawPrice;
  readonly cacheWrite: `cache_creation_input_token_cost${TierSuffix}` & keyof RawPrice;
  readonly cacheWrite1h: `cache_creation_input_token_cost_above_1hr${TierSuffix}` & keyof RawPrice;
}> = contextTiers.map((tier) => tierFieldEntry(tier.above, tier.suffix));

/** Single owner of every exact LiteLLM speed-tier field name (excluding 12-hour cache writes). */
function speedFieldKeys<const C extends ContextSuffix, const S extends SpeedSuffix>(
  context: C,
  speed: S,
) {
  return {
    input: `input_cost_per_token${context}${speed}`,
    output: `output_cost_per_token${context}${speed}`,
    cacheRead: `cache_read_input_token_cost${context}${speed}`,
    cacheWrite: `cache_creation_input_token_cost${context}${speed}`,
  } as const;
}

const RawSpeedSchedule = Schema.Struct({
  input: NonNegativePerToken,
  output: NonNegativePerToken,
  cacheRead: Schema.UndefinedOr(NonNegativePerToken),
  cacheWrite: Schema.UndefinedOr(NonNegativePerToken),
});

type RawSpeedSchedule = typeof RawSpeedSchedule.Type;

type SpeedScheduleReader = (
  context: ContextSuffix,
  speed: SpeedSuffix,
) => RawSpeedSchedule | undefined;

const decodeEntry = Schema.decodeUnknownOption(RawPrice);

const decodeRawObject = Schema.decodeUnknownOption(Schema.Record(Schema.String, Schema.Unknown));

const decodeSpeedSchedule = Schema.decodeUnknownOption(RawSpeedSchedule);

const decodeFastMultiplier = Schema.decodeUnknownOption(
  Schema.Struct({ fast: Schema.Finite.check(Schema.isGreaterThan(0)) }),
);

const decodeRates = Schema.decodeUnknownOption(Rates);

const decodePrice = Schema.decodeUnknownOption(ModelPrice);

const decodeBook = Schema.decodeUnknownEffect(Schema.fromJsonString(PriceBook));

function perMillion(rate: number): number {
  return rate * 1_000_000;
}

/**
 * Resolves a speed schedule's cache rate: an explicit rate wins; otherwise, if the standard tier
 * has a known cache rate and positive input rate, the cache rate is inferred by preserving the
 * standard cache-to-input ratio. Unknown standard cache rates or zero-input bases stay `null`
 * rather than guessing.
 */
function scaledCacheRate(
  explicit: number | undefined,
  standardCache: number | null,
  standardInput: number,
  speedInput: number,
): number | null {
  if (explicit !== undefined) return perMillion(explicit);

  if (standardCache === null) return null;

  if (standardInput > 0) return standardCache * (speedInput / standardInput);

  return speedInput === 0 ? standardCache : null;
}

function explicitSpeedRates(
  schedule: RawSpeedSchedule | undefined,
  standard: Rates,
): Rates | undefined {
  if (schedule === undefined) return undefined;
  const input = perMillion(schedule.input);
  const output = perMillion(schedule.output);

  const computed = {
    input,
    output,
    cacheRead: scaledCacheRate(schedule.cacheRead, standard.cacheRead, standard.input, input),
    cacheWrite: scaledCacheRate(schedule.cacheWrite, standard.cacheWrite, standard.input, input),
  };

  const oneHour =
    standard.cacheWrite1h === undefined
      ? null
      : scaledCacheRate(undefined, standard.cacheWrite1h, standard.input, input);

  return Option.getOrUndefined(
    decodeRates(oneHour === null ? computed : { ...computed, cacheWrite1h: oneHour }),
  );
}

function scaleRates(standard: Rates, multiplier: number): Rates | undefined {
  const scaled = {
    input: standard.input * multiplier,
    output: standard.output * multiplier,
    cacheRead: standard.cacheRead === null ? null : standard.cacheRead * multiplier,
    cacheWrite: standard.cacheWrite === null ? null : standard.cacheWrite * multiplier,
  };

  return Option.getOrUndefined(
    decodeRates(
      standard.cacheWrite1h === undefined
        ? scaled
        : { ...scaled, cacheWrite1h: standard.cacheWrite1h * multiplier },
    ),
  );
}

function tierSpeeds(
  readSpeed: SpeedScheduleReader,
  context: ContextSuffix,
  standard: Rates,
  fastMultiplier: number | undefined,
): SpeedRates | undefined {
  const fast =
    explicitSpeedRates(readSpeed(context, "_priority"), standard) ??
    (fastMultiplier === undefined ? undefined : scaleRates(standard, fastMultiplier));

  const ultrafast = explicitSpeedRates(readSpeed(context, "_ultrafast"), standard);

  if (fast !== undefined && ultrafast !== undefined) return { fast, ultrafast };

  if (fast !== undefined) return { fast };

  if (ultrafast !== undefined) return { ultrafast };

  return undefined;
}

/**
 * One LiteLLM entry as a price. A tier needs its input and output rates; a cache rate it lacks
 * is the base tier's, and a one-hour write rate it lacks is its own write rate. Speed schedules
 * (`_priority`, `_ultrafast`, and Anthropic's `provider_specific_entry.fast` multiplier) are
 * decoded independently per tier so a malformed speed schedule never drops standard or sibling
 * schedules. OpenAI's GPT-5.6 and later write uncached input to the cache implicitly, and their
 * clients report no cache writes, so OpenAI entries with a cache-write rate bill uncached input
 * at it, whoever pays. So do GitHub Copilot's entries with one, which are a fallback for models
 * missing from its card: GitHub bills Claude's unreported writes as cache writes too.
 */
function vendorPrice(raw: RawPrice, readSpeed: SpeedScheduleReader): ModelPrice | null {
  if (raw.input_cost_per_token === undefined || raw.output_cost_per_token === undefined)
    return null;

  const cacheRead =
    raw.cache_read_input_token_cost === undefined
      ? null
      : perMillion(raw.cache_read_input_token_cost);

  const cacheWrite =
    raw.cache_creation_input_token_cost === undefined
      ? null
      : perMillion(raw.cache_creation_input_token_cost);

  const oneHour = raw.cache_creation_input_token_cost_above_1hr;

  const baseCore = {
    input: perMillion(raw.input_cost_per_token),
    output: perMillion(raw.output_cost_per_token),
    cacheRead,
    cacheWrite,
  };

  const baseStandard =
    oneHour === undefined ? baseCore : { ...baseCore, cacheWrite1h: perMillion(oneHour) };

  const fastMultiplier = Option.getOrUndefined(
    decodeFastMultiplier(raw.provider_specific_entry),
  )?.fast;

  const tiers = tierFields.flatMap((fields): PriceTier[] => {
    const input = raw[fields.input];
    const output = raw[fields.output];

    if (input === undefined || output === undefined) return [];
    const read = raw[fields.cacheRead];
    const write = raw[fields.cacheWrite];
    const tierOneHour = raw[fields.cacheWrite1h];

    const tierCore = {
      input: perMillion(input),
      output: perMillion(output),
      cacheRead: read === undefined ? cacheRead : perMillion(read),
      cacheWrite: write === undefined ? cacheWrite : perMillion(write),
    };

    const tierStandard =
      tierOneHour === undefined ? tierCore : { ...tierCore, cacheWrite1h: perMillion(tierOneHour) };

    const speeds = tierSpeeds(readSpeed, fields.suffix, tierStandard, fastMultiplier);
    const tier = { above: fields.above, ...tierStandard };

    return [speeds === undefined ? tier : { ...tier, speeds }];
  });

  const implicitWrites =
    cacheWrite !== null &&
    (raw.litellm_provider === "openai" || raw.litellm_provider === "github_copilot");

  const baseSpeeds = tierSpeeds(readSpeed, "", baseStandard, fastMultiplier);

  const base =
    baseSpeeds === undefined
      ? { ...baseStandard, tiers }
      : { ...baseStandard, speeds: baseSpeeds, tiers };

  return Option.getOrNull(
    decodePrice(implicitWrites ? { ...base, uncachedInput: "cacheWrite" } : base),
  );
}

/** Running totals. Any unpriced record makes the estimate unknown, never zero; the priced subtotal remains. */
export interface UsageTotals {
  readonly tokens: Tokens;
  readonly records: number;
  readonly estimatedCostUsd: number | null;
  readonly pricedCostUsd: number;
  readonly unpricedRecords: number;
}

/** Adds one record's tokens and its cost, `null` when the record could not be priced. */
export function addUsage(
  previous: UsageTotals | undefined,
  tokens: Tokens,
  cost: number | null,
): UsageTotals {
  const pricedCostUsd = (previous?.pricedCostUsd ?? 0) + (cost ?? 0);
  const unpricedRecords = (previous?.unpricedRecords ?? 0) + (cost === null ? 1 : 0);

  return {
    tokens: addTokens(previous?.tokens ?? zeroTokens, tokens),
    records: (previous?.records ?? 0) + 1,
    estimatedCostUsd: unpricedRecords > 0 ? null : pricedCostUsd,
    pricedCostUsd,
    unpricedRecords,
  };
}

const dayMs = 86_400_000;

function current(book: PriceBook, now: number): boolean {
  return book.fetchedAt !== null && now - Date.parse(book.fetchedAt) < dayMs;
}

/**
 * Downloads only a public rate table, caching a decoded snapshot; sends nothing about local
 * usage. The snapshot carries long-context and speed tiers, so callers keep it in a file that no
 * earlier version, whose snapshots lack them, has written.
 */
export const loadPrices = Effect.fn("Pricing.load")(function* (
  cachePath: string,
  offline: boolean,
) {
  const fs = yield* FileSystem.FileSystem;
  const now = yield* Clock.currentTimeMillis;

  yield* Effect.annotateCurrentSpan({ offline });

  const cached = yield* fs.readFileString(cachePath).pipe(
    Effect.flatMap(decodeBook),
    Effect.asSome,
    Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(Option.none<PriceBook>())),
    Effect.catchTag(["PlatformError", "SchemaError"], (error) =>
      Effect.logDebug(
        "Ignoring unreadable pricing cache",
        Predicate.isTagged(error, "PlatformError")
          ? platformCause("Pricing.readCache", error)
          : schemaCause("Pricing.readCache", error),
      ).pipe(Effect.as(Option.none<PriceBook>())),
    ),
  );

  const previous = Option.getOrNull(cached);

  // A snapshot never carries a basis; only configuredPricing establishes one.
  const reused =
    previous === null
      ? null
      : PriceBook.make({
          status: "cached",
          fetchedAt: previous.fetchedAt,
          source: previous.source,
          prices: previous.prices,
        });

  if (reused !== null && (offline || current(reused, now))) {
    yield* Effect.annotateCurrentSpan({ status: reused.status });

    return reused;
  }

  const unavailable = PriceBook.make({
    status: "unavailable",
    source: ratesUrl,
    fetchedAt: null,
    prices: {},
  });

  if (offline) {
    yield* Effect.annotateCurrentSpan({ status: unavailable.status });

    return unavailable;
  }

  return yield* downloadPrices(cachePath, reused ?? unavailable);
});

const downloadPrices = Effect.fn("Pricing.download")(function* (
  cachePath: string,
  fallback: PriceBook,
) {
  const now = yield* Clock.currentTimeMillis;

  const fetched = yield* Effect.gen(function* () {
    const client = (yield* HttpClient.HttpClient).pipe(HttpClient.filterStatusOk);
    const response = yield* client.get(ratesUrl);

    const entries = yield* HttpClientResponse.schemaBodyJson(
      Schema.Record(Schema.String, Schema.Unknown),
    )(response);

    const prices: Record<string, ModelPrice> = {};

    for (const [model, entry] of Object.entries(entries)) {
      const decoded = Option.getOrNull(decodeEntry(entry));
      const rawObject = Option.getOrNull(decodeRawObject(entry));

      if (decoded === null || rawObject === null) continue;

      const readSpeed: SpeedScheduleReader = (context, speed) => {
        const keys = speedFieldKeys(context, speed);

        return Option.getOrUndefined(
          decodeSpeedSchedule({
            input: Object.hasOwn(rawObject, keys.input) ? rawObject[keys.input] : undefined,
            output: Object.hasOwn(rawObject, keys.output) ? rawObject[keys.output] : undefined,
            cacheRead: Object.hasOwn(rawObject, keys.cacheRead)
              ? rawObject[keys.cacheRead]
              : undefined,
            cacheWrite: Object.hasOwn(rawObject, keys.cacheWrite)
              ? rawObject[keys.cacheWrite]
              : undefined,
          }),
        );
      };

      const price = vendorPrice(decoded, readSpeed);

      if (price !== null) Object.defineProperty(prices, model, { value: price, enumerable: true });
    }

    return PriceBook.make({
      status: "fresh",
      source: ratesUrl,
      fetchedAt: DateTime.formatIso(DateTime.makeUnsafe(now)),
      prices,
    });
  }).pipe(
    Effect.timeout("15 seconds"),
    Effect.asSome,
    Effect.catchTag(["HttpClientError", "SchemaError", "TimeoutError"], (error) =>
      Effect.logDebug(
        "Failed to fetch remote pricing table",
        Schema.isSchemaError(error)
          ? schemaCause("Pricing.fetch", error)
          : httpCause("Pricing.fetch", error),
      ).pipe(Effect.as(Option.none<PriceBook>())),
    ),
  );

  if (Option.isNone(fetched) || Object.keys(fetched.value.prices).length === 0) {
    yield* Effect.annotateCurrentSpan({ status: fallback.status });

    return fallback;
  }

  const book = fetched.value;
  yield* saveCache(cachePath, Schema.encodeEffect(Schema.fromJsonString(PriceBook))(book));

  yield* Effect.annotateCurrentSpan({ status: book.status });

  return book;
});

// A read-only or unavailable cache must not discard successfully fetched rates.
const saveCache = Effect.fn("Pricing.saveCache")(function* (
  cachePath: string,
  encode: Effect.Effect<string, Schema.SchemaError>,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* Effect.gen(function* () {
    yield* fs.makeDirectory(path.dirname(cachePath), { recursive: true });

    const temporary = yield* fs.makeTempFileScoped({
      directory: path.dirname(cachePath),
      prefix: "prices-",
    });

    const serialized = yield* encode;
    yield* fs.writeFileString(temporary, serialized);
    yield* fs.rename(temporary, cachePath);
  }).pipe(
    Effect.scoped,
    Effect.catchTag(["PlatformError", "SchemaError"], (error) =>
      Effect.logDebug(
        "Failed to write pricing cache",
        Predicate.isTagged(error, "PlatformError")
          ? platformCause("Pricing.writeCache", error)
          : schemaCause("Pricing.writeCache", error),
      ),
    ),
  );
});

type PriceLookup = Pick<UsageRecord, "provider" | "billingProvider" | "model" | "timestamp">;

export type OnMissingPrice = (record: PriceLookup) => void;

const checkedPrices = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Finite));

/** Keep only one lookup per missing route. Never persist or send local model names. */
export function missingPrices() {
  const missing = new Map<string, PriceLookup>();

  const observe: OnMissingPrice = ({ provider, billingProvider, model, timestamp }) => {
    const key = JSON.stringify([provider, billingProvider, model]);

    if (missing.has(key)) return;

    const lookup = { provider, model, timestamp };

    missing.set(key, billingProvider === undefined ? lookup : { ...lookup, billingProvider });
  };

  // A previous fetch, even one for a different provider, checked the whole vendor table.
  // Remember each miss separately so alternating scan windows cannot trigger a download loop.
  const refresh = Effect.fn("Pricing.refresh")(function* (
    cachePath: string,
    vendor: PriceBook,
    overrides: Readonly<Record<string, ModelPrice>> | undefined,
  ) {
    const now = yield* Clock.currentTimeMillis;

    if (missing.size === 0 || !current(vendor, now)) return;

    const fs = yield* FileSystem.FileSystem;
    const file = cachePath + ".misses";

    const saved = yield* fs.readFileString(file).pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(checkedPrices)),
      Effect.catchTag(["PlatformError", "SchemaError"], (error) =>
        Effect.logDebug("No usable price miss cache", error._tag).pipe(Effect.as({})),
      ),
    );

    const checked = new Map(
      Object.entries(saved).filter(([, at]) => now - at < dayMs && at <= now),
    );

    const lookups = [...missing].map(([key, record]) => ({
      hash: createHash("sha256").update(key).digest("hex"),
      record,
    }));

    if (vendor.status === "cached" && lookups.every(({ hash }) => checked.has(hash))) return;

    const latest = vendor.status === "fresh" ? vendor : yield* downloadPrices(cachePath, vendor);

    if (latest.status !== "fresh") return;

    const pricing = configuredPricing(latest, overrides);
    let gained = false;

    for (const { hash, record } of lookups) {
      if (resolve(record, pricing) === undefined) checked.set(hash, now);
      else {
        checked.delete(hash);
        gained = true;
      }
    }

    yield* saveCache(file, Schema.encodeEffect(checkedPrices)(Object.fromEntries(checked)));

    return gained ? pricing : undefined;
  });

  return { observe, refresh };
}

/**
 * Bumped whenever a request's price can change for the same history and rates: the arithmetic,
 * model resolution, or vendor rate decoding of `priceRecord`, or what adapters report for it,
 * such as payer routes, one-hour cache writes, request speeds, and aggregated requests. A pricing
 * basis names the method that priced a run, so a bump marks earlier uploads for repricing.
 */
const pricingMethod = 3;

function canonicalRates(rates: Rates) {
  return [rates.input, rates.output, rates.cacheRead, rates.cacheWrite, rates.cacheWrite1h ?? null];
}

function canonicalSpeeds(speeds: SpeedRates | undefined) {
  return [
    speeds?.fast === undefined ? null : canonicalRates(speeds.fast),
    speeds?.ultrafast === undefined ? null : canonicalRates(speeds.ultrafast),
  ];
}

/**
 * The basis a run's prices rest on: this pricing method, the Copilot rate card's version, and
 * any configuration overrides. LiteLLM's fetch time and contents are not part of it. It is
 * `undefined` unless vendor rates were fetched or cached (`fresh` or `cached`), so a run that
 * priced without them never claims the basis a complete run does.
 */
export function pricingBasis(
  vendor: PriceBook["status"],
  overrides: Readonly<Record<string, ModelPrice>> | undefined,
  rates: CopilotRateCard,
): PricingBasis | undefined {
  if (vendor !== "fresh" && vendor !== "cached") return undefined;

  const configured = Object.entries(overrides ?? {})
    .toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([model, price]) => [
      model,
      ...canonicalRates(price),
      canonicalSpeeds(price.speeds),
      price.uncachedInput ?? "input",
      (price.tiers ?? [])
        .toSorted((a, b) => a.above - b.above)
        .map((tier) => [tier.above, ...canonicalRates(tier), canonicalSpeeds(tier.speeds)]),
    ]);

  const basis = `token-ledger-pricing@${pricingMethod};copilot-rates@${rates.version};litellm@tiers`;

  if (configured.length === 0) return PricingBasis.make(basis);
  const digest = createHash("sha256").update(JSON.stringify(configured)).digest("hex");

  return PricingBasis.make(`${basis};overrides@${digest.slice(0, 16)}`);
}

/**
 * The rates a run prices with: vendor rates, with configuration overrides of exact model IDs on
 * top, and the basis they establish. Copilot-paid requests use the checked-in Copilot card
 * before either, so overrides do not change them for the models it lists.
 */
export function configuredPricing(
  vendor: PriceBook,
  overrides: Readonly<Record<string, ModelPrice>> | undefined,
): PriceBook {
  const basis = pricingBasis(vendor.status, overrides, copilotRates);
  const source = `${vendor.source}; GitHub Copilot rates ${copilotRates.version}`;

  const book = {
    status: overrides === undefined ? vendor.status : "custom",
    fetchedAt: vendor.fetchedAt,
    source: overrides === undefined ? source : `${source}; configuration overrides`,
    prices: overrides === undefined ? vendor.prices : { ...vendor.prices, ...overrides },
  } satisfies PriceBook;

  return PriceBook.make(basis === undefined ? book : { ...book, basis });
}

// Whether GitHub Copilot paid: Copilot's own requests unless routed elsewhere, and any routed to it.
function copilotPaid(record: Pick<UsageRecord, "provider" | "billingProvider">): boolean {
  return record.billingProvider === undefined
    ? record.provider === "copilot"
    : record.billingProvider === "copilot";
}

// A context-window variant, such as Claude Code's `claude-opus-4-6[1m]`, has the base model's rates.
function withoutVariant(model: string): string {
  return model.replace(/\[1m\]$/i, "");
}

/**
 * Resolves a vendor rate by exact model ID, then without a context-window variant and with a
 * dotted Claude version hyphenated, as GitHub Copilot and OpenCode spell Anthropic's
 * `claude-sonnet-4-6`; each with known upstream provider prefixes. Private aliases are not
 * guessed: Codex's `codex-auto-review` and `gpt-5.3-codex-spark` have no published price and
 * stay unpriced unless configured.
 */
function vendorLookup(book: PriceBook, model: string): ModelPrice | undefined {
  const bare = withoutVariant(model);
  const hyphenated = bare.startsWith("claude-") ? bare.replace(/(\d)\.(?=\d)/g, "$1-") : bare;

  for (const name of new Set([model, bare, hyphenated])) {
    for (const key of [
      name,
      `openai/${name}`,
      `anthropic/${name}`,
      `xai/${name}`,
      `gemini/${name}`,
      `vertex_ai/${name}`,
    ]) {
      if (Object.hasOwn(book.prices, key)) return book.prices[key];
    }
  }

  return undefined;
}

/**
 * Copilot-paid records take GitHub Copilot's card, then LiteLLM's `github_copilot/` rates for a
 * model the card lacks, then the vendor's. Everything else takes the vendor's; Antigravity
 * additionally falls back through its effort and routing aliases when exact lookup misses.
 */
function resolve(record: PriceLookup, vendor: PriceBook): ModelPrice | undefined {
  if (!copilotPaid(record)) {
    const direct = vendorLookup(vendor, record.model);

    if (direct !== undefined || record.provider !== "antigravity") return direct;
    const alias = antigravityRateModel(record.model);

    return alias === record.model ? undefined : vendorLookup(vendor, alias);
  }

  const bare = withoutVariant(record.model);
  const fallback = `github_copilot/${bare}`;

  return (
    copilotPrice(copilotRates, bare, record.timestamp) ??
    (Object.hasOwn(vendor.prices, fallback) ? vendor.prices[fallback] : undefined) ??
    vendorLookup(vendor, record.model)
  );
}

/** The highest tier whose threshold is below `context`, or the base tier. */
function tierFor(price: ModelPrice, context: number): ModelPrice | PriceTier {
  let rates: ModelPrice | PriceTier = price;
  let above = 0;

  for (const tier of price.tiers ?? []) {
    if (tier.above < context && tier.above > above) {
      rates = tier;
      above = tier.above;
    }
  }

  return rates;
}

/**
 * The rates for `speed` within a chosen context tier. Falls back to the tier's standard rates
 * when the model publishes no schedule for that speed (including a long-context tier that omits
 * a combined long-context speed schedule).
 */
function ratesFor(tier: ModelPrice | PriceTier, speed: Speed): Rates {
  return Match.value(speed).pipe(
    Match.when("standard", () => tier),
    Match.when("fast", () => tier.speeds?.fast ?? tier),
    Match.when("ultrafast", () => tier.speeds?.ultrafast ?? tier),
    Match.exhaustive,
  );
}

/** A price's base-tier rates. */
function baseRates(price: ModelPrice): Rates {
  const { input, output, cacheRead, cacheWrite } = price;

  return price.cacheWrite1h === undefined
    ? { input, output, cacheRead, cacheWrite }
    : { input, output, cacheRead, cacheWrite, cacheWrite1h: price.cacheWrite1h };
}

/** What one record cost, and the base tier of the price that set it. */
export interface RecordCost {
  /** API-equivalent USD, or `null` for an unknown model or an unknown rate the record needed. */
  readonly usd: number | null;
  /** The resolved price's base-tier rates; `null` when the model has none. */
  readonly base: Rates | null;
}

/**
 * Prices one request. Its context, `input + cacheRead + cacheWrite`, chooses the highest tier
 * whose threshold it exceeds (272,000 tokens stays below a 272K tier, 272,001 is above); within
 * that tier, `record.speed` selects the matching speed schedule when published, falling back to
 * that tier's standard rates (including when a model publishes a base speed schedule and a
 * standard long-context tier without a combined long-context speed schedule). The chosen rates
 * apply to every token. A record summing several requests is priced at the base tier. When a
 * record reports no cache writes and its price bills uncached input at the cache-write rate,
 * three tokens are priced at the input rate and the rest of its uncached input at the
 * cache-write rate: GitHub's bills for GPT-6.1 Sol are exactly that, and the three tokens are an
 * inference from a constant 0.00015 credits per request. One-hour cache writes take the one-hour
 * rate where there is one. A cache read or write the price has no rate for leaves the record
 * unpriced, never free.
 */
export function priceRecord(
  record: UsageRecord,
  vendor: PriceBook,
  onMissingPrice?: OnMissingPrice,
): RecordCost {
  const price = resolve(record, vendor);

  if (price === undefined) {
    onMissingPrice?.(record);

    return { usd: null, base: null };
  }

  const { input, cacheRead, cacheWrite, output } = record.tokens;
  const tier = tierFor(price, record.aggregate === true ? 0 : input + cacheRead + cacheWrite);
  const rates = ratesFor(tier, record.speed ?? "standard");
  const base = baseRates(price);

  if ((cacheRead > 0 && rates.cacheRead === null) || (cacheWrite > 0 && rates.cacheWrite === null))
    return { usd: null, base };

  const implicitWrites = cacheWrite === 0 && price.uncachedInput === "cacheWrite";
  const atInput = implicitWrites ? Math.min(input, 3) : input;

  // Uncached input billed as writes needs the tier's write rate; without it the cost is unknown.
  if (input > atInput && rates.cacheWrite === null) return { usd: null, base };

  const writeRate = rates.cacheWrite ?? 0;
  const oneHour = Math.min(record.cacheWrite1h ?? 0, cacheWrite);

  const raw =
    (atInput * rates.input +
      (input - atInput) * writeRate +
      cacheRead * (rates.cacheRead ?? 0) +
      (cacheWrite - oneHour) * writeRate +
      oneHour * (rates.cacheWrite1h ?? writeRate) +
      output * rates.output) /
    1_000_000;

  const usd = Number.isFinite(raw)
    ? raw
    : (atInput / 1_000_000) * rates.input +
      ((input - atInput) / 1_000_000) * writeRate +
      (cacheRead / 1_000_000) * (rates.cacheRead ?? 0) +
      ((cacheWrite - oneHour) / 1_000_000) * writeRate +
      (oneHour / 1_000_000) * (rates.cacheWrite1h ?? writeRate) +
      (output / 1_000_000) * rates.output;

  return { usd: Number.isFinite(usd) ? usd : null, base };
}
