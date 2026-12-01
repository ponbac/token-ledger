import { DatabaseSync } from "node:sqlite";

import { NodeServices } from "@effect/platform-node";
import { assert, describe, it } from "@effect/vitest";
import {
  Clock,
  DateTime,
  Effect,
  FileSystem,
  Layer,
  Logger,
  Path,
  References,
  Result,
  Schema,
} from "effect";
import { TestClock } from "effect/testing";

import { Ledger } from "./ledger.ts";
import {
  ModelId,
  PriceBook,
  PricingBasis,
  ProjectName,
  ReportRequest,
  UsageReport,
  totalTokens,
  type Source,
} from "./model.ts";
import { SyncPayload } from "./sync.ts";

const runtime = Ledger.layer.pipe(Layer.provideMerge(NodeServices.layer));

const prices = PriceBook.make({
  status: "custom",
  fetchedAt: null,
  source: "test-fixture",
  prices: {
    "test-model": { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 3 },
  },
});

const fixture = Effect.fn("Test.fixture")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "token-ledger-test-" });

  const write = Effect.fn("Test.write")(function* (name: string, lines: readonly string[]) {
    const file = path.join(root, name);
    yield* fs.makeDirectory(path.dirname(file), { recursive: true });
    yield* fs.writeFileString(file, lines.join("\n") + "\n");

    return file;
  });

  const lastModified = Effect.fn("Test.lastModified")(function* (file: string, time: string) {
    const instant = new Date(time);
    yield* fs.utimes(file, instant, instant);
  });

  return { fs, path, root, write, lastModified };
});

function codexUsage(time: string, input = 100, output = 20, cumulative = 100) {
  return JSON.stringify({
    type: "event_msg",
    timestamp: `2026-09-22T${time}Z`,
    payload: {
      type: "token_count",
      info: {
        last_token_usage: { input_tokens: input, cached_input_tokens: 60, output_tokens: output },
        total_token_usage: { input_tokens: cumulative, output_tokens: output },
      },
    },
  });
}

function piUsage(input: number, output: number, cacheRead = 0, cacheWrite = 0) {
  return {
    input,
    output,
    cacheRead,
    cacheWrite,
    totalTokens: input + output + cacheRead + cacheWrite,
  };
}

function piMessage(
  id: string,
  time: string,
  role: string,
  usage?: ReturnType<typeof piUsage>,
  model = "test-model",
  route = "openai",
) {
  return JSON.stringify({
    type: "message",
    id,
    parentId: null,
    timestamp: `2026-09-22T${time}Z`,
    message: {
      role,
      provider: role === "assistant" ? route : undefined,
      model: role === "assistant" ? model : undefined,
      usage,
    },
  });
}

function piEntry(
  type: string,
  id: string,
  time: string,
  usage?: ReturnType<typeof piUsage>,
  model?: string,
) {
  return JSON.stringify({
    type,
    id,
    parentId: null,
    timestamp: `2026-09-22T${time}Z`,
    model,
    usage,
  });
}

function request(sources: readonly Source[]) {
  return ReportRequest.make({
    since: "2026-09-01",
    until: "2026-09-30",
    timeZone: DateTime.zoneMakeNamedUnsafe("UTC"),
    sources,
    projects: [],
    pricing: prices,
  });
}

describe("Ledger reports through the public interface", () => {
  it.effect("attributes corrected VS Code spans across files before deduplicating logs", () =>
    Effect.gen(function* () {
      const { write, root } = yield* fixture();
      const endTime = [Date.parse("2026-09-22T10:00:00Z") / 1000, 0];

      const usage = {
        "gen_ai.operation.name": "chat",
        "gen_ai.response.id": "response-a",
        "gen_ai.response.model": "test-model",
        "gen_ai.usage.input_tokens": 100,
        "gen_ai.usage.output_tokens": 20,
      };

      const event = {
        hrTime: endTime,
        spanContext: { traceId: "a", spanId: "chat" },
        attributes: { ...usage, "event.name": "gen_ai.client.inference.operation.details" },
      };

      const spans = [
        {
          traceId: "a",
          spanId: "chat",
          parentSpanContext: { traceId: "a", spanId: "middle" },
          endTime,
          attributes: { ...usage, "gen_ai.usage.cache_read.input_tokens": 60 },
        },
        {
          traceId: "a",
          spanId: "middle",
          parentSpanContext: { traceId: "a", spanId: "root" },
          endTime,
          attributes: {},
        },
        {
          traceId: "a",
          spanId: "root",
          endTime,
          attributes: {
            "gen_ai.operation.name": "invoke_agent",
            "github.copilot.git.repository": "acme/alpha",
          },
        },
        {
          traceId: "b",
          spanId: "root",
          endTime,
          attributes: {
            "gen_ai.operation.name": "invoke_agent",
            "github.copilot.git.repository": "acme/beta",
          },
        },
      ];

      yield* write("a-logs.jsonl", [
        JSON.stringify(event),
        JSON.stringify({
          ...event,
          spanContext: { traceId: "b", spanId: "root" },
          attributes: { ...event.attributes, "gen_ai.response.id": "response-b" },
        }),
        JSON.stringify({
          ...event,
          spanContext: undefined,
          attributes: { ...event.attributes, "gen_ai.response.id": "background" },
        }),
      ]);
      yield* write(
        "z-spans.jsonl",
        [
          ...spans,
          {
            traceId: "cycle",
            spanId: "chat",
            parentSpanContext: { traceId: "cycle", spanId: "chat" },
            endTime,
            attributes: { ...usage, "gen_ai.response.id": "cycle" },
          },
          {
            traceId: "other",
            spanId: "chat",
            parentSpanContext: { traceId: "a", spanId: "root" },
            endTime,
            attributes: { ...usage, "gen_ai.response.id": "invalid-parent" },
          },
        ].map((span) => JSON.stringify(span)),
      );
      const ledger = yield* Ledger;
      const report = yield* ledger.report(request([{ provider: "copilot", path: root }]));
      assert.deepStrictEqual(
        report.rows.map((row) => [row.project, row.records, totalTokens(row.tokens)]),
        [
          ["acme/alpha", 1, 120],
          ["acme/beta", 1, 120],
          ["Unassigned", 3, 360],
        ],
      );
      assert.strictEqual(report.rows[0]?.tokens.cacheRead, 60);
      assert.strictEqual(report.coverage[0]?.duplicates, 1);
      assert.strictEqual(report.coverage[0]?.status, "ok");
    }).pipe(Effect.provide(runtime)),
  );

  it.effect("reads a Copilot SQLite export with JSONL logs without changing the database", () =>
    Effect.gen(function* () {
      const { fs, write, root, path } = yield* fixture();
      const file = path.join(root, "agent-traces.db");
      const ms = Date.parse("2026-09-22T10:00:00Z");

      const attributes = {
        "gen_ai.operation.name": "chat",
        "gen_ai.response.id": "db-response",
        "gen_ai.response.model": "test-model",
        "gen_ai.usage.input_tokens": 100,
        "gen_ai.usage.output_tokens": 20,
        "gen_ai.usage.cache_read.input_tokens": 60,
      };

      yield* Effect.gen(function* () {
        const db = yield* Effect.acquireRelease(
          Effect.sync(() => new DatabaseSync(file)),
          (connection) => Effect.sync(() => connection.close()),
        );

        yield* Effect.sync(() => {
          db.exec(`CREATE TABLE spans (span_id TEXT PRIMARY KEY, trace_id TEXT, parent_span_id TEXT, end_time_ms INTEGER);
            CREATE TABLE span_attributes (span_id TEXT, key TEXT, value TEXT);`);
          const span = db.prepare("INSERT INTO spans VALUES (?, ?, ?, ?)");
          const attribute = db.prepare("INSERT INTO span_attributes VALUES (?, ?, ?)");
          span.run("chat", "trace", "root", ms);
          span.run("root", "trace", null, ms + 10);

          for (const [key, value] of Object.entries(attributes))
            attribute.run("chat", key, String(value));
          attribute.run("root", "gen_ai.operation.name", "invoke_agent");
          attribute.run(
            "root",
            "github.copilot.git.repository",
            "https://github.com/acme/database.git",
          );
          attribute.run("chat", "unrelated.attribute", "not-accounting-data");
        });
      }).pipe(Effect.scoped);
      const before = yield* fs.readFile(file);
      yield* write("a-log.jsonl", [
        JSON.stringify({
          hrTime: [ms / 1000, 0],
          attributes: {
            ...attributes,
            "event.name": "gen_ai.client.inference.operation.details",
            "gen_ai.usage.cache_read.input_tokens": undefined,
          },
        }),
      ]);
      const ledger = yield* Ledger;
      const report = yield* ledger.report(request([{ provider: "copilot", path: root }]));
      assert.lengthOf(report.rows, 1);
      assert.strictEqual(report.rows[0]?.project, "github.com/acme/database");
      assert.deepStrictEqual(report.rows[0]?.tokens, {
        input: 40,
        output: 20,
        cacheRead: 60,
        cacheWrite: 0,
      });
      assert.strictEqual(report.rows[0]?.records, 1);
      assert.strictEqual(report.coverage[0]?.duplicates, 1);
      assert.strictEqual(report.coverage[0]?.status, "ok");
      assert.deepStrictEqual(yield* fs.readFile(file), before);
      const broken = yield* write("broken.db", ["not a SQLite database"]);
      const failure = yield* ledger.report(request([{ provider: "copilot", path: broken }]));
      assert.strictEqual(failure.coverage[0]?.status, "partial");
      assert.lengthOf(failure.rows, 0);
    }).pipe(Effect.provide(runtime)),
  );

  it.effect("imports VS Code inference events once and diagnoses incomplete usage", () =>
    Effect.gen(function* () {
      const { write } = yield* fixture();

      const attributes = {
        "event.name": "gen_ai.client.inference.operation.details",
        "gen_ai.operation.name": "chat",
        "gen_ai.response.id": "response-a",
        "gen_ai.response.model": "test-model",
        "gen_ai.usage.input_tokens": 100,
        "gen_ai.usage.output_tokens": 20,
        "gen_ai.usage.cache_read.input_tokens": 60,
        "copilot_chat.repo.remote_url": "https://github.com/acme/example.git",
      };

      const event = {
        hrTime: [Date.parse("2026-09-22T10:00:00Z") / 1000, 0],
        attributes,
      };

      const file = yield* write("vscode.jsonl", [
        JSON.stringify({ type: "span", name: "custom_notification", attributes: {} }),
        JSON.stringify({ resource: {}, scopeMetrics: [] }),
        JSON.stringify(event),
        JSON.stringify(event),
        JSON.stringify({
          ...event,
          attributes: { ...attributes, "gen_ai.response.id": "response-b" },
        }),
        JSON.stringify({
          type: "span",
          traceId: "trace",
          spanId: "span",
          endTime: event.hrTime,
          attributes,
        }),
        JSON.stringify({
          ...event,
          attributes: { ...attributes, "event.name": "copilot_chat.agent.turn" },
        }),
        JSON.stringify({
          ...event,
          attributes: { ...attributes, "gen_ai.usage.input_tokens": undefined },
        }),
        JSON.stringify({
          ...event,
          attributes: { ...attributes, "gen_ai.response.id": undefined },
        }),
      ]);

      const ledger = yield* Ledger;
      const report = yield* ledger.report(request([{ provider: "copilot", path: file }]));
      assert.strictEqual(report.rows[0]?.project, "github.com/acme/example");
      assert.strictEqual(report.rows[0]?.records, 2);
      assert.deepStrictEqual(report.rows[0]?.tokens, {
        input: 80,
        cacheRead: 120,
        cacheWrite: 0,
        output: 40,
      });
      assert.strictEqual(report.coverage[0]?.duplicates, 2);
      assert.strictEqual(report.coverage[0]?.skippedRecords, 2);
      assert.strictEqual(report.coverage[0]?.status, "partial");
    }).pipe(Effect.provide(runtime)),
  );

  it.effect(
    "counts cached tokens once, deduplicates copied files, and preserves equal-sized distinct requests",
    () =>
      Effect.gen(function* () {
        const { write, root } = yield* fixture();

        const lines = [
          JSON.stringify({
            type: "session_meta",
            timestamp: "2026-09-22T09:00:00Z",
            payload: {
              id: "session-1",
              cwd: root,
              git: { repository_url: "git@github.com:acme/project.git" },
            },
          }),
          JSON.stringify({ type: "turn_context", payload: { model: "test-model" } }),
          codexUsage("09:01:00"),
          codexUsage("09:01:00"),
          codexUsage("09:02:00", 100, 20, 200),
        ];

        const source = yield* write("sessions/a.jsonl", lines);
        const copy = yield* write("archived/b.jsonl", lines);
        const ledger = yield* Ledger;

        const report = yield* ledger.report(
          request([
            { provider: "codex", path: source },
            { provider: "codex", path: copy },
          ]),
        );

        assert.lengthOf(report.rows, 1);
        assert.deepStrictEqual(report.rows[0]?.tokens, {
          input: 80,
          cacheRead: 120,
          cacheWrite: 0,
          output: 40,
        });
        assert.strictEqual(report.rows[0]?.project, "github.com/acme/project");
        assert.deepStrictEqual(report.rows[0]?.pricePerMillion, prices.prices["test-model"]);
        assert.strictEqual(report.rows[0]?.records, 2);
        assert.closeTo(report.rows[0]?.estimatedCostUsd ?? -1, 0.000584, 1e-12);
        assert.strictEqual(report.coverage[1]?.duplicates, 2);
        yield* Schema.decodeUnknownEffect(UsageReport)(JSON.parse(JSON.stringify(report)));
      }).pipe(Effect.provide(runtime)),
  );

  it.effect("ignores empty Codex usage updates without losing counts or hiding invalid usage", () =>
    Effect.gen(function* () {
      const { write } = yield* fixture();

      const emptyUsage = JSON.stringify({
        type: "event_msg",
        timestamp: "2026-09-22T09:01:30Z",
        payload: { type: "token_count", info: null },
      });

      const file = yield* write("empty-usage.jsonl", [
        JSON.stringify({ type: "session_meta", payload: { id: "empty-updates" } }),
        JSON.stringify({ type: "turn_context", payload: { model: "test-model" } }),
        emptyUsage,
        codexUsage("09:01:00"),
        emptyUsage,
        codexUsage("09:01:00"),
        codexUsage("09:02:00", 100, 20, 200),
      ]);

      const ledger = yield* Ledger;
      const report = yield* ledger.report(request([{ provider: "codex", path: file }]));
      assert.strictEqual(report.coverage[0]?.status, "ok");
      assert.strictEqual(report.coverage[0]?.skippedRecords, 0);
      assert.strictEqual(report.rows[0]?.records, 2);
      assert.strictEqual(
        totalTokens(report.rows[0]?.tokens ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }),
        240,
      );

      const invalid = yield* write("invalid-usage.jsonl", [
        JSON.stringify({
          type: "event_msg",
          timestamp: "2026-09-22T09:03:00Z",
          payload: { type: "token_count", info: {} },
        }),
      ]);

      const partial = yield* ledger.report(request([{ provider: "codex", path: invalid }]));
      assert.strictEqual(partial.coverage[0]?.status, "partial");
      assert.strictEqual(partial.coverage[0]?.skippedRecords, 1);
    }).pipe(Effect.provide(runtime)),
  );

  it.effect("excludes copied fork bursts as already counted and retains later model switches", () =>
    Effect.gen(function* () {
      const { write } = yield* fixture();

      const file = yield* write("fork.jsonl", [
        JSON.stringify({
          type: "session_meta",
          timestamp: "2026-09-22T09:00:00Z",
          payload: { id: "fork", forked_from_id: "parent" },
        }),
        JSON.stringify({ type: "turn_context", payload: { model: "test-model" } }),
        codexUsage("09:00:00.010"),
        codexUsage("09:00:05", 101, 21, 201),
        JSON.stringify({ type: "turn_context", payload: { model: "private-model" } }),
        codexUsage("09:00:10", 102, 22, 303),
      ]);

      const ledger = yield* Ledger;
      const report = yield* ledger.report(request([{ provider: "codex", path: file }]));
      assert.strictEqual(
        report.rows.reduce((sum, row) => sum + row.records, 0),
        2,
      );
      assert.strictEqual(
        report.rows.find((row) => row.model === "private-model")?.estimatedCostUsd,
        null,
      );
      // The parent's rollout already counted the copy, so nothing was lost.
      assert.deepInclude(report.coverage[0], { status: "ok", skippedRecords: 0, warnings: [] });

      // A re-emission and a rate-limit update follow the copy, each under a second after the
      // event before it; only new usage may carry the burst on, so the first turn is counted.
      const refreshed = yield* write("fork-refreshed.jsonl", [
        JSON.stringify({
          type: "session_meta",
          timestamp: "2026-09-22T09:10:00Z",
          payload: { id: "fork-refreshed", forked_from_id: "parent" },
        }),
        JSON.stringify({ type: "turn_context", payload: { model: "test-model" } }),
        codexUsage("09:10:00.100"),
        codexUsage("09:10:00.700"),
        JSON.stringify({
          type: "event_msg",
          timestamp: "2026-09-22T09:10:00.900Z",
          payload: { type: "token_count", info: null },
        }),
        codexUsage("09:10:01.500", 103, 23, 203),
      ]);

      const first = yield* ledger.report(request([{ provider: "codex", path: refreshed }]));
      assert.deepStrictEqual(
        first.rows.map((row) => [row.records, row.tokens.output]),
        [[1, 23]],
      );
    }).pipe(Effect.provide(runtime)),
  );

  it.effect("counts Pi usage on every branch, and a fork's copies for their original session", () =>
    Effect.gen(function* () {
      const { write, root, path } = yield* fixture();
      const at = (directory: string) => path.join(root, directory);

      const answer = piMessage("a0000002", "09:00:02", "assistant", piUsage(40, 20, 60, 10));
      const warmed = piEntry("usage", "a0000006", "09:00:06", piUsage(0, 0, 50), "test-model");

      const parent = yield* write("pi/--work-mapped--/2026-09-22T09-00-00-000Z_parent.jsonl", [
        JSON.stringify({
          type: "session",
          version: 3,
          id: "parent",
          timestamp: "2026-09-22T09:00:00Z",
          cwd: at("mapped"),
        }),
        piMessage("a0000001", "09:00:01", "user"),
        answer,
        piMessage("a0000003", "09:00:03", "toolResult"),
        // An aborted response reports no tokens.
        piMessage("a0000004", "09:00:04", "assistant", piUsage(0, 0)),
        // A branch later abandoned through /tree was still paid for.
        piMessage("a0000005", "09:00:05", "assistant", piUsage(10, 5)),
        warmed,
        piEntry("compaction", "a0000007", "09:00:07", piUsage(30, 7)),
        piMessage("a0000008", "09:00:08", "toolResult", piUsage(8, 2)),
        piEntry("branch_summary", "a0000009", "09:00:09", piUsage(3, 1)),
        piEntry("compaction", "a000000a", "09:00:10"),
      ]);

      // Forked into another project, in a directory that is read before the parent's.
      yield* write("pi/--work-earlier--/2026-09-22T10-00-00-000Z_fork.jsonl", [
        JSON.stringify({
          type: "session",
          version: 3,
          id: "fork",
          timestamp: "2026-09-22T10:00:00Z",
          cwd: at("other"),
          parentSession: parent,
        }),
        answer,
        warmed,
        // Copied from a session whose own file is gone: counted here rather than lost.
        piMessage("d0000001", "08:00:00", "assistant", piUsage(7, 3)),
        JSON.stringify({
          type: "message",
          id: "b0000001",
          parentId: null,
          timestamp: "2026-09-22T10:00:01Z",
          message: {
            role: "assistant",
            model: "requested-model",
            responseModel: "private-model",
            usage: piUsage(100, 20),
          },
        }),
        // Entry IDs are unique only within a session; this one is not the parent's entry.
        piMessage("a0000005", "10:00:02", "assistant", piUsage(1, 1)),
      ]);

      const ledger = yield* Ledger;

      // Each directory is its own source, the fork's first.
      const report = yield* ledger.report({
        ...request([
          { provider: "pi", path: at("pi/--work-earlier--") },
          { provider: "pi", path: at("pi/--work-mapped--") },
        ]),
        projects: [
          { project: "Client A", paths: [at("mapped")], repositories: [] },
          { project: "Client B", paths: [at("other")], repositories: [] },
        ],
      });

      assert.deepStrictEqual(
        report.rows.map((row) => [
          row.project,
          row.model,
          row.records,
          row.tokens,
          row.estimatedCostUsd === null,
        ]),
        [
          [
            "Client A",
            "test-model",
            3,
            { input: 50, output: 25, cacheRead: 110, cacheWrite: 10 },
            false,
          ],
          ["Client A", "unknown", 3, { input: 41, output: 10, cacheRead: 0, cacheWrite: 0 }, true],
          [
            "Client B",
            "private-model",
            1,
            { input: 100, output: 20, cacheRead: 0, cacheWrite: 0 },
            true,
          ],
          [
            "Client B",
            "test-model",
            2,
            { input: 8, output: 4, cacheRead: 0, cacheWrite: 0 },
            false,
          ],
        ],
      );
      assert.deepStrictEqual(
        report.coverage.map((source) => [
          source.status,
          source.files,
          source.duplicates,
          source.skippedRecords,
          source.warnings,
        ]),
        [
          ["ok", 1, 2, 0, []],
          [
            "ok",
            1,
            0,
            0,
            [
              "Pi tool and summary usage names no model; these tokens remain unpriced unless an explicit rate is supplied.",
            ],
          ],
        ],
      );

      const stamp = { timestamp: "2026-09-22T11:00:00Z", model: "test-model" };

      const invalid = yield* write("pi-invalid.jsonl", [
        piMessage("c0000001", "11:00:00", "assistant"),
        piEntry("usage", "c0000002", "11:00:00", piUsage(-1, 5), "test-model"),
        // Usage in an entry that is otherwise not as documented is lost, never ignored.
        JSON.stringify({ ...stamp, type: "usage", id: null, usage: piUsage(1, 1) }),
        JSON.stringify({ ...stamp, type: "usage", id: "c0000004", usage: { input: 1, output: 1 } }),
        // So is usage on a kind of entry Pi did not have when this was written.
        JSON.stringify({ ...stamp, type: "later_kind", id: "c0000005", usage: piUsage(1, 1) }),
        JSON.stringify({ ...stamp, id: "c0000006", usage: piUsage(1, 1) }),
        piMessage("c0000007", "11:00:00", "later_role", piUsage(1, 1)),
      ]);

      const partial = yield* ledger.report(request([{ provider: "pi", path: invalid }]));
      assert.deepInclude(partial.coverage[0], { status: "partial", skippedRecords: 7 });
      assert.lengthOf(partial.rows, 0);
    }).pipe(Effect.provide(runtime)),
  );

  it.effect("handles Claude block repeats, Grok model breakdowns, and Copilot child spans", () =>
    Effect.gen(function* () {
      const { write } = yield* fixture();

      const claude = JSON.stringify({
        type: "assistant",
        timestamp: "2026-09-22T10:00:00Z",
        sessionId: "claude-session",
        requestId: "req-1",
        message: {
          id: "message-1",
          model: "test-model",
          usage: {
            input_tokens: 40,
            cache_read_input_tokens: 60,
            cache_creation_input_tokens: 10,
            output_tokens: 20,
          },
        },
      });

      const claudeFile = yield* write("claude.jsonl", [claude, claude, "{invalid"]);

      const grok = JSON.stringify({
        timestamp: 1758535200,
        params: {
          sessionId: "grok-session",
          _meta: { agentTimestampMs: Date.parse("2026-09-22T10:00:00Z") },
          update: {
            sessionUpdate: "turn_completed",
            prompt_id: "prompt",
            usage: {
              inputTokens: 100,
              outputTokens: 20,
              modelUsage: {
                "test-model": { inputTokens: 100, cachedReadTokens: 60, outputTokens: 20 },
              },
            },
          },
        },
      });

      const grokFile = yield* write("grok.jsonl", [grok, grok]);

      const attributes = {
        "gen_ai.operation.name": "chat",
        "gen_ai.response.model": "test-model",
        "gen_ai.conversation.id": "copilot-session",
        "gen_ai.usage.input_tokens": 100,
        "gen_ai.usage.output_tokens": 20,
        "gen_ai.usage.cache_read_input_tokens": 60,
      };

      const span = {
        type: "span",
        traceId: "trace",
        spanId: "span",
        endTime: [Date.parse("2026-09-22T10:00:00Z") / 1000, 0],
        attributes,
      };

      const copilot = JSON.stringify(span);

      const copilotFile = yield* write("copilot.jsonl", [
        copilot,
        copilot,
        JSON.stringify({
          ...span,
          spanId: "parent",
          attributes: { ...attributes, "gen_ai.operation.name": "invoke_agent" },
        }),
      ]);

      const ledger = yield* Ledger;

      const report = yield* ledger.report(
        request([
          { provider: "claude", path: claudeFile, project: ProjectName.make("Client A") },
          { provider: "grok", path: grokFile, project: ProjectName.make("Client A") },
          { provider: "copilot", path: copilotFile, project: ProjectName.make("Client A") },
        ]),
      );

      assert.lengthOf(report.rows, 3);
      assert.strictEqual(
        report.rows.reduce((sum, row) => sum + totalTokens(row.tokens), 0),
        370,
      );
      assert.strictEqual(
        report.rows.reduce((sum, row) => sum + row.records, 0),
        3,
      );
      assert.strictEqual(report.coverage[0]?.malformedLines, 1);
      assert.isTrue(report.coverage.every((source) => source.duplicates === 1));
    }).pipe(Effect.provide(runtime)),
  );

  it.effect("prices Claude's one-hour cache writes and Grok turns without changing tokens", () =>
    Effect.gen(function* () {
      const { write } = yield* fixture();

      const claude = (id: string, cacheCreation: Readonly<Record<string, number>> | string) =>
        JSON.stringify({
          type: "assistant",
          timestamp: "2026-09-22T10:00:00Z",
          sessionId: "claude-session",
          requestId: id,
          message: {
            id,
            model: "claude-model",
            usage: {
              input_tokens: 40,
              cache_read_input_tokens: 60,
              cache_creation_input_tokens: 10,
              cache_creation: cacheCreation,
              output_tokens: 20,
            },
          },
        });

      const claudeFile = yield* write("claude.jsonl", [
        claude("one-hour", { ephemeral_5m_input_tokens: 4, ephemeral_1h_input_tokens: 6 }),
        // An unexpected breakdown keeps the request, priced at the five-minute rate.
        claude("unexpected", "not-a-breakdown"),
      ]);

      // A turn sums its requests, so its 300,100-token context does not choose the long tier.
      const grokFile = yield* write("grok.jsonl", [
        JSON.stringify({
          params: {
            sessionId: "grok-session",
            _meta: { agentTimestampMs: Date.parse("2026-09-22T10:00:00Z") },
            update: {
              sessionUpdate: "turn_completed",
              prompt_id: "prompt",
              usage: {
                inputTokens: 300_100,
                outputTokens: 10,
                modelUsage: {
                  "grok-model": {
                    inputTokens: 300_100,
                    cachedReadTokens: 300_000,
                    outputTokens: 10,
                  },
                },
              },
            },
          },
        }),
      ]);

      const ledger = yield* Ledger;

      const report = yield* ledger.report({
        ...request([
          { provider: "claude", path: claudeFile },
          { provider: "grok", path: grokFile },
        ]),
        pricing: PriceBook.make({
          status: "custom",
          fetchedAt: null,
          source: "test-fixture",
          prices: {
            "claude-model": {
              input: 2,
              output: 10,
              cacheRead: 0.2,
              cacheWrite: 3,
              cacheWrite1h: 5,
            },
            "grok-model": {
              input: 1,
              output: 2,
              cacheRead: 0.1,
              cacheWrite: null,
              tiers: [{ above: 272_000, input: 10, output: 20, cacheRead: 1, cacheWrite: null }],
            },
          },
        }),
      });

      const claudeRow = report.rows.find((row) => row.provider === "claude");
      assert.deepStrictEqual(claudeRow?.tokens, {
        input: 80,
        cacheRead: 120,
        cacheWrite: 20,
        output: 40,
      });
      assert.closeTo(
        claudeRow?.estimatedCostUsd ?? -1,
        (40 * 2 + 60 * 0.2 + 4 * 3 + 6 * 5 + 20 * 10 + (40 * 2 + 60 * 0.2 + 10 * 3 + 20 * 10)) /
          1e6,
        1e-12,
      );
      assert.strictEqual(claudeRow?.pricePerMillion?.cacheWrite1h, 5);

      const grokRow = report.rows.find((row) => row.provider === "grok");
      assert.closeTo(grokRow?.estimatedCostUsd ?? -1, (100 + 300_000 * 0.1 + 10 * 2) / 1e6, 1e-12);
    }).pipe(Effect.provide(runtime)),
  );

  it.effect(
    "prices Codex service tiers, fork speed inheritance, and Claude fast mode without changing bucket keys",
    () =>
      Effect.gen(function* () {
        const { write } = yield* fixture();

        const threadSettings = (
          time: string,
          threadSettings: Readonly<Record<string, string | null>> | null,
          extra?: string,
        ) =>
          JSON.stringify({
            type: "event_msg",
            timestamp: `2026-09-22T${time}Z`,
            payload:
              extra === undefined
                ? { type: "thread_settings_applied", thread_settings: threadSettings }
                : { type: "thread_settings_applied", thread_settings: threadSettings, note: extra },
          });

        // One Codex rollout where every settings event changes state (or explicitly tests retention):
        // standard -> priority -> non-object (with exact `"token_count"` JSON substring) ->
        // ultrafast -> omitted (reset) -> fast alias -> default (reset) -> priority -> null (reset).
        const codexFile = yield* write("codex-speeds.jsonl", [
          JSON.stringify({
            type: "session_meta",
            timestamp: "2026-09-22T10:00:00Z",
            payload: { id: "codex-speed-session" },
          }),
          JSON.stringify({ type: "turn_context", payload: { model: "codex-speed-model" } }),
          codexUsage("10:00:01", 100, 20, 100), // standard
          threadSettings("10:00:02", { service_tier: "priority" }),
          codexUsage("10:00:03", 100, 20, 200), // fast (priority)
          // Non-object thread_settings retains priority and is not counted as skipped even when
          // the serialized line contains the exact `"token_count"` substring.
          threadSettings("10:00:04", null, "token_count"),
          codexUsage("10:00:05", 100, 20, 300), // still fast
          threadSettings("10:00:06", { service_tier: "ultrafast" }),
          codexUsage("10:00:07", 100, 20, 400), // ultrafast
          // Empty settings object omits service_tier and resets ultrafast to standard.
          threadSettings("10:00:08", {}),
          codexUsage("10:00:09", 100, 20, 500), // standard
          threadSettings("10:00:10", { service_tier: "fast" }),
          codexUsage("10:00:11", 100, 20, 600), // fast (alias from standard)
          threadSettings("10:00:12", { service_tier: "default" }),
          codexUsage("10:00:13", 100, 20, 700), // standard (reset from fast)
          threadSettings("10:00:14", { service_tier: "priority" }),
          threadSettings("10:00:15", { service_tier: null }),
          codexUsage("10:00:16", 100, 20, 800), // standard (null resets priority)
        ]);

        // A fork inherits its parent's priority setting from the copied burst while suppressing
        // the burst's copied usage.
        const forkFile = yield* write("codex-fork-speed.jsonl", [
          JSON.stringify({
            type: "session_meta",
            timestamp: "2026-09-22T10:10:00Z",
            payload: { id: "codex-fork-session", forked_from_id: "codex-speed-session" },
          }),
          threadSettings("10:10:00.005", { service_tier: "priority" }),
          JSON.stringify({ type: "turn_context", payload: { model: "codex-speed-model" } }),
          codexUsage("10:10:00.010", 100, 20, 100), // copied burst -> suppressed
          codexUsage("10:10:05", 100, 20, 200), // fork's own turn -> fast
        ]);

        const claude = (id: string, speed: string | null | undefined, oneHour = 0) => {
          const baseUsage = {
            input_tokens: 40,
            cache_read_input_tokens: 60,
            cache_creation_input_tokens: 10,
            output_tokens: 20,
          };

          const withOneHour =
            oneHour > 0
              ? { ...baseUsage, cache_creation: { ephemeral_1h_input_tokens: oneHour } }
              : baseUsage;

          const usage = speed === undefined ? withOneHour : { ...withOneHour, speed };

          return JSON.stringify({
            type: "assistant",
            timestamp: "2026-09-22T10:20:00Z",
            sessionId: "claude-speed-session",
            requestId: id,
            message: { id, model: "claude-speed-model", usage },
          });
        };

        const claudeFile = yield* write("claude-speeds.jsonl", [
          claude("fast-1h", "fast", 6),
          claude("null-speed", null),
          claude("unknown-speed", "turbo"),
        ]);

        const standardPricing = PriceBook.make({
          status: "fresh",
          fetchedAt: "2026-09-22T00:00:00.000Z",
          source: "test-fixture",
          basis: PricingBasis.make("token-ledger-pricing@2;copilot-rates@2026-11-01;litellm@tiers"),
          prices: {
            "codex-speed-model": {
              input: 2,
              output: 10,
              cacheRead: 0.1,
              cacheWrite: 2.5,
              uncachedInput: "cacheWrite",
            },
            "claude-speed-model": {
              input: 4,
              output: 20,
              cacheRead: 0.2,
              cacheWrite: 5,
              cacheWrite1h: 8,
            },
          },
        });

        const speedPricing = PriceBook.make({
          status: "fresh",
          fetchedAt: "2026-09-22T00:00:00.000Z",
          source: "test-fixture",
          basis: PricingBasis.make("token-ledger-pricing@3;copilot-rates@2026-11-01;litellm@tiers"),
          prices: {
            "codex-speed-model": {
              input: 2,
              output: 10,
              cacheRead: 0.1,
              cacheWrite: 2.5,
              uncachedInput: "cacheWrite",
              speeds: {
                fast: { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 },
                ultrafast: { input: 12, output: 60, cacheRead: 0.6, cacheWrite: 15 },
              },
            },
            "claude-speed-model": {
              input: 4,
              output: 20,
              cacheRead: 0.2,
              cacheWrite: 5,
              cacheWrite1h: 8,
              speeds: {
                fast: { input: 8, output: 40, cacheRead: 0.4, cacheWrite: 10, cacheWrite1h: 16 },
              },
            },
          },
        });

        const sources: readonly Source[] = [
          { provider: "codex", path: codexFile },
          { provider: "codex", path: forkFile },
          { provider: "claude", path: claudeFile },
        ];

        const ledger = yield* Ledger;
        const report = yield* ledger.report({ ...request(sources), pricing: speedPricing });

        assert.deepInclude(report.coverage[0], { status: "ok", skippedRecords: 0 });
        assert.deepInclude(report.coverage[1], { status: "ok", skippedRecords: 0 });
        assert.deepInclude(report.coverage[2], { status: "ok", skippedRecords: 0 });

        // Codex: 9 records total (4 standard + 4 fast [3 in main + 1 in fork] + 1 ultrafast).
        // Each record has 40 uncached input (3 @ input, 37 @ cacheWrite), 60 cacheRead, 20 output.
        const codexStandardOne = (3 * 2 + 37 * 2.5 + 60 * 0.1 + 20 * 10) / 1e6;
        const codexRow = report.rows.find((row) => row.provider === "codex");
        assert.strictEqual(codexRow?.records, 9);
        assert.closeTo(
          codexRow?.estimatedCostUsd ?? -1,
          (4 + 4 * 2 + 1 * 6) * codexStandardOne,
          1e-12,
        );
        // Base unit rates reported remain standard base rates.
        assert.strictEqual(codexRow?.pricePerMillion?.input, 2);

        // Claude: 1 fast record with 6 1h + 4 5m cache writes, plus 2 standard records (null/unknown).
        const claudeFastOne = (40 * 8 + 60 * 0.4 + 4 * 10 + 6 * 16 + 20 * 40) / 1e6;
        const claudeStandardOne = (40 * 4 + 60 * 0.2 + 10 * 5 + 20 * 20) / 1e6;
        const claudeRow = report.rows.find((row) => row.provider === "claude");
        assert.strictEqual(claudeRow?.records, 3);
        assert.closeTo(
          claudeRow?.estimatedCostUsd ?? -1,
          claudeFastOne + 2 * claudeStandardOne,
          1e-12,
        );

        // Repricing contract: upgrading from pricing@2 (no speeds) to pricing@3 (with speeds)
        // preserves bucket keys, all four token counts, and record counts while updating cost & basis.
        const syncClient = {
          machine: { id: "5f0c5a1e-3b8e-4d8e-9a57-0d7b1c1f2e3a", label: "work-laptop" },
          version: "0.10.0",
        };

        const oldPayload = yield* ledger.syncPayload(
          { ...request(sources), pricing: standardPricing },
          syncClient,
        );

        const newReprice = yield* ledger.repriceBuckets(
          { ...request(sources), pricing: speedPricing },
          "codex",
          {
            start: Date.parse("2026-09-22T10:00:00Z"),
            end: Date.parse("2026-09-22T11:00:00Z"),
          },
        );

        const oldCodexBuckets = oldPayload.buckets.filter((bucket) => bucket.provider === "codex");
        assert.strictEqual(oldCodexBuckets.length, 2);
        assert.strictEqual(newReprice.buckets.length, oldCodexBuckets.length);

        for (const [index, repriced] of newReprice.buckets.entries()) {
          const previous = oldCodexBuckets[index];
          assert.isDefined(previous);
          assert.deepStrictEqual(
            {
              hourStart: repriced.hourStart,
              sessionKey: repriced.sessionKey,
              project: repriced.project,
              provider: repriced.provider,
              model: repriced.model,
              billingProvider: repriced.billingProvider,
              tokens: repriced.tokens,
              records: repriced.records,
            },
            {
              hourStart: previous.hourStart,
              sessionKey: previous.sessionKey,
              project: previous.project,
              provider: previous.provider,
              model: previous.model,
              billingProvider: previous.billingProvider,
              tokens: previous.tokens,
              records: previous.records,
            },
          );
          assert.isAbove(repriced.estimatedCostUsd ?? 0, previous.estimatedCostUsd ?? 0);
        }
      }).pipe(Effect.provide(runtime)),
  );

  it.effect("attributes Copilot requests from later parent spans without crossing traces", () =>
    Effect.gen(function* () {
      const { write } = yield* fixture();
      const endTime = [Date.parse("2026-09-22T10:00:00Z") / 1000, 0];

      const chat = (traceId: string, parentSpanId: string) =>
        JSON.stringify({
          type: "span",
          traceId,
          spanId: "chat",
          parentSpanId,
          endTime,
          attributes: {
            "gen_ai.operation.name": "chat",
            "gen_ai.response.model": "test-model",
            "gen_ai.usage.input_tokens": 100,
            "gen_ai.usage.output_tokens": 20,
          },
        });

      const parent = (traceId: string, spanId: string, repository: string) =>
        JSON.stringify({
          type: "span",
          traceId,
          spanId,
          endTime,
          attributes: {
            "gen_ai.operation.name": "invoke_agent",
            "github.copilot.git.repository": repository,
            "gen_ai.usage.input_tokens": 100,
            "gen_ai.usage.output_tokens": 20,
          },
        });

      const file = yield* write("copilot-parent.jsonl", [
        chat("trace-a", "parent-a"),
        chat("trace-b", "parent-b"),
        chat("trace-c", "missing-parent"),
        parent("trace-b", "parent-b", "acme/beta"),
        parent("trace-a", "parent-a", "acme/alpha"),
      ]);

      const ledger = yield* Ledger;
      const report = yield* ledger.report(request([{ provider: "copilot", path: file }]));

      assert.deepStrictEqual(
        report.rows.map((row) => [row.project, row.records]),
        [
          ["acme/alpha", 1],
          ["acme/beta", 1],
          ["Unassigned", 1],
        ],
      );
      assert.strictEqual(report.coverage[0]?.status, "ok");
    }).pipe(Effect.provide(runtime)),
  );

  it.effect("groups Git worktrees and honors most-specific path mappings", () =>
    Effect.gen(function* () {
      const { write, root, path } = yield* fixture();
      yield* write("repo/.git/config", [
        '[remote "origin"]',
        "url = https://user:secret@example.com/company/app.git",
      ]);
      yield* write("worktree/.git", ["gitdir: ../repo/.git/worktrees/feature"]);
      yield* write("repo/.git/worktrees/feature/commondir", ["../.."]);

      const session = (id: string, cwd: string) => [
        JSON.stringify({ type: "session_meta", payload: { id, cwd } }),
        JSON.stringify({ type: "turn_context", payload: { model: "test-model" } }),
        codexUsage("10:00:00"),
      ];

      const fileA = yield* write("a.jsonl", session("a", path.join(root, "repo")));
      const fileB = yield* write("b.jsonl", session("b", path.join(root, "worktree")));
      const ledger = yield* Ledger;

      const input = request([
        { provider: "codex", path: fileA },
        { provider: "codex", path: fileB },
      ]);

      const report = yield* ledger.report(input);
      assert.lengthOf(report.rows, 1);
      assert.strictEqual(report.rows[0]?.project, "example.com/company/app");

      const mapped = yield* ledger.report({
        ...input,
        projects: [
          { project: "General", paths: [root], repositories: [] },
          { project: "Client B", paths: [path.join(root, "worktree")], repositories: [] },
        ],
      });

      assert.deepStrictEqual(
        mapped.rows.map((row) => row.project),
        ["Client B", "General"],
      );
    }).pipe(Effect.provide(runtime)),
  );

  it.effect("rejects reversed date windows and labels missing histories", () =>
    Effect.gen(function* () {
      const { root, path } = yield* fixture();
      const ledger = yield* Ledger;
      const input = request([{ provider: "codex", path: path.join(root, "absent") }]);
      const report = yield* ledger.report(input);
      assert.strictEqual(report.coverage[0]?.status, "missing");
      assert.lengthOf(report.rows, 0);
      const invalid = yield* ledger.report({ ...input, since: "2026-10-01" }).pipe(Effect.result);
      assert.isTrue(Result.isFailure(invalid));
      assert.isFalse(Schema.is(ReportRequest)({ ...input, since: "2026-02-30" }));
    }).pipe(Effect.provide(runtime)),
  );

  it.effect("windows and groups by local days and detects overlapping source paths", () =>
    Effect.gen(function* () {
      const { write, root } = yield* fixture();

      // 23:59:59.999 and 00:00 in Stockholm, both on September 22 in UTC.
      const file = yield* write("sessions/only.jsonl", [
        JSON.stringify({ type: "session_meta", payload: { id: "boundary" } }),
        JSON.stringify({ type: "turn_context", payload: { model: "test-model" } }),
        codexUsage("21:59:59.999", 100, 20, 100),
        codexUsage("22:00:00", 100, 20, 200),
      ]);

      const ledger = yield* Ledger;

      const input = {
        ...request([
          { provider: "codex", path: root },
          { provider: "codex", path: file },
        ]),
        since: "2026-09-22",
        until: "2026-09-22",
        timeZone: DateTime.zoneMakeNamedUnsafe("Europe/Stockholm"),
      };

      const report = yield* ledger.report(input);
      assert.strictEqual(report.timeZone, "Europe/Stockholm");
      assert.deepStrictEqual(
        report.rows.map((row) => [row.day, row.records]),
        [["2026-09-22", 1]],
      );
      assert.strictEqual(report.coverage[1]?.files, 0);
      assert.isTrue((report.coverage[1]?.warnings.length ?? 0) > 0);

      const extended = yield* ledger.report({ ...input, until: "2026-09-23" });
      assert.deepStrictEqual(
        extended.rows.map((row) => [row.day, row.records]),
        [
          ["2026-09-22", 1],
          ["2026-09-23", 1],
        ],
      );
    }).pipe(Effect.provide(runtime)),
  );

  it.effect(
    "leaves transcripts last modified before the window unopened unless named as a source",
    () =>
      Effect.gen(function* () {
        const { write, lastModified, root, path } = yield* fixture();

        const session = (id: string, usage: string) => [
          JSON.stringify({ type: "session_meta", payload: { id } }),
          JSON.stringify({ type: "turn_context", payload: { model: "test-model" } }),
          usage,
        ];

        yield* write("sessions/recent.jsonl", session("recent", codexUsage("09:01:00")));

        // September 22 in Stockholm starts at 22:00 UTC on the 21st; the slack reaches 36 hours back.
        yield* lastModified(
          yield* write("sessions/slack.jsonl", session("slack", codexUsage("09:02:00"))),
          "2026-09-20T10:00:00Z",
        );

        const older = yield* write("sessions/older.jsonl", [
          ...session("older", codexUsage("09:03:00")),
          "{",
        ]);

        yield* lastModified(older, "2026-09-20T09:59:59Z");
        const ledger = yield* Ledger;

        const input = {
          ...request([{ provider: "codex", path: path.join(root, "sessions") }]),
          since: "2026-09-22",
          until: "2026-09-22",
          timeZone: DateTime.zoneMakeNamedUnsafe("Europe/Stockholm"),
        };

        const report = yield* ledger.report(input);
        assert.deepStrictEqual(
          report.rows.map((row) => row.records),
          [2],
        );
        assert.deepInclude(report.coverage[0], {
          status: "ok",
          files: 2,
          filesBeforeWindow: 1,
          malformedLines: 0,
        });

        // An overlapping source counts none of the files again, opened or not.
        const overlapping = yield* ledger.report({
          ...input,
          sources: [...input.sources, ...input.sources],
        });

        assert.deepInclude(overlapping.coverage[1], { files: 0, filesBeforeWindow: 0 });
        assert.isNotEmpty(overlapping.coverage[1]?.warnings);

        const named = yield* ledger.report({
          ...input,
          sources: [{ provider: "codex", path: older }],
        });

        assert.deepStrictEqual(
          named.rows.map((row) => row.records),
          [1],
        );
        assert.deepInclude(named.coverage[0], {
          status: "partial",
          files: 1,
          filesBeforeWindow: 0,
          malformedLines: 1,
        });

        // Naming the file still reads it after a directory source left it unopened.
        const both = yield* ledger.report({
          ...input,
          sources: [...input.sources, { provider: "codex", path: older }],
        });

        assert.deepStrictEqual(
          both.rows.map((row) => row.records),
          [3],
        );
        assert.deepStrictEqual(
          both.coverage.map((entry) => [entry.files, entry.filesBeforeWindow]),
          [
            [2, 1],
            [1, 0],
          ],
        );
      }).pipe(Effect.provide(runtime)),
  );
});

describe("Ledger sync payloads through the public interface", () => {
  const client = {
    machine: { id: "5f0c5a1e-3b8e-4d8e-9a57-0d7b1c1f2e3a", label: "test-machine" },
    version: "0.0.0-test",
  };

  const session = (id: string, cwd: string, usage: readonly string[], model = "test-model") => [
    JSON.stringify({ type: "session_meta", payload: { id, cwd } }),
    JSON.stringify({ type: "turn_context", payload: { model } }),
    ...usage,
  ];

  const inference = (id: string) =>
    JSON.stringify({
      traceId: "trace",
      spanId: id,
      endTime: [Date.parse("2026-09-22T10:05:00Z") / 1000, 0],
      attributes: {
        "gen_ai.operation.name": "chat",
        "gen_ai.response.id": id,
        "gen_ai.conversation.id": "private-session",
        "gen_ai.response.model": "test-model",
        "gen_ai.usage.input_tokens": 100,
        "gen_ai.usage.output_tokens": 20,
      },
    });

  it.effect("splits mixed Copilot billing by exact request ID without uploading local hints", () =>
    Effect.gen(function* () {
      const { write, root, path } = yield* fixture();

      const source = yield* write("otel/events.jsonl", [
        inference("request-private"),
        inference("request-private"),
        inference("ordinary"),
      ]);

      const hint = JSON.stringify({
        requestId: "request-private",
        billingProvider: "codex",
        authMode: "chatgpt",
      });

      yield* write("hints/chatgpt-proxy.jsonl", [
        hint,
        hint,
        JSON.stringify({
          requestId: "upstream-only",
          billingProvider: "codex",
          authMode: "chatgpt",
        }),
      ]);
      const ledger = yield* Ledger;

      const input = {
        ...request([{ provider: "copilot", path: source }]),
        billingHints: { directory: path.join(root, "hints"), required: false },
      };

      const payload = yield* ledger.syncPayload(input, client);
      assert.strictEqual(payload.version, 2);
      assert.deepStrictEqual(
        payload.buckets.map((bucket) => [
          bucket.provider,
          bucket.billingProvider ?? null,
          bucket.records,
          totalTokens(bucket.tokens),
        ]),
        [
          ["copilot", null, 1, 120],
          ["copilot", "codex", 1, 120],
        ],
      );
      assert.strictEqual(new Set(payload.buckets.map((bucket) => bucket.sessionKey)).size, 1);
      assert.strictEqual(payload.coverage[0]?.duplicates, 1);
      const encoded = JSON.stringify(payload);

      for (const local of [
        "request-private",
        "upstream-only",
        "private-session",
        root,
        "authMode",
        "requestId",
      ])
        assert.notInclude(encoded, local);
      assert.deepStrictEqual(
        (yield* ledger.historyPayload(input, client)).payload.buckets,
        payload.buckets,
      );

      const withoutHints = yield* ledger.syncPayload(
        { ...input, billingHints: { directory: path.join(root, "absent"), required: false } },
        client,
      );

      assert.strictEqual(withoutHints.version, 1);
      assert.strictEqual(withoutHints.buckets[0]?.records, 2);
      assert.notInclude(JSON.stringify(withoutHints), "billingProvider");
    }).pipe(Effect.provide(runtime)),
  );

  it.effect(
    "rebuilds one provider's older buckets for repricing exactly as an upload built them",
    () =>
      Effect.gen(function* () {
        const { write, lastModified, root, path } = yield* fixture();

        const usage = (timestamp: string, input: number) =>
          JSON.stringify({
            type: "event_msg",
            timestamp,
            payload: {
              type: "token_count",
              info: { last_token_usage: { input_tokens: input, output_tokens: 5 } },
            },
          });

        // Last written well before the usual window, which an ordinary sync does not open.
        const old = yield* write(
          "codex/old.jsonl",
          session("old", root, [
            usage("2026-09-10T10:15:00Z", 10),
            usage("2026-09-10T10:45:00Z", 20),
          ]),
        );

        yield* lastModified(old, "2026-09-10T12:00:00Z");
        yield* write("codex/new.jsonl", session("new", root, [usage("2026-09-22T12:00:00Z", 30)]));

        const copilot = yield* write("otel/events.jsonl", [
          inference("routed"),
          inference("ordinary"),
        ]);

        yield* write("hints/chatgpt-proxy.jsonl", [
          JSON.stringify({ requestId: "routed", billingProvider: "codex", authMode: "chatgpt" }),
        ]);

        const ledger = yield* Ledger;

        const input = {
          ...request([
            { provider: "codex", path: path.join(root, "codex") },
            { provider: "copilot", path: copilot },
          ]),
          billingHints: { directory: path.join(root, "hints"), required: false },
        };

        const stored = yield* ledger.syncPayload(input, client);
        const usual = yield* ledger.syncPayload({ ...input, since: "2026-09-21" }, client);

        assert.deepStrictEqual(
          usual.coverage.map((entry) => [entry.provider, entry.files, entry.filesBeforeWindow]),
          [
            ["codex", 1, 1],
            ["copilot", 1, 0],
          ],
        );

        const before = {
          start: Date.parse("2026-09-10T10:00:00Z"),
          end: Date.parse(usual.window.start),
        };

        const codex = yield* ledger.repriceBuckets(input, "codex", before);

        assert.deepStrictEqual(
          codex.buckets,
          stored.buckets.filter(
            (bucket) => bucket.provider === "codex" && bucket.hourStart < usual.window.start,
          ),
        );
        assert.deepStrictEqual(
          codex.buckets.map((bucket) => [bucket.hourStart, bucket.records]),
          [["2026-09-10T10:00:00.000Z", 2]],
        );
        assert.deepStrictEqual(
          [codex.coverage.provider, codex.coverage.status, codex.coverage.filesBeforeWindow],
          ["codex", "ok", 0],
        );

        // Billing hints are read as for an upload, so routed requests keep their payer.
        const routed = yield* ledger.repriceBuckets(input, "copilot", {
          start: Date.parse("2026-09-22T10:00:00Z"),
          end: Date.parse("2026-09-22T11:00:00Z"),
        });

        assert.deepStrictEqual(
          routed.buckets,
          stored.buckets.filter((bucket) => bucket.provider === "copilot"),
        );
        assert.deepStrictEqual(
          routed.buckets.map((bucket) => bucket.billingProvider ?? null),
          [null, "codex"],
        );

        const absent = yield* ledger.repriceBuckets(input, "claude", before);

        assert.deepStrictEqual(absent.buckets, []);
        assert.strictEqual(absent.coverage.status, "missing");

        for (const range of [
          { start: before.start + 1, end: before.end },
          { start: before.end, end: before.end },
          { start: before.end, end: before.start },
        ]) {
          const invalid = yield* ledger.repriceBuckets(input, "codex", range).pipe(Effect.result);

          assert.isTrue(Result.isFailure(invalid));
        }
      }).pipe(Effect.provide(runtime)),
  );

  it.effect("attributes a routed request to the proxy's repository when Copilot names none", () =>
    Effect.gen(function* () {
      const { write, root, path } = yield* fixture();

      const own = JSON.parse(inference("routed-own"));
      own.attributes["github.copilot.git.repository"] = "https://github.com/acme/own.git";
      // One request twice: its event names Copilot's repository, its preferred span none.
      const split = JSON.parse(inference("split"));
      split.attributes["gen_ai.response.id"] = "routed-split";

      const splitEvent = JSON.stringify({
        hrTime: split.endTime,
        spanContext: { traceId: "trace", spanId: "split" },
        attributes: {
          ...split.attributes,
          "event.name": "gen_ai.client.inference.operation.details",
          "github.copilot.git.repository": "https://github.com/acme/event.git",
        },
      });

      const source = yield* write("otel/events.jsonl", [
        splitEvent,
        JSON.stringify(split),
        inference("routed"),
        inference("routed-unknown"),
        inference("routed-conflict"),
        inference("ordinary"),
        JSON.stringify(own),
      ]);

      // JSON omits an undefined repository, as a proxy that cannot tell would.
      const hint = (requestId: string, repository?: string) =>
        JSON.stringify({ requestId, billingProvider: "codex", authMode: "chatgpt", repository });

      yield* write("hints/chatgpt-proxy.jsonl", [
        hint("routed", "https://martin@dev.azure.com/org/Project%20X/_git/App"),
        hint("routed"),
        hint("routed-unknown"),
        hint("routed-conflict", "https://dev.azure.com/org/project/_git/one"),
        hint("routed-conflict", "https://dev.azure.com/org/project/_git/two"),
        hint("ordinary-unrouted", "https://dev.azure.com/org/project/_git/unused"),
        hint("routed-own", "https://dev.azure.com/org/project/_git/hinted"),
        hint("routed-split", "https://dev.azure.com/org/project/_git/hinted"),
      ]);

      const payload = yield* (yield* Ledger).syncPayload(
        {
          ...request([{ provider: "copilot", path: source }]),
          billingHints: { directory: path.join(root, "hints"), required: false },
        },
        client,
      );

      assert.deepStrictEqual(
        payload.buckets
          .map((bucket) => [bucket.project, bucket.billingProvider ?? null, bucket.records])
          .toSorted((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))),
        [
          ["dev.azure.com/org/Project%20X/_git/App", "codex", 1],
          ["github.com/acme/event", "codex", 1],
          ["github.com/acme/own", "codex", 1],
          ["unattributed", "codex", 2],
          ["unattributed", null, 1],
        ],
      );
      assert.notInclude(JSON.stringify(payload), "martin@");
    }).pipe(Effect.provide(runtime)),
  );

  it.effect("counts a span without a response ID once with its inference event's billing", () =>
    Effect.gen(function* () {
      const { write, root, path } = yield* fixture();
      const endTime = [Date.parse("2026-09-22T10:05:00Z") / 1000, 0];

      const usage = {
        "gen_ai.operation.name": "chat",
        "gen_ai.response.model": "test-model",
        "gen_ai.usage.input_tokens": 100,
        "gen_ai.usage.output_tokens": 20,
      };

      // The event is read first, from another file, and omits the span's cache details.
      yield* write("otel/a-logs.jsonl", [
        JSON.stringify({
          hrTime: endTime,
          spanContext: { traceId: "trace", spanId: "chat" },
          attributes: {
            ...usage,
            "event.name": "gen_ai.client.inference.operation.details",
            "gen_ai.response.id": "routed",
          },
        }),
      ]);
      yield* write("otel/z-spans.jsonl", [
        JSON.stringify({
          traceId: "trace",
          spanId: "chat",
          endTime,
          attributes: { ...usage, "gen_ai.usage.cache_read.input_tokens": 60 },
        }),
      ]);
      yield* write("hints/chatgpt-proxy.jsonl", [
        JSON.stringify({ requestId: "routed", billingProvider: "codex", authMode: "chatgpt" }),
      ]);
      const ledger = yield* Ledger;

      const payload = yield* ledger.syncPayload(
        {
          ...request([{ provider: "copilot", path: path.join(root, "otel") }]),
          billingHints: { directory: path.join(root, "hints"), required: false },
        },
        client,
      );

      assert.deepStrictEqual(
        payload.buckets.map((bucket) => [bucket.billingProvider ?? null, bucket.records]),
        [["codex", 1]],
      );
      assert.deepStrictEqual(payload.buckets[0]?.tokens, {
        input: 40,
        output: 20,
        cacheRead: 60,
        cacheWrite: 0,
      });
      assert.strictEqual(payload.coverage[0]?.duplicates, 1);
    }).pipe(Effect.provide(runtime)),
  );

  it.effect("keeps separate requests whose inference events share a non-request span", () =>
    Effect.gen(function* () {
      const { write, root, path } = yield* fixture();
      const endTime = [Date.parse("2026-09-22T10:05:00Z") / 1000, 0];

      const event = (responseId: string) =>
        JSON.stringify({
          hrTime: endTime,
          spanContext: { traceId: "trace", spanId: "agent" },
          attributes: {
            "event.name": "gen_ai.client.inference.operation.details",
            "gen_ai.operation.name": "chat",
            "gen_ai.response.model": "test-model",
            "gen_ai.response.id": responseId,
            "gen_ai.usage.input_tokens": 100,
            "gen_ai.usage.output_tokens": 20,
          },
        });

      yield* write("otel/logs.jsonl", [event("first"), event("second")]);
      const ledger = yield* Ledger;

      const payload = yield* ledger.syncPayload(
        request([{ provider: "copilot", path: path.join(root, "otel") }]),
        client,
      );

      assert.deepStrictEqual(
        payload.buckets.map((bucket) => bucket.records),
        [2],
      );
      assert.strictEqual(payload.coverage[0]?.duplicates, 0);
    }).pipe(Effect.provide(runtime)),
  );

  it.effect(
    "keeps stored Copilot usage for broken hints while syncing other providers and reporting normally",
    () =>
      Effect.gen(function* () {
        const { write, root, path, fs } = yield* fixture();
        const copilot = yield* write("otel/events.jsonl", [inference("request-private")]);

        const codex = yield* write(
          "codex/session.jsonl",
          session("codex", root, [codexUsage("10:10:00")]),
        );

        const ledger = yield* Ledger;

        const input = {
          ...request([
            { provider: "copilot", path: copilot },
            { provider: "codex", path: codex },
          ]),
          billingHints: { directory: path.join(root, "hints"), required: true },
        };

        const broken = [
          null,
          '{"requestId":"cut-off',
          JSON.stringify({
            requestId: "request-private",
            billingProvider: "codex",
            authMode: "api-key",
          }),
          JSON.stringify({
            requestId: "request-private",
            billingProvider: "claude",
            authMode: "chatgpt",
          }),
        ];

        for (const contents of broken) {
          if (contents !== null) {
            yield* fs.makeDirectory(input.billingHints.directory, { recursive: true });
            yield* fs.writeFileString(
              path.join(input.billingHints.directory, "proxy.jsonl"),
              contents,
            );
          }

          const payload = yield* ledger.syncPayload(input, client);
          assert.strictEqual(payload.version, 1);
          assert.deepStrictEqual(
            payload.buckets.map((bucket) => bucket.provider),
            ["codex"],
          );
          const coverage = payload.coverage.find((entry) => entry.provider === "copilot");
          assert.strictEqual(coverage?.status, "failed");
          assert.strictEqual(coverage?.unreadable, 1);
          const report = yield* ledger.report(input);
          assert.strictEqual(report.rows.length, 2);
          assert.isTrue(report.coverage.every((entry) => entry.status === "ok"));
        }

        // A complete final line is valid even before the producer appends its newline.
        yield* fs.writeFileString(
          path.join(input.billingHints.directory, "proxy.jsonl"),
          JSON.stringify({
            requestId: "request-private",
            billingProvider: "codex",
            authMode: "chatgpt",
          }),
        );
        assert.strictEqual((yield* ledger.syncPayload(input, client)).version, 2);
      }).pipe(Effect.provide(runtime)),
  );

  it.effect("stamps a payload with the time its scan began, however long the scan takes", () =>
    Effect.gen(function* () {
      const { write, root, path } = yield* fixture();
      const copilot = yield* write("otel/events.jsonl", [inference("request")]);
      const ledger = yield* Ledger;
      const began = Date.parse("2026-09-22T12:00:00Z");
      yield* TestClock.setTime(began);

      // Missing required hints warn once the scan has started; the warning lets an hour pass.
      const payload = yield* ledger.syncPayload(
        {
          ...request([{ provider: "copilot", path: copilot }]),
          billingHints: { directory: path.join(root, "hints"), required: true },
        },
        client,
        () => TestClock.adjust("1 hour"),
      );

      assert.strictEqual(yield* Clock.currentTimeMillis, began + 3_600_000);
      assert.strictEqual(payload.snapshotAt, new Date(began).toISOString());
    }).pipe(Effect.provide(runtime)),
  );

  it.effect("uploads hourly session buckets without local paths or raw session IDs", () =>
    Effect.gen(function* () {
      const { write, root, path } = yield* fixture();
      const at = (directory: string) => path.join(root, directory);
      yield* write("repo/.git/config", [
        '[remote "origin"]',
        "url = https://user:secret@example.com/company/app.git",
      ]);
      yield* write("local/.git/config", [
        '[remote "origin"]',
        `url = file://fileserver${at("upstream.git")}`,
      ]);
      yield* write(
        "codex/a.jsonl",
        session("codex-secret-a", at("repo"), [
          codexUsage("10:01:00", 100, 20, 100),
          codexUsage("10:02:00", 100, 20, 200),
          codexUsage("11:00:00", 100, 20, 300),
        ]),
      );
      yield* write(
        "codex/b.jsonl",
        session("codex-secret-b", at("local"), [codexUsage("10:00:00")]),
      );
      yield* write(
        "codex/c.jsonl",
        session("codex-secret-c", at("plain"), [codexUsage("10:00:00")], "private-model"),
      );
      yield* write(
        "codex/d.jsonl",
        session("codex-secret-d", at("mapped"), [codexUsage("10:00:00")]),
      );
      // Without a session ID, Claude falls back to the transcript path as the session.
      yield* write("claude/transcript.jsonl", [
        JSON.stringify({
          type: "assistant",
          timestamp: "2026-09-22T10:30:00Z",
          cwd: at("plain"),
          message: {
            id: "message",
            model: "test-model",
            usage: { input_tokens: 10, output_tokens: 5 },
          },
        }),
      ]);

      const ledger = yield* Ledger;

      const input = {
        ...request([
          { provider: "codex", path: at("codex") },
          { provider: "claude", path: at("claude") },
          { provider: "grok", path: at("absent") },
        ]),
        since: "2026-09-22",
        until: "2026-09-22",
        timeZone: DateTime.zoneMakeNamedUnsafe("Europe/Stockholm"),
        projects: [{ project: "Client A", paths: [at("mapped")], repositories: [] }],
      };

      const payload = yield* ledger.syncPayload(input, client);
      assert.deepStrictEqual(payload.window, {
        start: "2026-09-21T22:00:00.000Z",
        end: "2026-09-22T22:00:00.000Z",
      });
      assert.deepStrictEqual(
        payload.buckets
          .map((bucket) => [
            bucket.hourStart.slice(11, 13),
            bucket.provider,
            bucket.project,
            bucket.model,
            bucket.records,
            bucket.estimatedCostUsd === null,
          ])
          .toSorted((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))),
        [
          ["10", "claude", "unattributed", "test-model", 1, false],
          ["10", "codex", "Client A", "test-model", 1, false],
          ["10", "codex", "example.com/company/app", "test-model", 2, false],
          ["10", "codex", "unattributed", "private-model", 1, true],
          ["10", "codex", "unattributed", "test-model", 1, false],
          ["11", "codex", "example.com/company/app", "test-model", 1, false],
        ],
      );
      assert.strictEqual(new Set(payload.buckets.map((bucket) => bucket.sessionKey)).size, 5);
      assert.deepStrictEqual(
        payload.coverage.map((entry) => [entry.provider, entry.status]),
        [
          ["claude", "ok"],
          ["codex", "ok"],
          ["grok", "missing"],
        ],
      );

      const encoded = JSON.stringify(payload);
      assert.notInclude(encoded, root);
      assert.notInclude(encoded, "secret");

      // No JSON string starts with a POSIX, home, or Windows drive path.
      assert.notMatch(encoded, /"(?:[/~]|[A-Za-z]:\\\\)/);
      assert.deepStrictEqual(Schema.decodeUnknownSync(SyncPayload)(JSON.parse(encoded)), payload);
      assert.deepStrictEqual(yield* ledger.syncPayload(input, client), payload);
    }).pipe(Effect.provide(runtime)),
  );

  it.effect("reaches back to the first usage found for a machine's first upload", () =>
    Effect.gen(function* () {
      const { write, lastModified, root } = yield* fixture();

      const event = (timestamp: string, plan: string | null, input = 0) =>
        JSON.stringify({
          type: "event_msg",
          timestamp,
          payload: {
            type: "token_count",
            info:
              input === 0 ? null : { last_token_usage: { input_tokens: input, output_tokens: 5 } },
            rate_limits: { primary: { used_percent: 1 }, plan_type: plan },
          },
        });

      // Last written months before the window, which an ordinary sync does not open.
      const old = yield* write(
        "codex/old.jsonl",
        session("old", root, [
          event("2026-06-15T09:00:00Z", "pro"),
          event("2026-06-30T18:10:00Z", null, 10),
        ]),
      );

      yield* lastModified(old, "2026-07-01T00:00:00Z");
      yield* write(
        "codex/new.jsonl",
        session("new", root, [
          event("2026-09-22T10:00:00Z", null, 20),
          event("2026-09-23T12:00:00Z", null, 30),
        ]),
      );

      const ledger = yield* Ledger;

      const input = {
        ...request([{ provider: "codex", path: `${root}/codex` }]),
        since: "2026-09-22",
        until: "2026-09-22",
        timeZone: DateTime.zoneMakeNamedUnsafe("Europe/Stockholm"),
      };

      const window = yield* ledger.syncPayload(input, client);

      assert.deepStrictEqual(
        window.buckets.map((bucket) => bucket.hourStart),
        ["2026-09-22T10:00:00.000Z"],
      );

      const history = yield* ledger.historyPayload(input, client);

      // The earliest evidence is a plan hint; the window opens on its local day and ends as asked.
      assert.strictEqual(history.since, "2026-06-15");
      assert.deepStrictEqual(history.payload.window, {
        start: "2026-06-14T22:00:00.000Z",
        end: window.window.end,
      });
      assert.deepStrictEqual(
        history.payload.buckets.map((bucket) => bucket.hourStart),
        ["2026-06-30T18:00:00.000Z", "2026-09-22T10:00:00.000Z"],
      );
      assert.deepStrictEqual(
        (history.payload.providerHints ?? []).map((hint) => hint.hourStart),
        ["2026-06-15T09:00:00.000Z"],
      );
      assert.deepStrictEqual(
        history.payload.coverage.map((entry) => [entry.files, entry.filesBeforeWindow]),
        [[2, 0]],
      );

      // A zone off the hour: Kolkata's midnight is 18:30 UTC, and the window widens to 18:00.
      const kolkata = yield* ledger.historyPayload(
        { ...input, timeZone: DateTime.zoneMakeNamedUnsafe("Asia/Kolkata") },
        client,
      );

      assert.strictEqual(kolkata.since, "2026-06-15");
      assert.strictEqual(kolkata.payload.window.start, "2026-06-14T18:00:00.000Z");

      // A timestamp from before any coding agent is a damaged record, not the start of history.
      yield* write(
        "codex/damaged.jsonl",
        session("damaged", root, [
          event("0001-01-01T00:00:00Z", null, 40),
          event("1970-01-01T00:00:00Z", "pro", 50),
        ]),
      );

      const undamaged = yield* ledger.historyPayload(input, client);

      assert.strictEqual(undamaged.since, history.since);
      assert.deepStrictEqual(undamaged.payload.window, history.payload.window);
      assert.deepStrictEqual(undamaged.payload.buckets, history.payload.buckets);
      assert.deepStrictEqual(undamaged.payload.providerHints, history.payload.providerHints);

      // With nothing earlier on disk the window is the one asked for.
      const recent = { ...input, since: "2026-06-01" };

      assert.deepStrictEqual(yield* ledger.historyPayload(recent, client), {
        payload: yield* ledger.syncPayload(recent, client),
        since: "2026-06-01",
      });
    }).pipe(Effect.provide(runtime)),
  );

  it.effect("reports each Codex plan once per hour in the window, excluding fork copies", () =>
    Effect.gen(function* () {
      const { write, root } = yield* fixture();

      const limits = (time: string, plan: string | null, input = 0) =>
        JSON.stringify({
          type: "event_msg",
          timestamp: time,
          payload: {
            type: "token_count",
            info:
              input === 0 ? null : { last_token_usage: { input_tokens: input, output_tokens: 5 } },
            rate_limits: { primary: { used_percent: 1 }, plan_type: plan },
          },
        });

      yield* write(
        "plans.jsonl",
        session("plans", root, [
          limits("2026-09-22T10:05:00Z", "pro"),
          limits("2026-09-22T10:30:00Z", "pro", 10),
          limits("2026-09-22T11:00:00Z", null, 20),
          // An unexpected rate-limit format must not cost the event its usage.
          JSON.stringify({
            type: "event_msg",
            timestamp: "2026-09-22T11:30:00Z",
            payload: {
              type: "token_count",
              info: { last_token_usage: { input_tokens: 25, output_tokens: 5 } },
              rate_limits: 42,
            },
          }),
          limits("2026-09-22T12:10:00Z", "pro"),
          limits("2026-09-23T22:30:00Z", "plus"),
        ]),
      );
      // A fork re-stamps its parent's history, and the parent's plan, at the fork time.
      yield* write("fork.jsonl", [
        JSON.stringify({
          type: "session_meta",
          timestamp: "2026-09-22T13:00:00Z",
          payload: { id: "fork", forked_from_id: "plans", cwd: root },
        }),
        JSON.stringify({ type: "turn_context", payload: { model: "test-model" } }),
        limits("2026-09-22T13:00:00.100Z", "plus"),
        limits("2026-09-22T13:00:00.200Z", "plus", 30),
        // The one-second threshold measures consecutive gaps, not the whole copied burst.
        ...Array.from({ length: 30 }, (_, index) =>
          limits(
            new Date(Date.parse("2026-09-22T13:00:00Z") + 240 + index * 40).toISOString(),
            "plus",
          ),
        ),
        limits("2026-09-22T13:30:00Z", "pro", 40),
      ]);

      const ledger = yield* Ledger;

      const payload = yield* ledger.syncPayload(
        {
          ...request([{ provider: "codex", path: root }]),
          since: "2026-09-22",
          until: "2026-09-22",
          timeZone: DateTime.zoneMakeNamedUnsafe("Europe/Stockholm"),
        },
        client,
      );

      assert.deepStrictEqual(
        payload.providerHints?.map((hint) => [
          hint.provider,
          hint.hourStart.slice(11, 13),
          hint.plan,
        ]),
        [
          ["codex", "10", "pro"],
          ["codex", "12", "pro"],
          ["codex", "13", "pro"],
        ],
      );
      assert.deepStrictEqual(
        payload.buckets.map((bucket) => [bucket.hourStart.slice(11, 13), bucket.records]),
        [
          ["10", 1],
          ["11", 2],
          ["13", 1],
        ],
      );
    }).pipe(Effect.provide(runtime)),
  );

  it.effect("reports Pi's ChatGPT sign-in for the hours it carried usage, and no other route", () =>
    Effect.gen(function* () {
      const { write } = yield* fixture();

      const file = yield* write("pi.jsonl", [
        JSON.stringify({ type: "session", version: 3, id: "pi-session" }),
        piMessage(
          "a0000001",
          "09:10:00",
          "assistant",
          piUsage(10, 5),
          "test-model",
          "openai-codex",
        ),
        piMessage(
          "a0000002",
          "09:50:00",
          "assistant",
          piUsage(10, 5),
          "test-model",
          "openai-codex",
        ),
        // An API key and a route that takes either credential are not evidence of a plan.
        piMessage("a0000003", "10:10:00", "assistant", piUsage(10, 5)),
        piMessage("a0000004", "10:20:00", "assistant", piUsage(10, 5), "test-model", "anthropic"),
        // A request that failed before using tokens ran on no plan.
        piMessage("a0000005", "11:10:00", "assistant", piUsage(0, 0), "test-model", "openai-codex"),
      ]);

      const ledger = yield* Ledger;

      const payload = yield* ledger.syncPayload(
        {
          ...request([{ provider: "pi", path: file }]),
          since: "2026-09-22",
          until: "2026-09-22",
        },
        client,
      );

      assert.deepStrictEqual(payload.providerHints, [
        { provider: "pi", hourStart: "2026-09-22T09:00:00.000Z", plan: "openai-codex" },
      ]);
      assert.strictEqual(
        payload.buckets.reduce((sum, bucket) => sum + bucket.records, 0),
        4,
      );
    }).pipe(Effect.provide(runtime)),
  );

  it.effect("bills Pi's GitHub Copilot route to Copilot and carries the pricing basis", () =>
    Effect.gen(function* () {
      const { write } = yield* fixture();

      const file = yield* write("pi.jsonl", [
        JSON.stringify({ type: "session", version: 3, id: "pi-session" }),
        piMessage(
          "c0000001",
          "09:10:00",
          "assistant",
          piUsage(1_000, 100),
          "claude-sonnet-4.6",
          "github-copilot",
        ),
        // Nested tool work names no route or model.
        piMessage("c0000002", "09:20:00", "toolResult", piUsage(10, 5)),
      ]);

      const ledger = yield* Ledger;

      const input = {
        ...request([{ provider: "pi", path: file }]),
        since: "2026-09-22",
        until: "2026-09-22",
        pricing: PriceBook.make({
          status: "fresh",
          fetchedAt: "2026-09-22T00:00:00.000Z",
          source: "test-fixture",
          prices: {
            "github_copilot/claude-sonnet-4.6": {
              input: 3,
              output: 15,
              cacheRead: 0.3,
              cacheWrite: 3.75,
            },
          },
          basis: PricingBasis.make("fixture-basis@1"),
        }),
      };

      const payload = yield* ledger.syncPayload(input, client);
      assert.strictEqual(payload.version, 2);
      assert.strictEqual(payload.pricing.basis, "fixture-basis@1");
      assert.deepStrictEqual(payload.providerHints, []);
      assert.deepStrictEqual(
        payload.buckets.map((bucket) => [
          bucket.model,
          bucket.billingProvider ?? null,
          bucket.estimatedCostUsd,
        ]),
        [
          [ModelId.make("claude-sonnet-4.6"), "copilot", (1_000 * 3 + 100 * 15) / 1e6],
          [ModelId.make("unknown"), null, null],
        ],
      );

      const report = yield* ledger.report(input);
      assert.strictEqual(report.pricing.basis, "fixture-basis@1");

      const legacy = yield* ledger.syncPayload(request([{ provider: "pi", path: file }]), client);
      assert.notProperty(legacy.pricing, "basis");
    }).pipe(Effect.provide(runtime)),
  );

  it.effect("withholds a provider whose history could not all be read", () =>
    Effect.gen(function* () {
      const { fs, write, root, path } = yield* fixture();
      yield* write("codex/readable.jsonl", session("readable", root, [codexUsage("10:00:00")]));
      yield* fs.symlink(path.join(root, "gone.jsonl"), path.join(root, "codex/unreadable.jsonl"));
      const ledger = yield* Ledger;

      const payload = yield* ledger.syncPayload(
        {
          ...request([{ provider: "codex", path: path.join(root, "codex") }]),
          since: "2026-09-22",
          until: "2026-09-22",
        },
        client,
      );

      assert.deepStrictEqual(
        payload.coverage.map((entry) => [entry.provider, entry.status, entry.unreadable]),
        [["codex", "failed", 1]],
      );
      assert.lengthOf(payload.buckets, 0);
    }).pipe(Effect.provide(runtime)),
  );

  it.effect(
    "replaces a provider whose history all predates the window and reads every Copilot file",
    () =>
      Effect.gen(function* () {
        const { write, lastModified, root, path } = yield* fixture();
        const at = (directory: string) => path.join(root, directory);

        yield* lastModified(
          yield* write("codex/older.jsonl", session("older", root, [codexUsage("10:00:00")])),
          "2026-08-01T00:00:00Z",
        );

        const span = (spanId: string, attributes: Record<string, string | number>) =>
          JSON.stringify({
            type: "span",
            traceId: "trace",
            spanId,
            parentSpanId: spanId === "agent" ? undefined : "agent",
            endTime: [Date.parse("2026-09-22T10:00:00Z") / 1000, 0],
            attributes,
          });

        yield* write("copilot/requests.jsonl", [
          span("chat", {
            "gen_ai.operation.name": "chat",
            "gen_ai.response.model": "test-model",
            "gen_ai.usage.input_tokens": 100,
            "gen_ai.usage.output_tokens": 20,
          }),
        ]);

        // The request's repository comes from a span in another file of the same source.
        yield* lastModified(
          yield* write("copilot/agents.jsonl", [
            span("agent", {
              "gen_ai.operation.name": "invoke_agent",
              "github.copilot.git.repository": "acme/alpha",
            }),
          ]),
          "2026-08-01T00:00:00Z",
        );

        const ledger = yield* Ledger;

        const payload = yield* ledger.syncPayload(
          {
            ...request([
              { provider: "codex", path: at("codex") },
              { provider: "copilot", path: at("copilot") },
            ]),
            since: "2026-09-22",
            until: "2026-09-22",
          },
          client,
        );

        assert.deepStrictEqual(
          payload.coverage.map((entry) => [
            entry.provider,
            entry.status,
            entry.files,
            entry.filesBeforeWindow,
          ]),
          [
            ["codex", "ok", 0, 1],
            ["copilot", "ok", 2, 0],
          ],
        );
        assert.deepStrictEqual(
          payload.buckets.map((bucket) => [bucket.provider, bucket.project]),
          [["copilot", "acme/alpha"]],
        );
      }).pipe(Effect.provide(runtime)),
  );

  it.effect("returns a safe typed failure when report pricing cannot enter a sync payload", () =>
    Effect.gen(function* () {
      const ledger = yield* Ledger;
      const input = request([]);
      const valid = yield* ledger.syncPayload(input, client);
      assert.strictEqual(valid.pricing.source, "test-fixture");

      for (const pricing of [
        { ...input.pricing, fetchedAt: "yesterday" },
        { ...input.pricing, source: "x".repeat(513) },
        { ...input.pricing, source: "private\0value" },
      ]) {
        const failure = yield* ledger.syncPayload({ ...input, pricing }, client).pipe(Effect.flip);
        assert.strictEqual(failure._tag, "@token-ledger/core/InvalidRequest");
        assert.isDefined(failure.cause);
        assert.notInclude(failure.message, pricing.source);
        assert.notInclude(failure.message, "yesterday");
      }
    }).pipe(Effect.provide(runtime)),
  );

  it.effect("widens windows to whole UTC hours in zones with half-hour offsets", () =>
    Effect.gen(function* () {
      const { write, lastModified, root } = yield* fixture();
      // 00:15 on September 23 in Kolkata, inside the UTC hour that ends September 22's window.
      yield* write("kolkata.jsonl", session("kolkata", root, [codexUsage("18:45:00")]));

      // Before local midnight at 18:30 UTC, but inside the UTC hour that starts the window; the
      // file's modification time is within the slack of that hour's start only.
      yield* lastModified(
        yield* write("widened.jsonl", [
          ...session("widened", root, []),
          JSON.stringify({
            type: "event_msg",
            timestamp: "2026-09-21T18:10:00Z",
            payload: {
              type: "token_count",
              info: { last_token_usage: { input_tokens: 10, output_tokens: 5 } },
            },
          }),
        ]),
        "2026-09-20T06:10:00Z",
      );
      const ledger = yield* Ledger;

      const payload = yield* ledger.syncPayload(
        {
          ...request([{ provider: "codex", path: root }]),
          since: "2026-09-22",
          until: "2026-09-22",
          timeZone: DateTime.zoneMakeNamedUnsafe("Asia/Kolkata"),
        },
        client,
      );

      assert.deepStrictEqual(payload.window, {
        start: "2026-09-21T18:00:00.000Z",
        end: "2026-09-22T19:00:00.000Z",
      });
      assert.deepStrictEqual(
        payload.buckets.map((bucket) => bucket.hourStart),
        ["2026-09-21T18:00:00.000Z", "2026-09-22T18:00:00.000Z"],
      );
    }).pipe(Effect.provide(runtime)),
  );

  it.effect("logs unreadable scan entries at debug without exposing local file paths", () =>
    Effect.gen(function* () {
      const { fs, path, root } = yield* fixture();
      const sentinelDir = path.join(root, "PRIVATE_SCAN_PATH_SENTINEL");
      const brokenDb = path.join(sentinelDir, "opencode.db");

      yield* fs.makeDirectory(sentinelDir, { recursive: true });
      yield* fs.writeFileString(brokenDb, "not-a-sqlite-database");

      const logs: Array<{ readonly level: string; readonly text: string }> = [];

      const capture = Layer.mergeAll(
        runtime,
        Logger.layer([
          Logger.make(({ logLevel, message }) => {
            logs.push({ level: logLevel, text: JSON.stringify(message) });
          }),
        ]),
        Layer.succeed(References.MinimumLogLevel, "Debug"),
      );

      const report = yield* Effect.gen(function* () {
        const ledger = yield* Ledger;

        return yield* ledger.report(request([{ provider: "opencode", path: sentinelDir }]));
      }).pipe(Effect.provide(capture));

      assert.strictEqual(report.coverage[0]?.status, "partial");
      assert.strictEqual(report.coverage[0]?.unreadable, 1);
      assert.isTrue(
        logs.some(
          (entry) =>
            entry.level === "Debug" && entry.text.includes("Source entry could not be read"),
        ),
      );
      assert.isTrue(logs.every((entry) => !entry.text.includes("PRIVATE_SCAN_PATH_SENTINEL")));
    }).pipe(Effect.provide(runtime)),
  );

  it.effect("decodes unbranded boundary inputs and rejects invalid project or machine IDs", () =>
    Effect.gen(function* () {
      const { root, write } = yield* fixture();

      const file = yield* write("codex/boundary.jsonl", [
        ...session("boundary", root, [codexUsage("10:00:00")]),
      ]);

      const ledger = yield* Ledger;

      const report = yield* ledger.report({
        since: "2026-09-01",
        until: "2026-09-30",
        timeZone: DateTime.zoneMakeNamedUnsafe("UTC"),
        sources: [{ provider: "codex", path: file, project: "  Client A  " }],
        projects: [],
        pricing: prices,
      });

      assert.strictEqual(report.rows[0]?.project, "Client A");

      const badProject = yield* ledger
        .report({
          since: "2026-09-01",
          until: "2026-09-30",
          timeZone: DateTime.zoneMakeNamedUnsafe("UTC"),
          sources: [{ provider: "codex", path: file, project: "   " }],
          projects: [],
          pricing: prices,
        })
        .pipe(Effect.flip);

      assert.strictEqual(badProject._tag, "@token-ledger/core/InvalidRequest");

      const badMachine = yield* ledger
        .syncPayload(
          {
            since: "2026-09-01",
            until: "2026-09-30",
            timeZone: DateTime.zoneMakeNamedUnsafe("UTC"),
            sources: [{ provider: "codex", path: file }],
            projects: [],
            pricing: prices,
          },
          { machine: { id: "not-a-uuid", label: "test" }, version: "0.0.0" },
        )
        .pipe(Effect.flip);

      assert.strictEqual(badMachine._tag, "@token-ledger/core/InvalidRequest");
    }).pipe(Effect.provide(runtime)),
  );
});
