# OpenCode memory plugin fork – implementation spec (26 Dec 2026)

**Purpose:** handoff spec for the coding agent implementing a fork of `tickernelz/opencode-mem` (MIT) adapted to Marco's OpenCode setup, in particular pairing with his custom compression plugin **Dynamic Context Pruning Fork (DCP)**.
**Precedence:** the live upstream and DCP source code outrank this document. Where this spec and the code disagree, follow the code and note the discrepancy. Items are labelled: **[Verified]** (source/user-confirmed), **[Decided]** (agreed 26 Dec 2026), **[Proposed]** (recommendation — coding agent/user to confirm), **[Unknown]** (must be established during implementation; do not assume).
Companion evidence: note 'OpenCode memory plugins – research brief (26 Dec 2026)'.

## 1. Goal and non-goals

**Goal:** long-lived primary agent sessions gain automatic, cross-session project memory (implementation facts, quirks, build/test/environment knowledge, decisions) that is (a) created and maintained automatically, (b) injected at the right moments — including after context discovery and after DCP compression, not only after user messages — and (c) captured from the same compressed session view the model actually sees, under a config gate.
**Non-goals (v1):** replacing AGENTS.md/project docs; changing DCP's compression algorithms; Markdown-vault backend, encryption, backup/sync, skills-library changes; cross-project memory redesign (see §10).

## 2. Verified setup facts

*   **[Verified, user]** Native OpenCode compaction is **not used**. DCP handles compression. OpenCode host transcript/storage is left untouched.
    
*   **[Verified, DCP agent source report]** DCP persists only compression blocks + metadata in a per-session sidecar JSON, written atomically (tmp + rename): `$XDG_DATA_HOME/opencode/storage/plugin/dcp/{sessionId}.json`, fallback `~/.local/share/opencode/storage/plugin/dcp/`. On Marco's Windows machine `XDG_DATA_HOME=D:\marco\AppData`, so sidecars land in `D:\marco\AppData\opencode\storage\plugin\dcp\`. Path builder is env-or-homedir only, resolved per call (`lib/state/persistence.ts:75-83`), no config override.
    
*   **[Verified]** DCP rebuilds the compressed view in memory on every LLM call (V2 `context` hook, cloned projection): at each block anchor a synthetic user message with `block.summary` is inserted and covered messages skipped. No altered transcript is stored. Sidecar retention default 7 days; on expiry blocks drop and full host history becomes visible again (sidecar is a cache, not source of truth).
    
*   **[Verified]** DCP additive host writes only: notification messages tagged `metadata.dcp_ignored: true` (stripped from model view) and the `/dcp-compress` trigger prompt. Existing messages are never edited/deleted.
    
*   **[Verified]** `prune.tools` persisted shape is a map `callID -> tokenCount`, but **presence of the key is the decision**; values are never read. Replacement text is re-derived at projection time from the live message part. Keys come from block coverage, strategy marks (dedup/purgeErrors), and sweeps (sweep keys have no block record and exist only in this map).
    
*   **[Verified]** Consolidation ordering: active-set replay sorted by `createdAt` asc then `blockId` (`lib/messages/sync.ts`); a block deactivates if its origin (`compressMessageId`) is missing or it is user-deactivated; an active block suppresses its currently-active `consumedBlockIds`; it claims its anchor only if `anchorMessageId` is present. Emission (`lib/messages/prune.ts`) is a single walk in anchor-position order; consumed blocks never emit. `includedBlockIds` is persisted identical to `consumedBlockIds` and has no readers. **Hazard:** anchor absent but origin present → block stays active, coverage still suppresses messages, summary is silently never emitted.
    
*   **[Verified, user]** Workflows run through long-lived primary sessions that delegate to short-lived subagent (child) sessions. A context-discovery phase (project docs/codebase exploration) precedes implementation; the real task scope often only becomes clear during/after discovery.
    
*   **[Verified, research]** User is on a Windows desktop; plugin must be open source + locally hostable free; paid helper LLM/embedder calls are acceptable; memories may use any local format incl. embeddings.
    
*   **[Unknown]** OpenCode host surface (Desktop app vs CLI TUI) and version. DCP targets the V2 plugin surface (`ctx.session.hook`), so the fork should target the same generation; confirm during implementation.
    

## 3. Upstream opencode-mem systems (as-is)

### 3.1 Creation

*   **Auto-capture (default on):** authored user prompts are queued via the chat-message pipeline (host/plugin-injected prompts filtered via `filterInjectedPrompts`/markers). At session idle (debounced, default 10s; session deletion captures immediately; startup recovery sweep exists), a structured-output AI call to the configured capture provider summarises the work into memories. Input prefers the live host transcript; bounded event evidence (final assistant text + privacy-filtered tool outcomes ≤2 KiB/result, ≤16 KiB total, ≤32 calls, omissions marked; no attachments/full logs/tool args) is fallback. Summaries ≤8 KiB, ≤8 short tags. The summariser prompt must distinguish plans/attempts/failures/observed results/unverified claims. Credential-shaped text is redacted before provider submission, persistence, and embedding; `<private>…</private>` regions are stripped fail-closed.
    
*   **Manual add:** `memory` tool `mode:"add"`, same redaction boundary.
    
*   **User profile:** separate cross-project summary (preferences/patterns/workflows), re-analysed every 10 analysed prompts (default), versioned.
    
*   **Import/migration:** memory export/import JSON; shard migration for moved repos; (Markdown backend only) indexing of existing `.md` files.
    

### 3.2 Storage

*   Per-project embedded Turso/libSQL shards under `storagePath/projects/`, keyed by hash of project identity (git remote or path; moving a repo orphans the old shard → migrate tool). Memory = text + tags + content/tags embedding vectors (`F32_BLOB`, exact cosine via `vector_distance_cos`, no FTS5; optional keyword-hybrid ranking), indexed `session_id`, timestamps, pin/trash flags.
    
*   Auxiliary DBs under `storagePath`: `metadata.db`, `user-prompts.db`, `user-profiles.db`, `ai-sessions.db`. Separate `skills.db` (skill library, not memories). Local embedding model cache under `{storagePath}/.cache` (default model ~0.5–2 GB RAM loaded; cache often hundreds of MB–2 GB) or remote embeddings endpoint.
    
*   Optional Markdown-vault backend (`.md` files source of truth, Turso rebuildable index), optional encryption at rest (7 ciphers, default AES-256-GCM; losing key = unreadable; backups plaintext), optional JSON/git backup-sync. **Out of scope for v1 fork changes** (§10) but must not be broken gratuitously.
    

### 3.3 Maintenance / removal

*   **Deduplication** (default on, threshold 0.9; pinned exempt).
    
*   **Update-on-capture** (default **off** → add-only): embed new summary, find >0.75 candidates (max 5), capture model picks add/update/supersede (soft-delete to trash); pinned skipped.
    
*   **Dreaming** (opt-in): related-threshold (0.75) consolidation — merge/update/supersede/keep/flag contradictions; superseded → trash; pinned untouched.
    
*   **Auto-cleanup** (default on): at most daily, delete prompts older than and memories not updated within retention (default 30d); pinned exempt.
    
*   **Manual remove/forget** → recoverable trash. **Pinning** protects from all mechanisms above.
    
*   **Re-embedding/dimension migration:** build+verify replacement shard, then swap; old kept as `.bak`.
    

### 3.4 Availability: injection and manual retrieval

*   **Automatic injection (**`chatMessage`**, default** `recall:"relevant"`**):** on each **authored user turn**, the user message is embedded and vector-searched; top `chatMessage.maxMemories` (default 3) memories at/above `similarityThreshold` (default 0.6, inherited from top-level) are injected as context (V2: system-context blocks, not transcript; V1: message-time injection). `both` fills remaining slots with newest; legacy `recent` = newest-N (`injectOn:"first"` injects once at session start; `"always"` every authored turn; relevant/both always refresh per authored turn, upstream issue #460). Exclusions applied before limit: current session (`excludeCurrentSession`, default true), optional `maxAgeDays`. `recallScope` follows `memory.defaultScope` (project default; all-projects boosts current project). Semantic failure falls back to recent listing; successful-but-empty stays empty in `relevant`. Scores are ranking signals, not correctness probabilities. User profile injected separately (caps 5/5/3).
    
*   **Compaction path:** native `session.compacted` invalidates cached context; a separate restoration re-injects session-specific memories. **Resumed sessions** rebuild injected context on next model request.
    
*   **Manual retrieval:** single `memory` tool (add/search/list/profile/forget/list-shards/migrate/export/import/help + backup modes); manual search defaults threshold 0.6 / up to 10 results. Web UI (`127.0.0.1:4747`) + API for browse/edit/pin/delete/stats/re-embed. Manual search works without a capture provider; agent-invoked, therefore not guaranteed.
    
*   **Known upstream issue to re-verify on the chosen base:** issue #524 (Nov 2026, v2.44.0 / OC Desktop 2.4.2 / Windows) — V2 `relevant` recall found matches via search/Web UI but injected only the user profile, silently. Trial must verify the injected block actually reaches model context (§8).
    

### 3.5 Providers and operational facts

*   Auto-capture/profile-learning need a structured-output-capable provider (`opencodeProvider`/`opencodeModel`, `inherit` only with live session; manual API fallbacks exist). Free Zen models fail structured capture. Thinking is disabled on the internal capture agent. Capture/profile calls add cost/latency per idle/10 prompts.
    
*   **Windows single-owner:** on Windows only one OpenCode server _process_ can own opencode-mem's DBs (Turso multiprocess WAL rejected); a second server instance is locked out of memory (other processes fail "database is locked"; registration/setup does not wait). Per server _instance_, not per session: many sessions/subagents inside one server share the owner. The fork does not change this.
    
*   Pin `opencode-mem@3` upstream (OpenCode hot-reloads `@latest` across majors); fork replaces this mechanism (§5.4).
    

## 4. Incompatibilities with Marco's setup

*   **INC-1 — Recall timing vs discovery.** Automatic recall queries only with authored user-message text at turn start. Exploration/discovery happens mid-turn via tool steps; discovered scope (modules, files, invariants, error strings) never becomes a recall query. Vague initial prompts yield weak/generic top-3 matches or none. Resumed-session/compaction rebuilds don't exist mid-task under DCP (no native compaction; no new authored turn during a long delegated run). → MOD-1, MOD-2.
    
*   **INC-2 — Subagent (child) sessions excluded by default.** `captureChildSessions:false` bundles: no prompt capture, no auto-capture, no profile learning, **no injected context** for children. Upstream PR #382 measured heavy pollution when enabled (618 stored prompts, 339 from child sessions; 24/87 memories child-derived; profile learning absorbed orchestrator style). → §5.5 policy.
    
*   **INC-3 — Native compaction never fires.** Upstream's post-compaction restoration and cache invalidation hang off `session.compacted`, which DCP never emits. → MOD-2.
    
*   **INC-4 — Capture reads the wrong transcript.** Upstream capture prefers the native host transcript. Under DCP that transcript is the full uncompressed history (potentially >2M tokens over a long session): capture summarises segments compression deliberately discarded, and capture cost scales with raw history instead of retained context. It also includes `dcp_ignored` notifications and the `/dcp-compress` trigger prompt. → MOD-3.
    
*   **INC-5 — Manual tool results are compressible.** A `memory search` tool result sits in the transcript; DCP may later compress/prune it away. → MOD-1 persistence via system context.
    
*   **INC-6 — No plugin-to-plugin event publish on V2.** V2 plugin contexts are subscribe-only on the event bus (OpenCode issue #50984); arbitrary custom event types cannot be published. The legacy V1 `event` hook reportedly never fires on Desktop 2.1.2 (issue #38604). Design must not depend on publishing custom events or on the legacy hook firing. → file-based contract in MOD-2.
    
*   **INC-7 — Silent-failure surface.** Upstream #524 shows injection can fail silently while search works and stats lack a per-message project-injection counter. In Marco's setup this would be nearly invisible. → explicit indicator/logging requirement in MOD-1/MOD-2 and trial checks (§8).
    

## 5. Required modifications

### MOD-1 — Post-discovery re-recall

1.  **Phase 0 (no fork; skill edit):** the context-discovery skill's final step instructs the agent to call `memory` search (scope: project) with a query composed of its task description + touched modules/files/features, before planning/editing. Skill text/location is the coding agent's domain. **[Decided]** to implement this step; exact wording agent's choice.
    
2.  **Fork: persistent recall mode.** Extend the existing `memory` tool with a recall mode (final name agent's choice) that runs the same search as `mode:"search"` but registers hits in the session's active injected-context set, delivered via system context on subsequent requests (V2) / equivalent upstream injection surface (V1 base if chosen). Dedupe by memory ID against already-injected set; respect existing scope/threshold/session-exclusion config unless the mode documents otherwise. Hits must survive DCP compression by construction (system context is outside DCP's message projection — verify once in trial; if the chosen base injects as messages instead, register hits as protected/pinned per §5.2 contract).
    
3.  **Fork: automatic just-in-time trigger (safety net).** **[Proposed]** On the session's first edit/write tool call, build a query from the original user prompt + tracked touched paths/modules (from read/grep/glob calls in this session), search, and inject delta hits once per session. Rate-limit and dedupe; log whenever it fires or finds nothing. Trigger point configurable; disableable.
    
4.  **Do not** embed raw large context (~100K) as the query: embedding truncates and dilutes; use compact structured queries (agent-authored or path/prompt-derived) per above.
    
5.  Log/indicator: every injection event (turn-start, recall mode, auto-trigger, post-compression) must be observable in logs and Web UI stats, specifically counting project-memory injections (closes the #524 observability gap).
    

### MOD-2 — Post-DCP-compression injection

1.  **Trigger:** sidecar change detection. Watch the DCP sidecar directory resolved with DCP's exact builder (§2), re-resolved per check (env may differ); use `fs.watch` on the directory (atomic rename ⇒ clean change events) **plus** an mtime check inside the context hook as fallback. No DCP code changes required; no custom bus events.
    
2.  **Action on trigger:** invalidate cached automatic context (mirroring native compaction), then re-inject: (a) the session's active recall set (MOD-1 hits + turn-start hits still relevant), and (b) a fresh relevance pass using the newest block summary text as query (compact and scope-rich). Dedupe against present context. Deliver via system context, **not** synthetic user prompts (avoids DCP message processing and notification filtering). **[Decided]** mechanism; exact block-selection (newest only vs all since last injection) agent's choice, logged.
    
3.  Generalise upstream's `session.compacted` handler into a trigger-source abstraction (`native-compaction` | `dcp-sidecar`) so upstream behaviour is preserved when native compaction is used.
    
4.  **Protected set:** memories injected via system context are outside DCP's message projection by construction on V2. If implementation finds any path where injected memories enter the message list, they must be registered with DCP as protected/pinned content (mechanism agent's choice; may require the only DCP-side change in this spec — justify in PR/commit).
    

### MOD-3 — Capture from reconstructed compressed transcript (config-gated)

1.  **Config:** `transcriptSource: "native" | "compressed"` (default `"native"` = upstream behaviour) **[Decided]**. Fallback when sidecar missing/expired/unreadable: explicit config `compressedFallback: "evidence" | "native"` **[Proposed: default** `"evidence"`**, always logged]**. Optional explicit sidecar-dir override for tests (**[Proposed]**); default must replicate DCP's builder exactly and re-resolve per read.
    
2.  **Reconstruction (capture-grade, from sidecar + native history):**  
    a. Load sidecar `PersistedSessionState`; read `prune.tools` **keys only** (values ignored).  
    b. Fetch native history via host session-context API; cache tail by last message ID (avoid refetching multi-M-token histories per idle where the API allows; check pagination/limits during implementation).  
    c. Replay active set exactly as DCP `sync.ts`: sort by `createdAt` asc, `blockId` tie-break; origin-missing → inactive; user-deactivated → inactive; active block deactivates+deanchors its currently-active `consumedBlockIds`; anchor claimed only if `anchorMessageId` present. Ignore `includedBlockIds`.  
    d. Emit by walking history in anchor order: insert block `summary` at anchor, skip covered messages (drop-set = the block's effective coverage as persisted — confirm exact field semantics from DCP source).  
    e. For remaining messages: tool parts whose callID ∈ `prune.tools` keys → omission placeholder (capture-grade; byte-identical DCP placeholder text **not** required). Question/error _input_ replacements not required (capture excludes tool arguments). Drop `dcp_ignored` messages; handle the `/dcp-compress` trigger consistently with DCP's model-view filtering (agent to confirm).  
    f. **Anchorless-active appendix (deliberate divergence) [Decided]:** active blocks whose anchor is absent (summary never emitted in model view) → append their summaries to the capture input under an explicit marker and log a warning. Capture must not silently lose these segments.
    
3.  **Capture-once watermark:** maintain per-session high-water mark (message/block IDs). Capture consumes only (i) block summaries not yet captured and (ii) native tail beyond the last covered/captured ID. A segment captured raw must never be re-captured later as a block summary and vice versa.
    
4.  Retention interplay: after sidecar expiry (7d) compressed view converges to native by DCP's own design; log mode transitions. Capture provider input stays bounded (summaries + tail) regardless of native history size.
    
5.  Startup probe: log resolved sidecar dir + existing sidecar count once, so path mistakes fail loudly.
    

### MOD-4 — Fork hygiene and config

*   Retain MIT notice. Isolate all changes in new/separable modules behind flags; defaults reproduce upstream behaviour (except the MOD-1 Phase-0 skill step, which is prompt-side).
    
*   Remove/replace upstream npm `autoUpdate` behaviour (it would overwrite fork edits); install the fork via local path, never `@latest`/semver ranges. Pin and document: fork base commit/version + compatible DCP version. Adaptation/rebasing policy: keep diff surface small so periodic rebases onto upstream releases stay cheap.
    
*   New config keys (final names agent's choice, semantics fixed): `transcriptSource`, `compressedFallback`, sidecar-dir override (optional), MOD-1 auto-trigger enable + trigger point, MOD-2 sidecar-watch enable. All other upstream defaults unchanged in v1 (incl. `captureChildSessions:false`, update-on-capture off, dreaming off — candidates for later trial tuning, not v1 changes).
    
*   Tests: upstream suite must pass; add reconstruction golden-fixture tests (§8) and unit tests for replay ordering, prune-by-presence, watermark, and anchorless appendix.
    

### 5.5 Child-session policy (v1)

Keep `captureChildSessions:false`. Subagents benefit via delegation briefs (primary may run MOD-1 recall and fold hits into the brief) and via the discovery-skill search step if the coding agent confirms the `memory` tool is callable inside child sessions (hook gate appears to be plugin-configured only — **[Proposed]** verify in trial). Revisit enabling child capture only with pollution metrics from a trial (INC-2). If DCP compression applies differently to child sessions, note it; **[Unknown]** in this spec.

## 6. DCP-side changes

**Expected: none for v1.** The sidecar (atomic writes, summaries, coverage IDs, prune key set) is sufficient read-only input. Any DCP change requires explicit justification (candidate: surfacing anchorless-active blocks beyond the capture appendix). Do not modify DCP's storage format as part of this work without updating MOD-3 accordingly.

## 7. Expected behaviour summary (Marco's setup, after mods)

*   Turn start: relevant memories (top-3 ≥0.6) + profile injected — unchanged.
    
*   After discovery: skill-directed `memory` recall (and/or first-edit auto-trigger) injects scope-specific hits; they persist as system context across the turn and across DCP compressions.
    
*   On DCP compression: sidecar change triggers cache invalidation + re-injection (active set + recall queried by newest summary), without any new user message.
    
*   At idle: capture summarises the reconstructed compressed view (block summaries + raw tail, capture-once), so memories reflect what the session actually retained. Child sessions remain excluded by default.
    
*   Manual `memory` search/list/add/forget and Web UI unchanged.
    

## 8. Verification protocol (acceptance)

On a throwaway project, with seeded memories (one build/test quirk from tool output, one decision, one preference):

1.  **Injection reality check (INC-7/#524):** confirm project-memory block present in actual model context after a user turn — not merely searchable via tool/Web UI.
    
2.  **Discovery recall:** vague prompt → discovery → skill recall step (and first-edit auto-trigger if enabled) → scope-specific hits injected; auto-trigger fires at most once per session.
    
3.  **Post-DCP injection:** force a DCP compression → sidecar changes → re-injection occurs with no new user message; no duplicate memory blocks.
    
4.  **Capture source discriminator:** a distinctive fact present only in a raw segment that DCP compresses away must **not** be captured in `transcriptSource:"compressed"`; a fact present only in a block summary **must** be captured; a segment first captured raw, later compressed, is captured **exactly once** total.
    
5.  **Reconstruction golden diff:** scripted session through real DCP → fork reconstruction diffed against DCP's model-facing view (tolerating placeholder text and the anchorless appendix). Re-run on DCP upgrades.
    
6.  **Child sessions:** default config → no injection/capture for children; confirm whether manual `memory` search works inside a child; if child capture ever enabled, inspect stored memories for orchestrator pollution.
    
7.  **Fallbacks:** missing/expired sidecar → configured fallback engages and is logged; `transcriptSource:"native"` reproduces upstream capture bit-for-bit behaviourally.
    
8.  **Economics/logging:** capture + embedding call counts per idle/turn/trigger recorded; injection events countable in stats/logs; no secrets in stored memories (spot-check redaction).
    

## 9. Open questions for the coding agent (resolve from live source; do not guess)

*   Host surface/version (Desktop vs CLI; V1 vs V2 entrypoint of chosen opencode-mem base) and fork base release (latest 3.x at implementation time vs 2.x line; #524 status on that base).
    
*   `ctx.session.context` API shape: pagination/limits for large histories; cost of full reads.
    
*   V2 context-hook registration order vs DCP (predicted: registration order, later plugin runs later). Non-load-bearing for this design (fork reads sidecar + host API, injects via system context), but confirm with the one-line timestamp check: DCP logs `DEBUG index: DCP v2 hook: enter` as first statement of its callback; compare with fork's entry log for the same session/kind.
    
*   Exact persisted coverage field for the emission drop-set (`directMessageIds` vs `effectiveMessageIds` incl. unioned consumed coverage) in `lib/state/types.ts` / `lib/compress/state.ts`.
    
*   Whether injected memories on the chosen base travel via system context (assumed V2) or message parts (V1) — determines if MOD-2 step 4 is needed.
    
*   DCP sidecar schema versioning/migrations (reader tolerance strategy).
    
*   Whether DCP compression applies to child sessions in Marco's setup.
    
*   Context-discovery skill file location and existing structure (for MOD-1 Phase 0 wording).
    

## 10. Out of scope (v1)

Markdown-vault backend changes; encryption/backup-sync changes; skills library; dreaming/update-on-capture enablement or tuning; `recallScope`/cross-project changes; Windows multi-server-instance DB ownership (upstream/Turso constraint, accepted); upstream PR contributions (optional later); any DCP algorithm changes.

## 11. Provenance

Upstream opencode-mem README/docs and issues #382/#460/#465/#466/#524 (accessed 26 Dec 2026); OpenCode issues #50984 (no V2 publish surface), #38604/#45549 (Desktop hook caveats); DCP internals as reported by Marco's coding agent from live source with file/line references (`lib/v2/index.ts`, `lib/v2/messages.ts`, `lib/messages/prune.ts`, `lib/messages/sync.ts`, `lib/compress/*`, `lib/state/persistence.ts`, `lib/state/types.ts`, `lib/state/utils.ts`) — not independently re-read by the spec author. Windows path fact (`XDG_DATA_HOME=D:\marco\AppData`) per DCP agent report of `MY_README.md`.