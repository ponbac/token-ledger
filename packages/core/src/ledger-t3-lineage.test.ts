import { DatabaseSync } from "node:sqlite";

import { NodeServices } from "@effect/platform-node";
import { assert, describe, it } from "@effect/vitest";
import { DateTime, Effect, FileSystem, Layer, Path, Result } from "effect";

import { Ledger } from "./ledger.ts";
import { PriceBook, ReportRequest } from "./model.ts";

const runtime = Ledger.layer.pipe(Layer.provideMerge(NodeServices.layer));

const prices = PriceBook.make({
  status: "custom",
  fetchedAt: null,
  source: "test-fixture",
  prices: { "test-model": { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 3 } },
});

const client = {
  machine: { id: "5f0c5a1e-3b8e-4d8e-9a57-0d7b1c1f2e3a", label: "test-machine" },
  version: "0.0.0-test",
};

interface Thread {
  readonly id: string;
  readonly parent?: string;
  readonly root?: string;
  /** Absolute path, `null`, or a malformed non-string value. */
  readonly worktree?: string | number | null;
  readonly project?: string;
}

const usage = (time: string) =>
  JSON.stringify({
    type: "event_msg",
    timestamp: `2026-09-22T${time}Z`,
    payload: {
      type: "token_count",
      info: {
        last_token_usage: { input_tokens: 100, cached_input_tokens: 60, output_tokens: 20 },
        total_token_usage: { input_tokens: 100, output_tokens: 20 },
      },
    },
  });

/** A temporary machine with a T3 Code home, Git checkouts, and Codex sessions. */
const machine = Effect.fn("Test.machine")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "token-ledger-t3-" });
  const home = path.join(root, "t3");
  const at = (...parts: string[]) => path.join(root, ...parts);
  const sessions: string[] = [];

  const repository = Effect.fn("Test.repository")(function* (
    directory: string,
    remote: string | null,
  ) {
    yield* fs.makeDirectory(path.join(directory, ".git"), { recursive: true });
    yield* fs.writeFileString(
      path.join(directory, ".git", "config"),
      remote === null ? "[core]\n" : `[remote "origin"]\n\turl = ${remote}\n`,
    );
  });

  const session = Effect.fn("Test.session")(function* (cwd: string) {
    yield* fs.makeDirectory(cwd, { recursive: true });
    const file = at("sessions", `${sessions.length}.jsonl`);
    yield* fs.makeDirectory(path.dirname(file), { recursive: true });
    yield* fs.writeFileString(
      file,
      [
        JSON.stringify({ type: "session_meta", payload: { id: `s${sessions.length}`, cwd } }),
        JSON.stringify({ type: "turn_context", payload: { model: "test-model" } }),
        usage("10:00:00"),
      ].join("\n") + "\n",
    );
    sessions.push(file);
  });

  const database = Effect.fn("Test.database")(function* (
    threads: readonly Thread[],
    projects: ReadonlyArray<{ readonly id: string; readonly root: string }> = [],
  ) {
    const file = path.join(home, "userdata", "statev2.sqlite");
    yield* fs.makeDirectory(path.dirname(file), { recursive: true });
    const db = new DatabaseSync(file);
    db.exec(
      "CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, payload_json TEXT NOT NULL)",
    );
    db.exec(
      "CREATE TABLE projection_projects (project_id TEXT PRIMARY KEY, workspace_root TEXT NOT NULL)",
    );
    const thread = db.prepare("INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?)");

    for (const entry of threads)
      thread.run(
        entry.id,
        entry.project ?? "project",
        JSON.stringify({
          title: "private title",
          worktreePath: entry.worktree ?? null,
          lineage: {
            parentThreadId: entry.parent ?? null,
            rootThreadId: entry.root ?? entry.parent ?? entry.id,
          },
        }),
      );

    const project = db.prepare("INSERT INTO projection_projects VALUES (?, ?)");

    for (const entry of projects) project.run(entry.id, entry.root);
    db.close();

    return file;
  });

  const request = () =>
    ReportRequest.make({
      t3Code: { home, required: true },
      since: "2026-09-01",
      until: "2026-09-30",
      timeZone: DateTime.zoneMakeNamedUnsafe("UTC"),
      sources: sessions.map((file) => ({ provider: "codex" as const, path: file })),
      projects: [],
      pricing: prices,
    });

  return { fs, path, root, home, at, repository, session, database, request };
});

const projectsOf = (report: { readonly rows: ReadonlyArray<{ readonly project: string }> }) =>
  [...new Set(report.rows.map((row) => row.project))].toSorted();

describe("T3 Code delegated worktrees", () => {
  it.effect("attribute work without Git to the repository of the thread that spawned it", () =>
    Effect.gen(function* () {
      const { at, home, path, repository, session, database, request } = yield* machine();
      const parent = at("scratch", "goal");
      const child = path.join(home, "worktrees", "scratch", "t3-child");
      const grandchild = path.join(home, "worktrees", "scratch", "t3-grandchild");
      const odd = path.join(home, "worktrees", "scratch", "t3-odd");
      const orphan = path.join(home, "worktrees", "scratch", "t3-orphan");
      yield* repository(parent, "git@github.com:acme/goal.git");

      yield* database([
        { id: "root", worktree: parent },
        { id: "child", parent: "root", worktree: child },
        { id: "grandchild", parent: "child", root: "root", worktree: grandchild },
        { id: "odd", parent: "root", worktree: 123 },
        // Its parent's row is gone; the root that started the tree still names the repository.
        { id: "orphan", parent: "purged", root: "root", worktree: orphan },
      ]);

      yield* session(parent);
      yield* session(child);
      yield* session(path.join(grandchild, "nested", "dir"));
      yield* session(odd);
      yield* session(orphan);
      const ledger = yield* Ledger;

      const report = yield* ledger.report(request());
      // The malformed row is skipped; its directory keeps its own attribution.
      assert.deepStrictEqual(projectsOf(report), [odd, "github.com/acme/goal"].toSorted());

      const payload = yield* ledger.syncPayload(request(), client);
      assert.deepStrictEqual(
        [...new Set(payload.buckets.map((bucket) => bucket.project))].toSorted(),
        ["github.com/acme/goal", "unattributed"],
      );
      assert.notInclude(JSON.stringify(payload), "private title");
    }).pipe(Effect.provide(runtime)),
  );

  it.effect("stop at the nearest Git root, or group under the thread that started the work", () =>
    Effect.gen(function* () {
      const { at, home, path, repository, session, database, request } = yield* machine();
      const networked = at("networked");
      const local = at("local");
      const plain = at("plain");
      const worktree = (name: string) => path.join(home, "worktrees", "scratch", name);
      yield* repository(networked, "https://github.com/acme/networked.git");
      yield* repository(local, null);

      yield* database([
        { id: "networked", worktree: networked },
        { id: "local", parent: "networked", worktree: local },
        { id: "a", parent: "local", root: "networked", worktree: worktree("a") },
        { id: "plain", worktree: plain },
        { id: "b", parent: "plain", worktree: worktree("b") },
        { id: "c", parent: "b", root: "plain", worktree: worktree("c") },
      ]);

      yield* session(worktree("a"));
      yield* session(worktree("b"));
      yield* session(worktree("c"));
      yield* session(plain);
      const ledger = yield* Ledger;

      // A local repository without a remote is nearer than the networked grandparent.
      assert.deepStrictEqual(
        projectsOf(yield* ledger.report(request())),
        [local, plain].toSorted(),
      );

      const payload = yield* ledger.syncPayload(request(), client);
      assert.deepStrictEqual(
        [...new Set(payload.buckets.map((bucket) => bucket.project))],
        ["unattributed"],
      );
    }).pipe(Effect.provide(runtime)),
  );

  it.effect(
    "never let shared roots or disputed worktrees inherit another thread's repository",
    () =>
      Effect.gen(function* () {
        const { at, home, path, repository, session, database, request } = yield* machine();
        const goal = at("scratch", "goal");
        const unrelated = at("scratch", "unrelated");
        const shared = path.join(home, "worktrees", "app", "shared");
        const spawning = path.join(home, "worktrees", "scratch", "t3-spawning");
        yield* repository(goal, "https://github.com/acme/goal.git");

        yield* database(
          [
            { id: "goal", worktree: goal, project: "scratch" },
            // A delegate whose worktree is not yet recorded falls back to the scratch root.
            { id: "pending", parent: "goal", worktree: null, project: "scratch" },
            { id: "owner", worktree: shared },
            { id: "helper", parent: "goal", worktree: shared },
            { id: "spawning", parent: "goal", worktree: spawning },
            { id: "home", parent: "goal", worktree: home },
          ],
          [{ id: "scratch", root: at("scratch") }],
        );

        yield* session(unrelated);
        yield* session(shared);
        yield* session(spawning);
        yield* session(home);
        const ledger = yield* Ledger;

        assert.deepStrictEqual(
          projectsOf(yield* ledger.report(request())),
          [unrelated, shared, home, "github.com/acme/goal"].toSorted(),
        );
      }).pipe(Effect.provide(runtime)),
  );

  it.effect("keep enclosing repositories out of worktrees and let a worktree's own Git win", () =>
    Effect.gen(function* () {
      const { at, home, path, repository, session, database, request } = yield* machine();
      const goal = at("projects", "goal");
      const child = path.join(home, "worktrees", "scratch", "t3-child");
      const grandchild = path.join(home, "worktrees", "scratch", "t3-grandchild");
      const cloned = path.join(home, "worktrees", "scratch", "t3-cloned");
      const unknown = path.join(home, "worktrees", "scratch", "t3-unknown");
      // A dotfiles repository encloses everything, T3 Code's home included.
      yield* repository(at(), "https://github.com/acme/dotfiles.git");
      yield* repository(goal, "https://github.com/acme/goal.git");
      yield* repository(cloned, "https://github.com/acme/cloned.git");

      yield* database([
        { id: "root", worktree: goal },
        { id: "child", parent: "root", worktree: child },
        { id: "grandchild", parent: "child", root: "root", worktree: grandchild },
        { id: "cloned", parent: "root", worktree: cloned },
      ]);

      yield* session(grandchild);
      yield* session(cloned);
      // Without lineage, a worktree resolves exactly as before.
      yield* session(unknown);
      const ledger = yield* Ledger;

      assert.deepStrictEqual(projectsOf(yield* ledger.report(request())), [
        "github.com/acme/cloned",
        "github.com/acme/dotfiles",
        "github.com/acme/goal",
      ]);
    }).pipe(Effect.provide(runtime)),
  );

  it.effect("read a missing database silently and an unreadable one as a stop for uploads", () =>
    Effect.gen(function* () {
      const { fs, at, home, path, repository, session, database, request } = yield* machine();
      const worktree = path.join(home, "worktrees", "scratch", "t3-child");
      yield* session(worktree);
      const ledger = yield* Ledger;
      const warnings: string[] = [];
      const warn = (message: string) => Effect.sync(() => void warnings.push(message));

      const missing = yield* ledger.report(request(), warn);
      assert.deepStrictEqual(projectsOf(missing), [worktree]);
      assert.deepStrictEqual(warnings, []);

      const file = path.join(home, "userdata", "statev2.sqlite");
      yield* fs.makeDirectory(path.dirname(file), { recursive: true });
      const other = new DatabaseSync(file);
      other.exec("CREATE TABLE threads (id TEXT)");
      other.close();

      yield* ledger.syncPayload(request(), client, warn);
      assert.lengthOf(warnings, 1);
      assert.include(warnings[0], "unrecognised state database");

      yield* fs.writeFileString(file, "not a database");
      warnings.length = 0;

      const failure = yield* ledger.syncPayload(request(), client, warn).pipe(Effect.flip);
      assert.strictEqual(failure._tag, "@token-ledger/core/T3LineageError");
      assert.include(failure.message, "Sync stopped");

      // A local report warns and attributes as before.
      const report = yield* ledger.report(request(), warn);
      assert.deepStrictEqual(projectsOf(report), [worktree]);
      assert.lengthOf(warnings, 1);

      // An unreadable second database leaves the first one's lineage in a report.
      yield* fs.remove(file);
      yield* repository(at("goal"), "https://github.com/acme/goal.git");
      yield* database([
        { id: "root", worktree: at("goal") },
        { id: "child", parent: "root", worktree },
      ]);
      const dev = path.join(home, "dev", "statev2.sqlite");
      yield* fs.makeDirectory(path.dirname(dev), { recursive: true });
      yield* fs.writeFileString(dev, "not a database");
      warnings.length = 0;

      assert.deepStrictEqual(projectsOf(yield* ledger.report(request(), warn)), [
        "github.com/acme/goal",
      ]);
      assert.lengthOf(warnings, 1);

      const relative = yield* ledger
        .report({ ...request(), t3Code: { home: "t3", required: false } })
        .pipe(Effect.result);

      assert.isTrue(Result.isFailure(relative));
    }).pipe(Effect.provide(runtime)),
  );
});
