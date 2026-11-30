import { type SafeCause, safeCause, schemaCause } from "@token-ledger/core/errors";
import type { PricingBasis } from "@token-ledger/core/model";
import { MachineId, RepricePayload, SyncPayload } from "@token-ledger/core/sync";
import {
  type Cause,
  type Duration,
  Effect,
  Option,
  Predicate,
  type Redacted,
  Schedule,
  Schema,
} from "effect";
import {
  FetchHttpClient,
  HttpClient,
  type HttpClientError,
  HttpClientRequest,
  HttpClientResponse,
} from "effect/http";

/** Allowlisted HTTP/timeout failure metadata; never carries request headers, tokens, or raw causes. */
function httpCause(
  operation: string,
  error: HttpClientError.HttpClientError | Cause.TimeoutError,
): SafeCause {
  if (Predicate.isTagged(error, "TimeoutError")) {
    return { operation, kind: "TimeoutError" };
  }

  const base = {
    operation,
    kind: "HttpClientError",
    reason: error.reason._tag,
  };

  return error.response === undefined ? base : { ...base, status: error.response.status };
}

/** The server was unreachable, too slow, or temporarily failing after retries; a later run may succeed. */
export class SyncUnreachable extends Schema.TaggedError<SyncUnreachable>()(
  "@token-ledger/cli/SyncUnreachable",
  {
    message: Schema.String,
    cause: Schema.optionalKey(Schema.Defect()),
  },
) {}

/** The server refused the API token (401) or this machine for this user (403). */
export class SyncUnauthorized extends Schema.TaggedError<SyncUnauthorized>()(
  "@token-ledger/cli/SyncUnauthorized",
  {
    status: Schema.Finite,
    message: Schema.String,
  },
) {}

/** The server and client need compatible payload versions. */
export class SyncUnsupportedVersion extends Schema.TaggedError<SyncUnsupportedVersion>()(
  "@token-ledger/cli/SyncUnsupportedVersion",
  {
    message: Schema.String,
  },
) {}

/**
 * The server already applied an upload from this machine whose scan began later (409), so this
 * one's older snapshot was not stored. The newer upload may cover another window or tools.
 */
export class SyncSuperseded extends Schema.TaggedError<SyncSuperseded>()(
  "@token-ledger/cli/SyncSuperseded",
  {
    message: Schema.String,
  },
) {}

/** The server rejected the payload or failed to store it. */
export class SyncRejected extends Schema.TaggedError<SyncRejected>()(
  "@token-ledger/cli/SyncRejected",
  {
    status: Schema.Finite,
    message: Schema.String,
    cause: Schema.optionalKey(Schema.Defect()),
  },
) {}

const Acknowledgement = Schema.Struct({ storedBuckets: Schema.Natural });

/** toki2's list of the caller's machines; the fields beside `machines` tell it from a stand-in. */
const MachineList = Schema.Struct({
  staleAfterDays: Schema.Finite,
  from: Schema.String,
  to: Schema.String,
  machines: Schema.Array(Schema.Struct({ machineId: MachineId })),
});

/** `path` under the server's base URL, whose own path may or may not end in a slash. */
function endpoint(server: URL, path: string) {
  const base = new URL(server);

  base.pathname = base.pathname.endsWith("/") ? base.pathname : `${base.pathname}/`;

  return new URL(path, base);
}

const VersionRejection = Schema.Struct({ supportedVersions: Schema.Array(Schema.Int) });

const readResponse = Effect.fn("Sync.readResponse")(function* (
  response: HttpClientResponse.HttpClientResponse,
  version: SyncPayload["version"],
) {
  const status = response.status;

  if (status >= 200 && status < 300)
    return yield* HttpClientResponse.schemaBodyJson(Acknowledgement)(response).pipe(
      Effect.map((acknowledgement) => Option.some(acknowledgement.storedBuckets)),
      Effect.catchTag(["HttpClientError", "SchemaError"], (error) =>
        Effect.logDebug(
          "Upload acknowledgement omitted or unreadable",
          Schema.isSchemaError(error)
            ? schemaCause("Sync.readResponse.acknowledgement", error)
            : httpCause("Sync.readResponse.acknowledgement", error),
        ).pipe(Effect.as(Option.none<number>())),
      ),
    );

  if (status >= 500 || status === 408 || status === 429)
    return yield* new SyncUnreachable({
      message: `The server is temporarily unavailable (${status}); try again later.`,
      cause: safeCause({ operation: "Sync.upload", kind: "HttpStatus", status }),
    });

  if (status === 401)
    return yield* new SyncUnauthorized({
      status,
      message: "The server rejected the API token; create a new one in toki2.",
    });

  if (status === 403)
    return yield* new SyncUnauthorized({
      status,
      message: "This API token may not upload for this machine ID.",
    });

  if (status === 409)
    return yield* new SyncSuperseded({
      message:
        "Not stored: superseded by a newer sync from this machine. Run sync again to send this window; if every sync says this, check this machine's clock.",
    });

  if (status === 422) {
    const rejection = yield* HttpClientResponse.schemaBodyJson(VersionRejection)(response).pipe(
      Effect.mapError(
        (error) =>
          new SyncRejected({
            status,
            message: `The server rejected the upload (${status}).`,
            cause: Schema.isSchemaError(error)
              ? schemaCause("Sync.readResponse.versionRejection", error)
              : httpCause("Sync.readResponse.versionRejection", error),
          }),
      ),
    );

    if (rejection.supportedVersions.includes(version))
      return yield* new SyncRejected({
        status,
        message: `The server rejected the upload (${status}).`,
      });

    return yield* new SyncUnsupportedVersion({
      message: `The server accepts payload versions ${rejection.supportedVersions.join(", ") || "none"}, not ${version}; update Toki or use a compatible token-ledger version.`,
    });
  }

  return yield* new SyncRejected({
    status,
    message: `The server rejected the upload (${status}).`,
  });
});

/**
 * PUTs a payload to toki2 and returns the number of buckets it stored, when reported. Each
 * attempt owns its response and has a timeout covering both headers and body. The server
 * replaces the payload's window, so retrying transient failures is safe; refusals, a
 * superseded snapshot included, are final. Errors never contain the token.
 */
export const upload = Effect.fn("Sync.upload")(function* (
  server: URL,
  token: Redacted.Redacted<string>,
  payload: SyncPayload,
) {
  yield* Effect.annotateCurrentSpan({
    payloadVersion: payload.version,
    bucketCount: payload.buckets.length,
  });

  const client = (yield* HttpClient.HttpClient).pipe(HttpClient.withScope);
  const url = endpoint(server, `ai-usage/machines/${payload.machine.id}/usage`);

  const request = yield* HttpClientRequest.put(url).pipe(
    HttpClientRequest.bearerToken(token),
    HttpClientRequest.acceptJson,
    HttpClientRequest.schemaBodyJson(SyncPayload)(payload),
    Effect.orDie,
  );

  return yield* client.execute(request).pipe(
    Effect.flatMap((response) => readResponse(response, payload.version)),
    Effect.scoped,
    Effect.timeout("60 seconds"),
    Effect.catchTag(
      ["HttpClientError", "TimeoutError"],
      (error) =>
        new SyncUnreachable({
          message: `Cannot reach ${url.origin}; try again later.`,
          cause: httpCause("Sync.upload", error),
        }),
    ),
    Effect.tapError((error) =>
      Predicate.isTagged(error, "@token-ledger/cli/SyncUnreachable")
        ? Effect.logDebug("Upload attempt failed", { cause: error.cause })
        : Effect.void,
    ),
    Effect.retry({
      while: Predicate.isTagged("@token-ledger/cli/SyncUnreachable"),
      schedule: Schedule.exponential("2 seconds"),
      times: 3,
    }),
  );
});

/**
 * Whether the server has stored an upload from the machine `id`. The server registers a machine
 * in the transaction that stores its first upload, so one it does not list has nothing a long
 * window could replace.
 *
 * Fails with `SyncUnreachable` whenever the answer is not plainly the server's own: any status
 * but 200, a redirect, or a document that is not its machine list. The caller must then assume
 * the machine has uploaded.
 */
export const hasUploaded = Effect.fn("Sync.hasUploaded")(function* (
  server: URL,
  token: Redacted.Redacted<string>,
  id: MachineId,
) {
  const client = (yield* HttpClient.HttpClient).pipe(HttpClient.withScope);
  const url = endpoint(server, "ai-usage/machines");
  const message = `Could not ask ${url.origin} whether this machine has uploaded before.`;

  return yield* client
    .execute(
      HttpClientRequest.get(url).pipe(
        HttpClientRequest.bearerToken(token),
        HttpClientRequest.acceptJson,
      ),
    )
    .pipe(
      Effect.filterOrFail(
        (response) => response.status === 200,
        (response) =>
          new SyncUnreachable({
            message,
            cause: safeCause({
              operation: "Sync.hasUploaded",
              kind: "HttpStatus",
              status: response.status,
            }),
          }),
      ),
      Effect.flatMap(HttpClientResponse.schemaBodyJson(MachineList)),
      Effect.map(({ machines }) =>
        machines.some((machine) => machine.machineId.toLowerCase() === id.toLowerCase()),
      ),
      Effect.scoped,
      Effect.timeout("20 seconds"),
      // Another host's answer says nothing about what this server holds.
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
      Effect.mapError((error) => {
        if (Predicate.isTagged(error, "@token-ledger/cli/SyncUnreachable")) return error;

        return new SyncUnreachable({
          message,
          cause: Schema.isSchemaError(error)
            ? schemaCause("Sync.hasUploaded", error)
            : httpCause("Sync.hasUploaded", error),
        });
      }),
    );
});

/**
 * Repricing could not finish in this run: the server was unreachable, too slow, or temporarily
 * failing after retries. The next sync asks again.
 */
export class RepricingUnavailable extends Schema.TaggedError<RepricingUnavailable>()(
  "@token-ledger/cli/RepricingUnavailable",
  {
    message: Schema.String,
    cause: Schema.optionalKey(Schema.Defect()),
  },
) {}

/**
 * The server refused a repricing request, or answered with something other than its own reply,
 * as a server without repricing does (404). Sending it again in this run cannot succeed.
 */
export class RepricingRefused extends Schema.TaggedError<RepricingRefused>()(
  "@token-ledger/cli/RepricingRefused",
  {
    status: Schema.Finite,
    message: Schema.String,
    cause: Schema.optionalKey(Schema.Defect()),
  },
) {}

/**
 * toki2's answer to which of a machine's stored usage another pricing basis priced. Per
 * provider with stored usage: the earliest such hour from the reprice `floor` on (`from`, or
 * `null` when there is none), and how many such buckets it stores. A provider this client does
 * not know stays text, so a newer server's providers do not hide the rest.
 */
export const RepricingStatus = Schema.Struct({
  floor: Schema.DateTimeUtcFromString,
  providers: Schema.Array(
    Schema.Struct({
      provider: Schema.String,
      from: Schema.NullOr(Schema.DateTimeUtcFromString),
      staleBuckets: Schema.Natural,
    }),
  ),
});

/** Stored usage to reprice, per provider. */
export interface RepricingStatus extends Schema.Schema.Type<typeof RepricingStatus> {}

/**
 * What a reprice request changed: stored buckets that took the new cost, also when it was
 * equal already (`updated`); buckets from the floor on that matched none (`unmatched`); and
 * buckets before the floor, which are never repriced (`beforeFloor`).
 */
export const RepricingReceipt = Schema.Struct({
  updated: Schema.Natural,
  unmatched: Schema.Natural,
  beforeFloor: Schema.Natural,
});

/** The server's count of one reprice request's buckets. */
export interface RepricingReceipt extends Schema.Schema.Type<typeof RepricingReceipt> {}

/** Decodes a 2xx reply, and classifies every other status as transient or refused. */
const repricingAnswer = Effect.fn("Sync.repricingAnswer")(function* <A>(
  response: HttpClientResponse.HttpClientResponse,
  decode: (
    response: HttpClientResponse.HttpClientResponse,
  ) => Effect.Effect<A, HttpClientError.HttpClientError | Schema.SchemaError>,
) {
  const status = response.status;

  if (status >= 200 && status < 300)
    return yield* decode(response).pipe(
      Effect.mapError(
        (error) =>
          new RepricingRefused({
            status,
            message: "The server's reply was not understood.",
            cause: Schema.isSchemaError(error)
              ? schemaCause("Sync.repricingAnswer", error)
              : httpCause("Sync.repricingAnswer", error),
          }),
      ),
    );

  if (status >= 500 || status === 408 || status === 429)
    return yield* new RepricingUnavailable({
      message: `The server is temporarily unavailable (${status}).`,
      cause: safeCause({ operation: "Sync.repricing", kind: "HttpStatus", status }),
    });

  if (status === 401)
    return yield* new RepricingRefused({
      status,
      message: "The server rejected the API token.",
    });

  if (status === 403)
    return yield* new RepricingRefused({
      status,
      message: "This API token may not reprice for this machine ID.",
    });

  if (status === 404)
    return yield* new RepricingRefused({
      status,
      message: "The server does not offer repricing; it may need an update.",
    });

  return yield* new RepricingRefused({
    status,
    message: `The server refused the request (${status}).`,
  });
});

/**
 * Sends a repricing request to `server`, with one timeout covering headers and body per
 * attempt. Transient failures are retried as an upload's are, re-sending the identical
 * request; refusals are final.
 */
function exchange<A>(
  server: URL,
  request: HttpClientRequest.HttpClientRequest,
  decode: (
    response: HttpClientResponse.HttpClientResponse,
  ) => Effect.Effect<A, HttpClientError.HttpClientError | Schema.SchemaError>,
  timeout: Duration.Input,
) {
  return Effect.gen(function* () {
    const client = (yield* HttpClient.HttpClient).pipe(HttpClient.withScope);

    return yield* client.execute(request).pipe(
      Effect.flatMap((response) => repricingAnswer(response, decode)),
      Effect.scoped,
      Effect.timeout(timeout),
      Effect.catchTag(
        ["HttpClientError", "TimeoutError"],
        (error) =>
          new RepricingUnavailable({
            message: `Cannot reach ${server.origin}.`,
            cause: httpCause("Sync.repricing", error),
          }),
      ),
      Effect.tapError((error) =>
        Predicate.isTagged(error, "@token-ledger/cli/RepricingUnavailable")
          ? Effect.logDebug("Repricing request attempt failed", { cause: error.cause })
          : Effect.void,
      ),
      Effect.retry({
        while: Predicate.isTagged("@token-ledger/cli/RepricingUnavailable"),
        schedule: Schedule.exponential("2 seconds"),
        times: 3,
      }),
    );
  });
}

/**
 * Asks toki2 which of the machine's stored usage another pricing basis than `basis` priced,
 * per provider. Only the caller's own machine is described: an unknown machine has no
 * providers. Errors never contain the token.
 */
export const repricingStatus = Effect.fn("Sync.repricingStatus")(function* (
  server: URL,
  token: Redacted.Redacted<string>,
  machineId: MachineId,
  basis: PricingBasis,
) {
  return yield* exchange(
    server,
    HttpClientRequest.get(endpoint(server, `ai-usage/machines/${machineId}/repricing`)).pipe(
      HttpClientRequest.setUrlParam("basis", basis),
      HttpClientRequest.bearerToken(token),
      HttpClientRequest.acceptJson,
    ),
    HttpClientResponse.schemaBodyJson(RepricingStatus),
    "30 seconds",
  );
});

/**
 * POSTs new costs for buckets the server stores and returns its counts. The server changes
 * only costs of exactly matching buckets, so sending the same request again changes nothing
 * more, and retrying it is safe. Errors never contain the token.
 */
export const reprice = Effect.fn("Sync.reprice")(function* (
  server: URL,
  token: Redacted.Redacted<string>,
  machineId: MachineId,
  payload: RepricePayload,
) {
  yield* Effect.annotateCurrentSpan({ bucketCount: payload.buckets.length });

  const request = yield* HttpClientRequest.post(
    endpoint(server, `ai-usage/machines/${machineId}/repricing`),
  ).pipe(
    HttpClientRequest.bearerToken(token),
    HttpClientRequest.acceptJson,
    HttpClientRequest.schemaBodyJson(RepricePayload)(payload),
    Effect.orDie,
  );

  return yield* exchange(
    server,
    request,
    HttpClientResponse.schemaBodyJson(RepricingReceipt),
    "60 seconds",
  );
});
