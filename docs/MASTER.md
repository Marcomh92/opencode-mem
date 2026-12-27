---
description: Entry point for opencode-mem developer documentation — fork overview, boundaries, reading path, and glossary.
keywords: [dcp, sidecar]
status: Current
related: [configuration.md, backup.md, projects.md, providers.md]
---

# OpenCode Memory (fork)

> Persistent memory for OpenCode V2 coding agents (Turso vector search, auto-capture, Svelte web UI), forked from `tickernelz/opencode-mem` v3.2.1 (base commit `8cc1859`) with opt-in Dynamic Context Pruning (DCP) integration. MIT license retained.

## System Boundaries

In scope (fork): `memory` mode `recall` and its first-edit auto-trigger; DCP sidecar-triggered memory re-injection; capture from the reconstructed compressed transcript; `projectInjections` stats counting. All fork flags default to upstream behaviour.

Out of scope (fork v1): DCP algorithms and storage (DCP is owned by the separate `opencode-dynamic-context-pruning-fork-v2` plugin/repo; the DCP sidecar is read-only input here); Markdown vault behaviour; encryption and backup/sync; the skills library; cross-project memory; dreaming and update-on-capture defaults; child-session capture default (`captureChildSessions: false`); the upstream npm auto-update mechanism (neutralized by a fork guard so it cannot overwrite fork edits).

## Tech Stack

| Technology                        | Purpose                                                                   | Version                                               |
| --------------------------------- | ------------------------------------------------------------------------- | ----------------------------------------------------- |
| Bun                               | Runtime, build, tests                                                     | project toolchain (`package.json`)                    |
| TypeScript                        | Plugin backend under `src/`                                               | —                                                     |
| Turso (`@tursodatabase/database`) | Embedded vector database under `storagePath`                              | —                                                     |
| Svelte                            | Web UI under `web/`                                                       | —                                                     |
| `@opencode/plugin`                | OpenCode V2 plugin surface                                                | `^2.4.2` (`package.json`)                             |
| DCP sidecar contract              | External read-only input (atomic writes, summaries, coverage, prune keys) | DCP v3.1.19 reference, `forkSchemaVersion 4` strictly |

## Directory Structure

| Directory      | Purpose                                                             |
| -------------- | ------------------------------------------------------------------- |
| `src/dcp/`     | DCP sidecar paths, types, strict reader, replay, watcher            |
| `src/capture/` | Native and compressed capture, watermark, toasts                    |
| `src/memory/`  | Memory store access, recall search, per-session injected set, stats |
| `src/runtime/` | Tool modes, prompts/context hooks, events, compression trigger      |
| `src/host/`    | OpenCode V2 host adapter and message helpers                        |
| `src/config/`  | Config schema, defaults, normalization, build                       |
| `web/`         | Svelte web UI (Stats view included)                                 |
| `tests/fork/`  | Fork test suites and golden fixtures                                |
| `docs/`        | User guides (this file is the developer entry point)                |

## Where to Start

1. [../README.md](../README.md) — fork notice, features, everyday usage, configuration essentials
2. [configuration.md](configuration.md) — every config key, including fork DCP/recall keys, recommended DCP config, and compressed-capture limitations
3. [providers.md](providers.md) — auto-capture provider requirements (structured output still required)
4. [projects.md](projects.md) — nested-repo sharing and moving/recovering memories
5. [backup.md](backup.md) — backup, restore, and Git sync

**Complete, always-current inventory:** run the docs index script (see the `project-docs-architect` skill) — every doc's `description`/`status`/`keywords`/`related` lives in its frontmatter. There is no per-doc index list to maintain here.

## Glossary

| Term                   | Definition                                                                                                                                                      |
| ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **DCP sidecar**        | Per-session JSON written atomically by DCP (summaries, effective coverage, prune tool keys); read-only input to this plugin, gated on `forkSchemaVersion === 4` |
| **Anchor**             | Message at which a DCP block summary is emitted during compressed-transcript replay                                                                             |
| **Capture watermark**  | Per-session JSON at `{storagePath}/dcp-capture-watermarks/{sanitizedSessionId}.json` recording which compressed blocks/raw tail were already captured           |
| **Injected set**       | Per-session set of memory IDs registered for delivery via system context (prompt recall, `recall` mode, auto-trigger, DCP re-injection)                         |
| **Compressed capture** | Auto-capture input reconstructed from the DCP active set plus the native raw tail, enabled by `transcriptSource: "compressed"`                                  |
