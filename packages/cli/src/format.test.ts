import { assert, it } from "@effect/vitest";
import { ModelId, ReportRow, UsageReport } from "@token-ledger/core/model";

import { csv, table, unpricedModels } from "./format.ts";

function report(costs: readonly number[], unpriced = false) {
  return UsageReport.make({
    version: 2,
    since: "2026-09-01",
    until: "2026-09-30",
    timeZone: "Europe/Stockholm",
    currency: "USD",
    costBasis: "api-equivalent",
    pricing: { status: "custom", fetchedAt: null, source: "fixture" },
    coverage: [],
    rows: costs.map((cost, index) =>
      ReportRow.make({
        project: index < 2 ? "Alpha" : "Beta",
        day: "2026-09-22",
        provider: "copilot",
        model: ModelId.make(`model-${index}`),
        pricePerMillion: null,
        tokens: { input: 10, output: 0, cacheRead: 0, cacheWrite: 0 },
        records: 1,
        estimatedCostUsd: unpriced ? null : cost,
        pricedCostUsd: cost,
        unpricedRecords: unpriced ? 1 : 0,
      }),
    ),
  });
}

it("shows each project's share of the unrounded total in wide and narrow tables", () => {
  for (const columns of [160, 60]) {
    const output = table(report([0.001, 0.002, 0.007]), columns);
    assert.include(output, "2026-09-01 through 2026-09-30 (Europe/Stockholm)");
    assert.include(output, "Cost %");
    assert.match(output, /Beta[\s\S]*70\.0%[\s\S]*Alpha[\s\S]*30\.0%[\s\S]*Total[\s\S]*100\.0%/);
  }
});

it("labels shares of incomplete pricing and leaves a zero denominator undefined", () => {
  const partial = table(report([1, 2, 7], true), 160);
  assert.include(partial, "Known cost %");
  assert.include(partial, "30.0%");
  assert.include(partial, "percentages use known API subtotals");

  for (const unpriced of [false, true]) {
    const zero = table(report([0, 0, 0], unpriced), 160);
    assert.notMatch(zero, /\d\.\d%|NaN|Infinity/);
    assert.include(zero, "—");
  }
});

it("exports the project summary as simple CSV with rounded costs and a total", () => {
  assert.strictEqual(
    csv(report([1.1, 2.2, 7.7])),
    [
      '"Project","Input","Cache read","Cache write","Output","API estimate (USD)","Cost %"',
      '"Beta","10","0","0","0","$7.70","70.0%"',
      '"Alpha","20","0","0","0","$3.30","30.0%"',
      '"Total","30","0","0","0","$11.00","100.0%"',
    ].join("\n"),
  );
  const partial = csv(report([1, 2, 7], true));
  assert.include(partial, '"Known cost %"');
  assert.include(partial, '"$10.00 + unknown","100.0%"');
  assert.include(csv(report([0, 0, 0])), '"$0.00","—"');
  assert.strictEqual(csv(report([])).split("\n").length, 1);
});

it("names unpriced models by unpriced records, and nothing when all usage was priced", () => {
  assert.isUndefined(unpricedModels(report([0.001, 0.002]).rows));

  const message = unpricedModels([
    { provider: "pi", model: ModelId.make("unknown"), unpricedRecords: 2 },
    { provider: "codex", model: ModelId.make("codex-auto-review"), unpricedRecords: 1_200 },
    { provider: "codex", model: ModelId.make("codex-auto-review"), unpricedRecords: 3 },
    { provider: "codex", model: ModelId.make("gpt-6.1-sol"), unpricedRecords: 0 },
    { provider: "codex", model: ModelId.make("gpt-5.3-codex-spark"), unpricedRecords: 1 },
  ]);

  assert.strictEqual(
    message,
    'Unpriced: codex-auto-review (codex, 1,203 records), unknown (pi, 2 records), gpt-5.3-codex-spark (codex, 1 record). Configure their rates under "prices" to price them.',
  );

  const many = unpricedModels(
    Array.from({ length: 7 }, (_, index) => ({
      provider: "codex" as const,
      model: ModelId.make(`model-${index}`),
      unpricedRecords: 1,
    })),
  );

  assert.match(many ?? "", /model-4 \(codex, 1 record\) and 2 more\./);
});
