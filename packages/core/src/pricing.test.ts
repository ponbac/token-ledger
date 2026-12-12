import { NodeServices } from "@effect/platform-node";
import { assert, describe, it } from "@effect/vitest";
import { Effect, FileSystem, Layer, Logger, Path, References, Schema } from "effect";
import { FetchHttpClient, HttpClient, HttpClientError, HttpClientResponse } from "effect/http";

import { CopilotRateCard, copilotRates } from "./copilot-rates.ts";
import {
  ModelId,
  PriceBook,
  PricingBasis,
  RecordId,
  SessionId,
  type Speed,
  type Tokens,
  type UsageRecord,
} from "./model.ts";
import { configuredPricing, loadPrices, priceRecord, pricingBasis } from "./pricing.ts";

const october = Date.parse("2026-10-20T10:00:00Z");

/** A synthetic request; `route` names its source tool and, when routed, its payer. */
function request(
  model: string,
  tokens: Tokens,
  route: Pick<UsageRecord, "provider" | "billingProvider"> = { provider: "codex" },
  timestamp = october,
  speed?: Speed,
): UsageRecord {
  const base: UsageRecord = {
    ...route,
    id: RecordId.make(model),
    session: SessionId.make("session"),
    timestamp,
    model: ModelId.make(model),
    cwd: null,
    repository: null,
    tokens,
  };

  return speed === undefined ? base : { ...base, speed };
}

function tokens(input: number, cacheRead = 0, cacheWrite = 0, output = 0): Tokens {
  return { input, cacheRead, cacheWrite, output };
}

/** Synthetic LiteLLM entries, with every tier key that compound names could be mistaken for. */
const litellm = {
  "sol-model": {
    litellm_provider: "openai",
    input_cost_per_token: 0.000002,
    output_cost_per_token: 0.00001,
    cache_read_input_token_cost: 0.0000001,
    cache_creation_input_token_cost: 0.0000025,
    cache_creation_input_token_cost_above_12hr: 0.000005,
    input_cost_per_token_priority: 0.000004,
    output_cost_per_token_priority: 0.00002,
    cache_read_input_token_cost_priority: 0.0000002,
    cache_creation_input_token_cost_priority: 0.000005,
    cache_creation_input_token_cost_above_12hr_priority: 0.00001,
    input_cost_per_token_ultrafast: 0.000012,
    output_cost_per_token_ultrafast: 0.00006,
    cache_read_input_token_cost_ultrafast: 0.0000006,
    cache_creation_input_token_cost_ultrafast: 0.000015,
    cache_creation_input_token_cost_above_12hr_ultrafast: 0.00003,
    input_cost_per_token_above_272k_tokens: 0.000004,
    output_cost_per_token_above_272k_tokens: 0.000015,
    cache_read_input_token_cost_above_272k_tokens: 0.0000002,
    cache_creation_input_token_cost_above_272k_tokens: 0.000005,
    cache_creation_input_token_cost_above_12hr_above_272k_tokens: 0.00001,
    input_cost_per_token_above_272k_tokens_priority: 0.000008,
    output_cost_per_token_above_272k_tokens_priority: 0.00003,
    cache_read_input_token_cost_above_272k_tokens_priority: 0.0000004,
    cache_creation_input_token_cost_above_272k_tokens_priority: 0.00001,
    cache_creation_input_token_cost_above_12hr_above_272k_tokens_priority: 0.00002,
    input_cost_per_token_above_272k_tokens_ultrafast: 0.000024,
    output_cost_per_token_above_272k_tokens_ultrafast: 0.00009,
    cache_read_input_token_cost_above_272k_tokens_ultrafast: 0.0000012,
    cache_creation_input_token_cost_above_272k_tokens_ultrafast: 0.00003,
    cache_creation_input_token_cost_above_12hr_above_272k_tokens_ultrafast: 0.00006,
  },
  "older-openai": {
    litellm_provider: "openai",
    input_cost_per_token: 0.00000175,
    output_cost_per_token: 0.000014,
    cache_read_input_token_cost: 0.000000175,
  },
  "claude-haiku-9-9": {
    litellm_provider: "anthropic",
    provider_specific_entry: { us: 1.1 },
    input_cost_per_token: 0.0000001,
    output_cost_per_token: 0.0000005,
    cache_read_input_token_cost: 0.00000001,
    cache_creation_input_token_cost: 0.000000125,
    cache_creation_input_token_cost_above_1hr: 0.0000002,
    input_cost_per_token_above_100k_tokens: 0.0000005,
    output_cost_per_token_above_100k_tokens: 0.0000025,
    cache_read_input_token_cost_above_100k_tokens: 0.00000005,
    cache_creation_input_token_cost_above_100k_tokens: 0.000000625,
    cache_creation_input_token_cost_above_1hr_above_100k_tokens: 0.000001,
  },
  "claude-opus-9-9": {
    litellm_provider: "anthropic",
    provider_specific_entry: { us: 1.1, fast: 2 },
    input_cost_per_token: 0.000004,
    output_cost_per_token: 0.00002,
    cache_read_input_token_cost: 0.0000002,
    cache_creation_input_token_cost: 0.000005,
    cache_creation_input_token_cost_above_1hr: 0.000008,
    input_cost_per_token_above_200k_tokens: 0.000008,
    output_cost_per_token_above_200k_tokens: 0.00003,
    cache_read_input_token_cost_above_200k_tokens: 0.0000004,
    cache_creation_input_token_cost_above_200k_tokens: 0.00001,
    cache_creation_input_token_cost_above_1hr_above_200k_tokens: 0.000016,
  },
  "partial-speed": {
    litellm_provider: "openai",
    input_cost_per_token: 0.000002,
    output_cost_per_token: 0.00001,
    cache_read_input_token_cost: 0.0000002,
    input_cost_per_token_priority: 0.000005,
    output_cost_per_token_priority: 0.000025,
  },
  "base-only-priority": {
    litellm_provider: "openai",
    input_cost_per_token: 0.000005,
    output_cost_per_token: 0.00003,
    cache_read_input_token_cost: 0.0000005,
    input_cost_per_token_priority: 0.0000125,
    output_cost_per_token_priority: 0.000075,
    cache_read_input_token_cost_priority: 0.00000125,
    input_cost_per_token_above_272k_tokens: 0.00001,
    output_cost_per_token_above_272k_tokens: 0.000045,
    cache_read_input_token_cost_above_272k_tokens: 0.000001,
  },
  "malformed-speed": {
    litellm_provider: "openai",
    provider_specific_entry: { fast: "not-a-number" },
    input_cost_per_token: 0.000002,
    output_cost_per_token: 0.00001,
    cache_read_input_token_cost: 0.0000001,
    input_cost_per_token_priority: "bad",
    output_cost_per_token_priority: null,
    input_cost_per_token_ultrafast: 0.000012,
    output_cost_per_token_ultrafast: 0.00006,
    cache_read_input_token_cost_ultrafast: 0.0000006,
  },
  "overflow-speed": {
    litellm_provider: "openai",
    input_cost_per_token: 0.000002,
    output_cost_per_token: 0.00001,
    cache_read_input_token_cost: 0.0000001,
    input_cost_per_token_priority: 1e308,
    output_cost_per_token_priority: 0.00002,
    input_cost_per_token_ultrafast: 0.000012,
    output_cost_per_token_ultrafast: 0.00006,
  },
  "partial-tier": {
    litellm_provider: "gemini",
    input_cost_per_token: 0.000002,
    output_cost_per_token: 0.000012,
    cache_read_input_token_cost: 0.0000002,
    input_cost_per_token_above_128k_tokens: 0.000004,
    output_cost_per_token_above_128k_tokens: 0.000018,
  },
  "gpt-4o-mini-2024-07-18": {
    litellm_provider: "openai",
    input_cost_per_token: 0.00000015,
    output_cost_per_token: 0.0000006,
    cache_read_input_token_cost: 0.000000075,
  },
  "github_copilot/claude-sonnet-4.6": {
    litellm_provider: "github_copilot",
    input_cost_per_token: 0.000003,
    output_cost_per_token: 0.000015,
    cache_read_input_token_cost: 0.0000003,
    cache_creation_input_token_cost: 0.00000375,
  },
  "github_copilot/gpt-9": {
    litellm_provider: "github_copilot",
    input_cost_per_token: 0.000001,
    output_cost_per_token: 0.000004,
    cache_read_input_token_cost: 0.0000001,
    cache_creation_input_token_cost: 0.00000125,
  },
  "gemini/gemini-4-neon": {
    litellm_provider: "gemini",
    input_cost_per_token: 0.000003,
    output_cost_per_token: 0.000015,
    cache_read_input_token_cost: 0.00000015,
  },
  "vertex_ai/gemini-4-vertex-only": {
    litellm_provider: "vertex_ai-language-models",
    input_cost_per_token: 0.000002,
    output_cost_per_token: 0.00001,
    cache_read_input_token_cost: 0.0000001,
  },
  "gemini/gemini-3.5-flash": {
    litellm_provider: "gemini",
    input_cost_per_token: 0.0000015,
    output_cost_per_token: 0.000009,
    cache_read_input_token_cost: 0.00000015,
  },
  "gemini/gemini-3-flash-preview": {
    litellm_provider: "gemini",
    input_cost_per_token: 0.0000005,
    output_cost_per_token: 0.000003,
    cache_read_input_token_cost: 0.00000005,
  },
  "invalid-model": { input_cost_per_token: -1, output_cost_per_token: 1 },
  metadata: { description: "Not a model rate" },
};

const fetchLitellm = Effect.fn("Test.fetchLitellm")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped();

  const client = HttpClient.make((input) =>
    Effect.succeed(HttpClientResponse.fromWeb(input, Response.json(litellm))),
  );

  return yield* loadPrices(path.join(root, "prices.json"), false).pipe(
    Effect.provideService(HttpClient.HttpClient, client),
  );
});

const withLitellm = <A, E>(test: (book: PriceBook) => Effect.Effect<A, E>) =>
  Effect.gen(function* () {
    return yield* test(yield* fetchLitellm());
  }).pipe(Effect.provide(NodeServices.layer));

describe("vendor rates", () => {
  it("does not invent cache rates or treat an unknown model as free", () => {
    const book = PriceBook.make({
      status: "custom",
      fetchedAt: null,
      source: "fixture",
      prices: {
        known: { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 3 },
        "no-cache": { input: 2, output: 10, cacheRead: null, cacheWrite: null },
        "implicit-unknown": {
          input: 2,
          output: 10,
          cacheRead: 0.2,
          cacheWrite: 2.5,
          tiers: [{ above: 1_000, input: 4, output: 15, cacheRead: 0.4, cacheWrite: null }],
          uncachedInput: "cacheWrite",
        },
      },
    });

    const used = tokens(40, 60, 10, 20);
    assert.deepStrictEqual(priceRecord(request("unknown", used), book), {
      usd: null,
      base: null,
    });
    assert.strictEqual(priceRecord(request("no-cache", used), book).usd, null);
    assert.closeTo(priceRecord(request("known", used), book).usd ?? -1, 0.000322, 1e-12);

    // Implicit writes need the chosen tier's write rate, unless no input is billed as written.
    const implicit = (input: number, cacheRead = 0) =>
      priceRecord(request("implicit-unknown", tokens(input, cacheRead)), book).usd;

    assert.closeTo(implicit(500) ?? -1, (3 * 2 + 497 * 2.5) / 1e6, 1e-15);
    assert.strictEqual(implicit(2_000), null);
    assert.closeTo(implicit(3, 2_000) ?? -1, (3 * 4 + 2_000 * 0.4) / 1e6, 1e-15);
  });

  it.effect("reads a saved rate snapshot offline without needing a provider account", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped();
      const cache = path.join(root, "prices.json");

      const book = PriceBook.make({
        status: "fresh",
        source: "fixture",
        fetchedAt: "2026-09-01T00:00:00Z",
        prices: { "anthropic/test": { input: 2, output: 10, cacheRead: 0.2, cacheWrite: null } },
        basis: PricingBasis.make("not-a-snapshot-field"),
      });

      yield* fs.writeFileString(cache, JSON.stringify(book));
      const loaded = yield* loadPrices(cache, true);
      assert.strictEqual(loaded.status, "cached");
      // Only configuredPricing establishes a basis, never a stored snapshot.
      assert.isUndefined(loaded.basis);
      assert.strictEqual(priceRecord(request("test", tokens(1)), loaded).base?.input, 2);
      assert.isNull(priceRecord(request("unknown", tokens(1)), loaded).base);
      const unavailable = yield* loadPrices(path.join(root, "missing"), true);
      assert.strictEqual(unavailable.status, "unavailable");
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, FetchHttpClient.layer))),
  );

  it.effect("decodes tiers by exact field name and persists the snapshot", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped();
      const cache = path.join(root, "prices.json");

      const client = HttpClient.make((input) =>
        Effect.succeed(HttpClientResponse.fromWeb(input, Response.json(litellm))),
      );

      const loaded = yield* loadPrices(cache, false).pipe(
        Effect.provideService(HttpClient.HttpClient, client),
      );

      assert.strictEqual(loaded.status, "fresh");
      const sol = loaded.prices["sol-model"];
      assert.closeTo(sol?.cacheWrite ?? -1, 2.5, 1e-9);
      assert.lengthOf(sol?.tiers ?? [], 1);
      assert.strictEqual(sol?.tiers?.[0]?.above, 272_000);
      // The twelve-hour write above 272K is 10, not the 272K tier's write rate of 5.
      assert.closeTo(sol?.tiers?.[0]?.cacheWrite ?? -1, 5, 1e-9);
      assert.closeTo(sol?.tiers?.[0]?.cacheRead ?? -1, 0.2, 1e-9);
      // Speed schedules decode exact priority/ultrafast keys on both base and long-context tiers,
      // ignoring 12-hour cache-write speed keys.
      assert.closeTo(sol?.speeds?.fast?.input ?? -1, 4, 1e-9);
      assert.closeTo(sol?.speeds?.fast?.cacheWrite ?? -1, 5, 1e-9);
      assert.closeTo(sol?.speeds?.ultrafast?.input ?? -1, 12, 1e-9);
      assert.closeTo(sol?.speeds?.ultrafast?.cacheWrite ?? -1, 15, 1e-9);
      assert.closeTo(sol?.tiers?.[0]?.speeds?.fast?.input ?? -1, 8, 1e-9);
      assert.closeTo(sol?.tiers?.[0]?.speeds?.fast?.cacheWrite ?? -1, 10, 1e-9);
      assert.closeTo(sol?.tiers?.[0]?.speeds?.ultrafast?.input ?? -1, 24, 1e-9);
      assert.closeTo(sol?.tiers?.[0]?.speeds?.ultrafast?.cacheWrite ?? -1, 30, 1e-9);
      assert.isUndefined(sol?.cacheWrite1h);
      assert.strictEqual(sol?.uncachedInput, "cacheWrite");

      // Anthropic's provider_specific_entry.fast scales every rate, including one-hour writes
      // on both base and long-context tiers.
      const opus = loaded.prices["claude-opus-9-9"];
      assert.closeTo(opus?.speeds?.fast?.input ?? -1, 8, 1e-9);
      assert.closeTo(opus?.speeds?.fast?.output ?? -1, 40, 1e-9);
      assert.closeTo(opus?.speeds?.fast?.cacheRead ?? -1, 0.4, 1e-9);
      assert.closeTo(opus?.speeds?.fast?.cacheWrite ?? -1, 10, 1e-9);
      assert.closeTo(opus?.speeds?.fast?.cacheWrite1h ?? -1, 16, 1e-9);
      assert.closeTo(opus?.tiers?.[0]?.speeds?.fast?.input ?? -1, 16, 1e-9);
      assert.closeTo(opus?.tiers?.[0]?.speeds?.fast?.output ?? -1, 60, 1e-9);
      assert.closeTo(opus?.tiers?.[0]?.speeds?.fast?.cacheWrite1h ?? -1, 32, 1e-9);
      assert.isUndefined(opus?.speeds?.ultrafast);

      // Haiku's one-hour write above 100K is a compound key, not a 1-hour context tier.
      const haiku = loaded.prices["claude-haiku-9-9"];
      assert.closeTo(haiku?.cacheWrite1h ?? -1, 0.2, 1e-9);
      assert.isUndefined(haiku?.speeds);
      assert.lengthOf(haiku?.tiers ?? [], 1);
      assert.strictEqual(haiku?.tiers?.[0]?.above, 100_000);
      assert.closeTo(haiku?.tiers?.[0]?.cacheWrite ?? -1, 0.625, 1e-9);
      assert.closeTo(haiku?.tiers?.[0]?.cacheWrite1h ?? -1, 1, 1e-9);
      assert.isUndefined(haiku?.uncachedInput);

      // A speed schedule lacking cache keys scales known standard cache rates by input ratio and
      // keeps unknown cache rates null.
      const partialSpeed = loaded.prices["partial-speed"];
      assert.closeTo(partialSpeed?.speeds?.fast?.cacheRead ?? -1, 0.5, 1e-9);
      assert.isNull(partialSpeed?.speeds?.fast?.cacheWrite);

      // A malformed or overflowing priority schedule drops only itself, preserving standard and ultrafast.
      for (const name of ["malformed-speed", "overflow-speed"]) {
        const entry = loaded.prices[name];
        assert.closeTo(entry?.input ?? -1, 2, 1e-9, name);
        assert.isUndefined(entry?.speeds?.fast, name);
        assert.closeTo(entry?.speeds?.ultrafast?.input ?? -1, 12, 1e-9, name);
        assert.closeTo(entry?.speeds?.ultrafast?.cacheRead ?? -1, 0.6, 1e-9, name);
      }

      // A tier without cache rates keeps the base tier's.
      const partial = loaded.prices["partial-tier"];
      assert.lengthOf(partial?.tiers ?? [], 1);
      assert.strictEqual(partial?.tiers?.[0]?.above, 128_000);
      assert.closeTo(partial?.tiers?.[0]?.cacheRead ?? -1, 0.2, 1e-9);
      assert.isNull(partial?.tiers?.[0]?.cacheWrite);

      assert.isUndefined(loaded.prices["older-openai"]?.uncachedInput);
      // Every Copilot entry with a cache-write rate bills unreported writes at it, Claude's too.
      assert.strictEqual(loaded.prices["github_copilot/gpt-9"]?.uncachedInput, "cacheWrite");
      assert.strictEqual(
        loaded.prices["github_copilot/claude-sonnet-4.6"]?.uncachedInput,
        "cacheWrite",
      );
      assert.isUndefined(loaded.prices["invalid-model"]);
      assert.isUndefined(loaded.prices["metadata"]);

      const saved = yield* loadPrices(cache, true).pipe(
        Effect.provideService(HttpClient.HttpClient, client),
      );

      assert.deepStrictEqual(saved.prices, loaded.prices);
      assert.strictEqual(saved.fetchedAt, loaded.fetchedAt);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("chooses each request's tier: 272,000 tokens stay base, 272,001 are long", () =>
    withLitellm((book) =>
      Effect.sync(() => {
        // OpenAI's rule applies too: three tokens at input, the rest at the cache-write rate.
        const short = priceRecord(request("sol-model", tokens(1_000, 271_000, 0, 100)), book);
        const long = priceRecord(request("sol-model", tokens(1_000, 271_001, 0, 100)), book);
        assert.closeTo(
          short.usd ?? -1,
          (3 * 2 + 997 * 2.5 + 271_000 * 0.1 + 100 * 10) / 1e6,
          1e-12,
        );
        assert.closeTo(long.usd ?? -1, (3 * 4 + 997 * 5 + 271_001 * 0.2 + 100 * 15) / 1e6, 1e-12);
        // A report shows the base tier, whichever tier priced the request.
        assert.closeTo(long.base?.input ?? -1, 2, 1e-9);

        const partial = priceRecord(request("partial-tier", tokens(30_000, 100_000)), book);
        assert.closeTo(partial.usd ?? -1, (30_000 * 4 + 100_000 * 0.2) / 1e6, 1e-12);
      }),
    ),
  );

  it.effect(
    "prices fast and ultrafast requests across context tiers, implicit writes, one-hour writes, and fallbacks",
    () =>
      withLitellm((book) =>
        Effect.sync(() => {
          const codex = { provider: "codex" } as const;
          const claude = { provider: "claude" } as const;

          // Base and >272K Codex requests at fast (2x) and ultrafast (6x) with implicit cache writes.
          const shortFast = priceRecord(
            request("sol-model", tokens(1_000, 271_000, 0, 100), codex, october, "fast"),
            book,
          );

          const longFast = priceRecord(
            request("sol-model", tokens(1_000, 271_001, 0, 100), codex, october, "fast"),
            book,
          );

          const shortUltra = priceRecord(
            request("sol-model", tokens(1_000, 271_000, 0, 100), codex, october, "ultrafast"),
            book,
          );

          const longUltra = priceRecord(
            request("sol-model", tokens(1_000, 271_001, 0, 100), codex, october, "ultrafast"),
            book,
          );

          assert.closeTo(
            shortFast.usd ?? -1,
            (3 * 4 + 997 * 5 + 271_000 * 0.2 + 100 * 20) / 1e6,
            1e-12,
          );
          assert.closeTo(
            longFast.usd ?? -1,
            (3 * 8 + 997 * 10 + 271_001 * 0.4 + 100 * 30) / 1e6,
            1e-12,
          );
          assert.closeTo(
            shortUltra.usd ?? -1,
            (3 * 12 + 997 * 15 + 271_000 * 0.6 + 100 * 60) / 1e6,
            1e-12,
          );
          assert.closeTo(
            longUltra.usd ?? -1,
            (3 * 24 + 997 * 30 + 271_001 * 1.2 + 100 * 90) / 1e6,
            1e-12,
          );
          // Report base rates remain the standard base tier regardless of speed or context tier.
          assert.closeTo(longUltra.base?.input ?? -1, 2, 1e-9);

          // Claude fast mode doubles all categories including one-hour cache writes, on base and
          // long-context tiers.
          const claudeFast = priceRecord(
            {
              ...request("claude-opus-9-9", tokens(10, 100, 1_000, 50), claude, october, "fast"),
              cacheWrite1h: 400,
            },
            book,
          );

          const claudeLongFast = priceRecord(
            {
              ...request(
                "claude-opus-9-9",
                tokens(10, 200_000, 1_000, 50),
                claude,
                october,
                "fast",
              ),
              cacheWrite1h: 400,
            },
            book,
          );

          assert.closeTo(
            claudeFast.usd ?? -1,
            (10 * 8 + 100 * 0.4 + 600 * 10 + 400 * 16 + 50 * 40) / 1e6,
            1e-12,
          );
          assert.closeTo(
            claudeLongFast.usd ?? -1,
            (10 * 16 + 200_000 * 0.8 + 600 * 20 + 400 * 32 + 50 * 60) / 1e6,
            1e-12,
          );

          // Unpublished speed schedules fall back to the chosen context tier's standard rates.
          assert.strictEqual(
            priceRecord(
              request("claude-haiku-9-9", tokens(1_000, 0, 0, 100), claude, october, "fast"),
              book,
            ).usd,
            priceRecord(
              request("claude-haiku-9-9", tokens(1_000, 0, 0, 100), claude, october, "standard"),
              book,
            ).usd,
          );

          // Inferred cache-read rate scales by input ratio; unknown cache-write stays unpriced.
          assert.closeTo(
            priceRecord(
              request("partial-speed", tokens(1_000, 2_000, 0, 100), codex, october, "fast"),
              book,
            ).usd ?? -1,
            (1_000 * 5 + 2_000 * 0.5 + 100 * 25) / 1e6,
            1e-12,
          );
          assert.isNull(
            priceRecord(
              request("partial-speed", tokens(1_000, 0, 10, 100), codex, october, "fast"),
              book,
            ).usd,
          );

          // When a model publishes base priority and standard >272K without a combined >272K
          // priority schedule (as LiteLLM does for gpt-5.5), 272,000 uses base priority and
          // 272,001 falls back to >272K standard.
          assert.closeTo(
            priceRecord(
              request("base-only-priority", tokens(1_000, 271_000, 0, 100), codex, october, "fast"),
              book,
            ).usd ?? -1,
            (1_000 * 12.5 + 271_000 * 1.25 + 100 * 75) / 1e6,
            1e-12,
          );
          assert.closeTo(
            priceRecord(
              request("base-only-priority", tokens(1_000, 271_001, 0, 100), codex, october, "fast"),
              book,
            ).usd ?? -1,
            (1_000 * 10 + 271_001 * 1 + 100 * 45) / 1e6,
            1e-12,
          );

          // Implicit cache writes at fast speed require the fast schedule's cacheWrite rate.
          const customMissingSpeedWrite = PriceBook.make({
            status: "custom",
            fetchedAt: null,
            source: "fixture",
            prices: {
              "speed-implicit": {
                input: 2,
                output: 10,
                cacheRead: 0.1,
                cacheWrite: 2.5,
                uncachedInput: "cacheWrite",
                speeds: {
                  fast: { input: 4, output: 20, cacheRead: 0.2, cacheWrite: null },
                },
              },
            },
          });

          assert.isNull(
            priceRecord(
              request("speed-implicit", tokens(100, 0, 0, 10), codex, october, "fast"),
              customMissingSpeedWrite,
            ).usd,
          );
        }),
      ),
  );

  it.effect("prices a request summing several at the base tier", () =>
    withLitellm((book) =>
      Effect.sync(() => {
        const turn = { ...request("sol-model", tokens(1_000, 400_000, 0, 100)), aggregate: true };
        const usd = priceRecord(turn, book).usd;
        assert.closeTo(usd ?? -1, (3 * 2 + 997 * 2.5 + 400_000 * 0.1 + 100 * 10) / 1e6, 1e-12);
      }),
    ),
  );

  it.effect("prices implicit cache writes as min(input, 3) at input and the rest written", () =>
    withLitellm((book) =>
      Effect.sync(() => {
        const usd = (input: number, cacheWrite = 0, output = 0) =>
          priceRecord(request("sol-model", tokens(input, 0, cacheWrite, output)), book).usd;

        assert.closeTo(usd(10) ?? -1, (3 * 2 + 7 * 2.5) / 1e6, 1e-15);
        assert.closeTo(usd(3) ?? -1, (3 * 2) / 1e6, 1e-15);
        assert.closeTo(usd(2) ?? -1, (2 * 2) / 1e6, 1e-15);
        // No uncached input never goes negative.
        assert.closeTo(usd(0, 0, 10) ?? -1, (10 * 10) / 1e6, 1e-15);
        // Reported cache writes are priced as reported.
        assert.closeTo(usd(10, 50) ?? -1, (10 * 2 + 50 * 2.5) / 1e6, 1e-15);
        // A model without a cache-write rate bills uncached input as input.
        const older = priceRecord(request("older-openai", tokens(1_000)), book).usd;
        assert.closeTo(older ?? -1, (1_000 * 1.75) / 1e6, 1e-12);
      }),
    ),
  );

  it.effect("applies OpenAI's implicit cache writes whoever pays, and not Anthropic's", () =>
    withLitellm((book) =>
      Effect.sync(() => {
        const written = (3 * 2 + 997 * 2.5) / 1e6;

        for (const route of [
          { provider: "codex" },
          { provider: "pi" },
          { provider: "copilot", billingProvider: "codex" },
          { provider: "opencode", billingProvider: "codex" },
        ] as const)
          assert.closeTo(
            priceRecord(request("sol-model", tokens(1_000), route), book).usd ?? -1,
            written,
            1e-12,
            route.provider,
          );

        const claude = priceRecord(
          request("claude-opus-9-9", tokens(1_000), { provider: "claude" }),
          book,
        );

        assert.closeTo(claude.usd ?? -1, (1_000 * 4) / 1e6, 1e-12);
      }),
    ),
  );

  it.effect("prices Claude's one-hour cache writes at their own rate, tiered for Haiku", () =>
    withLitellm((book) =>
      Effect.sync(() => {
        const claude = { provider: "claude" } as const;

        const opus = (cacheWrite1h: number) =>
          priceRecord(
            { ...request("claude-opus-9-9", tokens(10, 0, 1_000), claude), cacheWrite1h },
            book,
          ).usd;

        assert.closeTo(opus(1_000) ?? -1, (10 * 4 + 1_000 * 8) / 1e6, 1e-12);
        assert.closeTo(opus(400) ?? -1, (10 * 4 + 600 * 5 + 400 * 8) / 1e6, 1e-12);
        assert.closeTo(
          priceRecord(request("claude-opus-9-9", tokens(10, 0, 1_000), claude), book).usd ?? -1,
          (10 * 4 + 1_000 * 5) / 1e6,
          1e-12,
        );

        const haiku = (cacheRead: number) =>
          priceRecord(
            {
              ...request("claude-haiku-9-9", tokens(1_000, cacheRead, 2_000, 100), claude),
              cacheWrite1h: 1_500,
            },
            book,
          ).usd;

        assert.closeTo(
          haiku(10_000) ?? -1,
          (1_000 * 0.1 + 10_000 * 0.01 + 500 * 0.125 + 1_500 * 0.2 + 100 * 0.5) / 1e6,
          1e-12,
        );
        // Above 100K, the compound one-hour key prices the one-hour writes.
        assert.closeTo(
          haiku(100_000) ?? -1,
          (1_000 * 0.5 + 100_000 * 0.05 + 500 * 0.625 + 1_500 * 1 + 100 * 2.5) / 1e6,
          1e-12,
        );
      }),
    ),
  );

  it.effect("resolves dotted Claude IDs, context variants, and no private aliases", () =>
    withLitellm((book) =>
      Effect.sync(() => {
        const opus = (model: string) =>
          priceRecord(request(model, tokens(1_000), { provider: "opencode" }), book).usd;

        assert.closeTo(opus("claude-opus-9.9") ?? -1, 0.004, 1e-12);
        assert.closeTo(opus("claude-opus-9-9[1m]") ?? -1, 0.004, 1e-12);
        assert.closeTo(opus("claude-opus-9.9[1m]") ?? -1, 0.004, 1e-12);

        for (const model of ["codex-auto-review", "gpt-5.3-codex-spark"])
          assert.deepStrictEqual(priceRecord(request(model, tokens(1_000)), book), {
            usd: null,
            base: null,
          });
      }),
    ),
  );
});

describe("Copilot-paid requests", () => {
  it("prices GPT-6.2 and GPT-6.3 models from the bundled card without vendor rates", () => {
    const book = PriceBook.make({
      status: "unavailable",
      fetchedAt: null,
      source: "https://example.com/rates.json",
      prices: {},
    });

    const timestamp = Date.parse("2026-12-12T12:00:00Z");

    // The existing cache-write rule prices 3 input tokens and 9,997 inferred writes here.
    for (const { model, shortUsd, longUsd } of [
      { model: "gpt-6.2-sol", shortUsd: 0.0611985, longUsd: 0.1173972 },
      { model: "gpt-6.2-astra", shortUsd: 0.244794, longUsd: 0.4695888 },
      { model: "gpt-6.3-astra", shortUsd: 0.244794, longUsd: 0.4695888 },
    ]) {
      const short = request(
        model,
        tokens(10_000, 262_000, 0, 1_000),
        { provider: "copilot" },
        timestamp,
      );

      const long = request(
        model,
        tokens(10_000, 262_001, 0, 1_000),
        { provider: "copilot" },
        timestamp,
      );

      assert.closeTo(priceRecord(short, book).usd ?? -1, shortUsd, 1e-12, model);
      assert.closeTo(priceRecord(long, book).usd ?? -1, longUsd, 1e-12, model);
    }
  });

  it.effect("take Copilot's card, with its cache-write rule and long tier", () =>
    withLitellm((book) =>
      Effect.sync(() => {
        const sol = (route: Pick<UsageRecord, "provider" | "billingProvider">, cacheRead: number) =>
          priceRecord(request("gpt-6.1-sol", tokens(10_000, cacheRead, 0, 1_000), route), book).usd;

        // Three tokens at the input rate: GitHub's bill is 0.00015 credits per request below all
        // uncached input at the write rate.
        const short = (3 * 2 + 9_997 * 2.5 + 100_000 * 0.1 + 1_000 * 10) / 1e6;
        assert.closeTo(sol({ provider: "copilot" }, 100_000) ?? -1, short, 1e-12);
        assert.closeTo(
          sol({ provider: "opencode", billingProvider: "copilot" }, 100_000) ?? -1,
          short,
          1e-12,
        );

        assert.closeTo(
          sol({ provider: "copilot" }, 300_000) ?? -1,
          (3 * 4 + 9_997 * 5 + 300_000 * 0.2 + 1_000 * 15) / 1e6,
          1e-12,
        );

        // GPT-5.6 Luna's long tier starts above 200K on Copilot.
        const luna = (cacheRead: number) =>
          priceRecord(
            request("gpt-5.6-luna", tokens(1_000, cacheRead), { provider: "copilot" }),
            book,
          ).usd;

        assert.closeTo(luna(199_000) ?? -1, (3 * 0.2 + 997 * 0.25 + 199_000 * 0.02) / 1e6, 1e-12);
        assert.closeTo(luna(199_001) ?? -1, (3 * 0.4 + 997 * 0.5 + 199_001 * 0.04) / 1e6, 1e-12);

        // GPT-5.3-Codex has no cache-write rate, so uncached input is billed as input.
        const codex = priceRecord(
          request("gpt-5.3-codex", tokens(1_000), { provider: "copilot" }),
          book,
        );

        assert.closeTo(codex.usd ?? -1, (1_000 * 1.75) / 1e6, 1e-12);

        // GitHub bills Claude's unreported cache writes as cache writes too.
        const sonnet = priceRecord(
          request("claude-sonnet-5.5", tokens(10_000, 40_000, 0, 500), { provider: "copilot" }),
          book,
        );

        assert.closeTo(
          sonnet.usd ?? -1,
          (3 * 2 + 9_997 * 2.5 + 40_000 * 0.1 + 500 * 10) / 1e6,
          1e-12,
        );
      }),
    ),
  );

  it.effect("use the rate in effect on the request's UTC day", () =>
    withLitellm((book) =>
      Effect.sync(() => {
        const sol = (day: string) =>
          priceRecord(
            request(
              "gpt-5.6-sol",
              tokens(1_000),
              { provider: "copilot" },
              Date.parse(`${day}T23:30:00Z`),
            ),
            book,
          ).usd;

        const promotion = (3 * 2 + 997 * 2.5) / 1e6;
        assert.closeTo(sol("2026-08-01") ?? -1, promotion, 1e-12);
        assert.closeTo(sol("2026-09-03") ?? -1, promotion, 1e-12);
        assert.closeTo(sol("2026-09-04") ?? -1, (3 * 4 + 997 * 5) / 1e6, 1e-12);

        const sonnet = (day: string) =>
          priceRecord(
            request(
              "claude-sonnet-5.5",
              tokens(1_000, 1_000, 100, 100),
              { provider: "copilot" },
              Date.parse(`${day}T12:00:00Z`),
            ),
            book,
          ).usd;

        // GitHub's docs changed the cached rate on 2026-10-07; its bills changed a day later.
        assert.closeTo(sonnet("2026-10-07") ?? -1, (2_000 + 200 + 250 + 1_000) / 1e6, 1e-12);
        assert.closeTo(sonnet("2026-10-08") ?? -1, (2_000 + 100 + 250 + 1_000) / 1e6, 1e-12);
      }),
    ),
  );

  it.effect("cost nothing on free models, which other payers' requests do not share", () =>
    withLitellm((book) =>
      Effect.sync(() => {
        const used = tokens(1_000, 500, 0, 100);

        for (const model of ["copilot-nes-lysithea-24", "nes-example-1", "gpt-4o-mini-2024-07-18"])
          assert.strictEqual(
            priceRecord(request(model, used, { provider: "copilot" }), book).usd,
            0,
            model,
          );

        // Neither a Copilot request a ChatGPT plan paid nor another tool's own is Copilot-paid.
        for (const route of [
          { provider: "copilot", billingProvider: "codex" },
          { provider: "opencode" },
        ] as const)
          assert.closeTo(
            priceRecord(request("gpt-4o-mini-2024-07-18", used, route), book).usd ?? -1,
            (1_000 * 0.15 + 500 * 0.075 + 100 * 0.6) / 1e6,
            1e-12,
            route.provider,
          );
      }),
    ),
  );

  it.effect(
    "fall back to LiteLLM's Copilot rates, then the vendor's, for models off the card",
    () =>
      withLitellm((book) =>
        Effect.sync(() => {
          const used = tokens(1_000, 1_000, 100, 100);

          for (const route of [
            { provider: "copilot" },
            { provider: "pi", billingProvider: "copilot" },
          ] as const)
            assert.closeTo(
              priceRecord(request("claude-sonnet-4.6", used, route), book).usd ?? -1,
              (1_000 * 3 + 1_000 * 0.3 + 100 * 3.75 + 100 * 15) / 1e6,
              1e-12,
              route.provider,
            );

          // LiteLLM's Copilot rates bill unreported cache writes at the write rate, Claude's too.
          const gpt = priceRecord(request("gpt-9", tokens(1_000), { provider: "copilot" }), book);
          assert.closeTo(gpt.usd ?? -1, (3 * 1 + 997 * 1.25) / 1e6, 1e-12);

          const claude = priceRecord(
            request("claude-sonnet-4.6", tokens(1_000), { provider: "copilot" }),
            book,
          );

          assert.closeTo(claude.usd ?? -1, (3 * 3 + 997 * 3.75) / 1e6, 1e-12);

          const vendor = priceRecord(
            request("claude-opus-9.9", tokens(1_000), { provider: "copilot" }),
            book,
          );

          assert.closeTo(vendor.usd ?? -1, 0.004, 1e-12);
        }),
      ),
  );
  it.effect(
    "resolves gemini/ and vertex_ai/ vendor rates and scopes Antigravity aliases to Antigravity",
    () =>
      withLitellm((book) =>
        Effect.sync(() => {
          const neon = priceRecord(
            request("gemini-4-neon", tokens(1_000_000, 1_000_000, 0, 1_000_000), {
              provider: "antigravity",
            }),
            book,
          );

          assert.closeTo(neon.usd ?? -1, 3 + 0.15 + 15, 1e-12);

          // Missing cacheWrite stays unknown when cache-write tokens are actually present.
          assert.isNull(
            priceRecord(
              request("gemini-4-neon", tokens(1_000, 0, 10, 1_000), { provider: "antigravity" }),
              book,
            ).usd,
          );

          // vertex_ai/ fallback works for bare Gemini models on any non-Copilot provider.
          const vertexOnly = priceRecord(
            request("gemini-4-vertex-only", tokens(1_000_000, 0, 0, 1_000_000), {
              provider: "opencode",
            }),
            book,
          );

          assert.closeTo(vertexOnly.usd ?? -1, 2 + 10, 1e-12);

          // Effort suffix and routing aliases apply only to Antigravity; gemini-3-flash-agent
          // matches gemini-3.5-flash ($9/M out) before generic `-agent` removal ($3/M out).
          const neonHigh = priceRecord(
            request("gemini-4-neon-high", tokens(0, 0, 0, 1_000_000), {
              provider: "antigravity",
            }),
            book,
          );

          assert.closeTo(neonHigh.usd ?? -1, 15, 1e-12);

          const flashAgent = priceRecord(
            request("gemini-3-flash-agent", tokens(0, 0, 0, 1_000_000), {
              provider: "antigravity",
            }),
            book,
          );

          assert.closeTo(flashAgent.usd ?? -1, 9, 1e-12);

          const flashBase = priceRecord(
            request("gemini-3-flash", tokens(0, 0, 0, 1_000_000), {
              provider: "antigravity",
            }),
            book,
          );

          assert.closeTo(flashBase.usd ?? -1, 3, 1e-12);

          // Other tools' private aliases are not guessed through Antigravity routing rules.
          assert.isNull(
            priceRecord(
              request("gemini-3-flash-agent", tokens(0, 0, 0, 1_000_000), {
                provider: "opencode",
              }),
              book,
            ).usd,
          );
          assert.isNull(
            priceRecord(
              request("gemini-4-neon-high", tokens(0, 0, 0, 1_000_000), {
                provider: "opencode",
              }),
              book,
            ).usd,
          );
        }),
      ),
  );
});

describe("pricing basis", () => {
  const vendor = PriceBook.make({
    status: "fresh",
    fetchedAt: "2026-10-24T10:00:00.000Z",
    source: "https://example.com/rates.json",
    prices: {},
  });

  const overrides = {
    alpha: { input: 1, output: 2, cacheRead: null, cacheWrite: null },
    beta: {
      input: 3,
      output: 4,
      cacheRead: 0.3,
      cacheWrite: 3.75,
      tiers: [
        { above: 272_000, input: 6, output: 6, cacheRead: 0.6, cacheWrite: 7.5 },
        { above: 128_000, input: 4, output: 5, cacheRead: 0.4, cacheWrite: 5 },
      ],
    },
  };

  it("names the method, rate card, and overrides, and nothing that changes between fetches", () => {
    const basis = configuredPricing(vendor, undefined).basis;
    assert.isTrue(Schema.is(PricingBasis)(basis));
    assert.include(basis, "token-ledger-pricing@3;");
    assert.include(basis, `copilot-rates@${copilotRates.version}`);

    const later = configuredPricing(
      { ...vendor, fetchedAt: "2026-10-25T09:00:00.000Z", prices: overrides },
      undefined,
    );

    assert.strictEqual(later.basis, basis);
    assert.strictEqual(configuredPricing({ ...vendor, status: "cached" }, undefined).basis, basis);
    assert.strictEqual(configuredPricing(vendor, {}).basis, basis);

    const configured = configuredPricing(vendor, overrides);
    assert.strictEqual(configured.status, "custom");
    assert.isTrue(Schema.is(PricingBasis)(configured.basis));
    assert.notStrictEqual(configured.basis, basis);

    // The same overrides in another order establish the same basis; another rate does not.
    const reordered = {
      beta: { ...overrides.beta, tiers: overrides.beta.tiers.toReversed() },
      alpha: overrides.alpha,
    };

    assert.strictEqual(configuredPricing(vendor, reordered).basis, configured.basis);
    // Omitted speeds and an empty speeds object establish the same basis; adding a speed rate does not.
    assert.strictEqual(
      configuredPricing(vendor, { ...overrides, alpha: { ...overrides.alpha, speeds: {} } }).basis,
      configured.basis,
    );
    assert.notStrictEqual(
      configuredPricing(vendor, {
        ...overrides,
        alpha: {
          ...overrides.alpha,
          speeds: { fast: { input: 2, output: 4, cacheRead: null, cacheWrite: null } },
        },
      }).basis,
      configured.basis,
    );
    assert.notStrictEqual(
      configuredPricing(vendor, {
        ...overrides,
        beta: {
          ...overrides.beta,
          tiers: overrides.beta.tiers.map((tier, index) =>
            index === 0
              ? {
                  ...tier,
                  speeds: {
                    ultrafast: { input: 18, output: 18, cacheRead: 1.8, cacheWrite: 22.5 },
                  },
                }
              : tier,
          ),
        },
      }).basis,
      configured.basis,
    );
    assert.notStrictEqual(
      configuredPricing(vendor, { ...overrides, alpha: { ...overrides.alpha, output: 2.5 } }).basis,
      configured.basis,
    );

    assert.notStrictEqual(
      pricingBasis(
        "fresh",
        undefined,
        CopilotRateCard.make({
          version: "2099-01-01",
          description: copilotRates.description,
          entries: copilotRates.entries,
        }),
      ),
      basis,
    );
  });

  it("is omitted when vendor rates are unavailable, overrides or not", () => {
    const unavailable = { ...vendor, status: "unavailable" as const, fetchedAt: null };
    assert.isUndefined(configuredPricing(unavailable, undefined).basis);
    assert.isUndefined(configuredPricing(unavailable, overrides).basis);
    assert.isUndefined(pricingBasis("custom", undefined, copilotRates));
  });

  it("names the rate table, the Copilot card, and any overrides in the source", () => {
    const plain = configuredPricing(vendor, undefined).source;
    const configured = configuredPricing(vendor, overrides).source;

    for (const source of [plain, configured]) {
      assert.include(source, "https://example.com/rates.json");
      assert.include(source, copilotRates.version);
    }

    assert.notInclude(plain, "override");
    assert.include(configured, "override");
  });

  it("avoids intermediate overflow for extreme finite custom rates", () => {
    const huge = PriceBook.make({
      status: "custom",
      fetchedAt: null,
      source: "fixture",
      prices: {
        extreme: { input: 1e308, output: 0, cacheRead: null, cacheWrite: null },
        maximum: { input: Number.MAX_VALUE, output: 0, cacheRead: null, cacheWrite: null },
      },
    });

    const two = priceRecord(request("extreme", tokens(2)), huge).usd;
    assert.isNotNull(two);
    assert.isTrue(Number.isFinite(two) && Math.abs(two - 2e302) / 2e302 < 1e-15);
    assert.strictEqual(
      priceRecord(request("maximum", tokens(1_000_000)), huge).usd,
      Number.MAX_VALUE,
    );
    assert.isNull(priceRecord(request("extreme", tokens(1e9)), huge).usd);
  });

  it.effect("logs cache and remote fetch fallbacks at debug without exposing cache paths", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped();
      const cache = path.join(root, "PRIVATE_CACHE_SENTINEL", "prices-v3.json");

      yield* fs.makeDirectory(path.dirname(cache), { recursive: true });
      yield* fs.writeFileString(cache, '{"corrupt":"PRIVATE_CACHE_BODY_SENTINEL"');

      const logs: Array<{ readonly level: string; readonly text: string }> = [];

      const failingHttp = HttpClient.make((req) =>
        Effect.fail(
          new HttpClientError.HttpClientError({
            reason: new HttpClientError.TransportError({ request: req }),
          }),
        ),
      );

      const capture = Layer.mergeAll(
        NodeServices.layer,
        Layer.succeed(HttpClient.HttpClient, failingHttp),
        Logger.layer([
          Logger.make(({ logLevel, message }) => {
            logs.push({ level: logLevel, text: JSON.stringify(message) });
          }),
        ]),
        Layer.succeed(References.MinimumLogLevel, "Debug"),
      );

      const result = yield* loadPrices(cache, false).pipe(Effect.provide(capture));

      assert.strictEqual(result.status, "unavailable");
      assert.isTrue(
        logs.some(
          (entry) =>
            entry.level === "Debug" && entry.text.includes("Ignoring unreadable pricing cache"),
        ),
      );
      assert.isTrue(
        logs.some(
          (entry) =>
            entry.level === "Debug" &&
            entry.text.includes("Failed to fetch remote pricing table") &&
            entry.text.includes("TransportError"),
        ),
      );
      assert.isTrue(
        logs.every(
          (entry) =>
            !entry.text.includes("PRIVATE_CACHE_SENTINEL") &&
            !entry.text.includes("PRIVATE_CACHE_BODY_SENTINEL"),
        ),
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
