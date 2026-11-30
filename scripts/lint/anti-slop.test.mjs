import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { Match, Schema } from "effect";

const root = fileURLToPath(new URL("../../", import.meta.url));

const configPath = join(root, ".oxlintrc.jsonc");

const binary = join(root, "node_modules/.bin/oxlint");

const PrintedLevel = Schema.Literals(["allow", "warn", "deny"]);

const PrintedSeverity = Schema.Union([
  PrintedLevel,
  Schema.TupleWithRest(Schema.Tuple([PrintedLevel]), [Schema.Unknown]),
]);

const RuleRecord = Schema.Record(Schema.String, PrintedSeverity);

const PrintedConfig = Schema.Struct({
  plugins: Schema.Array(Schema.String),
  jsPlugins: Schema.Array(Schema.String),
  env: Schema.optionalKey(Schema.Record(Schema.String, Schema.Boolean)),
  options: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
  categories: Schema.optionalKey(Schema.Record(Schema.String, PrintedLevel)),
  rules: RuleRecord,
  overrides: Schema.Array(
    Schema.Struct({
      files: Schema.Array(Schema.String),
      rules: Schema.NullOr(RuleRecord),
    }),
  ),
});

const decodePrintedConfig = Schema.decodeUnknownSync(Schema.fromJsonString(PrintedConfig));

const isPrintedLevel = Schema.is(PrintedLevel);

/** @param {typeof PrintedSeverity.Type} value @returns {typeof PrintedLevel.Type} */
function severityName(value) {
  return isPrintedLevel(value) ? value : value[0];
}

/** @param {typeof PrintedLevel.Type} level */
function mapLevel(level) {
  return Match.value(level).pipe(
    Match.when("allow", () => "off"),
    Match.when("warn", () => "warn"),
    Match.when("deny", () => "error"),
    Match.exhaustive,
  );
}

/** @param {typeof PrintedSeverity.Type} value */
function toConfigSeverity(value) {
  if (isPrintedLevel(value)) return mapLevel(value);

  const [level, ...rest] = value;

  return [mapLevel(level), ...rest];
}

const printed = spawnSync(binary, ["--config", configPath, "--print-config"], {
  cwd: root,
  encoding: "utf8",
  timeout: 30_000,
});

assert.equal(printed.error, undefined);

assert.equal(printed.status, 0, printed.stderr);

const config = decodePrintedConfig(printed.stdout);

/** Run real Oxlint JS plugins against disposable synthetic source, without executing that source.
 * @param {string} source
 * @param {string} [name]
 * @param {boolean} [aliasOnly]
 */
function lint(source, name = "fixture.ts", aliasOnly = false) {
  const directory = mkdtempSync(join(tmpdir(), "token-ledger-lint-"));

  try {
    const configuration = join(directory, "oxlint.json");
    const file = join(directory, name);

    const jsOnlyRules = Object.fromEntries(
      Object.entries(config.rules)
        .filter(([rule]) => !rule.startsWith("effecttsgo/"))
        .map(([rule, severity]) => [rule, toConfigSeverity(severity)]),
    );

    const jsOnlyOverrides = config.overrides.map((override) => ({
      files: override.files,
      rules: Object.fromEntries(
        Object.entries(override.rules ?? {})
          .filter(([rule]) => !rule.startsWith("effecttsgo/"))
          .map(([rule, severity]) => [rule, toConfigSeverity(severity)]),
      ),
    }));

    writeFileSync(
      configuration,
      JSON.stringify({
        plugins: config.plugins.filter((plugin) => plugin !== "effecttsgo"),
        jsPlugins: config.jsPlugins.map((path) => join(root, path)),
        env: config.env,
        categories: aliasOnly ? { correctness: "off" } : { correctness: "error" },
        rules: aliasOnly
          ? {
              "anti-slop/no-object-parameters": "error",
              "anti-slop/no-unknown-returns": "error",
              "anti-slop/no-unknown-type-aliases": "error",
            }
          : jsOnlyRules,
        overrides: jsOnlyOverrides,
        options: { reportUnusedDisableDirectives: "error", typeAware: false },
      }),
    );
    writeFileSync(file, source);

    const result = spawnSync(
      binary,
      ["--config", configuration, "--no-ignore", "--format", "unix", file],
      {
        encoding: "utf8",
        timeout: 30_000,
      },
    );

    assert.equal(result.error, undefined);

    return { status: result.status, output: result.stdout + result.stderr };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

await test("enables all 18 generic and five Effect rules", () => {
  const rules = Object.entries(config.rules);
  const generic = rules.filter(([key]) => key.startsWith("anti-slop/"));
  const effect = rules.filter(([key]) => key.startsWith("anti-slop-effect/"));

  assert.equal(generic.length, 18);
  assert.equal(effect.length, 5);

  for (const [, severity] of [...generic, ...effect]) assert.equal(severityName(severity), "deny");

  for (const override of config.overrides) {
    for (const [rule, severity] of Object.entries(override.rules ?? {})) {
      if (rule.startsWith("anti-slop/") || rule.startsWith("anti-slop-effect/"))
        assert.equal(severityName(severity), "deny", `${rule} must remain enabled in overrides`);
    }
  }
});

await test("leaves no effective category, rule, or override at warn in Oxlint's resolved config", () => {
  const categoryWarnings = Object.entries(config.categories ?? {}).filter(
    ([, level]) => level === "warn",
  );

  assert.deepEqual(categoryWarnings, [], "No category may be set to warn");

  const ruleWarnings = Object.entries(config.rules).filter(
    ([, severity]) => severityName(severity) === "warn",
  );

  assert.deepEqual(ruleWarnings, [], "Every effective rule must be explicitly error or off");

  for (const override of config.overrides) {
    const overrideWarnings = Object.entries(override.rules ?? {}).filter(
      ([, severity]) => severityName(severity) === "warn",
    );

    assert.deepEqual(overrideWarnings, [], "Override rules must never be set to warn");
  }
});

await test("patched oxlint enforces type-aware effecttsgo rules from .oxlintrc.jsonc", () => {
  const directory = mkdtempSync(join(tmpdir(), "token-ledger-oxlint-effect-"));

  try {
    const file = join(directory, "fixture.ts");

    writeFileSync(
      join(directory, "tsconfig.json"),
      JSON.stringify({
        extends: join(root, "tsconfig.json"),
        compilerOptions: {
          typeRoots: [join(root, "node_modules/@types")],
          paths: {
            effect: [join(root, "node_modules/effect/dist/index.d.ts")],
            "effect/*": [join(root, "node_modules/effect/dist/*")],
          },
        },
        include: ["fixture.ts"],
      }),
    );

    writeFileSync(
      file,
      [
        'import { Effect } from "effect";',
        "",
        "export const now = Effect.gen(function* () {",
        "  return new Date().toISOString();",
        "});",
        "",
      ].join("\n"),
    );

    const binDirectory = join(root, "node_modules/.bin");

    const result = spawnSync(
      binary,
      ["--config", configPath, "--deny-warnings", "--no-ignore", "--format", "unix", file],
      {
        cwd: directory,
        env: {
          ...process.env,
          PATH: process.env["PATH"]
            ? `${binDirectory}${delimiter}${process.env["PATH"]}`
            : binDirectory,
        },
        encoding: "utf8",
        timeout: 30_000,
      },
    );

    assert.equal(result.error, undefined);
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stdout + result.stderr, /effecttsgo\(global-date-in-effect\)/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

await test("generic rules reject lost type evidence and module mocking", () => {
  const result = lint(`
import { mock } from "bun:test";

export type Hidden = unknown;

export function accept(value: object) {
  return value;
}

mock.module("./dependency", () => ({}));
`);

  assert.equal(result.status, 1);
  assert.match(result.output, /anti-slop\(no-unknown-type-aliases\)/);
  assert.match(result.output, /anti-slop\(no-object-parameters\)/);
  assert.match(result.output, /anti-slop\(no-module-mocking\)/);
});

await test("all five Effect rules reject their production targets", () => {
  const cases = [
    [
      "no-service-constructor-imports",
      'import { makeCache } from "./cache";\n\nexport { makeCache };',
    ],
    ["no-manual-tagged-construction", 'export const value = { _tag: "Ready" };'],
    ["no-manual-tag-comparison", 'export const value = span._tag === "Ready";'],
    [
      "no-manual-effect-error-tag",
      'Effect.catch((error) => error._tag === "Missing" ? recover(error) : Effect.fail(error));',
    ],
    ["prefer-effect-match", 'export const value = kind === "a" ? 1 : kind === "b" ? 2 : 3;'],
    [
      "prefer-effect-match",
      'export const mixedNull = (x: string | null) => (x === null ? 0 : x === "a" ? 1 : x === "b" ? 2 : 3);',
    ],
    [
      "prefer-effect-match",
      'export const trailingNull = (x: string | null) => (x === "a" ? 1 : x === "b" ? 2 : x === null ? 3 : 4);',
    ],
    [
      "prefer-effect-match",
      'export const mixedBool = (ready: boolean, kind: string) => (ready === true ? 0 : kind === "a" ? 1 : kind === "b" ? 2 : 3);',
    ],
  ];

  for (const [rule, source] of cases) {
    assert.ok(rule && source);

    const result = lint(source);

    assert.equal(result.status, 1);
    assert.ok(result.output.includes(`anti-slop-effect(${rule})`), result.output);
  }

  for (const allowed of [
    "export const flagCheck = (ready: boolean) => (ready === true ? 1 : ready === false ? 2 : 3);",
    "export const nullCheck = (value: string | null) => (value === null ? 0 : value !== null ? 1 : 2);",
    'export const singleWithNull = (value: string | null) => (value === "a" ? 1 : value === null ? 2 : 3);',
    [
      "export const guard = (status: number) => {",
      "  if (status === 401) return 1;",
      "",
      "  if (status === 403) return 2;",
      "",
      "  return 3;",
      "};",
    ].join("\n"),
  ]) {
    const result = lint(allowed);

    assert.equal(result.status, 0, result.output);
  }
});

await test("manual tagged construction is rejected in production and test code", () => {
  const source = 'export const value = { _tag: "Ready" };\n';

  assert.equal(lint(source).status, 1);

  for (const name of ["fixture.test.ts", "fixture.spec.ts"]) {
    const result = lint(source, name);
    assert.equal(result.status, 1);
    assert.match(result.output, /anti-slop-effect\(no-manual-tagged-construction\)/);
  }
});

await test("long alias chains remain fast and generic shadowing remains valid", () => {
  const chain = Array.from(
    { length: 3000 },
    (_, i) => `type Alias${i} = ${i === 2999 ? "string" : `Alias${i + 1}`};`,
  ).join("\n");

  const result = lint(
    `${chain}\n\nexport function read(value: Alias0): Alias0 {\n  return value;\n}\n`,
    "fixture.ts",
    true,
  );

  assert.equal(result.status, 0, result.output);
  assert.equal(
    lint(
      "export type Input = object;\n\nexport function read<Input>(value: Input) {\n  return value;\n}\n",
    ).status,
    0,
  );
});
