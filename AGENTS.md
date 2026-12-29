# AGENTS.md

Persistent memory plugin for OpenCode (Turso vector search, auto-capture, Svelte web UI).

## Stack

| Piece     | Details                                                               |
| --------- | --------------------------------------------------------------------- |
| Runtime   | **Bun** only (`bun` / `bunx`, not npm/npx)                            |
| Backend   | TypeScript under `src/` (folders = domains: host, memory, capture, …) |
| UI        | Svelte in `web/`, built to `dist/web`                                 |
| Plugin    | Entry `src/plugin.ts` + `src/host/`; tags via package export `./tags` |
| Platforms | Apple Silicon / Linux / Windows OK — **not** Intel Mac (`darwin/x64`) |

## Commands

```bash
bun install
bun test                         # full suite (~local Quality/smoke gate)
bun test path/to/file.test.ts    # targeted
bun run typecheck
bun run check                    # format + lint + typecheck (must be green before PR)
bun run build
bun run web:dev                  # UI only (SIM: OPENCODE_MEM_SIM=1)
```

## Definition of done (local CI)

PR CI is a fail-fast cascade: `check` → Linux smoke → macOS smoke → Windows smoke. Embedding (path-triggered) is likewise staged: Ubuntu → Windows → nested macOS. Full 5-OS matrices run on `main` / weekly / dispatch only.

Locally, before you call a code change done:

1. Touched tests: `bun test <relevant files>`
2. Always when code/config changed: `bun run check`
3. When touching packaging, plugin exports, or `src/embedding/**`: `bun run build`, then consider `node scripts/smoke-test.mjs` after pack if needed
4. Nested OpenCode / real ONNX embedding smokes are heavy — run only when those paths change (`scripts/verify-*.mjs`)

Do **not** claim CI is green from local alone; do claim the gates above passed.

## Git — Conventional Commits required

Use [Conventional Commits 1.0.0](https://www.conventionalcommits.org/en/v1.0.0/) for every commit **and** (with squash-merge) the **PR title**.

```
<type>[optional scope]: <description>
```

Allowed types: `feat` `fix` `docs` `style` `refactor` `perf` `test` `build` `ci` `chore` `revert`  
Imperative, no trailing period; scope optional (`fix(turso):`); breaking via `!` or `BREAKING CHANGE:` footer.

Example: `fix(ai): harden provider discovery`

## Pull requests

- Base: `main` · **PR title** = landing commit on `main` (Conventional Commit subject; repo squash-merges)
- **Ready for review is the default.** Once implementation, self-review, and required local checks are complete, open the PR with `gh pr create` (no `--draft`). Do not wait for maintainer review or pending remote CI to request review.
- Use `--draft` only for unfinished work or when the user explicitly requests it. When finishing work on an existing draft, run `gh pr ready <number>` unless the user asked to keep it in draft.
- **Before reporting a PR task complete**, run `gh pr view <number> --json url,isDraft` and verify `isDraft` is `false`. If the PR remains a draft, report why and what is needed to make it ready. Report pending or failed CI separately.
- Body **must** follow [`.github/PULL_REQUEST_TEMPLATE.md`](.github/PULL_REQUEST_TEMPLATE.md) (Summary, Test plan, Checklist) — fill every section; no Conventional Commit syntax in the body
- Before opening / marking ready: `bun run check` + relevant `bun test` (full `bun test` when the change is broad)
- Update README/docs when behavior or process changes

## Habits

- Match local patterns; no drive-by refactors; keep diffs focused
- Prefer libraries already in the tree
- Never commit secrets, `data/`, or `node_modules`
- Only commit when explicitly asked; ask before destructive git (`push --force`, hard reset, history rewrite)
- Prefer a small PR over a mixed large one

# GitNexus — Code Intelligence

GitNexus gives a structural view of the codebase: who calls what, what breaks on a change, and which files a rename must touch. It is a snapshot of the last `gitnexus analyze` — git remains ground truth for what changed on disk.

This project is indexed as `opencode-mem`. GitNexus tools are Code Mode tools in the `gitnexus` namespace: inside `execute`, find a tool's exact path and signature with `search({ namespace: "gitnexus", query: "<tool>" })`, then call it as `await tools.gitnexus.<tool>({ ..., repo: "opencode-mem" })`. Never call them directly or via the shell; prefer a targeted `query` over listing the whole namespace (results include full descriptions).

## Enabled Tools

| Code Mode path                  | Use for                                                                |
| ------------------------------- | ---------------------------------------------------------------------- |
| `tools.gitnexus.impact`         | Depth-ordered blast radius + risk grade before editing a shared symbol |
| `tools.gitnexus.context`        | Callers, callees, implements/extends for one symbol                    |
| `tools.gitnexus.rename`         | Graph-aware multi-file rename — always `dry_run: true` first           |
| `tools.gitnexus.detect_changes` | Changed symbols and impacted flows for a diff                          |
| `tools.gitnexus.list_repos`     | Discovering the repo name                                              |
| `tools.gitnexus.query`          | Hybrid BM25 + semantic concept search over execution flows             |
| `tools.gitnexus.trace`          | Shortest directed path between two symbols                             |

Not available: `cypher` (`tools.gitnexus.cypher`), `gitnexus://` MCP resources.

## Always Do

- Use `tools.gitnexus.query` with the project's own identifiers/nouns first. When a repo has no embeddings yet, query is keyword-only (check for a semantic-unavailable `warning` or near-zero `timing.vector`) and a term that matches nothing returns generic flows; `priority` is a rank score, not a confidence threshold. Treat query output as a shortlist: verify the concept exists (`grep` an identifying class/method) and confirm the hit with `tools.gitnexus.context` before trusting the ranking.
- For common names (`save`, `update`, `run`), pass `from_uid`/`to_uid` or repo-relative `from_file`/`to_file` to `tools.gitnexus.trace`; otherwise expect `status: "ambiguous"` with a candidate list to pick from.
- Resolve the symbol before analyzing it — `grep` for the name to get its real `file_path`. Users name the wrong class often enough that a name-only call returns a confident answer about the wrong symbol.
- Run `await tools.gitnexus.impact({ target, file_path, direction: "upstream", summaryOnly: true, repo: "opencode-mem" })` before editing any existing symbol — function, class, method, property, or constant — and report the risk grade to the user.
- Warn the user before editing when impact returns HIGH or CRITICAL.
- Run `await tools.gitnexus.detect_changes({ scope: "all", repo: "opencode-mem" })` before committing.
- Use `summaryOnly: true` on the first `impact` call for any symbol — a full dump on a hub symbol floods context.
- Treat an empty impact result as unproven, not safe. `risk: UNKNOWN`, `epistemic: lower-bound`, `partial`/`truncated`, or an empty query/trace means the index could not answer — cross-check with `grep` before editing. Only a nonempty upstream walk with <5 direct dependants earns LOW; confirm `direction: "upstream"` exactly.
- `grep` for the old name after every rename — the graph cannot see string literals, comments, annotation values, or resource IDs, reflective calls (`Class.forName`, `Method.invoke`), or dispatch beyond modeled edges (Spring DI/AOP _is_ modeled where extractors cover it; `dispatchBoundary` means statically untraceable callers may exist).

## Never Do

- NEVER edit a symbol without first running `tools.gitnexus.impact` on it.
- NEVER rename with find-and-replace — use `tools.gitnexus.rename`.
- NEVER trust the graph for which files changed — `tools.gitnexus.detect_changes` misses untracked files.
- NEVER call gitnexus tools outside `execute` or via the shell tool.

## Index Maintenance

Check freshness from the project root with `gitnexus status`. It compares the indexed commit against the current one and prints `Status: up-to-date` or marks it stale. If stale, rebuild with `gitnexus analyze`. These two commands are the only shell exceptions to the no-shell rule for gitnexus tools.

After an embeddings run, verify coverage with `gitnexus status --json`: check `embeddingProgress` (no pending/failed job, no unexpected `excludedNodes`), `capabilities.vectorSearch.status` is `exact-scan` (Windows) or `vector-index` — not `unavailable` — and `vectorSkip` is absent. If chunks exceed `GITNEXUS_SEMANTIC_EXACT_SCAN_LIMIT`, update the limit in both the analyze shell and the MCP server `environment`, then restart the MCP server; no re-embed is needed.
