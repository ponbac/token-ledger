import {
  type Cause,
  Option,
  type PlatformError,
  Predicate,
  Schema,
  type SchemaIssue,
} from "effect";
import type { HttpClientError } from "effect/http";

const SqliteErrorMeta = Schema.Struct({
  code: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[A-Z0-9_]{1,64}$/))),
  errcode: Schema.optionalKey(Schema.Int),
});

/** Allowlisted diagnostic fields stored in error causes; never carries credentials, paths, or payloads. */
export interface SafeCause {
  readonly operation: string;
  readonly kind: string;
  readonly reason?: string;
  readonly issue?: string;
  readonly status?: number;
  readonly code?: string;
  readonly errcode?: number;
}

/** Type-checked constructor for allowlisted inline error causes. */
export function safeCause(cause: SafeCause): SafeCause {
  return cause;
}

const decodeSqliteMeta = Schema.decodeUnknownOption(SqliteErrorMeta);

/** Safe cause projection for an Effect `PlatformError`. */
export function platformCause(operation: string, error: PlatformError.PlatformError): SafeCause {
  return {
    operation,
    kind: "PlatformError",
    reason: error.reason._tag,
  };
}

/** Safe cause projection for an Effect `SchemaError` or `SchemaIssue`, excluding raw invalid input payloads. */
export function schemaCause(
  operation: string,
  error: Schema.SchemaError | SchemaIssue.Issue,
): SafeCause {
  return {
    operation,
    kind: "SchemaError",
    issue: Schema.isSchemaError(error) ? error.issue._tag : error._tag,
  };
}

/** Safe cause projection for HTTP and timeout failures, excluding request headers, tokens, and raw causes. */
export function httpCause(
  operation: string,
  error: HttpClientError.HttpClientError | Cause.TimeoutError,
): SafeCause {
  if (Predicate.isTagged(error, "TimeoutError")) return { operation, kind: "TimeoutError" };

  const base = { operation, kind: "HttpClientError", reason: error.reason._tag };

  return error.response === undefined ? base : { ...base, status: error.response.status };
}

/** Safe cause projection for SQLite driver failures, excluding database-controlled messages or table names. */
export function sqliteCause(operation: string, cause: unknown): SafeCause {
  const meta = decodeSqliteMeta(cause);

  if (Option.isNone(meta)) return { operation, kind: "SqliteError" };

  const { code, errcode } = meta.value;

  if (code !== undefined && errcode !== undefined) {
    return { operation, kind: "SqliteError", code, errcode };
  }

  if (code !== undefined) return { operation, kind: "SqliteError", code };

  if (errcode !== undefined) return { operation, kind: "SqliteError", errcode };

  return { operation, kind: "SqliteError" };
}
