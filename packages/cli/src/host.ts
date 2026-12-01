import { homedir, hostname } from "node:os";

import { Context, Layer, Option } from "effect";

/** Host process and terminal facts captured once at CLI startup. */
export interface HostFacts {
  readonly platform: NodeJS.Platform;
  readonly home: string;
  readonly cwd: string;
  readonly execPath: string;
  readonly hostname: string;
  /** The real user, who ran the command. */
  readonly uid: Option.Option<number>;
  /** The user whose permissions the process has, and whose launchd domain it schedules in. */
  readonly effectiveUid: Option.Option<number>;
  readonly stdoutColumns: number;
  readonly stdoutHasColors: boolean;
  readonly stdinIsTTY: boolean;
}

/** Process-edge service providing OS, path, and terminal facts without ambient reads in workflows. */
export class HostEnvironment extends Context.Service<HostEnvironment, HostFacts>()(
  "@token-ledger/cli/HostEnvironment",
) {
  static readonly layer = Layer.sync(HostEnvironment, () => ({
    platform: process.platform,
    home: homedir(),
    cwd: process.cwd(),
    execPath: process.execPath,
    hostname: hostname(),
    uid: Option.fromUndefinedOr(process.getuid?.()),
    effectiveUid: Option.fromUndefinedOr(process.geteuid?.()),
    stdoutColumns: process.stdout.columns ?? 120,
    stdoutHasColors: Boolean(process.stdout.isTTY && process.stdout.hasColors()),
    stdinIsTTY: Boolean(process.stdin.isTTY),
  }));
}
