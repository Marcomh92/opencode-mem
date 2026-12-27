import { CONFIG, initConfig } from "../config.js";
import { DEFAULT_RECALL_TRIGGER_TOOLS } from "../config/normalize.js";
import { isInternalStructuredSession } from "../ai/opencode-provider.js";
import { log } from "../shared/logger.js";
import { searchMemoriesForRecall } from "../memory/memory-recall.js";
import {
  getSessionInjectionState,
  recordTouchedPaths,
  registerInjectedHits,
} from "../memory/session-injected.js";
import { isChildSession } from "./sessions.js";

const DISCOVERY_TOOLS = new Set(["read", "grep", "glob"]);
const PATH_KEY_PATTERN = /^(path|filepath|file_path|file|pattern|include|files)$/i;
const MAX_PATH_CHARS = 200;
// Prompt excerpt takes up to half the query budget; newest unique paths fill the rest.
const MAX_PROMPT_QUERY_CHARS = 1000;
const MAX_QUERY_CHARS = 2000;

/** Extracts bounded path/pattern strings from discovery or edit tool inputs. */
export function extractTouchedPaths(input: unknown): string[] {
  const paths: string[] = [];
  const visit = (value: unknown, keyHint?: string, depth = 0): void => {
    if (depth > 3 || value === null || value === undefined) return;
    if (typeof value === "string") {
      if (keyHint && !PATH_KEY_PATTERN.test(keyHint)) return;
      const trimmed = value.trim();
      if (!trimmed) return;
      paths.push(trimmed.slice(0, MAX_PATH_CHARS));
      return;
    }
    if (Array.isArray(value)) {
      if (keyHint && !PATH_KEY_PATTERN.test(keyHint)) return;
      for (const item of value) visit(item, keyHint, depth + 1);
      return;
    }
    if (typeof value === "object") {
      for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
        visit(nested, key, depth + 1);
      }
    }
  };
  visit(input);
  return [...new Set(paths)].slice(0, 20);
}

function buildAutoTriggerQuery(
  originalPrompt: string | undefined,
  paths: string[]
): { query: string; truncated: boolean } {
  const seen = new Set<string>();
  const uniquePaths: string[] = [];
  // Newest paths (current edit + latest discoveries) first so truncation drops old noise.
  for (const path of [...paths].reverse()) {
    const trimmed = path.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    uniquePaths.push(trimmed);
  }
  const promptText = originalPrompt?.trim() ?? "";
  const promptSlice = promptText.slice(0, MAX_PROMPT_QUERY_CHARS);
  let truncated = promptText.length > promptSlice.length;
  let query = promptSlice;
  if (uniquePaths.length > 0) {
    const separator = query ? 1 : 0;
    const remaining = MAX_QUERY_CHARS - query.length - separator;
    let pathText = uniquePaths.join(" ");
    if (pathText.length > remaining) {
      pathText = pathText.slice(0, Math.max(0, remaining)).trim();
      truncated = true;
    }
    if (pathText) query = query ? `${query}\n${pathText}` : pathText;
  }
  return { query: query.trim(), truncated };
}

/**
 * Observes tool calls per session: tracks paths touched by discovery tools and
 * runs the configurable one-shot post-discovery recall on the first edit tool.
 */
export function createToolRecallObserver(options: {
  directory: string;
  containerTag: string;
  canUseStorage: () => Promise<boolean>;
  client?: unknown;
}) {
  return async (input: { sessionID: string; tool: string; input: unknown }): Promise<void> => {
    try {
      initConfig(options.directory, { onlyIfChanged: true });
      if (!CONFIG.chatMessage.enabled) return;
      const sessionID = input.sessionID;
      if (!sessionID) return;
      if (isInternalStructuredSession(sessionID)) return;
      if (
        !CONFIG.chatMessage.captureChildSessions &&
        options.client &&
        (await isChildSession(options.client, sessionID))
      ) {
        return;
      }
      const tool = String(input.tool ?? "").toLowerCase();
      const toolPaths = extractTouchedPaths(input.input);

      const owner = options.directory;
      if (DISCOVERY_TOOLS.has(tool) && toolPaths.length > 0) {
        recordTouchedPaths(sessionID, toolPaths, owner);
      }

      if (!CONFIG.recallAutoTriggerEnabled) return;
      const triggerTools = (CONFIG.recallAutoTriggerTools ?? [...DEFAULT_RECALL_TRIGGER_TOOLS]).map(
        (name) => name.toLowerCase()
      );
      if (!triggerTools.includes(tool)) return;

      const state = getSessionInjectionState(sessionID, owner);
      if (state.autoTriggered) return;
      state.autoTriggered = true;

      const maxMemories = CONFIG.chatMessage.maxMemories ?? 3;
      if (maxMemories <= 0) {
        log("Memory recall auto-trigger skipped", {
          sessionID,
          tool,
          reason: "max_memories_zero",
        });
        return;
      }

      if (!(await options.canUseStorage())) {
        state.autoTriggered = false;
        log("Memory recall auto-trigger skipped", {
          sessionID,
          tool,
          reason: "storage_unavailable",
        });
        return;
      }

      const built = buildAutoTriggerQuery(state.originalPrompt, [
        ...state.touchedPaths,
        ...toolPaths,
      ]);
      if (!built.query) {
        state.autoTriggered = false;
        log("Memory recall auto-trigger skipped", { sessionID, tool, reason: "empty_query" });
        return;
      }
      if (built.truncated) {
        log("Memory recall auto-trigger query truncated", {
          sessionID,
          maxChars: MAX_QUERY_CHARS,
        });
      }

      const hits = await searchMemoriesForRecall(options.containerTag, sessionID, built.query, {
        maxMemories,
      });
      const { added, skippedIds } = registerInjectedHits(sessionID, "auto-trigger", hits, owner);
      log("Memory recall auto-trigger fired", {
        sessionID,
        tool,
        found: hits.length,
        added: added.length,
        skipped: skippedIds.length,
        touchedPaths: state.touchedPaths.length,
        truncated: built.truncated,
      });
      if (added.length > 0) {
        log("Memory context injected", {
          sessionID,
          source: "auto-trigger",
          count: added.length,
          ids: added.map((memory) => memory.id),
        });
      }
    } catch (error) {
      log("Memory recall auto-trigger error", {
        sessionID: input.sessionID,
        tool: input.tool,
        error: String(error),
      });
    }
  };
}
