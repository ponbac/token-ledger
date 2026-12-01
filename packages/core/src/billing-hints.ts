import { Effect, FileSystem, Path, Predicate, Result, Schema } from "effect";
import { platformCause, schemaCause } from "./errors.ts";

/** Hint failures preserve stored Copilot usage without exposing local log contents. */
export class BillingHintsError extends Schema.TaggedError<BillingHintsError>()(
  "@token-ledger/core/BillingHintsError",
  {
    message: Schema.String,
    cause: Schema.optionalKey(Schema.Defect()),
  },
) {}

/** Incoming proxy X-Request-Id used to correlate Copilot requests with ChatGPT routing hints. */
export const RequestId = Schema.NonEmptyString.pipe(Schema.brand("RequestId"));

/** Incoming proxy request identifier, distinct from Copilot's composite record IDs. */
export type RequestId = typeof RequestId.Type;

const Hint = Schema.fromJsonString(
  Schema.Struct({
    requestId: RequestId,
    billingProvider: Schema.Literal("codex"),
    authMode: Schema.Literal("chatgpt"),
    repository: Schema.optionalKey(Schema.NonEmptyString),
  }),
);

/** What the proxy knows about one ChatGPT-routed request. */
export interface ChatgptRequest {
  /** The Git remote the request's workspace works in, when the proxy could tell. */
  readonly repository: string | null;
}

/**
 * ChatGPT-routed requests by exact incoming X-Request-Id, local only; no upstream response IDs
 * or model inference. Rows naming different repositories for one request keep none.
 */
export const readBillingHints = Effect.fn("BillingHints.read")(function* (location: {
  readonly directory: string;
  readonly required: boolean;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const entries = yield* fs.readDirectory(location.directory).pipe(Effect.result);

  if (Result.isFailure(entries)) {
    if (!location.required && Predicate.isTagged(entries.failure.reason, "NotFound"))
      return new Map<RequestId, ChatgptRequest>();

    return yield* new BillingHintsError({
      message: "Cannot read the billing hints directory.",
      cause: platformCause("BillingHints.readDirectory", entries.failure),
    });
  }

  const repositories = new Map<RequestId, Set<string>>();

  for (const entry of entries.success.toSorted()) {
    if (!entry.endsWith(".jsonl")) continue;

    const contents = yield* fs.readFileString(path.join(location.directory, entry)).pipe(
      Effect.mapError(
        (error) =>
          new BillingHintsError({
            message: `Cannot read ${JSON.stringify(entry)}.`,
            cause: platformCause("BillingHints.readFile", error),
          }),
      ),
    );

    let lineNumber = 0;

    for (const line of contents.split("\n")) {
      lineNumber++;

      if (!line.trim()) continue;

      // A partial append fails only Copilot for this sync. If telemetry precedes its
      // complete hint, the next sync repairs the route by replacing the same window.
      const hint = yield* Schema.decodeEffect(Hint)(line).pipe(
        Effect.mapError(
          (error) =>
            new BillingHintsError({
              message: `Invalid row in ${JSON.stringify(entry)} at line ${lineNumber}.`,
              cause: schemaCause("BillingHints.decodeRow", error),
            }),
        ),
      );

      const named = repositories.get(hint.requestId) ?? new Set<string>();

      if (hint.repository !== undefined) named.add(hint.repository);
      repositories.set(hint.requestId, named);
    }
  }

  return new Map(
    [...repositories].map(([requestId, named]): [RequestId, ChatgptRequest] => [
      requestId,
      { repository: named.size === 1 ? ([...named][0] ?? null) : null },
    ]),
  );
});
