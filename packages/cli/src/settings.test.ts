import { NodeServices } from "@effect/platform-node";
import { assert, it } from "@effect/vitest";
import {
  ConfigProvider,
  Deferred,
  Effect,
  Fiber,
  FileSystem,
  Layer,
  Logger,
  Option,
  Path,
  Redacted,
  References,
  Result,
  Schema,
} from "effect";

import { HostEnvironment, type HostFacts } from "./host.ts";
import {
  ServerUrl,
  SettingsError,
  loadMachine,
  loadRepricing,
  loadSyncSettings,
  saveSyncSettings,
  settingsDirectory,
} from "./settings.ts";

const testLayer = Layer.mergeAll(NodeServices.layer, HostEnvironment.layer);

it.effect("keeps one machine identity, honors edited labels, and never replaces a bad file", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = path.join(yield* fs.makeTempDirectoryScoped(), "token-ledger");
    const file = path.join(directory, "machine.json");

    const created = yield* loadMachine(directory);
    assert.deepStrictEqual(yield* loadMachine(directory), created);

    yield* fs.writeFileString(file, JSON.stringify({ ...created, label: "renamed" }));
    assert.deepStrictEqual(yield* loadMachine(directory), { ...created, label: "renamed" });

    yield* fs.writeFileString(file, "{");
    assert.isTrue(Result.isFailure(yield* loadMachine(directory).pipe(Effect.result)));
    assert.strictEqual(yield* fs.readFileString(file), "{");
  }).pipe(Effect.provide(testLayer)),
);

it.effect("concurrent first runs publish complete identities and adopt the winner", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = path.join(yield* fs.makeTempDirectoryScoped(), "token-ledger");
    const opened = yield* Deferred.make<void>();
    const resume = yield* Deferred.make<void>();

    const delayed: FileSystem.FileSystem = {
      ...fs,
      writeFileString: (file, contents, options) =>
        Effect.gen(function* () {
          const handle = yield* fs.open(file, options);
          yield* Deferred.succeed(opened, undefined);
          yield* Deferred.await(resume);
          yield* handle.writeAll(new TextEncoder().encode(contents));
        }).pipe(Effect.scoped),
    };

    const first = yield* loadMachine(directory).pipe(
      Effect.provideService(FileSystem.FileSystem, delayed),
      Effect.result,
      Effect.forkChild,
    );

    yield* Deferred.await(opened);
    const second = yield* loadMachine(directory).pipe(Effect.result);
    yield* Deferred.succeed(resume, undefined);
    const original = yield* Fiber.join(first);

    assert.isTrue(Result.isSuccess(second));
    assert.deepStrictEqual(original, second);
    assert.deepStrictEqual(yield* fs.readDirectory(directory), ["machine.json"]);
  }).pipe(Effect.provide(testLayer)),
);

it.effect("saves the server and token privately, replacing what was there", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = path.join(yield* fs.makeTempDirectoryScoped(), "token-ledger");

    yield* fs.makeDirectory(directory);
    yield* fs.writeFileString(path.join(directory, "sync.json"), "{", { mode: 0o644 });

    const file = yield* saveSyncSettings(
      directory,
      new URL("https://toki.example/api"),
      Redacted.make("toki_fixture"),
    );

    const saved = yield* loadSyncSettings(directory);

    assert.strictEqual(saved.server?.href, "https://toki.example/api");
    assert.deepStrictEqual(
      Option.map(Option.fromUndefinedOr(saved.token), Redacted.value),
      Option.some("toki_fixture"),
    );
    assert.deepStrictEqual(yield* fs.readDirectory(directory), ["sync.json"]);

    if (process.platform !== "win32")
      assert.strictEqual((yield* fs.stat(file)).mode & 0o777, 0o600);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it("only accepts servers that keep the token off plain HTTP networks", () => {
  const decode = Schema.decodeUnknownResult(ServerUrl);

  for (const url of ["https://toki.example/api", "http://localhost:3000", "http://127.0.0.1:8080"])
    assert.isTrue(Result.isSuccess(decode(url)), url);

  for (const url of ["http://toki.example", "ftp://toki.example", "not a url"])
    assert.isTrue(Result.isFailure(decode(url)), url);
});

it.effect("carries allowlisted SettingsError cause without exposing sync.json token contents", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = path.join(yield* fs.makeTempDirectoryScoped(), "token-ledger");
    const sentinel = "SENTINEL_SYNC_JSON_TOKEN_98765";

    yield* fs.makeDirectory(directory);
    yield* fs.writeFileString(
      path.join(directory, "sync.json"),
      JSON.stringify({ server: "http://insecure.example", token: sentinel }),
    );

    const failure = yield* loadSyncSettings(directory).pipe(Effect.flip);
    assert.strictEqual(failure._tag, "@token-ledger/cli/SettingsError");
    assert.deepStrictEqual(failure.cause, {
      operation: "Settings.loadSync.decode",
      kind: "SchemaError",
      issue: "Composite",
    });
    assert.notInclude(JSON.stringify(Schema.encodeSync(SettingsError)(failure)), sentinel);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("returns empty repricing silently when absent and logs at debug when corrupt", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = path.join(yield* fs.makeTempDirectoryScoped(), "token-ledger");
    const logged: Array<{ readonly logLevel: string; readonly message: string }> = [];

    const capture = Layer.mergeAll(
      NodeServices.layer,
      Logger.layer([
        Logger.make(({ logLevel, message }) => {
          logged.push({ logLevel, message: String(message) });
        }),
      ]),
      Layer.succeed(References.MinimumLogLevel, "Debug"),
    );

    yield* fs.makeDirectory(directory);

    const missing = yield* loadRepricing(directory).pipe(Effect.provide(capture));
    assert.deepStrictEqual(missing, []);
    assert.deepStrictEqual(logged, []);

    yield* fs.writeFileString(path.join(directory, "repricing.json"), "{corrupt");

    const corrupt = yield* loadRepricing(directory).pipe(Effect.provide(capture));
    assert.deepStrictEqual(corrupt, []);
    assert.isAtLeast(logged.length, 1);
    assert.strictEqual(logged[0]?.logLevel, "Debug");
    assert.include(logged[0]?.message ?? "", "repricing.json");
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("derives settingsDirectory and default machine label from HostEnvironment", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = path.join(yield* fs.makeTempDirectoryScoped(), "token-ledger");

    const host = (platform: NodeJS.Platform, hostName = "workstation"): HostFacts => ({
      platform,
      home: "/fake/home",
      cwd: "/fake/cwd",
      execPath: "/fake/bin/node",
      hostname: hostName,
      uid: Option.some(1000),
      effectiveUid: Option.some(1000),
      stdoutColumns: 120,
      stdoutHasColors: false,
      stdinIsTTY: false,
    });

    const emptyEnv = ConfigProvider.fromEnv({ env: {} });

    const macDir = yield* settingsDirectory.pipe(
      Effect.provideService(HostEnvironment, host("darwin")),
      Effect.provideService(ConfigProvider.ConfigProvider, emptyEnv),
    );

    assert.strictEqual(
      macDir,
      path.join("/fake/home", "Library", "Application Support", "token-ledger"),
    );

    const linuxDir = yield* settingsDirectory.pipe(
      Effect.provideService(HostEnvironment, host("linux")),
      Effect.provideService(ConfigProvider.ConfigProvider, emptyEnv),
    );

    assert.strictEqual(linuxDir, path.join("/fake/home", ".config", "token-ledger"));

    const winDir = yield* settingsDirectory.pipe(
      Effect.provideService(HostEnvironment, host("win32")),
      Effect.provideService(ConfigProvider.ConfigProvider, emptyEnv),
    );

    assert.strictEqual(winDir, path.join("/fake/home", "AppData", "Roaming", "token-ledger"));

    const machine = yield* loadMachine(directory).pipe(
      Effect.provideService(HostEnvironment, host("linux", "injected-host")),
    );

    assert.strictEqual(machine.label, "injected-host");
  }).pipe(Effect.provide(NodeServices.layer)),
);
