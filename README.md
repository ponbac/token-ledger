# Token Ledger

Local token consumption and estimated API cost, grouped by project across coding agents.

An Effect v4 core reads provider histories and produces structured reports. An Effect
CLI handles discovery, configuration, and terminal/CSV/JSON output. You do not need
T3 Code, provider API keys, or a company dashboard to use it.

**Dollar figures are API-equivalent estimates, not subscription expenses.** Requests
GitHub Copilot paid for are priced at Copilot's own AI credit rates. Reports keep input,
cache-read, cache-write, and output tokens separate. Unknown model or cache prices stay
unknown; the known subtotal remains available.

## Quick start

Requires **Node.js 24 or newer**. Run without cloning or building:

```sh
npx @ponbac/token-ledger@latest report --provider copilot
pnpx @ponbac/token-ledger@latest report --provider copilot
bunx @ponbac/token-ledger@latest report --provider copilot
```

These are equivalent alternatives; choose the package manager you already use.
The npm package contains a bundled CLI with no runtime dependencies or install
scripts. `bunx` uses the Node shebang, so Node 24+ is still required.

The default window is the current calendar month through today. `--since` and
`--until` are inclusive local calendar days in the system time zone; select another
IANA zone with `--time-zone`, such as `--time-zone Europe/Stockholm`. Days follow
daylight saving time, so a day can last 23 or 25 hours. Read every
supported source by omitting `--provider`. Copilot CLI and VS Code's Copilot harness
keep their own session logs, which are read without setup. VS Code's Local harness and
inline chat record nothing until Copilot's export is switched on: run
[`copilot enable`](#enable-copilots-usage-export) before starting sessions; installing
the CLI does not enable telemetry.

```sh
npx @ponbac/token-ledger@latest report --since 2026-09-01 --until 2026-09-30 --format csv > usage.csv
npx @ponbac/token-ledger@latest report --provider codex --json > report.json
npx @ponbac/token-ledger@latest config-example > token-ledger.json
```

`--json` is a shortcut for `--format json` and takes precedence over `--format`.
JSON stdout contains only the structured report, including coverage and pricing
metadata; diagnostics go to stderr. Unknown costs are `null`, not zero.
Terminal reports sort projects by descending API estimate, with color when supported.
The `Cost %` column shows each project’s share of the total API estimate. With
incomplete pricing, `Known cost %` shows shares of the priced subtotal; unknown
costs are excluded. A zero subtotal shows `—`. Percentages use unrounded costs
and are displayed to one decimal place, so rounded project shares may not sum
exactly to 100%.
Set `NO_COLOR=1` for plain output. Run `--help` for options.

### Run from source

Install [Bun](https://bun.sh), then:

```sh
git clone https://github.com/ponbac/token-ledger.git
cd token-ledger
bun install --frozen-lockfile
bun run dev report --provider codex
```

Examples below use `bun run dev`; replace that prefix with
`npx @ponbac/token-ledger@latest`, `pnpx @ponbac/token-ledger@latest`, or `bunx @ponbac/token-ledger@latest`
when using the published package.

Build a standalone Node executable and the npm package directory:

```sh
bun run build
node packages/cli/dist/main.js report --provider codex
```

### Windows

The packaged CLI is tested in CI on Windows, macOS, and Linux using Node.js 24.
Those checks cover package installation and reports from synthetic histories; live
provider discovery has been verified on Linux. To run from source on Windows with
Git and Bun installed, use PowerShell:

```powershell
git clone https://github.com/ponbac/token-ledger.git
cd token-ledger
bun install --frozen-lockfile
bun run dev report
```

To build with Bun and run with Node.js:

```powershell
bun run build
node packages/cli/dist/main.js report
```

## Collection coverage

| Provider                   | Default input                                           | Coverage                                                                        |
| -------------------------- | ------------------------------------------------------- | ------------------------------------------------------------------------------- |
| Codex                      | `~/.codex/sessions` and `archived_sessions`             | Rollout token events, model switches, session and working-directory metadata    |
| Claude Code                | `~/.claude/projects`                                    | Assistant usage records; repeated message blocks counted once                   |
| Grok Build                 | `~/.grok/sessions/**/updates.jsonl`                     | Saved completed turns and their model breakdowns                                |
| Copilot sessions           | `~/.copilot/session-state/*/events.jsonl`               | Request usage and the workspace of Copilot CLI and VS Code Copilot harness runs |
| Copilot CLI / VS Code Chat | `~/.copilot/otel` or `COPILOT_OTEL_FILE_EXPORTER_PATH`  | JSONL request spans, VS Code inference events, and SQLite span exports          |
| Pi                         | `~/.pi/agent/sessions` or `PI_CODING_AGENT_SESSION_DIR` | Assistant messages on every branch, plus usage, compaction, and summary entries |
| OpenCode                   | `~/.local/share/opencode`                               | Assistant messages in `opencode*.db` and legacy `storage/message` files         |
| Antigravity                | `~/.gemini/antigravity*` and T3 Code ACP profiles       | Conversation SQLite usage metadata, retries, and Git workspace attribution      |

`CODEX_HOME`, `CLAUDE_CONFIG_DIR`, `GROK_HOME`, `COPILOT_HOME`, `PI_CODING_AGENT_DIR`,
`ANTIGRAVITY_DATA_DIR`, and `T3CODE_HOME` override the usual homes. OpenCode keeps its data under `$XDG_DATA_HOME/opencode` on every
platform, Windows and macOS included, so an absolute `XDG_DATA_HOME` moves it, and
`OPENCODE_DB` names a database file in place of `opencode.db`, relative to that directory.
Configuration supports additional accounts, machines' exported histories,
and arbitrary source directories. Histories are opened read-only, including work
performed outside T3 Code.

### Antigravity

Token Ledger opens Antigravity conversation SQLite databases (`conversations/*.db`) read-only,
stages each row inside SQLite's in-memory temporary storage, and returns only bounded protobuf
usage, model, and workspace metadata slices to JavaScript — prompt and response bytes never cross
from SQLite into the collector or leave the machine. Default discovery scans `~/.gemini/antigravity*`,
`~/.config/antigravity`, and T3 Code's managed ACP profiles under
`${T3CODE_HOME:-~/.t3}/{userdata,dev}/providers/antigravity/*/antigravity-acp`. Set
`ANTIGRAVITY_DATA_DIR` (comma-separated paths) to override the standalone roots.

Existing machines that already synced to Toki normally upload a 14-day window; to backfill earlier
Antigravity history or cover the start of a billing month after upgrading, run:

```sh
token-ledger sync --provider antigravity --since YYYY-MM-DD
```

### OpenCode

Token Ledger reads OpenCode's SQLite database read-only, and every release channel's
`opencode-<channel>.db` beside it, selecting only accounting fields: message and session
IDs, timestamps, route, model, token counts, recorded cost, and working directory. Prompts,
responses, and tool output stay in the database; they are in tables and columns it never
selects. Under an `opencode` source, wherever it is rooted, every `opencode*.db` is read
as a database, every `msg_*.json` as a legacy message, and every `ses_*.json` as a legacy
session, of which only its ID and start time are read. Directories that never hold history
are skipped: snapshots, logs, cloned repositories, binaries, and the legacy store's parts,
diffs, shares, and to-do lists. Credentials and other files are never read. A file a source
names directly, such as an `OPENCODE_DB` override with any extension, is opened as SQLite
unless it is legacy JSON; one that cannot be opened counts as unreadable history, so `sync`
keeps the server's stored OpenCode usage. A source directory holding no OpenCode history at
all is reported as `missing`, which keeps stored usage too. Working directories
OpenCode stored on Windows with forward slashes are matched as native paths.

Models are reported under the ID OpenCode recorded, such as `claude-opus-4.5`. Requests on
the `github-copilot` route are priced with [Copilot's rate card](#prices-and-exports), and
other routes' by the public rate table, which prices a dotted Claude version as Anthropic's
hyphenated ID. OpenCode's own recorded costs are not used for estimates.

`sync` names the subscription that paid for a request from the route OpenCode recorded:
`github-copilot` requests bill to Copilot, and `openai` requests with a recorded cost of
exactly zero to Codex, because OpenCode's ChatGPT sign-in clears every OpenAI model's
rates. Other routes, OpenCode Zen and API keys among them, are API-equivalent estimates.

### Copilot session logs

The Copilot runtime behind Copilot CLI and VS Code's Copilot harness, the default for new
VS Code chats since 1.143, keeps an event log per session in
`~/.copilot/session-state/<session>/events.jsonl` (`$COPILOT_HOME/session-state`). It
records each request's model and tokens whether or not an export is on, and the session's
working directory and GitHub repository, which name the project. Those logs also hold the
session's prompts, responses, and tool output: Token Ledger decodes only the session start
and usage events, and never reads the rest. Requests on your own key (BYOK) are not
Copilot's to bill and are left out of syncs, unless the local proxy routed them to a ChatGPT
plan; a report, which reads no proxy hints, counts them. A request also found in Copilot's export below is
counted once.

The Copilot harness runs in VS Code's Agent Host, which ignores the Chat export settings
below, so before session logs were read its requests went unrecorded. VS Code can also
export them through a device-wide `managed-settings.json`
([`telemetry.filePath`](https://code.visualstudio.com/docs/agents/guides/monitoring-agents));
that file needs admin rights, turns off VS Code's Claude harness, and is not needed here.
Its export is read like the others when it is in the export folder.

### Enable Copilot's usage export

VS Code's Local harness and inline chat write no usage log until a local OpenTelemetry
file export is switched on, and nothing is backfilled: sessions from before that are lost.
One command switches it on for Copilot CLI and VS Code Copilot Chat:

```sh
npx @ponbac/token-ledger@latest copilot enable
```

It lists the changes it is about to make and asks before making them:

- It creates `~/.copilot/otel` (`$COPILOT_HOME/otel` when `COPILOT_HOME` is set), the
  folder reports and syncs read by default.
- **Copilot CLI** (`--cli`): it makes `COPILOT_OTEL_FILE_EXPORTER_PATH` name
  `usage.jsonl` in that folder for every new terminal. On Windows that is a user
  environment variable. On macOS and Linux it is two lines at the end of your login
  shell's startup file: `~/.zshrc` for zsh (`$ZDOTDIR/.zshrc` when set); `~/.bashrc`
  for bash on Linux, and on macOS the profile a login bash reads (`~/.bash_profile`,
  `~/.bash_login`, or `~/.profile`); for fish, its own
  `~/.config/fish/conf.d/token-ledger-copilot.fish`.
- **VS Code Copilot Chat** (`--vscode`): it sets the four `github.copilot.chat.otel.*`
  settings shown [below](#vs-code-copilot-chat) in the user `settings.json`, with this
  machine's path to `vscode-chat.jsonl` in the same folder. It also adds
  `github.copilot.chat.otel.outfile` to the `settingsSync.ignoredSettings` list, because
  Settings Sync would otherwise copy this machine's path to your other machines, where
  it names nothing. Comments, trailing commas, and every other setting stay exactly as
  they were.

| Platform | VS Code user settings                                                               |
| -------- | ----------------------------------------------------------------------------------- |
| Linux    | `~/.config/Code/User/settings.json` (or `$XDG_CONFIG_HOME/Code/User/settings.json`) |
| macOS    | `~/Library/Application Support/Code/User/settings.json`                             |
| Windows  | `%APPDATA%\Code\User\settings.json`                                                 |

| Flag           | Effect                                                               |
| -------------- | -------------------------------------------------------------------- |
| `--cli`        | Only Copilot CLI; with neither `--cli` nor `--vscode`, both are done |
| `--vscode`     | Only VS Code Copilot Chat                                            |
| `--dry-run`    | Print the changes, and change nothing                                |
| `--yes`        | Make the changes without asking, as a script must                    |
| `--allow-root` | Run as root, where root is the account that uses Copilot             |

Everything it touches is in your own profile, so it needs no admin rights. Run it as
yourself: under `sudo` the folder and files would belong to root, and Copilot and
VS Code could no longer write them, so it refuses to run as root.

Running it again is safe: what is already in place is left alone. Where it cannot
do a part, it finishes the others and prints the exact line or settings to add by
hand. That is the case for a shell other than bash, zsh, or fish, a startup file that
already sets the variable to something else or without `export`, a file it cannot
write, a `settings.json` with a syntax error, and a machine with no VS Code settings
folder. A file is replaced in one step, so a write that fails leaves it as it was, and
a symbolic link keeps pointing at the file it names.

Exit codes: `0` when everything asked for is in place, `2` when a part is left for
you, and `1` when nothing was changed: it was declined, had no terminal to ask on
without `--yes`, was run as root, or found that the export folder is a file or cannot
be written by your account, as after an earlier run under `sudo`.

The VS Code settings are application-wide, so the default profile's `settings.json`
covers every profile. VS Code Insiders is set up too when it is installed, with its
own `vscode-insiders-chat.jsonl`. Remote hosts (SSH, WSL, dev containers) are not:
run the command on the host where Copilot runs, or follow the steps below there.
VS Code started from an environment that has `COPILOT_OTEL_FILE_EXPORTER_PATH` writes
its Chat export to that file instead of `outfile`; both are in the folder that is
read. Afterwards, open a new terminal for Copilot CLI, and reload or restart VS Code
and start a new chat.

The rest of this section is the same setup by hand.

### Copilot CLI

Copilot CLI requires enabling its own file export **before** a session starts:

```sh
mkdir -p ~/.copilot/otel
export COPILOT_OTEL_FILE_EXPORTER_PATH="$HOME/.copilot/otel/usage.jsonl"
copilot
```

On Windows, use PowerShell:

```powershell
New-Item -ItemType Directory -Force "$HOME\.copilot\otel"
$env:COPILOT_OTEL_FILE_EXPORTER_PATH = "$HOME\.copilot\otel\usage.jsonl"
copilot
```

Setting the file path automatically enables telemetry export to that local file;
no separate toggle or telemetry server is needed. Copilot CLI leaves prompts and
responses out of the export unless you turn its content capture on. Either way the
export is a local file: Token Ledger takes only accounting attributes from it and
never uploads content.

The commands above set the variable for the current shell. To persist it for future
Windows terminals, also run:

```powershell
[Environment]::SetEnvironmentVariable(
  "COPILOT_OTEL_FILE_EXPORTER_PATH",
  "$HOME\.copilot\otel\usage.jsonl",
  "User"
)
```

On Bash or Zsh, add the `export` line to your shell startup file to persist it.

Then run `bun run dev report --provider copilot`. This does not backfill earlier
sessions. Only inference requests are counted, so parent summaries and metric exports
cannot add the same usage twice. Both documented dotted and older underscored
cache-token attributes are accepted. See the [Copilot CLI reference](https://docs.github.com/en/copilot/reference/copilot-cli-reference/cli-command-reference#opentelemetry-monitoring).

### VS Code Copilot Chat

In VS Code's user settings (**Preferences: Open User Settings (JSON)**), enable local
file export. The settings are application-wide: they are kept in the default profile's
`settings.json` and apply to every profile. In a profile other than the default, that
command opens the profile's own file, so run **Preferences: Open Application Settings
(JSON)** there instead:

```json
{
  "github.copilot.chat.otel.enabled": true,
  "github.copilot.chat.otel.exporterType": "file",
  "github.copilot.chat.otel.outfile": "/absolute/path/to/.copilot/otel/vscode-chat.jsonl",
  "github.copilot.chat.otel.captureContent": false
}
```

Replace the output path with an absolute path on your machine, create its parent
directory, reload VS Code, and start a new chat. On Windows, use a path such as
`C:/Users/you/.copilot/otel/vscode-chat.jsonl`. See the
[VS Code monitoring documentation](https://code.visualstudio.com/docs/agents/guides/monitoring-agents).

If you use Settings Sync on machines whose home directories differ, also add
`"github.copilot.chat.otel.outfile"` to the `settingsSync.ignoredSettings` list: the
path is synced like any other user setting, and the last machine to set it would
otherwise send the others' export to a path that does not exist there. Where your
organization manages Copilot's telemetry settings by policy, the policy overrides these
user settings, and the export follows it.

`captureContent: false` asks VS Code to leave prompts and responses out of the export,
but do not count on the local file being free of them: an
[open VS Code issue](https://github.com/microsoft/vscode/issues/326254) reports spans
that carry prompts, system instructions, responses, and tool arguments whatever the
setting says. What the file holds stays on this machine. Token Ledger takes only
accounting attributes from it (token counts, models, timestamps, and repository
linkage) and never uploads content; see [what leaves the machine](#what-leaves-the-machine).

Read that export, or combine CLI and Chat files from the same directory:

```sh
bun run dev report --provider copilot --source ~/.copilot/otel/vscode-chat.jsonl
bun run dev report --provider copilot --source ~/.copilot/otel
```

Both use the `copilot` provider. Default discovery reads every `.jsonl` and `.db`
export in `~/.copilot/otel`. `COPILOT_OTEL_FILE_EXPORTER_PATH` naming a file in that
directory does not narrow this, so a VS Code export beside it is still read; a file
there with another extension is read as well, as a source of its own, so name exports
`.jsonl` to have them correlated with the rest. Naming a file outside the directory
selects that one file instead, and the directory is then not read: keep the exports
together, or list both under `sources` in a configuration. `--source` overrides
discovery.
VS Code inference events require a response ID, timestamp, and input/output token
counts. Missing or invalid fields are reported as skipped usage. Response IDs
deduplicate copied events and matching request spans. Agent turn summaries,
notifications, and metrics are ignored. Background inference calls, such as title
generation, are included when exported as inference events.

### Automatic project attribution

One shared export directory can contain usage from multiple projects. Token Ledger
reads Copilot CLI spans and the corrected VS Code JSONL span format, follows parent
spans to `github.copilot.git.repository` (or `copilot_chat.repo.remote_url`), and
matches inference events by trace/span context or response ID. Parent spans can
arrive later or in another file within the same source directory. Matching request
spans supply cache-token details that inference logs may omit; the request is
counted once. Agent summaries are never counted as additional requests.

This uses the repository remote, not a local directory. Configure repository
mappings below to choose project names. Requests without usable repository linkage,
including some background calls and folders without a remote, remain `Unassigned`.
Multi-root workspaces follow the repository Copilot attaches to each agent span;
tokens are not split between folders. A fixed `--project` overrides attribution for
an export belonging to one project.

### Workaround for VS Code's file exporter bug

VS Code 1.139.1 can write spans as empty `{}` lines, losing the metadata needed for
attribution while inference logs still contain token counts. Microsoft's
[fix](https://github.com/microsoft/vscode/pull/337373) is marked released in Insiders
and targets 1.140 in the [tracking issue](https://github.com/microsoft/vscode/issues/319993).
Token Ledger supports the corrected format, but cannot reconstruct spans already
lost from an export.

On affected builds, you can enable the **built-in SQLite span exporter** alongside the
file settings above. Decide first whether you want what it stores: the span database,
`agent-traces.db`, holds prompts and responses whatever `captureContent` says. In
VS Code 1.141.0 that setting filters the file export but is not applied to the
database. It is a local file, and Token Ledger selects only accounting attributes
from it and uploads no content, but the content is on disk.

```json
{
  "github.copilot.chat.otel.dbSpanExporter.enabled": true,
  "github.copilot.chat.otel.captureContent": false
}
```

Reload the VS Code window, use Copilot Chat, then run **Chat: Export Agent Traces DB**
from the command palette. Save it as `~/.copilot/otel/agent-traces.db` alongside the
JSONL files, and report the whole directory:

```sh
bun run dev report --provider copilot --source ~/.copilot/otel
```

Token Ledger opens `.db` files read-only and selects only accounting attributes.
The exported database is a snapshot; export again to include subsequent sessions.
For ongoing collection you can instead read VS Code's live `agent-traces.db` with
`--source`, or symlink it into the shared export directory on systems that support
symlinks. For example, with the usual Linux stable storage path:

```sh
ln -s "$HOME/.config/Code/User/globalStorage/github.copilot-chat/agent-traces.db" \
  "$HOME/.copilot/otel/vscode-spans.db"
```

Its location is under the active VS Code profile's extension global
storage (`github.copilot-chat`); custom profiles, remote hosts, and Insiders use
different storage roots. Resolve a symlink to the live database rather than copying
an open database without its WAL; the built-in export command flushes and checkpoints
before copying.

Keep related JSONL and database files in **one source directory** to correlate and
deduplicate them before project attribution. Separately configured sources use
first-source-wins deduplication. Export paths and custom OTel resource attributes
are application-scoped VS Code settings; a fixed project value is unsuitable for
simultaneous usage across projects.

Unknown model prices remain unknown. Autocomplete, other IDEs, and Copilot
session-state history import are outside this release. Copilot imports are covered
by synthetic fixtures and live CLI, VS Code JSONL, and SQLite export checks; database coverage
starts when its exporter is enabled.

## Project attribution

Create an optional configuration:

```sh
bun run dev config-example > token-ledger.json
```

The default filename is `./token-ledger.json`; select another with `--config`.

```json
{
  "projects": [
    {
      "project": "Client A",
      "paths": ["~/work/client-a"],
      "repositories": [
        "https://github.com/example/client-a-app.git",
        "git@github.com:example/client-a-api.git"
      ]
    }
  ]
}
```

Attribution order:

1. `--project` or the source's fixed `project`.
2. The most specific matching directory prefix.
3. A matching repository mapping.
4. The Git remote, Git root, or recorded working directory. A T3 Code worktree without Git
   of its own takes these from the thread that spawned it (below).
5. `Unassigned` when there is no usable metadata.

SSH and HTTPS remotes share a canonical identity. Local worktrees resolve through
their common Git directory. Relative config paths resolve from the config file;
`~/` resolves from the current developer's home. Directory mappings respect path
boundaries, so `/work/app` never matches `/work/application`.

The CLI remembers network repository identities in its local application data directory
(`$XDG_DATA_HOME/token-ledger/repositories`, normally
`~/.local/share/token-ledger/repositories`; on Windows under `%LOCALAPPDATA%`, and on
macOS under `~/Library/Application Support`). Once a scan has saved a checkout or
worktree's network origin, later scans keep its repository even after that directory is deleted.
The nearest live or remembered repository wins, and explicit mappings take precedence; an existing directory
without Git is never assigned from an old identity. Each directory is keyed by a
hash, and saved identities omit credentials. Observing a local or absent origin
invalidates its former network identity, including after the directory is deleted.
The same applies to a remembered root observed to exist without Git metadata.
A history read or write failure stops
a real upload rather than replacing known attribution with missing metadata.
Local reports and dry runs warn about history failures and continue; they also
remember identities when the history directory is writable.
This history cannot recover directories deleted before the first scan with it.

### T3 Code delegated worktrees

T3 Code runs a delegated task in its own worktree under `${T3CODE_HOME:-~/.t3}/worktrees`.
When the spawning thread's folder is not a Git checkout, as in T3 Code's scratch folder,
those worktrees are plain directories, and each would otherwise be reported as a project
of its own: a fan-out of hundreds of delegates becomes hundreds of small rows. A worktree
there that has no Git of its own is attributed to the thread that spawned its thread
instead: the nearest ancestor thread's Git repository, or, when none of them has one, the
folder of the thread that started the work, so the whole fan-out is one row. A Git root
inside the worktree still wins, and a repository enclosing T3 Code's home, such as a
dotfiles repository in your home directory, does not claim a worktree whose lineage is
known. A worktree T3 Code has no lineage for is attributed as any other directory.

The lineage comes from T3 Code's state database, `userdata/statev2.sqlite` (and
`dev/statev2.sqlite`) under T3 Code's home. It is opened read-only, only when a worktree
needs it, and only thread IDs, parent and root thread IDs, worktree paths, and project
folders are selected; messages and titles are never read. A worktree two threads with
different parents worked in is ambiguous and is attributed as any other directory. Without
T3 Code there is nothing to read and nothing changes. A database Token Ledger does not
recognise, after a T3 Code upgrade, gives a warning and attribution as without T3 Code.
One that exists but cannot be read stops a real upload, as unreadable repository history
does, rather than moving delegated work back to `unattributed`; reports and dry runs warn
and continue. Set `T3CODE_HOME` when T3 Code's home is elsewhere.

Inherited attribution follows the same sharing rules: a network Git remote is uploaded as
the project, and a local folder as `unattributed`. The next sync re-attributes its
window, normally 14 days; for earlier usage run `token-ledger sync --since YYYY-MM-DD`.
Until then, [repricing](#repricing-older-usage) leaves those older hours unmatched, because
their stored project is still `unattributed`.

Grok logs currently lack project metadata in the usage parser. Copilot CLI can put
repository metadata on a parent agent span rather than the counted request span;
Token Ledger associates the two. If an export has no repository metadata, use a
fixed source project:

```json
{
  "sources": [
    { "provider": "codex", "path": "~/.codex/sessions" },
    { "provider": "copilot", "path": "~/exports/client-a.jsonl", "project": "Client A" }
  ]
}
```

An explicit `sources` array replaces default discovery. Source order matters for
overlapping files: the first configured source owns their project attribution.

## Prices and exports

The CLI fetches the public LiteLLM model-rate table and caches the decoded snapshot, its
long-context and speed tiers included, for 24 hours as `prices-v3.json` under
`$XDG_CACHE_HOME/token-ledger` (default `~/.cache/token-ledger`); earlier versions'
snapshots lack the speed tiers and are not reused. Histories are processed locally. `report` only
uses the network for this public pricing request; `sync` also uploads aggregated usage, as
described below. `--offline` uses cached prices and config overrides. A failed refresh falls
back to cached prices, with the snapshot timestamp retained in JSON.

When an online report or sync finds a model missing from a still-valid cache, it downloads
the public table once more. It sends no model names or usage. If a missing rate appears,
Token Ledger scans the same window again to price individual requests. This can take extra
time on a first sync that reads the entire history. A failed download keeps the cached rates
and can be retried on the next online run. Offline runs never refresh.

To avoid repeat downloads for unpublished models, `prices-v3.json.misses` beside the cache
stores hashes of missing provider, payer and model combinations with their last successful
check time. Each check lasts 24 hours. The usual daily refresh still applies.

Each request is priced on its own, before any aggregation:

- **Long context.** A request's context is its uncached input, cache reads, and cache
  writes together. The whole request is priced at the highest tier whose threshold its
  context exceeds: against a 272K tier, 272,000 tokens stay at the base rates and 272,001
  are long. OpenAI's GPT-5.6 and GPT-6.x models cost twice as much above 272K (output 1.5
  times); Claude Haiku 5.5 has a tier above 100K, and other Claude models none. A Grok turn
  and Pi's usage for nested tool work can each sum several requests, so their context says
  nothing about one request: they are priced at the base tier.
- **Speed tiers.** Codex `thread_settings_applied` service tiers (`priority`/`fast` and
  `ultrafast`) and Claude Code fast mode (`speed: "fast"`) select the matching published
  speed schedule (`*_priority`, `*_ultrafast`, or Anthropic's `provider_specific_entry.fast`
  multiplier) within the request's context tier. When a speed schedule omits a cache rate
  that the standard tier publishes, it scales the standard cache rate by the speed-to-standard
  input ratio; unknown standard cache rates stay unknown (`null`). A context tier without a
  published schedule for that speed falls back to that tier's standard rates.
- **GitHub Copilot.** Requests Copilot paid for are priced with GitHub's own rate card,
  checked in as [`copilot-rates.json`](packages/core/src/copilot-rates.json): Copilot's
  requests unless a billing hint routes them to a ChatGPT plan, and OpenCode's and Pi's
  `github-copilot` routes. Its rates are dated because GitHub changes them, as when GPT-5.6
  Sol's launch discount ended after 2026-09-03, or Claude Sonnet 5.5's cached rate halved
  from 2026-10-08; a request takes the rate in effect on its UTC day.
  Next edit suggestions (`copilot-nes-*`, `nes-*`) and VS Code's helper model
  (`gpt-4o-mini`, `gpt-4o-mini-*`) are free. A model the card lacks takes LiteLLM's
  `github_copilot/` rates, then the vendor's. Entries marked `provisional` have not yet been
  matched against GitHub's bills or its AI usage report.
- **Implicit cache writes.** OpenAI's GPT-5.6 and later models write uncached input to their
  cache at a cache-write rate of 1.25 times input, but their clients report no cache writes,
  and GitHub bills Copilot requests the same way. So when a request reports no cache writes
  and its price has OpenAI's cache-write rate, or Copilot's card applies the rule, three of
  its uncached input tokens are priced at the input rate and the rest at the cache-write
  rate, whoever paid. GitHub's bills for GPT-6.1 Sol match this exactly, and its AI usage
  report bills exactly three input tokens per request. It bills Claude via Copilot the same
  way when a client reports no cache writes, so every Copilot price with a cache-write rate
  applies the rule. Claude Code reports its cache writes, so Anthropic's own prices bill
  uncached input at the input rate.
- **One-hour cache writes.** Claude Code writes one-hour caches, which cost more than
  five-minute ones: $8 instead of $5 per million on Opus 5.5. The one-hour share of a
  request's cache writes is priced at LiteLLM's one-hour rate; token counts do not change.
- **Model names.** Dotted Claude versions, as Copilot and OpenCode spell them, are priced as
  Anthropic's hyphenated IDs, and a `[1m]` context variant as its base model. Private
  aliases are not guessed: Codex's `codex-auto-review` and `gpt-5.3-codex-spark` have no
  published price and stay unpriced. `report` and `sync` name unpriced models on stderr.

`report` loads no billing hints, so it prices a Copilot request routed to a ChatGPT plan
with Copilot's rate card, as if Copilot had paid; `sync` reads the hints and prices it as
an OpenAI request.

Override exact model IDs in USD per million tokens, optionally with long-context `tiers`,
speed-tier `speeds` (`fast` and `ultrafast`), a one-hour cache-write rate (`cacheWrite1h`),
and implicit cache writes (`uncachedInput`, `input` by default):

```json
{
  "prices": {
    "my-model": { "input": 2, "output": 10, "cacheRead": 0.2, "cacheWrite": null },
    "my-tiered-model": {
      "input": 2,
      "output": 10,
      "cacheRead": 0.1,
      "cacheWrite": 2.5,
      "uncachedInput": "cacheWrite",
      "tiers": [{ "above": 272000, "input": 4, "output": 15, "cacheRead": 0.2, "cacheWrite": 5 }]
    }
  }
}
```

`null` means unknown, while `0` explicitly means free. Overrides replace vendor rates, not
the rates Copilot's card gives the requests Copilot paid for. Vendor rates apply to the whole
selected history: their historical changes, tool charges, taxes, negotiated
discounts, Copilot's discount for automatic model selection, and subscription allocations
are not modeled. Provider-reported credit or dollar figures do not override this estimate.

JSON is a versioned report (version 2; version 1 used UTC days) with pricing provenance, applied base-tier unit rates, coverage diagnostics, and rows
grouped by project/day/provider/model. Its `timeZone` field names the IANA zone of
`since`, `until`, and each row's `day`. CSV instead matches the terminal summary:
one row per project, sorted by known API cost, plus a Total row. It includes token
totals, API estimates rounded to two decimals, and cost percentages. Incomplete
costs display `+ unknown`, and percentages use only the known subtotal. Neither
format includes prompts or responses;
JSON coverage does contain configured source paths. CSV escapes spreadsheet formula
prefixes in identifiers. Coverage diagnostics also go to stderr, leaving stdout
usable for piping.

Exit codes: `0` for a generated report, `1` for invalid input or a fatal error, and
`2` with `--strict` when a source is missing/partial/failed or tokens are unpriced.
Ordinary mode still produces a partial report when some providers are unavailable.
Keep developer identity alongside exported reports when combining them across a team.

## Sync to toki2

Copilot requests routed through a ChatGPT OAuth proxy can use
[local billing hints](docs/billing-hints.md). On Windows the proxy appends metadata to
`%LOCALAPPDATA%\token-ledger\billing-hints\chatgpt-proxy.jsonl`; no path configuration
is needed. Usage stays attributed to Copilot, with ChatGPT/Codex as its subscription payer.
A hint can also name the request's repository, for custom endpoints whose Copilot
telemetry has none.

`sync` uploads this machine's usage to a [toki2](https://github.com/ponbac/toki2)
server, which combines every developer's machines for team reporting and billing.
Run it on **every machine** where you use a coding agent, and schedule it.

### Set up

1. **Create an API token.** In toki2, open **Account** in the side navigation, then
   **API tokens**, and create a token such as `token-ledger work-laptop`. The secret is
   shown only once. A token per machine lets you revoke one machine alone.
2. **Save the server and token:**

   ```sh
   npx @ponbac/token-ledger@latest login
   ```

   `login` asks for the server URL and the token, then writes them to `sync.json` in
   your settings directory with mode 600. Windows ignores the mode; there the file is
   as private as the directory, and `%APPDATA%` is yours alone:

   | Platform | Settings directory                                            |
   | -------- | ------------------------------------------------------------- |
   | Linux    | `~/.config/token-ledger` (or `$XDG_CONFIG_HOME/token-ledger`) |
   | macOS    | `~/Library/Application Support/token-ledger`                  |
   | Windows  | `%APPDATA%\token-ledger`                                      |

   A set `XDG_CONFIG_HOME` takes precedence on every platform. Without a terminal,
   pass `--server` and set `TOKI_API_TOKEN`; `login` saves those. `sync` also accepts
   `TOKEN_LEDGER_SERVER` and `TOKI_API_TOKEN`, or `--server` and `--token`, without
   saving them; flags win over environment variables, which win over `sync.json`.
   The token is sent only over HTTPS, or plain HTTP to localhost, and never printed.

3. **Check, then sync:**

   ```sh
   npx @ponbac/token-ledger@latest sync --dry-run   # print the payload; upload nothing
   npx @ponbac/token-ledger@latest sync
   ```

   The first run creates `machine.json` in the settings directory with a random
   machine ID and a label taken from the host name. Edit the label freely, but keep
   the ID: a new ID makes the same history count again as another machine.

   A machine's first upload takes in all the history found on it, back to its earliest
   usage, and says so. Every sync after that covers the last 14 days.

If you map projects in a `token-ledger.json`, pass it with `--config`; scheduled jobs
do not run in your project directory. Days follow the system time zone; add
`--time-zone Europe/Stockholm` when a scheduler's environment may lack one.

### Schedule a sync

Schedule a sync to upload history regularly, and before providers prune it:

```sh
npx @ponbac/token-ledger@latest schedule install
```

This registers a job with the operating system's own scheduler that syncs every two
hours, at 00:30, 02:30, and so on; token-ledger does not keep a process running. Run
it again with other flags to change the job: the new schedule replaces the old one.

```sh
npx @ponbac/token-ledger@latest schedule install --every 1h               # hourly, at :30
npx @ponbac/token-ledger@latest schedule install --every 24h --at 07:30   # once a day
```

| Flag                    | Effect                                                                   |
| ----------------------- | ------------------------------------------------------------------------ |
| `--every 1h`            | `1h`, `2h`, `3h`, `4h`, `6h`, `8h`, `12h`, or `24h`; the default is `2h` |
| `--at 07:30`            | A local time a sync runs at; the default is `12:30`                      |
| `--config <file>`       | Project mappings for the job, saved as an absolute path                  |
| `--time-zone <zone>`    | Pass a time zone when the scheduler may not have one                     |
| `--provider <provider>` | Sync one provider only                                                   |
| `--dry-run`             | Print the files and commands, and change nothing                         |

Before `--every`, `schedule install` synced once a day. The first sync by 0.10.0 or
later moves such a job to every two hours from the same time of day, keeping what it
runs, and says so in its output. It does this once per installation and never after a
`schedule install` of its own, so `schedule install --every 24h` keeps a daily sync.
On macOS the agent reloads after that sync exits and syncs once more as it loads.

`schedule status` shows the scheduler's own report, including the last run, and
`schedule uninstall` removes the job and keeps your settings. A run's output is in
`journalctl --user -u token-ledger-sync` on Linux and in
`~/Library/Logs/token-ledger-sync.log` on macOS.

On Windows, scheduled sync runs in the background without opening a terminal
window. A [Windows Script Host](https://learn.microsoft.com/en-us/windows-server/administration/windows-commands/wscript)
launcher in your token-ledger settings directory waits for sync to finish and
passes its exit code back to Task Scheduler. Windows Script Host must be enabled.
To update a task installed by an older CLI version, run
`npx.cmd --yes @ponbac/token-ledger@latest schedule install` again, including any
`--every`, `--at`, `--config`, `--time-zone`, or `--provider` options you used before. This
replaces the existing task; your saved server and token are kept.

| Platform | Scheduler           | A missed run                                           |
| -------- | ------------------- | ------------------------------------------------------ |
| Linux    | systemd user timer  | Runs within ten minutes of your next login             |
| macOS    | launchd agent       | Runs on wake; also syncs each time you log in          |
| Windows  | Task Scheduler task | Runs at the next opportunity, on battery power as well |

The job needs the server and token saved by `login`: it cannot read `--token` or
variables set only in your shell, such as `TOKI_API_TOKEN`, `CLAUDE_CONFIG_DIR`, `T3CODE_HOME`, or a
`COPILOT_OTEL_FILE_EXPORTER_PATH` that names a file outside `~/.copilot/otel`; the job
then reads that directory while a sync from your terminal reads the file.
The exception is `XDG_CONFIG_HOME`, which `schedule install` copies into the job so
that it reads the same settings directory.
It runs `npx --yes @ponbac/token-ledger@latest sync`, so it stays up to date. It
looks for `npx` beside the Node that ran `schedule install` and then on the
scheduler's `PATH`, so it survives removing that Node version when another is on the
`PATH`.

Linux needs a systemd user session, which Arch, Ubuntu, Debian, and Fedora provide.
Without one, as on Alpine or in WSL with systemd disabled, use the cron entry below.

<details>
<summary>Scheduling by hand</summary>

`schedule install --dry-run` prints the exact files and commands for your machine,
with the times for any `--every`. The examples below sync once a day. They do the same with a login shell finding `npx`; if it is not on the
scheduler's `PATH`, use its absolute path or install the CLI globally with
`npm install -g @ponbac/token-ledger` and run `token-ledger sync`.

**Linux (systemd user timer).** Create `~/.config/systemd/user/token-ledger-sync.service`:

```ini
[Unit]
Description=Upload AI usage to toki2

[Service]
Type=oneshot
ExecStart=/bin/sh -lc 'npx --yes @ponbac/token-ledger@latest sync'
```

and `~/.config/systemd/user/token-ledger-sync.timer`:

```ini
[Unit]
Description=Daily AI usage sync

[Timer]
OnCalendar=daily
Persistent=true
RandomizedDelaySec=1h

[Install]
WantedBy=timers.target
```

Then run `systemctl --user enable --now token-ledger-sync.timer`. Check results with
`journalctl --user -u token-ledger-sync`. `Persistent=true` catches missed runs when
the user timer is next active.

**cron.** Create the log directory with `mkdir -p "$HOME/.cache"`, then run
`crontab -e` and add:

```cron
30 12 * * * /bin/sh -lc 'npx --yes @ponbac/token-ledger@latest sync' >> "$HOME/.cache/token-ledger-sync.log" 2>&1
```

cron skips runs while the machine is asleep or off; prefer the systemd timer where
available.

**macOS (launchd).** Create `~/Library/LaunchAgents/com.github.ponbac.token-ledger.sync.plist`:

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>com.github.ponbac.token-ledger.sync</string>
  <key>ProgramArguments</key>
  <array>
    <string>/bin/zsh</string>
    <string>-lc</string>
    <string>npx --yes @ponbac/token-ledger@latest sync</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>StartCalendarInterval</key>
  <dict>
    <key>Hour</key>
    <integer>12</integer>
    <key>Minute</key>
    <integer>30</integer>
  </dict>
  <key>StandardOutPath</key>
  <string>/tmp/token-ledger-sync.log</string>
  <key>StandardErrorPath</key>
  <string>/tmp/token-ledger-sync.log</string>
</dict>
</plist>
```

Then run `launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.github.ponbac.token-ledger.sync.plist`.
`RunAtLoad` also syncs when the agent loads at login. `StartCalendarInterval`
[catches missed intervals after sleep](https://developer.apple.com/library/archive/documentation/MacOSX/Conceptual/BPSystemStartup/Chapters/ScheduledJobs.html),
but does not replay intervals missed while powered off.

**Windows (Task Scheduler).** In PowerShell:

```powershell
$runner = Join-Path $env:APPDATA "token-ledger\token-ledger-sync.js"
New-Item -ItemType Directory -Path (Split-Path $runner) -Force | Out-Null
'WScript.Quit(WScript.CreateObject("WScript.Shell").Run("cmd.exe /d /v:off /c npx --yes @ponbac/token-ledger@latest sync", 0, true));' | Set-Content -Path $runner -Encoding ASCII
$action = New-ScheduledTaskAction -Execute "wscript.exe" -Argument "//B //Nologo //E:JScript `"$runner`""
$trigger = New-ScheduledTaskTrigger -Daily -At 12:30
$settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
Register-ScheduledTask -TaskName "token-ledger sync" -Action $action -Trigger $trigger -Settings $settings -Force
```

The launcher hides the sync window and waits for its exit code. `//B` prevents
script dialogs. `-StartWhenAvailable` runs a missed sync at the next opportunity. The battery
switches allow starts on battery and keep a running sync from being stopped when
AC power disconnects. See [Task Scheduler settings](https://learn.microsoft.com/en-us/powershell/module/scheduledtasks/new-scheduledtasksettingsset).

</details>

### What leaves the machine

Provider histories stay on the machine. `sync` uploads only aggregates, and only when
you run it:

- **Uploaded:** hourly totals per session, project, provider, and model: input,
  cache, and output tokens, request counts, and API-equivalent cost, with the
  subscription that paid when a request's route or a billing hint shows it. Also the
  window, your time zone name, the machine ID and label, the CLI version, per-provider
  coverage counts, pricing provenance, and billing plans Codex reports. Provenance includes
  a pricing basis naming the pricing method, the Copilot rate card's version, and a hash of
  any configured price overrides. [Repricing](#repricing-older-usage) sends the same hourly
  totals again for older hours, with new costs.
- **Hashed:** session identities. Some providers use a transcript's file path as its
  session, so no raw session ID is sent.
- **Never uploaded:** prompts, responses, individual requests, source code, file or
  directory paths, and credentials. Usage attributed only to a local directory or a
  local-path Git remote is sent as `unattributed`; configured project names and
  network Git remotes (`host/owner/repo`) are sent as they are.

See [the payload contract](docs/sync-v1.md) for every field.

### Windows and re-syncing

The default window is the last 14 local days, except for a machine's first upload,
which reaches back to the earliest usage found on it. Before scanning, and again just
before sending, `sync` asks the server whether it has stored anything from this
machine. Only when the server plainly answers that it has not is the whole history
sent: a long window then has nothing to replace. If the server already lists the
machine, the sync is an ordinary one, whatever the settings directory holds, so
restored settings or a lost reply do not lead to a second whole-history upload. If the
server cannot be asked, `sync` says so, sends the ordinary window, and leaves earlier
history to `--since`. Two machines sharing one `machine.json` replace each other's
usage on every sync, and a first upload is no exception.

Passing `--since` chooses the window yourself, on a first upload as on any other.
`sync --dry-run` asks the same question when it has a server and token, and shows the
payload a real run would send; without them it shows the ordinary window and says why.
If the server refuses a whole history as too large, `sync` uploads the last 14 days
instead and says how to send the rest in parts. The first upload is the machine's, not
each tool's: a tool left out of it with `--provider`, or whose history cannot be read
then, is not sent in full later by itself. `sync` says so at the time; send that
tool's earlier history afterwards with `--provider` and `--since`.

For each provider whose history was
fully read, the server replaces what this machine previously sent for that provider
in the window, so repeated syncs never double count, and machines add up. Fully read
means every file that could hold usage in the window: older transcripts are
[counted without being opened](#accuracy-and-limitations). A provider
with no history found, or with history that could not be read, keeps its stored data,
as do providers left out with `--provider`: missing data is never treated as zero.

Replacement also means an old window is risky: if a provider has since pruned its
history, syncing that window again replaces good server data with smaller totals.
Claude Code deletes transcripts after 30 days by default, so keep `--since` within
the last 30 days; `sync` warns when it is not. Once uploaded, the server keeps the
long-term record.

Each upload carries the time its scan began, and the server refuses one older than the
last it stored from this machine, so a slow sync cannot overwrite a newer one. The newer
upload may cover another window or tools, so `sync` then scans the same window again and
sends it once more; if that is refused too, it says so and exits `7`.

Exit codes: `0` synced, `1` invalid input or settings, `2` refused by `--strict`,
`3` server unreachable or temporarily failing (retry later), `4` token or machine
refused, `5` unsupported payload version (upgrade token-ledger), `6` payload rejected,
`7` superseded twice by newer syncs from this machine (run it again).

### Repricing older usage

Prices change: a token-ledger release can price requests differently, GitHub changes
Copilot's rates, and you can change configured `prices`. Each upload names the pricing basis
behind its costs, and a sync replaces only its own window, so hours before it keep the costs
an older basis gave them. After each successful sync whose upload names a basis, `sync` asks
the server which of this machine's stored usage another basis priced, rebuilds each such
tool's hourly buckets from the first stale hour up to the window, exactly as an upload builds
them, and sends them as a reprice-only upload. The server takes a new cost only for a stored
bucket that matches exactly. It never adds or removes usage, so history a tool has since
pruned, such as Claude Code's transcripts after 30 days, keeps its stored cost instead of
disappearing. [The repricing protocol](docs/sync-v1.md#repricing) has the matching rules,
batching, and retries.

`sync` prints, per tool, how many stored buckets took the new cost and how many of the
buckets it sent matched none:

```text
Repriced copilot from 2026-10-03 14:00 UTC · 12 buckets stored on an older pricing basis · sent 290 · 288 updated · 2 unmatched
```

A reprice that does not finish, because the server is unreachable or refuses it or a tool's
history cannot be read or found, is reported and tried again on the next sync; it never
changes the sync's exit code. Finished reprices are remembered in `repricing.json` in the
settings directory, so stale buckets this machine can no longer reproduce are reported as
skipped rather than sent on every run; delete the file to send them again. A run that priced
without vendor rates claims no basis and reprices nothing. `--provider` limits repricing to
that tool, and `--dry-run` neither asks nor sends.

## Accuracy and limitations

- Reports reflect saved, readable local history, not an authoritative provider invoice.
- JSONL files are streamed, while Copilot buffers accounting records and span links
  per source for attribution; SQLite imports read the selected accounting rows. Each
  run rescans its sources, and memory grows with observed usage records.
- Transcripts are append-only, so a Codex, Claude Code, Grok, Pi, or legacy OpenCode file
  last modified more than 36 hours before the window starts is not opened; coverage counts
  these as `filesBeforeWindow`. This trusts modification times: a history restored with times
  earlier than its last events is missed, so name such a file as the source itself,
  which is always read. Copilot exports are always read too, because requests are
  correlated across files and a live SQLite database's modification time lags its rows.
- Copied files, overlapping source paths, and stable provider record IDs are deduplicated.
  Missing stable IDs are called out where the provider cannot support that guarantee.
- Codex fork and subagent histories begin with a copy of their parent's history, which
  the parent's own rollout already counts. T3 Code's timing heuristic excludes that
  leading burst; it is not lost usage, so coverage stays `ok`. `partial` means real loss:
  malformed lines, usage events that could not be normalized, or, in a report, paths
  that could not be read.
- Pi `/fork` and `/clone` sessions copy their parent's entries unchanged. Each copied
  request is counted once, for the session that made it; when that session's file is not
  among the files read, it is counted for the fork. Pi names no model for nested tool
  work or for compaction and branch summaries; those tokens are reported under the model
  `unknown` and stay unpriced. Pi's own recorded costs are not used. Requests on Pi's
  `github-copilot` route bill to Copilot.
- A Pi `sessionDir` setting is not read; when sessions live outside the default
  directory, set `PI_CODING_AGENT_SESSION_DIR` or configure a `pi` source.
- OpenCode keeps each request's usage on its assistant message. Its newer store repeats
  those messages under the same IDs, and legacy files repeat them too; each request is
  counted once. A fork copies its parent's messages under new IDs with their timestamps
  and usage, so a copy, a message older than its session, is matched to its original by
  timestamp, route, model, and tokens in any OpenCode database or legacy file read, and
  counted for the fork only when no original is read. Legacy copies are recognised only
  when their session's file in `storage/session` is read too, by any source. Reverting a session deletes the reverted messages, and their usage with them, as
  in OpenCode's own totals. A summary's usage is counted from its compaction message; a
  failed one names no model and is reported under `unknown`, unpriced. Title generation,
  which OpenCode's newest runtime records only in session totals, is not counted.
- An OpenCode database is always read, because its modification time lags rows in its
  write-ahead log; only its messages created in the window are selected, so its rows
  outside the window are not diagnosed. Legacy session files are always read, and legacy
  message files follow the modification-time rule above.
- An `openai` request made with an API key for a model whose listed rates are zero would
  also be billed to Codex: a recorded cost of zero is the only sign of the ChatGPT sign-in.
- A truncated or malformed JSONL line is skipped and counted. No prompts are printed
  in diagnostics. An active session can change during a scan; this is not a transactional snapshot.
- Coverage diagnostics describe every opened file, including its events outside the
  selected date window. Codex updates with no usage payload are ignored, not counted as lost usage.
- Default project inference uses the current local Git metadata when the transcript
  lacks a remote. Explicit mappings make attribution more stable across machines.
- A session that works across projects still needs an explicit allocation policy;
  tokens cannot identify which client benefited from an individual generated line.

## Publishing

The workspace packages stay private. `bun run build` creates the publishable
package in `dist/npm`, copying only the bundled executable, manifest, README,
project license, and bundled dependency license notices. The CLI version comes
from `packages/cli/package.json`.

For manual publication:

1. Log in with `npm login` using an account with publish access to `@ponbac/token-ledger`.
2. Run `bun run check`. The CLI test packs the package, installs it offline outside
   the repository with lifecycle scripts disabled, and exercises the installed CLI.
3. Run `bun run pack` to create `dist/ponbac-token-ledger-0.13.0.tgz` (filename follows version).
4. Inspect `npm publish ./dist/npm --dry-run`.
5. Publish with `npm publish ./dist/npm --access public`; complete npm's authentication
   prompt if requested.

For subsequent releases, update the CLI manifest version, commit it, and rerun the
checks. The manual **Publish npm package** GitHub Actions workflow also runs checks
before publishing from `main`. Configure an
[npm trusted publisher](https://docs.npmjs.com/trusted-publishers/) for GitHub owner
`ponbac`, repository `token-ledger`, workflow `publish.yml`, with direct publishing
allowed, before using it. This uses GitHub OIDC rather than a stored npm token.
An already published version cannot be reused.

## Development

```sh
bun run check
bun run fmt
bun run lint:fix
```

- `packages/core`: Effect schemas, provider adapters, project attribution, pricing,
  and the `Ledger` module. `Ledger.layer` receives filesystem/path dependencies;
  `Ledger.report` returns data and typed failures, with no terminal rendering.
- `packages/cli`: Effect CLI and process wiring. A later UI can run the same core
  through a local backend.
- Effect and platform packages are pinned to stable `4.1.7`.
- Oxlint `1.95.0` patched by `@effect/tsgo` `0.74.1` (`strict` and `effect-native`
  presets, `--deny-warnings`), Oxfmt `0.66.0`, and all 18 generic plus five Effect
  anti-slop policies gate CI, including test code, without exemptions. TypeScript
  owns duplicate declaration checking for schema/type pairs.
- Vendored anti-slop rules are pinned to upstream `c44ef22`; `main` was verified at
  that revision on 2026-09-22. Provenance, local patches, and licenses live beside
  the rules. `bun install` runs `prepare` to patch Oxlint with `@effect/tsgo`.

### Source references

`.reference/effect` and `.reference/t3code` are real squashed Git subtrees following
the [Effect team's recommendation](https://effect.website/blog/the-one-weird-git-trick-that-makes-coding-agents-more-effect-ive).
A normal clone includes them. They are read-only reference material, excluded from
application checks and editor indexing, and marked vendored for GitHub statistics.

```sh
# Start with a clean working tree. Change the version deliberately when upgrading.
bun run reference:update effect 'effect@4.1.7'
bun run reference:update t3code main
# Refresh only the Effect-source overlay within the T3 Code reference:
bun run reference:update effect-t3code 'effect@4.1.7'
```

Refresh the Effect reference after upgrading dependencies, in a separate PR stacked
above the dependency upgrade. The Effect reference is pinned to `effect@4.1.7`
(`a941c311b27b97c58ab30cfa0eb8774f2da1baa8`) from
[`Effect-TS/effect`](https://github.com/Effect-TS/effect). Git subtree commit
messages record the imported revisions. The initial T3 reference is upstream
`aff9318bf46beaf05cc7155b428d3f0b8711efd2`.

The nested `.reference/t3code/.repos/effect` snapshot has a deliberate overlay
of the same stable Effect source. Related T3 Code docs and updater paths use this
canonical name; unrelated T3 Code reference files keep their imported revision.
Its nested subtree history was omitted by the outer squash, so the updater
replaces that snapshot and records its upstream URL, release tag, and commit in Git
commit trailers. Refreshing either outer reference reapplies this Effect overlay;
refreshing T3 Code uses the root manifest's installed Effect version.
The updater also removes a legacy nested snapshot reintroduced by upstream and
reapplies the canonical paths in T3 Code's reference docs and updater files.
Its own reference-sync command pins Effect to `effect@4.1.7`, independently of
the vendored T3 runtime catalog; `--latest` still explicitly selects `main`.
The parent updater reapplies this small source patch after outer T3 refreshes.

## License

MIT. See [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) and the licenses retained
inside each vendored reference and rule set.
