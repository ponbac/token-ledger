import {
  Clock,
  Context,
  DateTime,
  Effect,
  FileSystem,
  Layer,
  Match,
  Option,
  Path,
  type PlatformError,
  Predicate,
  Result,
  Schema,
  Stream,
  type Types,
} from "effect";

import { type InstantRange, dayWindow } from "./calendar.ts";
import { type ChatgptRequest, type RequestId, readBillingHints } from "./billing-hints.ts";
import { platformCause, safeCause, schemaCause } from "./errors.ts";
import {
  type Coverage,
  type Day,
  type PriceBook,
  type Provider,
  type RecordId,
  ReportRequest,
  type ReportRequestInput,
  UsageReport,
  totalTokens,
  type ReportRow,
  type Source,
  type UsageRecord,
} from "./model.ts";
import { type OnMissingPrice, addUsage, priceRecord } from "./pricing.ts";
import {
  type Attribution,
  type AttributionError,
  isAttributionError,
  projectResolver,
} from "./projects.ts";
import { t3Lineage } from "./t3-lineage.ts";
import { AntigravityDatabaseError, readAntigravityDatabase } from "./providers/antigravity-db.ts";
import { antigravityHistory, parseAntigravityDatabase } from "./providers/antigravity.ts";
import { claudeParser } from "./providers/claude.ts";
import { codexParser } from "./providers/codex.ts";
import { copilotDatabaseLines, type CopilotDatabaseError } from "./providers/copilot-db.ts";
import { copilotParser } from "./providers/copilot.ts";
import {
  copilotSessionParser,
  insideSession,
  isSessionEvents,
} from "./providers/copilot-session.ts";
import { grokParser } from "./providers/grok.ts";
import {
  type OpencodeDatabaseError,
  opencodeDatabaseLines,
  opencodeDatabaseName,
} from "./providers/opencode-db.ts";
import { type OpencodeFile, opencodeHistory } from "./providers/opencode.ts";
import { piParser } from "./providers/pi.ts";
import type { ParseResult } from "./providers/shared.ts";
import {
  type ObservedPlan,
  type SyncBucket,
  SyncClient,
  type SyncClientInput,
  type SyncCoverage,
  SyncPayload,
  hourRange,
  payloadVersion,
  planHints,
  providerCoverage,
  replacedProviders,
  sessionBuckets,
  unattributed,
} from "./sync.ts";

/**
 * Transcripts are append-only, so a file holds no event later than its last write, and one last
 * modified before the window is not opened, as in T3 Code. The slack is T3 Code's: it absorbs
 * clocks and file systems that disagree with event timestamps, and exceeds the widest gap
 * between two time zones.
 */
const modifiedSlack = 36 * 60 * 60 * 1000;

/**
 * No coding agent recorded usage before this, so an earlier timestamp is a damaged record. A
 * history without a lower bound would otherwise open its window on such a record, decades or
 * millennia back.
 */
const historyFloor = Date.UTC(2020, 0, 1);

/** Invalid report windows or paths, with no provider payloads in the error. */
export class InvalidRequest extends Schema.TaggedError<InvalidRequest>()(
  "@token-ledger/core/InvalidRequest",
  {
    message: Schema.String,
    cause: Schema.optionalKey(Schema.Defect()),
  },
) {}

/** A sync payload reaching back to the first usage found, and the local day it starts on. */
export interface HistoryPayload {
  readonly payload: SyncPayload;
  readonly since: Day;
}

/** Local diagnostics for the calling application; never part of the upload payload. */
type WarningSink = (message: string) => Effect.Effect<void>;

/** One provider's buckets for a reprice-only upload, and how completely its history was read. */
export interface RepriceScan {
  /** Empty unless `coverage` is `ok` or `partial`, as an upload would leave them out. */
  readonly buckets: readonly SyncBucket[];
  /** `missing` when no source names the provider. */
  readonly coverage: SyncCoverage;
}

/** Produces complete or explicitly partial reports, hiding scanning and provider-specific accounting. */
export class Ledger extends Context.Service<
  Ledger,
  {
    readonly report: (
      request: ReportRequestInput,
      onWarning?: WarningSink,
      onMissingPrice?: OnMissingPrice,
    ) => Effect.Effect<UsageReport, InvalidRequest | AttributionError>;
    /** Hourly session buckets for upload; local paths and raw session IDs never enter the payload. */
    readonly syncPayload: (
      request: ReportRequestInput,
      client: SyncClientInput,
      onWarning?: WarningSink,
      onMissingPrice?: OnMissingPrice,
    ) => Effect.Effect<SyncPayload, InvalidRequest | AttributionError>;
    /**
     * As `syncPayload`, with the window begun early enough to hold all usage found before
     * `since` as well. `since` in the result is the local day the window then starts on. Meant
     * for a machine's first upload: the server replaces the whole window, so sending it again
     * after a provider has pruned its history would replace stored usage with less.
     */
    readonly historyPayload: (
      request: ReportRequestInput,
      client: SyncClientInput,
      onWarning?: WarningSink,
      onMissingPrice?: OnMissingPrice,
    ) => Effect.Effect<HistoryPayload, InvalidRequest | AttributionError>;
    /**
     * One provider's hourly session buckets in `range`, half-open on whole UTC hours, built as
     * `syncPayload` builds an upload's: the same sources, project mappings, billing hints,
     * prices, and keys, so they match the buckets earlier syncs stored for those hours. Every
     * file that can hold usage from `range.start` on is opened, however long before the usual
     * window that is. Meant for reprice-only uploads of hours before a sync's window; plan
     * hints are not collected, and diagnostics are left to the sync that preceded it.
     */
    readonly repriceBuckets: (
      request: ReportRequestInput,
      provider: Provider,
      range: InstantRange,
    ) => Effect.Effect<RepriceScan, InvalidRequest | AttributionError>;
  }
>()("token-ledger/Ledger") {
  /** Filesystem implementation. All mutable aggregation and deduplication state belongs to a single call. */
  static readonly layer = Layer.effect(
    Ledger,
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;

      const decode = Effect.fn("Ledger.decode")(function* (input: ReportRequestInput) {
        const request = yield* Schema.decodeEffect(ReportRequest)(input).pipe(
          Effect.mapError(
            (error) =>
              new InvalidRequest({
                message:
                  "Expected an ordered inclusive day window, a named time zone, and valid sources, mappings, and prices.",
                cause: schemaCause("Ledger.decode", error),
              }),
          ),
        );

        if (
          (request.repositoryHistory !== undefined &&
            !path.isAbsolute(request.repositoryHistory.directory)) ||
          (request.t3Code !== undefined && !path.isAbsolute(request.t3Code.home)) ||
          (request.billingHints !== undefined &&
            !path.isAbsolute(request.billingHints.directory)) ||
          request.sources.some((source) => !path.isAbsolute(source.path)) ||
          request.projects.some((mapping) =>
            mapping.paths.some((prefix) => !path.isAbsolute(prefix)),
          )
        ) {
          return yield* new InvalidRequest({
            message:
              "Source, repository history, billing hint, T3 Code home, and project mapping paths must be absolute.",
          });
        }

        return request;
      });

      /**
       * Streams each deduplicated, non-empty record that `locate` places, with its project, and
       * each plan hint it places. Records outside the window are neither deduplicated nor attributed.
       * `locate` places nothing outside `range`, so files settled before it are counted unopened,
       * and databases select only rows inside it.
       */
      const scan = Effect.fn("Ledger.scan")(function* <Slot>(
        request: ReportRequest,
        range: InstantRange,
        locate: (timestamp: number) => Slot | undefined,
        collect: (record: UsageRecord, attribution: Attribution, slot: Slot) => void,
        notice?: (plan: ObservedPlan) => void,
        onWarning?: WarningSink,
      ) {
        yield* Effect.annotateCurrentSpan({
          rangeStart: range.start,
          rangeEnd: range.end,
          sourceCount: request.sources.length,
          providerCount: new Set(request.sources.map((source) => source.provider)).size,
        });

        const hints = yield* (
          notice !== undefined &&
          request.billingHints !== undefined &&
          request.sources.some((source) => source.provider === "copilot")
            ? readBillingHints(request.billingHints).pipe(
                Effect.provideService(FileSystem.FileSystem, fs),
                Effect.provideService(Path.Path, path),
              )
            : Effect.succeed(new Map<RequestId, ChatgptRequest>())
        ).pipe(Effect.result);

        const chatgptRequests = Result.isSuccess(hints)
          ? hints.success
          : new Map<RequestId, ChatgptRequest>();

        // Only a sync reads the hints. Without them, which BYOK requests the proxy routed is
        // unknown, and a session log counts them all.
        const routing =
          notice !== undefined && request.billingHints !== undefined && Result.isSuccess(hints)
            ? chatgptRequests
            : undefined;

        if (Result.isFailure(hints))
          yield* (
            onWarning?.(
              `Billing hints: ${hints.failure.message} Copilot will not be uploaded. Repair the hints and rerun sync with --since <first missed day>.`,
            ) ?? Effect.void
          );

        const lineage =
          request.t3Code === undefined
            ? undefined
            : yield* t3Lineage(request.t3Code, onWarning).pipe(
                Effect.provideService(FileSystem.FileSystem, fs),
                Effect.provideService(Path.Path, path),
              );

        const projects = yield* projectResolver(
          request.projects,
          request.repositoryHistory,
          onWarning,
          lineage,
        ).pipe(
          Effect.provideService(FileSystem.FileSystem, fs),
          Effect.provideService(Path.Path, path),
        );

        const seen = new Set<string>();
        const visitedFiles = new Set<string>();
        // Counted without being opened; a later source naming one of these files still reads it.
        const settledFiles = new Set<string>();
        // Built once every source is read, when its duplicate count is final.
        const coverage: Array<() => Coverage> = [];
        // A fork's copies wait for every source, so whichever file holds the original wins.
        const inherited: Array<Effect.Effect<void, AttributionError>> = [];
        // Records only every source can classify as originals or copies; run before the copies.
        const deferred: Array<Effect.Effect<void, AttributionError>> = [];

        // Copilot records wait for every source, then each request's copies merge: a session
        // log's copy wins whatever the order of sources, an export's names a repository the
        // session's lacks, and a session's BYOK exclusion covers every copy.
        const copilotCopies: Array<{
          readonly record: UsageRecord;
          readonly slot: Slot;
          readonly fromSession: boolean;
          readonly place: (
            record: UsageRecord,
            slot: Slot,
          ) => Effect.Effect<void, AttributionError>;
        }> = [];

        const copilotExcluded = new Set<RecordId>();
        // OpenCode matches a fork's copies to originals in any of its databases and files.
        const opencode = opencodeHistory((value) => path.normalize(value));
        // Antigravity learns numeric model IDs and merges aliases across roots before windowing.
        const antigravity = antigravityHistory();
        const sourceDuplicates: Array<() => void> = [];

        for (const [sourceIndex, source] of request.sources.entries()) {
          let files = 0;
          let filesBeforeWindow = 0;
          let malformedLines = 0;
          let skippedRecords = 0;
          let duplicates = 0;
          let failedFiles = 0;
          let missingRoot = false;
          const warnings = new Set<string>();

          sourceDuplicates.push(() => {
            duplicates++;
          });

          const copilot =
            source.provider === "copilot" ? copilotParser(source.path, chatgptRequests) : undefined;

          const place = Effect.fn("Ledger.placeRecord")(function* (
            record: UsageRecord,
            slot: Slot,
          ) {
            const id = `${record.provider}:${record.id}`;

            if (seen.has(id)) {
              duplicates++;

              return;
            }

            seen.add(id);
            collect(record, yield* projects.resolve(record, source.project), slot);
          });

          /** `fromSession` for a Copilot session log's results; Copilot records wait for every source. */
          const accept = Effect.fn("Ledger.acceptRecords")(function* (
            result: ParseResult,
            fromSession = false,
          ) {
            malformedLines += result.malformed;
            skippedRecords += result.skipped;

            for (const warning of result.warnings) warnings.add(warning);

            for (const id of result.excluded) copilotExcluded.add(id);

            for (const hint of result.hints) {
              if (locate(hint.timestamp) !== undefined)
                notice?.({ provider: source.provider, ...hint });
            }

            for (const record of result.records) {
              const slot = locate(record.timestamp);

              if (slot === undefined || totalTokens(record.tokens) === 0) continue;

              if (source.provider === "copilot")
                copilotCopies.push({ record, slot, fromSession, place });
              else yield* place(record, slot);
            }

            for (const record of result.inherited) {
              const slot = locate(record.timestamp);

              if (slot !== undefined && totalTokens(record.tokens) > 0)
                inherited.push(Effect.suspend(() => place(opencode.settle(record), slot)));
            }

            for (const record of result.deferred) {
              const slot = locate(record.timestamp);

              if (slot !== undefined && totalTokens(record.tokens) > 0)
                deferred.push(
                  Effect.suspend(() => {
                    const classified = opencode.classify(record);

                    return classified.copy
                      ? Effect.sync(() => {
                          inherited.push(
                            Effect.suspend(() => place(opencode.settle(classified.record), slot)),
                          );
                        })
                      : place(classified.record, slot);
                  }),
                );
            }
          });

          const scanFile = Effect.fn("Ledger.scanFile")(function* (
            file: string,
            info: FileSystem.File.Info,
          ) {
            yield* Effect.annotateCurrentSpan({ provider: source.provider });

            const canonical = yield* fs.realPath(file);
            const identity = `${source.provider}:${canonical}`;
            const settled = settledBefore(path, source, file, info, range.start - modifiedSlack);

            if (visitedFiles.has(identity) || (settled && settledFiles.has(identity))) {
              warnings.add(
                "An overlapping source was counted once; the first source's project override wins.",
              );

              return;
            }

            if (settled) {
              settledFiles.add(identity);
              filesBeforeWindow++;

              return;
            }

            if (source.provider === "antigravity") {
              const raw = yield* readAntigravityDatabase(canonical);

              if (raw === null) {
                if (source.path === file)
                  return yield* new AntigravityDatabaseError({
                    message: "The Antigravity database has no usage tables.",
                  });

                return;
              }

              visitedFiles.add(identity);

              const fallbackTimestamp = Option.isSome(info.mtime) ? info.mtime.value.getTime() : 0;

              const parsed = yield* Effect.try({
                try: () =>
                  parseAntigravityDatabase(
                    path.basename(canonical, ".db"),
                    fallbackTimestamp,
                    raw,
                    (value) => path.normalize(value),
                  ),
                catch: () =>
                  new AntigravityDatabaseError({
                    message: "Cannot decode the Antigravity database.",
                    cause: safeCause({ operation: "Ledger.antigravity.parse", kind: "ParseError" }),
                  }),
              });

              files++;
              antigravity.addDatabase(parsed, sourceIndex, source.project);

              return;
            }

            visitedFiles.add(identity);

            const parser = Match.value(source.provider).pipe(
              Match.when("codex", () => codexParser(canonical)),
              Match.when("claude", () => claudeParser(canonical)),
              Match.when("grok", () => grokParser(canonical)),
              Match.when("copilot", () =>
                isSessionEvents(file)
                  ? copilotSessionParser(canonical, routing)
                  : (copilot ?? copilotParser(canonical)),
              ),
              Match.when("pi", () => piParser(canonical)),
              Match.when("opencode", () => opencode.parser(opencodeFile(path, canonical))),
              Match.exhaustive,
            );

            let lineNumber = 0;
            files++;

            const lines: Stream.Stream<
              string,
              PlatformError.PlatformError | CopilotDatabaseError | OpencodeDatabaseError
            > =
              source.provider === "copilot" && canonical.endsWith(".db")
                ? Stream.fromIterableEffect(copilotDatabaseLines(canonical))
                : source.provider === "opencode"
                  ? opencodeFile(path, canonical) === "database"
                    ? Stream.fromIterableEffect(
                        opencodeDatabaseLines(canonical, range.start, range.end),
                      )
                    : // A legacy message or session file is one JSON document over several lines.
                      Stream.fromEffect(fs.readFileString(canonical))
                  : fs.stream(canonical).pipe(Stream.decodeText, Stream.splitLines);

            yield* lines.pipe(
              Stream.runForEach(
                Effect.fn("Ledger.line")(function* (line) {
                  lineNumber++;

                  if (!line.trim()) return;
                  yield* accept(parser.parse(line, lineNumber), parser !== copilot);
                }),
              ),
            );

            if (parser !== copilot && parser.finish !== undefined) yield* accept(parser.finish());
          });

          const pending = [source.path];
          const visitedDirectories = new Set<string>();

          while (pending.length) {
            const entry = pending.pop();

            if (entry === undefined) break;

            const result = yield* Effect.gen(function* () {
              const stat = yield* fs.stat(entry);

              if (stat.type === "Directory") {
                if (!descends(path, source, entry)) return;
                const canonical = yield* fs.realPath(entry);

                if (visitedDirectories.has(canonical)) return;
                visitedDirectories.add(canonical);
                const children = yield* fs.readDirectory(entry);

                for (const child of children.toSorted().toReversed())
                  pending.push(path.join(entry, child));
              } else if (stat.type === "File" && acceptsFile(path, source, entry)) {
                yield* scanFile(entry, stat);
              }
            }).pipe(Effect.result);

            if (Result.isFailure(result)) {
              if (isAttributionError(result.failure)) return yield* result.failure;

              const isMissingRoot =
                entry === source.path &&
                Predicate.isTagged(result.failure, "PlatformError") &&
                Predicate.isTagged(result.failure.reason, "NotFound");

              if (isMissingRoot) {
                missingRoot = true;
              } else {
                yield* Effect.logDebug("Source entry could not be read", {
                  provider: source.provider,
                  kind: result.failure._tag,
                  cause: Predicate.isTagged(result.failure, "PlatformError")
                    ? platformCause("Ledger.scanEntry", result.failure)
                    : result.failure.cause,
                });
              }

              failedFiles++;
              warnings.add("A source path could not be read; totals may be incomplete.");
            }
          }

          if (copilot?.finish !== undefined) yield* accept(copilot.finish());

          const hintsFailed = source.provider === "copilot" && Result.isFailure(hints);

          if (hintsFailed)
            warnings.add("Billing hints could not be read; stored Copilot usage will be kept.");

          // A directory holding no OpenCode or Antigravity history at all is not evidence of none.
          const unrecognised =
            (source.provider === "opencode" || source.provider === "antigravity") &&
            !missingRoot &&
            failedFiles === 0 &&
            files === 0 &&
            filesBeforeWindow === 0;

          if (unrecognised)
            warnings.add(
              source.provider === "antigravity"
                ? "No Antigravity conversation database was found here."
                : "No OpenCode database or legacy message or session was found here.",
            );

          const status = hintsFailed
            ? "failed"
            : missingRoot || unrecognised
              ? "missing"
              : failedFiles > 0 && files === 0
                ? "failed"
                : failedFiles > 0 || malformedLines > 0 || skippedRecords > 0
                  ? "partial"
                  : "ok";

          coverage.push(() => ({
            provider: source.provider,
            source: source.path,
            status,
            files,
            filesBeforeWindow,
            unreadable: (missingRoot ? 0 : failedFiles) + (hintsFailed ? 1 : 0),
            malformedLines,
            skippedRecords,
            duplicates,
            warnings: [...warnings],
          }));
        }

        const requests = new Map<RecordId, Array<(typeof copilotCopies)[number]>>();

        for (const copy of copilotCopies)
          requests.set(copy.record.id, [...(requests.get(copy.record.id) ?? []), copy]);

        for (const [id, copies] of requests) {
          const primary = copies.find((copy) => copy.fromSession) ?? copies[0];

          if (primary === undefined) continue;

          if (copilotExcluded.has(id)) seen.add(`copilot:${id}`);

          const repository =
            primary.record.repository ??
            copies.find((copy) => copy.record.repository !== null)?.record.repository ??
            null;

          yield* primary.place({ ...primary.record, repository }, primary.slot);

          for (const copy of copies)
            if (copy !== primary) yield* copy.place(copy.record, copy.slot);
        }

        for (const legacy of deferred) yield* legacy;

        for (const copy of inherited) yield* copy;

        for (const entry of antigravity.finish()) {
          const slot = locate(entry.record.timestamp);

          if (slot === undefined || totalTokens(entry.record.tokens) === 0) continue;

          for (const duplicateSource of entry.duplicateSources)
            sourceDuplicates[duplicateSource]?.();

          const id = `${entry.record.provider}:${entry.record.id}`;

          if (seen.has(id)) continue;
          seen.add(id);
          collect(entry.record, yield* projects.resolve(entry.record, entry.fixedProject), slot);
        }

        yield* projects.flush();

        return coverage.map((summarize) => summarize());
      });

      const report = Effect.fn("Ledger.report")(function* (
        input: ReportRequestInput,
        onWarning?: WarningSink,
        onMissingPrice?: OnMissingPrice,
      ) {
        const decoded = yield* decode(input);

        // A local report warns about unreadable attribution state rather than stopping.
        const request: Types.Mutable<ReportRequest> = { ...decoded };

        if (decoded.repositoryHistory !== undefined)
          request.repositoryHistory = { ...decoded.repositoryHistory, required: false };

        if (decoded.t3Code !== undefined) request.t3Code = { ...decoded.t3Code, required: false };

        const window = dayWindow(request.since, request.until, request.timeZone);
        const rows = new Map<string, ReportRow>();

        // No billing hints are read here, so a Copilot request routed to a ChatGPT plan is
        // priced as Copilot-paid, with Copilot's rate card.
        const coverage = yield* scan(
          request,
          window,
          window.dayOf,
          (record, { project }, day) => {
            const key = JSON.stringify([project, day, record.provider, record.model]);
            const { usd, base } = priceRecord(record, request.pricing, onMissingPrice);

            rows.set(key, {
              project,
              day,
              provider: record.provider,
              model: record.model,
              pricePerMillion: base,
              ...addUsage(rows.get(key), record.tokens, usd),
            });
          },
          undefined,
          onWarning,
        );

        return yield* UsageReport.makeEffect({
          version: 2,
          since: request.since,
          until: request.until,
          timeZone: request.timeZone.id,
          currency: "USD",
          costBasis: "api-equivalent",
          pricing: provenance(request.pricing),
          rows: [...rows.values()].toSorted(
            (a, b) =>
              a.project.localeCompare(b.project) ||
              a.day.localeCompare(b.day) ||
              a.provider.localeCompare(b.provider) ||
              a.model.localeCompare(b.model),
          ),
          coverage,
        }).pipe(
          Effect.mapError(
            (error) =>
              new InvalidRequest({
                message: "Report data must satisfy the usage report contract.",
                cause: schemaCause("Ledger.report", error),
              }),
          ),
        );
      });

      const payloadFrom = Effect.fn("Ledger.payloadFrom")(function* (
        input: ReportRequestInput,
        clientInput: SyncClientInput,
        history: boolean,
        onWarning?: WarningSink,
        onMissingPrice?: OnMissingPrice,
      ) {
        const request = yield* decode(input);

        const client = yield* Schema.decodeEffect(SyncClient)(clientInput).pipe(
          Effect.mapError(
            (error) =>
              new InvalidRequest({
                message: "Expected a machine UUID and label and a client version.",
                cause: schemaCause("Ledger.payloadFrom.client", error),
              }),
          ),
        );

        // Local midnights are not whole UTC hours in every zone; widen so hours are never split.
        const requested = hourRange(dayWindow(request.since, request.until, request.timeZone));
        // A history opens every file however old, and its window is settled afterwards.
        const from = history ? Math.min(historyFloor, requested.start) : requested.start;
        const buckets = sessionBuckets(request.pricing, onMissingPrice);
        const hints = planHints();
        let earliest = requested.start;
        // Taken before reading, so the payload holds every record written before it. The server
        // refuses an upload whose snapshot is older than the last it applied from this machine.
        const snapshotAt = yield* Clock.currentTimeMillis;

        const coverage = yield* scan(
          request,
          { start: from, end: requested.end },
          (timestamp) => (timestamp >= from && timestamp < requested.end ? timestamp : undefined),
          (record, attribution, timestamp) => {
            earliest = Math.min(earliest, timestamp);
            buckets.add(record, uploadedProject(attribution));
          },
          (plan) => {
            earliest = Math.min(earliest, plan.timestamp);
            hints.add(plan);
          },
          onWarning,
        );

        const since =
          earliest < requested.start
            ? DateTime.formatIsoDate(
                DateTime.setZone(DateTime.makeUnsafe(earliest), request.timeZone),
              )
            : request.since;

        const window =
          since === request.since
            ? requested
            : hourRange(dayWindow(since, request.until, request.timeZone));

        const summary = providerCoverage(coverage);
        const replaced = replacedProviders(summary);
        const uploadedBuckets = buckets.finish().filter((bucket) => replaced.has(bucket.provider));

        const payload = yield* SyncPayload.makeEffect({
          version: payloadVersion(uploadedBuckets),
          machine: client.machine,
          clientVersion: client.version,
          timeZone: request.timeZone.id,
          window: {
            start: DateTime.formatIso(DateTime.makeUnsafe(window.start)),
            end: DateTime.formatIso(DateTime.makeUnsafe(window.end)),
          },
          currency: "USD",
          costBasis: "api-equivalent",
          pricing: provenance(request.pricing),
          // Unread history must not replace stored usage with less; drop those providers.
          buckets: uploadedBuckets,
          coverage: summary,
          providerHints: hints.finish().filter((hint) => replaced.has(hint.provider)),
          snapshotAt: DateTime.formatIso(DateTime.makeUnsafe(snapshotAt)),
        }).pipe(
          Effect.mapError(
            (error) =>
              new InvalidRequest({
                message: "Report data must satisfy the sync payload contract.",
                cause: schemaCause("Ledger.payloadFrom.payload", error),
              }),
          ),
        );

        return { payload, since };
      });

      const repriceBuckets = Effect.fn("Ledger.repriceBuckets")(function* (
        input: ReportRequestInput,
        provider: Provider,
        range: InstantRange,
      ) {
        const request = yield* decode(input);
        const hours = hourRange(range);

        if (hours.start !== range.start || hours.end !== range.end || range.start >= range.end)
          return yield* new InvalidRequest({ message: "Expected a range of whole UTC hours." });

        const buckets = sessionBuckets(request.pricing);

        const coverage = yield* scan(
          { ...request, sources: request.sources.filter((source) => source.provider === provider) },
          range,
          (timestamp) =>
            timestamp >= range.start && timestamp < range.end ? timestamp : undefined,
          (record, attribution) => buckets.add(record, uploadedProject(attribution)),
          // Plan hints are not repriced. Noticing them still makes the scan read billing hints,
          // as an upload's does, so each request keeps the payer its stored bucket has.
          () => undefined,
        );

        const summary = providerCoverage(coverage).find((entry) => entry.provider === provider) ?? {
          provider,
          status: "missing",
          files: 0,
          filesBeforeWindow: 0,
          unreadable: 0,
          malformedLines: 0,
          skippedRecords: 0,
          duplicates: 0,
        };

        return {
          buckets: replacedProviders([summary]).has(provider) ? buckets.finish() : [],
          coverage: summary,
        } satisfies RepriceScan;
      });

      return Ledger.of({
        report,
        syncPayload: (request, client, onWarning, onMissingPrice) =>
          Effect.map(
            payloadFrom(request, client, false, onWarning, onMissingPrice),
            ({ payload }) => payload,
          ),
        historyPayload: (request, client, onWarning, onMissingPrice) =>
          payloadFrom(request, client, true, onWarning, onMissingPrice),
        repriceBuckets,
      });
    }),
  );
}

/** The project an upload names: usage attributed only to a local path is `unattributed`. */
function uploadedProject(attribution: Attribution): string {
  return attribution.shareable ? attribution.project : unattributed;
}

/** A price book's provenance, without its rates, for reports and sync payloads. */
function provenance(pricing: PriceBook) {
  const { status, fetchedAt, source } = pricing;

  return pricing.basis === undefined
    ? { status, fetchedAt, source }
    : { status, fetchedAt, source, basis: pricing.basis };
}

function acceptsFile(path: Path.Path, source: Source, file: string): boolean {
  if (source.provider === "antigravity") {
    const name = path.basename(file);

    if (name === "conversation_summaries.db") return false;

    if (source.path === file) return true;

    return name.endsWith(".db");
  }

  if (source.path === file) return true;

  if (source.provider === "grok")
    return file.endsWith("/updates.jsonl") || file.endsWith("\\updates.jsonl");

  if (source.provider === "opencode")
    return (
      opencodeFile(path, file) !== "database" || opencodeDatabaseName.test(path.basename(file))
    );

  // A session's folder holds its event log beside files the session wrote.
  if (source.provider === "copilot")
    return insideSession(file)
      ? isSessionEvents(file)
      : file.endsWith(".jsonl") || file.endsWith(".db");

  return file.endsWith(".jsonl");
}

/**
 * What an OpenCode file holds, by its name wherever it lies: `msg_*.json` is a legacy message,
 * `ses_*.json` a legacy session, and any other file a source names, such as an `OPENCODE_DB`
 * override with any extension, is opened as SQLite. A database is never read as text, and one
 * that cannot be opened is unreadable history. Under a source, other databases are read only
 * by OpenCode's own names.
 */
function opencodeFile(path: Path.Path, file: string): OpencodeFile {
  const name = path.basename(file);

  if (!name.endsWith(".json")) return "database";

  return name.startsWith("msg_") ? "message" : name.startsWith("ses_") ? "session" : "database";
}

/**
 * Directories beside OpenCode's history that never hold it: file snapshots, logs, cloned
 * repositories, and binaries, often gigabytes, and legacy parts, diffs, shares, and to-do lists,
 * some named after their session like its legacy session files.
 */
const opencodeElsewhere = new Set([
  "bin",
  "log",
  "part",
  "repos",
  "session_diff",
  "session_share",
  "share",
  "shell",
  "snapshot",
  "todo",
  "tool-output",
]);

/** Directories beside Antigravity's `conversations/` store that never hold conversation DBs. */
const antigravityElsewhere = new Set([
  "annotations",
  "bin",
  "brain",
  "builtin",
  "cache",
  "crashes",
  "global_skills",
  "implicit",
  "knowledge",
  "log",
  "mcp",
  "persistent_terminals",
  "presence",
  "skills",
  "updater",
]);

/** Whether a directory under a source can hold its history. */
function descends(path: Path.Path, source: Source, directory: string): boolean {
  if (directory === source.path) return true;

  if (source.provider === "copilot") return !insideSession(directory);

  if (source.provider === "antigravity") return !antigravityElsewhere.has(path.basename(directory));

  return source.provider !== "opencode" || !opencodeElsewhere.has(path.basename(directory));
}

/**
 * Whether a file found under a source directory was last modified before `cutoff`, and so holds
 * no later usage. A file named as the source itself is always read. So is every Copilot export: a
 * request takes its repository and cache details from spans in other files, and a live SQLite
 * database keeps new rows in its write-ahead log without touching its own modification time,
 * as OpenCode's and Antigravity's databases do. Antigravity databases are also always opened so
 * cross-file model ID learning and cross-root deduplication see every conversation. A Copilot
 * session's event log stands alone and is only appended to, so it settles like any other.
 * OpenCode's legacy session files are small and always read, since a fork's copies are known by
 * when their session began; its message files are rewritten only while their request runs.
 */
function settledBefore(
  path: Path.Path,
  source: Source,
  file: string,
  info: FileSystem.File.Info,
  cutoff: number,
): boolean {
  if (
    source.path === file ||
    source.provider === "antigravity" ||
    (source.provider === "copilot" && !isSessionEvents(file)) ||
    (source.provider === "opencode" && opencodeFile(path, file) !== "message")
  )
    return false;

  return Option.isSome(info.mtime) && info.mtime.value.getTime() < cutoff;
}
