---
description: Configuration keys for storage, capture, recall, embeddings, the web UI, and fork additions (DCP integration, memory tool exposure).
keywords: [dcp, sidecar, recall, codemode]
status: Current
related: [backup.md, providers.md, projects.md]
---

## Markdown vault backend (`memoryBackend`)

By default memories live only in Turso under `storagePath`. Optionally set a **generic Markdown folder** as the source of truth (Obsidian/Raneto-compatible plain `.md` files — not an Obsidian-specific integration):

```jsonc
{
  "memoryBackend": "markdown",
  "markdownPath": "~/Documents/LLM-Wiki",
}
```

Plugin-created vault files preserve capture provenance (`promptId`, `sessionID`, and `captureTimestamp`) so reindexing can restore those fields. Legacy files without them retain any corresponding metadata already in the index. Provenance already missing from both the file and the index cannot be recovered automatically.

| Key             | Default      | What it does                                                                                                                                       |
| --------------- | ------------ | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `memoryBackend` | `"database"` | `"database"` keeps content in Turso. `"markdown"` uses all `.md` files under `markdownPath` as source of truth.                                    |
| `markdownPath`  | —            | Required when `memoryBackend` is `"markdown"`. Absolute or `~/…` path to the vault folder. No separate memory subfolder — the path _is_ the store. |

When Markdown mode is on:

- Plugin-created memories are written as `{id}.md` with YAML frontmatter + body.
- Existing notes in the folder (any Markdown page style) are imported/indexed; Turso is only a rebuildable semantic-search index.
- File adds/edits/deletes are watched and re-indexed; the Web UI shows a **Markdown** sidebar page (status, file list, reindex) only in this mode.
- Switching to Markdown rebuilds the index from the folder. DB-only rows without a matching file are dropped only after a readable, complete scan of a nonempty vault. Export with `memory export` first if you need to keep old database memories.
- Reconciliation skips deletion and warns when the vault is missing, unreadable, only partially scanned or processed, or contains no Markdown files; existing indexed memories are retained. Restore or fix the vault, then reindex. To intentionally remove the final file's indexed memory, explicitly delete that memory through the tool or Web UI.
- A healthy, nonempty vault still permits permanent deletion of indexed memories whose files are absent. Export or back up first: these safeguards are not a backup and cannot detect an incomplete sync that appears to be a healthy, nonempty vault.

## Backup & Sync (`backup`)

Set `backup` **only in the global** `~/.config/opencode/opencode-mem.jsonc` (or `.json`). Project files cannot enable backups, change destinations or override filters. While `backup.enabled` is true, the plugin also ignores project overrides for `storagePath`, `memoryBackend`, `markdownPath`, `containerTagPrefix`, `userEmailOverride` and `userNameOverride`. Check the global store before enabling backups if you normally use a project-specific path.

These are the defaults. To schedule local snapshots, change `enabled` to `true`. For Git setup, first-upload approval, multi-device sync and recovery, see the [backup and restore guide](backup.md).

```jsonc
{
  "backup": {
    "enabled": false,
    "provider": "local",
    "intervalMinutes": 15,
    "local": { "path": "~/.opencode-mem/backups", "retentionDays": 30 },
    "git": {
      "mode": "backup",
      "remote": "",
      "sshKeyPath": "",
      "branch": "main",
      "syncOnStartup": true,
      "autoApprove": false,
      "deviceName": "",
      "commitDebounceSeconds": 60,
    },
    "include": {
      "projectMemories": true,
      "userMemories": true,
      "profile": false,
      "skills": false,
      "prompts": false,
    },
    "exclude": { "projects": [], "tags": [] },
  },
}
```

- `enabled` controls automatic runs. Manual JSON export and restore still use `include` and `exclude` when disabled.
- `provider` selects one destination: `local` or `git`. `intervalMinutes` sets the schedule while the plugin is running. Use positive integers for the interval and retention days.
- `local.path` accepts an absolute path or `~/…`; relative paths fall back to the default. `local.retentionDays` also applies to safety snapshots under `~/.opencode-mem/backup-state/safety` for **both** providers, not to Git history.
- `git.mode` is `backup` for one writer or `sync` for two-way changes. Set `git.remote` to a dedicated private repository. `git.syncOnStartup: false` delays the first scheduled check by one interval; it does not disable later syncs. `deviceName` is an optional public commit label (up to 48 letters, digits, spaces, dots, underscores or hyphens). After approval, `commitDebounceSeconds` bounds the interval between local Git checkpoint checks (default 60 seconds, no longer than the sync interval). Unchanged data creates no checkpoint.
- `git.autoApprove` defaults to `false`. Setting it to `true` globally allows the scheduler to initialize an empty remote or pull into an empty device in sync mode. This can transmit plaintext data without a prompt. Existing one-way backups and two populated stores require manual approval with the `memory` tool. No web server is required.
- `exclude.projects` matches exact project names or portable project IDs. `exclude.tags` matches any exact memory tag. Neither filters profiles, skills or prompts. Exclusions do not erase existing backups.

**All backup copies are plaintext**, including Git data and safety snapshots. Database encryption does not cover them.

## Chat message capture and injection (`chatMessage`)

These settings live under the `chatMessage` key in `~/.config/opencode/opencode-mem.jsonc`:

| Option                                                 | Default          | What it does                                                                                                                                                                                                                                                                                           |
| ------------------------------------------------------ | ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `enabled`                                              | `true`           | Capture authored user prompts and inject memory context.                                                                                                                                                                                                                                               |
| `recall`                                               | `"relevant"`     | How injected memories are chosen: `"relevant"` embeds the user message and runs vector search each turn; `"both"` prefers relevant then fills remaining slots with newest-N. Former `"recent"` configs map to `"relevant"`. Context always refreshes each authored turn (issue #460).                  |
| `recallScope`                                          | `"default"`      | Scope for auto-recall: `"default"` follows `memory.defaultScope`, or force `"project"` / `"all-projects"`. When searching all projects, hits from the current project get a small similarity boost.                                                                                                    |
| `similarityThreshold`                                  | (top-level)      | Optional per-inject floor; otherwise uses the top-level `similarityThreshold`.                                                                                                                                                                                                                         |
| `maxMemories` / `excludeCurrentSession` / `maxAgeDays` | `3` / `true` / — | How many memories the injected context holds, whether memories captured in the current session are excluded, and an optional age cutoff in days.                                                                                                                                                       |
| `filterInjectedPrompts`                                | `true`           | Skip prompt text injected by the host or by other OpenCode plugins (system reminders, orchestration directives, background-task notifications) so it is never stored as if the user had typed it.                                                                                                      |
| `injectionMarkers`                                     | built-ins        | Extra markers identifying injected blocks; added to the built-in list, never replacing it.                                                                                                                                                                                                             |
| `captureChildSessions`                                 | `false`          | Capture prompts from orchestrator child sessions (sessions with a `parentID`, e.g. OpenCode task/subagent children). Their "user" messages are written by the parent agent, not by you, so by default they are not stored, auto-captured, used for profile learning, or given injected memory context. |

Chat recall applies session and age exclusions before each candidate limit. For short
follow-ups such as “go ahead” or “dann mach das so”, it can include up to 512 characters
from the closest substantive prompt among the previous four in the same session.
This text is part of the single search query, including when using remote embeddings.

Chat search recognizes technical identifiers and uses the content score directly when
there is no tag vector. After the similarity cutoff, a small freshness bonus (30-day
half-life; pinned items retain the full bonus) and maximal marginal relevance favor
recent, complementary evidence. Diversity uses stored vectors, not extra model calls.
Exact duplicate text is included only once. Manual search and update-on-capture keep
their original scoring. Run `bun run bench:recall` for a synthetic local comparison
with fixed vectors, excluding model and network latency.

The rendered chat context is capped at 16 KiB UTF-8 including markup, with up to 4 KiB
each for the profile and each memory. Long blocks retain their beginning and end.
These limits do not truncate stored data. Setting
`chatMessage.maxMemories` to `0` disables project-memory injection while still allowing
the user profile to be injected when enabled.

Injected memory tags identify `selection="recent"` or `selection="semantic"`.
Recent selections (including fallback and recent fill in `both`) have no
numeric score. Semantic selections carry a finite `retrieval_score` when available;
this is a ranking signal that can include the current-project boost, not a probability
of relevance or factual correctness. Missing or invalid scores are omitted. This
replaces the former `relevance="...%"` prompt attribute. Freshness and diversity affect
order, not the displayed score. Compaction retains its existing format.

When semantic recall fails (for example, embedding is unavailable), `relevant` and
`both` fall back to the existing recent listing with the same scope, count, session,
and age restrictions. A successful search with no eligible matches stays empty in
`relevant`; `both` still fills from recent as usual. Partial-shard warnings do not
trigger failure fallback. If recent fallback also fails, recall remains empty and
nonfatal. Missing-query fallback and per-turn refresh behavior are unchanged.

**Fork — post-discovery recall (`memory` mode `recall`).** Upstream recall only
queries authored user turns, so facts discovered mid-task (paths found via
read/grep/glob, errors, decisions) never re-enter context. Mode `recall` runs a
relevance search for a compact query (task description plus touched
modules/files/features), registers deduped hits into the per-session injected set,
and delivers the hits through system context on subsequent model requests (never
as synthetic user prompts or transcript message parts):

```typescript
memory({
  mode: "recall",
  query: "auth token refresh src/auth/session.ts",
  scope: "project",
  limit: 5,
});
```

- `limit` defaults to `5` and is clamped to `1..20`. Scope and the similarity
  threshold follow the configured recall settings (`chatMessage.recallScope` /
  `memory.defaultScope`, top-level `similarityThreshold`); current-session
  exclusion applies as configured.
- Gates: mode `recall` requires `chatMessage.enabled`, an active session, and a
  non-child, non-internal session (child sessions stay excluded unless
  `chatMessage.captureChildSessions` is `true`). Registration is logged as
  `Memory recall registered` and, when new hits are added, `Memory context injected`.
- Opt-in auto-trigger (`recallAutoTriggerEnabled`, default `false`): the first
  configured edit tool call in a session fires one recall built from the original
  prompt plus tracked read/grep/glob paths. Firing and skipped runs are logged as
  `Memory recall auto-trigger fired` / `Memory recall auto-trigger skipped`.

**Fork — DCP sidecar re-injection.** Dynamic Context Pruning (DCP) compresses
sessions without emitting `session.compacted`, so native compaction restoration
never runs under DCP. With `dcpSidecarWatchEnabled: true` (default `false`), the
plugin watches the read-only DCP sidecar (`forkSchemaVersion === 4` strictly;
unknown schema, parse, or shape failures are unreadable and never throw nor
advance the change key) and re-injects the active memory set plus a fresh
relevance search seeded from the newest block summary via system context. Trigger
sources are `native-compaction` and `dcp-sidecar` (watch plus per-hook
signature/mtime fallback); the active-set key commits only after a successful
apply. Invariant: register the memory plugin's context hook **after** DCP when
both are enabled — the hook logs `Memory plugin context hook enter` for order
diagnosis, and injected memories are delivered via system context outside the
DCP message projection.

**Fork — compressed-transcript capture.** `transcriptSource: "compressed"`
reconstructs the DCP model-facing view (active summaries at their anchors plus
the raw tail beyond the last covered/captured message) instead of summarizing
uncompressed history, which includes DCP control noise. Reconstruction replays
the DCP active set, drops `dcp_ignored` and DCP control messages, omits pruned
tool evidence as placeholders, and appends anchorless active summaries under an
explicit marker with a warning log. A per-session watermark at
`{storagePath}/dcp-capture-watermarks/{sanitizedSessionId}.json` prevents
re-capture. When the sidecar is missing, expired, or unreadable, capture falls
back per `compressedFallback` and the fallback is always logged (`DCP sidecar
fallback`); startup logs the resolved sidecar directory and count (`DCP sidecar
probe`). The sidecar is read-only input: the plugin never modifies DCP state,
changes DCP algorithms/storage, or emits custom bus events, and compressed
capture reuses the existing credential-redaction and `<private>` pipeline.

| Key                        | Default                      | What it does                                                                                                                                                                                                                    |
| -------------------------- | ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `transcriptSource`         | `"native"`                   | `"native"` = upstream host-history capture. `"compressed"` = capture from the reconstructed DCP view above.                                                                                                                     |
| `compressedFallback`       | `"evidence"`                 | Fallback when compressed capture cannot read the sidecar: `"evidence"` (saved capture evidence) or `"native"` (host history). Always logged.                                                                                    |
| `dcpSidecarDir`            | (resolved)                   | Optional sidecar directory override (path expanded). Unset replicates the DCP env-or-homedir builder, re-resolved on every check.                                                                                               |
| `dcpSidecarWatchEnabled`   | `false`                      | Watch the sidecar for compression events and re-inject memory context. Read at startup; runtime toggling relies on the context-hook signature/mtime fallback.                                                                   |
| `recallAutoTriggerEnabled` | `false`                      | One-shot post-discovery recall on the first configured edit tool call per session.                                                                                                                                              |
| `recallAutoTriggerTools`   | `["edit", "write", "patch"]` | Tool names that fire the auto-trigger (trimmed, lowercased, deduped).                                                                                                                                                           |
| `autoUpdate`               | `false` (fork)               | Upstream npm cache-clear is neutralized by a fork guard so it cannot overwrite fork edits; `true` only logs a one-time notice.                                                                                                  |
| `memoryToolExposure`       | `"codemode"`                 | Fork: `"codemode"` = the `memory` tool is reachable only through Code Mode's `execute` tool (upstream V2 default). `"direct"` = the `memory` tool is callable by name. Unknown values are logged and fall back to `"codemode"`. |

**Fork — memory tool exposure.** `memoryToolExposure` controls how the `memory`
tool is registered with OpenCode V2 (registration in `src/host/adapter.ts`).
`"codemode"` (default) advertises the tool only in the Code Mode `execute`
catalog: the model cannot call `memory` by name, and Code Mode must be enabled
for the tool to be reachable at all. `"direct"` registers the tool as a normal
directly callable tool. Only the exact string `"direct"` opts out; any other
value is logged (`unknown memoryToolExposure value …; using "codemode".`) and
falls back to `"codemode"`. The value is read once at plugin setup, so changing
the setting requires a plugin reload/restart. `memoryToolExposure` is a
top-level scalar, so a project config can override the global config like the
other fork scalars.

Recommended configuration for a DCP setup (all fork flags are off by default for
upstream parity; installing from a local skill directory is unaffected):

```jsonc
{
  "transcriptSource": "compressed",
  "compressedFallback": "evidence",
  "dcpSidecarWatchEnabled": true,
  "recallAutoTriggerEnabled": true,
  "autoUpdate": false,
}
```

The plugin does not install or modify user skills. A local skill (for example a
project-context skill) may instruct the agent to finish discovery phases with a
terminal `memory` mode `recall` call (project scope, compact query, manual
`search` as fallback); that instruction lives outside this plugin.

Known limitations of compressed capture (by design in v1, pinned by tests):

- The high-water boundary is the native tail beyond the last covered/captured
  ID. Kept inter-block messages before that boundary are not re-captured as raw
  tail.
- Coverage is block-granular: a block spanning already raw-captured and new
  messages is captured as a summary once; fully captured blocks are skipped.
- Native-mode capture does not write the compressed watermark. Switching
  `transcriptSource` from `native` to `compressed` mid-session can re-capture
  that window once.
- Error/question tool input placeholder stubs are not mirrored (capture excludes
  tool arguments); the anchorless empty-summary log wording is informational.
- Only `forkSchemaVersion === 4` sidecars are readable. Unknown versions are
  treated as unreadable and use the configured fallback.

## Update-on-capture (optional)

Opt-in path that keeps memories current as facts change. When `updateOnCaptureEnabled` is
`true`, auto-capture embeds the new summary, searches for similar memories above
`updateOnCaptureSimilarityThreshold` (default `0.75`), and asks the capture model to
choose `add`, `update` (rewrite in place), or `supersede` (save new + soft-delete old into
trash). Pinned memories are excluded before the candidate limit. If a replacement is
already present on replay, a failed supersede does not roll it back. Default is off so existing installs keep add-only
behavior.

```jsonc
"updateOnCaptureEnabled": true,
"updateOnCaptureSimilarityThreshold": 0.75,
"updateOnCaptureMaxCandidates": 5,
```

Tip: with the default `Xenova/nomic-embed-text-v1`, `embeddingUseTaskPrefixes` is **on**
(`true`). After upgrading from 2.x, re-embed existing memories (or set
`embeddingUseTaskPrefixes: false`) so store and query vectors stay aligned. Optionally
lower recall `similarityThreshold` if matches feel too strict.

## Dreaming (optional memory consolidation)

Opt-in background pass that finds **related** memories (similarity floor `0.75` by
default, independent of `deduplicationSimilarityThreshold`), asks the configured
`opencodeProvider` / `opencodeModel` (with `memoryModel` / `memoryApiUrl` as fallback,
same channel order as auto-capture) to `merge`, `update`, `supersede`, `keep`, or `flag`
contradictions, and soft-deletes superseded rows into recoverable trash. Pinned memories
are never touched. Set `dreaming.crossProject: true` (or `memory.defaultScope:
"all-projects"`) to group across project tags; user-scope stays separate. Configure under
`dreaming` in `opencode-mem.jsonc`. `dreaming.enabled` (default `false`) gates only the
scheduled background run — the web UI **Dream** button and `POST /api/v2/dreaming/run` still
work when it is false (manual-only mode). Soft-deleted rows are hard-purged after
`dreaming.trashRetentionDays` during normal cleanup. The web UI also exposes **Trash**
(restore).

Enabled two-way Git sync (`backup.enabled: true`, `backup.provider: "git"`, `backup.git.mode: "sync"`) skips automatic dreaming even before the first upload is approved. Manual dreaming remains available. Local and one-way Git backups do not change the dreaming schedule.

Dreaming requires a valid keep ID and explicit drop IDs for rewrites. It prepares the
embeddings before moving any entries to trash. If the rewrite fails, it attempts to
restore only unchanged rows it moved itself. Cross-shard operations are not atomic;
a process interruption may still require restoring entries from Trash.

## Choosing / configuring embeddings

Embeddings power similarity search for memories and the user profile. Configure them in the same file (`~/.config/opencode/opencode-mem.jsonc`). There is **no MLX backend** — local embeddings use `@huggingface/transformers` with ONNX, not Apple MLX.

**Local (default):** set only `embeddingModel`. On first use the model is downloaded from Hugging Face and cached under `{storagePath}/.cache` (default `~/.opencode-mem/data/.cache`). The weights stay resident until `embeddingIdleTimeoutMs` of idle time (default 10 minutes), then the next memory operation re-warms them from the local cache (about a second, not a re-download). Set `embeddingIdleTimeoutMs` to `0` to keep them loaded for the process lifetime.

**Remote (OpenAI-compatible):** set both `embeddingApiUrl` and `embeddingApiKey`. The plugin then calls `{embeddingApiUrl}/embeddings` with a Bearer token. `embeddingApiKey` accepts the same secret formats as `memoryApiKey` (`literal`, `env://…`, `file://…`). Every remote request — including the startup warmup probe — sends `embeddingDimensions` (resolved from config/model map; integer 1–65536) as the JSON `dimensions` field alongside `input` and `model`, and the returned `data[0].embedding` vector must have exactly that length. A width mismatch, invalid JSON, or a missing embedding fails fast without retries, with an error naming the returned and expected dimensions and the model; transient failures (HTTP 429/5xx, network errors, timeouts) still retry as before.

**Provider support required for remote truncation:** forwarding `dimensions` is unconditional. Choose a provider/model that accepts and honors `dimensions` when relying on remote truncation. A provider/model that rejects the field (for example OpenAI `text-embedding-ada-002` returns HTTP 400) or a strict OpenAI-compatible endpoint fails fast as a non-retryable error, and a provider that ignores `dimensions` fails the length check. In those cases, use local embeddings or a provider that honors `dimensions`.

**Docker / remote-only install size (#525):** For a remote-only deployment, build a private tarball from a checkout in a separate build stage. The build stage still needs the normal development dependencies. The runtime install below never requests Transformers or ONNX, but retains Turso's platform bindings.

```bash
# Build stage, from the repository root
bun install --frozen-lockfile
bun install --cwd web --frozen-lockfile
bun run pack:remote

# Runtime stage, in a clean project with the tarball copied in
bun add ./opencode-mem-remote.tgz
```

Point OpenCode's `plugins` at the absolute path to the installed `node_modules/opencode-mem` directory, not the registry specifier. Set both `embeddingApiUrl` and `embeddingApiKey` at runtime. Embedding inputs go to that endpoint. Rebuild the tarball to upgrade, or switch to the standard package for local embeddings.

**Standard registry installs:** `@huggingface/transformers` and `onnxruntime-node` are `optionalDependencies` (still installed by default for local embeddings). Setting `embeddingApiUrl` alone does **not** shrink `node_modules`. In a dedicated remote-only install you can instead prune the unused local stack (~740 MB including transitive `onnxruntime-web`):

```bash
rm -rf node_modules/@huggingface/transformers \
  node_modules/onnxruntime-node \
  node_modules/onnxruntime-web
```

Do **not** use `install --omit=optional` alone — that also drops Turso's platform-specific native bindings. Reinstall (without pruning) if you later need local embeddings.

| Key                        | Role                                                                                                                                   |
| -------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `embeddingModel`           | Hugging Face id (local) or API model name (remote). Default: `Xenova/nomic-embed-text-v1`                                              |
| `embeddingDimensions`      | Optional override; usually omit locally (built-in map). Remote: sent as `dimensions`, returned length must match exactly               |
| `embeddingPooling`         | Local pooling: `"mean"` (default), `"cls"`, or `"last_token"`. Unset → small known-model preset or `"mean"`                            |
| `embeddingQueryPrefix`     | Prefix for query-task embeddings. Unset → model preset or Nomic when `embeddingUseTaskPrefixes` is true. Explicit `""` disables        |
| `embeddingDocumentPrefix`  | Prefix for document-task embeddings (same resolution rules as `embeddingQueryPrefix`)                                                  |
| `embeddingUseTaskPrefixes` | Nomic `search_query:` / `search_document:` prefixes when custom/preset prefixes are unset. Default `true`                              |
| `embeddingDtype`           | Optional local ONNX dtype override (e.g. `"q8"`, `"fp32"`). When set, passed to transformers.js `pipeline({ dtype })`                  |
| `embeddingIdleTimeoutMs`   | Release the local model after this many idle milliseconds. Default `600000` (10 minutes). `0` keeps it loaded for the process lifetime |
| `embeddingApiUrl`          | Base URL for an OpenAI-compatible embeddings API (no trailing path beyond `/v1`)                                                       |
| `embeddingApiKey`          | API key for that endpoint (required together with `embeddingApiUrl`)                                                                   |

Recommended local models:

| Model                                | Dims | Notes                                             |
| ------------------------------------ | ---- | ------------------------------------------------- |
| `Xenova/nomic-embed-text-v1`         | 768  | Default; multilingual, 8192 context; mean pooling |
| `Xenova/jina-embeddings-v2-base-en`  | 768  | English-only, 8192 context                        |
| `Xenova/jina-embeddings-v2-small-en` | 512  | Faster, 8192 context                              |
| `Xenova/all-MiniLM-L6-v2`            | 384  | Very fast, 512 context                            |
| `Xenova/all-mpnet-base-v2`           | 768  | Good quality, 512 context                         |
| `Xenova/bge-m3`                      | 1024 | Multilingual; auto CLS pooling                    |
| `intfloat/multilingual-e5-large`     | 1024 | Auto `query:` / `passage:` prefixes               |

Example — remote OpenAI embeddings:

```jsonc
{
  "embeddingApiUrl": "https://api.openai.com/v1",
  "embeddingApiKey": "env://OPENAI_API_KEY",
  "embeddingModel": "text-embedding-3-small",
}
```

Example — remote truncation via OpenRouter (Qwen3-Embedding; the provider must honor `dimensions`):

```jsonc
{
  "embeddingApiUrl": "https://openrouter.ai/api/v1",
  "embeddingApiKey": "env://OPENROUTER_API_KEY",
  "embeddingModel": "qwen/qwen3-embedding-8b",
  "embeddingDimensions": 1024,
}
```

Example — local bge-m3 (pooling defaults to CLS via preset; override if needed):

```jsonc
{
  "embeddingModel": "Xenova/bge-m3",
  // "embeddingPooling": "cls",
  // "embeddingDtype": "q8",
}
```

Changing `embeddingModel`, dimensions, pooling, or task prefixes can require re-embedding stored memories so store and query vectors stay aligned. Prefer picking a model (and pooling/prefix settings) once and sticking with them for a given data directory. Known Hugging Face mirrors of the same weights (for example legacy `baai/bge-m3` metadata vs config `Xenova/bge-m3`) are treated as the same vector space and do not force a re-embed.

Remote embeddings bypass the local ONNX runtime on supported hosts. The plugin still needs the local database binding listed under [Prerequisites](../README.md#prerequisites). Pair remote config with the post-install prune above when you want a smaller image.

**Windows + OpenCode/Bun:** Local embeddings run `onnxruntime-node` in a **subprocess** (never inside the OpenCode host) so Bun↔ORT NAPI segfaults cannot take down `opencode serve` ([#518](https://github.com/tickernelz/opencode-mem/issues/518), [oven-sh/bun#28008](https://github.com/oven-sh/bun/issues/28008)). Runtime order: Node.js → Bun on PATH → the OpenCode binary itself via `BUN_BE_BUN=1` (Bun ≥ 1.2.16; no separate Node install required). Or set `embeddingApiUrl` + `embeddingApiKey` for remote embeddings. Override with `OPENCODE_MEM_EMBEDDING_SUBPROCESS=0` (in-process, not recommended on Windows) or `=1` (force subprocess on other OSes). The parent `SIGKILL`s the worker on dispose/idle/timeout and re-spawns after a worker crash.

On supported platforms, `opencode-mem` pins `onnxruntime-node@1.31.1` (Ort::Env teardown fix from `1.24.1` / #225) and loads transformers through a CJS resolve shim so OpenCode nested installs keep that binding. Transformers is resolved to an absolute path before that shim is installed so OpenCode's Bun `--compile` host does not fail with `Cannot find module '@huggingface/transformers' from ''`. After upgrading, clear OpenCode's nested plugin cache (`~/.cache/opencode/packages/opencode-mem@*`) and reinstall.

## Memory Scope

- `scope: "project"`: query only the current project. This is the default.
- `scope: "all-projects"`: query `search` / `list` across all project shards.
- `memory.defaultScope` sets the default query scope when no explicit scope is provided.

## Web UI HTTP Basic Auth

When `webServerHost` is set to anything other than loopback (for example `0.0.0.0`), the web UI is reachable by anyone on the network. To keep your memories off the LAN, gate the web server with HTTP Basic Auth via the same config file used for everything else:

```jsonc
{
  "webServerHost": "0.0.0.0", // optional: reach the UI from the LAN
  "webServerAuthPassword": "pick-a-strong-one",
  "webServerAuthUsername": "admin", // optional, defaults to the current OS user
}
```

| Field                   | Default           | Effect                                                                                                                       |
| ----------------------- | ----------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `webServerAuthPassword` | _(empty)_         | When set, the server demands HTTP Basic Auth credentials on every request. Leave empty to keep the open-by-default behavior. |
| `webServerAuthUsername` | OS user (`$USER`) | Username required by the Basic Auth challenge.                                                                               |

`webServerAuthPassword` accepts the same secret formats as `memoryApiKey`:

- a literal string (simple, fine for personal machines),
- `env://SOME_ENV_VAR` to pull the value from the environment at startup,
- `file:///path/to/secret` to read it from a file (`chmod 600` recommended — the plugin will warn if the file is world-readable).

The browser will pop its native Basic Auth dialog and remember the credentials for the current session; closing all browser windows discards them, so reopening the browser requires signing in again. Credentials are compared with a constant-time check, and the unauthenticated 401 response carries `Cache-Control: no-store` so no intermediate cache will replay it. CORS is also relaxed once auth is on, so other tools on the same LAN can talk to the API after authenticating.
