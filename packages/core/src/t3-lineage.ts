import { Effect, FileSystem, Option, Path, Predicate, Schema } from "effect";

import { platformCause, schemaCause, sqliteCause } from "./errors.ts";
import type { ReportRequest } from "./model.ts";

/** T3 Code's state could not be read; uploading would risk losing delegated-work attribution. */
export class T3LineageError extends Schema.TaggedError<T3LineageError>()(
  "@token-ledger/core/T3LineageError",
  {
    message: Schema.String,
    cause: Schema.optionalKey(Schema.Defect()),
  },
) {}

/** The metadata of one T3 Code thread that lineage needs; never messages or titles. */
const Row = Schema.Struct({
  thread: Schema.String,
  parent: Schema.NullOr(Schema.String),
  root: Schema.NullOr(Schema.String),
  worktree: Schema.NullOr(Schema.String),
  workspace: Schema.NullOr(Schema.String),
});

type ThreadRow = typeof Row.Type;

const Names = Schema.Array(Schema.Struct({ name: Schema.String }));

/**
 * A worktree directory's ancestor directories, nearest first, or `null` when the threads
 * that used it disagree or none of them was spawned by another thread.
 */
type LineageIndex = ReadonlyMap<string, readonly string[] | null>;

/** The `<worktrees>/<project>/<name>` directory holding `directory`, or `null` outside one. */
function worktreeOf(path: Path.Path, worktrees: string, directory: string): string | null {
  if (!path.isAbsolute(directory)) return null;
  const relative = path.relative(worktrees, path.resolve(directory));

  if (
    relative === "" ||
    relative === ".." ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative)
  )
    return null;
  const [project, name] = relative.split(path.sep);

  return project && name ? path.join(worktrees, project, name) : null;
}

const sameChain = (a: readonly string[] | null, b: readonly string[] | null) =>
  a !== null && b !== null && a.length === b.length && a.every((entry, i) => entry === b[i]);

/** Adds one claim on `key`; any disagreement leaves the key ambiguous for good. */
function claim(
  index: Map<string, readonly string[] | null>,
  key: string,
  chain: readonly string[] | null,
) {
  const previous = index.get(key);
  index.set(key, previous === undefined || sameChain(previous, chain) ? chain : null);
}

/**
 * Maps each T3 Code worktree to the directories of the threads that spawned the threads
 * working in it. A thread's directory is its worktree, or else its project's workspace root.
 * Only worktrees under `worktrees` become keys, so a shared project root or home directory
 * can never inherit another thread's attribution.
 */
function lineageIndex(
  rows: readonly ThreadRow[],
  worktrees: string,
  path: Path.Path,
): Map<string, readonly string[] | null> {
  const byId = new Map(rows.map((row) => [row.thread, row]));

  const directory = (row: ThreadRow) => {
    const value = row.worktree ?? row.workspace;

    return value !== null && path.isAbsolute(value) ? path.resolve(value) : null;
  };

  const chain = (row: ThreadRow, own: string): string[] => {
    const directories: string[] = [];
    const seen = new Set([row.thread]);
    let current = row;

    while (current.parent !== null) {
      // A purged intermediate parent still leaves the root that started the tree.
      const next =
        byId.get(current.parent) ?? (current.root === null ? undefined : byId.get(current.root));

      if (next === undefined || seen.has(next.thread)) break;
      seen.add(next.thread);
      const value = directory(next);

      if (value !== null && value !== own && !directories.includes(value)) directories.push(value);
      current = next;
    }

    return directories;
  };

  const index = new Map<string, readonly string[] | null>();

  for (const row of rows) {
    if (row.worktree === null || !path.isAbsolute(row.worktree)) continue;
    const own = path.resolve(row.worktree);

    if (worktreeOf(path, worktrees, own) !== own) continue;
    const ancestors = chain(row, own);
    claim(index, own, ancestors.length === 0 ? null : ancestors);
  }

  return index;
}

const skipped: readonly ThreadRow[] = [];

/** Merges per-database indexes, keeping a key only where every database agrees on it. */
function mergeIndexes(indexes: readonly LineageIndex[]): LineageIndex {
  const merged = new Map<string, readonly string[] | null>();

  for (const index of indexes) for (const [key, chain] of index) claim(merged, key, chain);

  return merged;
}

/** Says what an unreadable database means: a stopped upload, or a report attributed as before. */
const unreadable = (file: string, required: boolean) =>
  `Cannot read T3 Code's thread state in ${file}. ${
    required
      ? "Sync stopped to preserve attribution of delegated worktrees; close or repair it and rerun."
      : "Delegated worktrees are attributed as without T3 Code."
  }`;

const failure = (file: string, required: boolean, operation: string) => (cause: unknown) =>
  new T3LineageError({
    message: unreadable(file, required),
    cause: sqliteCause(operation, cause),
  });

/** A JSON text field of a thread payload, or NULL when absent, malformed, or not a string. */
const text = (field: string) =>
  `CASE WHEN json_valid(t.payload_json) AND json_type(t.payload_json, '${field}') = 'text' THEN json_extract(t.payload_json, '${field}') END`;

/**
 * Reads thread lineage metadata from one T3 Code state database without modifying it. Only
 * identifiers, worktree paths, and workspace roots are selected. A missing database holds no
 * threads; a schema this reader does not know gives `null`.
 */
const readDatabase = Effect.fn("T3Lineage.readDatabase")(function* (
  file: string,
  required: boolean,
): Effect.fn.Return<readonly ThreadRow[] | null, T3LineageError, FileSystem.FileSystem> {
  const fs = yield* FileSystem.FileSystem;

  const stat = yield* fs.stat(file).pipe(
    Effect.asSome,
    Effect.catchTag("PlatformError", (error) =>
      Predicate.isTagged(error.reason, "NotFound")
        ? Effect.succeedNone
        : Effect.fail(
            new T3LineageError({
              message: unreadable(file, required),
              cause: platformCause("T3Lineage.stat", error),
            }),
          ),
    ),
  );

  if (Option.isNone(stat)) return [];

  return yield* Effect.scoped(
    Effect.gen(function* () {
      const { DatabaseSync } = yield* Effect.tryPromise({
        try: () => import("node:sqlite"),
        catch: failure(file, required, "T3Lineage.import"),
      });

      const db = yield* Effect.acquireRelease(
        Effect.try({
          // T3 Code writes this database while it runs; wait briefly for a lock.
          try: () => new DatabaseSync(file, { readOnly: true, timeout: 5000 }),
          catch: failure(file, required, "T3Lineage.open"),
        }),
        (connection) => Effect.sync(() => connection.close()),
      );

      const columns = yield* Effect.try({
        try: () =>
          db
            .prepare(
              "SELECT t.name || '.' || c.name AS name FROM sqlite_master t, pragma_table_info(t.name) c WHERE t.type = 'table'",
            )
            .all(),
        catch: failure(file, required, "T3Lineage.columns"),
      }).pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(Names)),
        Effect.mapError((error) =>
          Predicate.isTagged(error, "SchemaError")
            ? new T3LineageError({
                message: unreadable(file, required),
                cause: schemaCause("T3Lineage.columns", error),
              })
            : error,
        ),
        Effect.map((names) => new Set(names.map((row) => row.name))),
      );

      const has = (table: string, ...names: readonly string[]) =>
        names.every((name) => columns.has(`${table}.${name}`));

      if (!has("orchestration_v2_projection_threads", "thread_id", "payload_json")) return null;

      const joined =
        has("orchestration_v2_projection_threads", "project_id") &&
        has("projection_projects", "project_id", "workspace_root");

      const rows = yield* Effect.try({
        try: () =>
          db
            .prepare(
              `SELECT t.thread_id AS thread,
                ${text("$.lineage.parentThreadId")} AS parent,
                ${text("$.lineage.rootThreadId")} AS root,
                ${text("$.worktreePath")} AS worktree,
                ${joined ? "p.workspace_root" : "NULL"} AS workspace
              FROM orchestration_v2_projection_threads t
              ${joined ? "LEFT JOIN projection_projects p ON p.project_id = t.project_id" : ""}`,
            )
            .all(),
        catch: failure(file, required, "T3Lineage.threads"),
      });

      // One odd row must not discard every other thread's lineage.
      return rows.flatMap((row) => Option.toArray(Schema.decodeUnknownOption(Row)(row)));
    }),
  );
});

/** Report-scoped access to T3 Code thread lineage; the databases are read at most once. */
export interface T3Lineage {
  /** The T3 Code worktree directory holding `directory`, without reading any database. */
  readonly worktree: (directory: string) => string | null;
  /** Ancestor directories of the threads in `worktree`, nearest first; empty when unknown. */
  readonly ancestors: (worktree: string) => Effect.Effect<readonly string[], T3LineageError>;
}

/**
 * Opens T3 Code lineage for one scan. Nothing is read until `ancestors` is first called. A
 * missing database is silent; an unknown schema warns and attributes as before. An existing
 * database that cannot be read fails when `required`, and otherwise warns.
 */
export const t3Lineage = Effect.fn("T3Lineage.open")(function* (
  config: NonNullable<ReportRequest["t3Code"]>,
  onWarning?: (message: string) => Effect.Effect<void>,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const worktrees = path.resolve(config.home, "worktrees");

  const databases = ["userdata", "dev"].map((profile) =>
    path.join(config.home, profile, "statev2.sqlite"),
  );

  const load = yield* Effect.cached(
    Effect.gen(function* () {
      const indexes: LineageIndex[] = [];
      let unknownSchema = false;

      for (const file of databases) {
        // Outside an upload, an unreadable database is skipped and the other one still counts.
        const rows = yield* readDatabase(file, config.required).pipe(
          Effect.catchTag("@token-ledger/core/T3LineageError", (error) =>
            config.required
              ? Effect.fail(error)
              : (onWarning?.(error.message) ?? Effect.void).pipe(Effect.as(skipped)),
          ),
        );

        if (rows === null) unknownSchema = true;
        else indexes.push(lineageIndex(rows, worktrees, path));
      }

      if (unknownSchema)
        yield* (
          onWarning?.(
            "T3 Code thread lineage: unrecognised state database; delegated worktrees are attributed as without T3 Code.",
          ) ?? Effect.void
        );

      return mergeIndexes(indexes);
    }).pipe(Effect.provideService(FileSystem.FileSystem, fs)),
  );

  return {
    worktree: (directory) => worktreeOf(path, worktrees, directory),
    ancestors: (worktree) => load.pipe(Effect.map((index) => index.get(worktree) ?? [])),
  } satisfies T3Lineage;
});
