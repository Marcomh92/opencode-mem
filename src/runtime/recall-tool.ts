import { CONFIG } from "../config.js";
import { isInternalStructuredSession } from "../ai/opencode-provider.js";
import { searchMemoriesForRecall } from "../memory/memory-recall.js";
import { registerInjectedHits } from "../memory/session-injected.js";
import type { MemoryScope } from "../memory/client.js";
import { log } from "../shared/logger.js";
import { isChildSession } from "./sessions.js";

/** Inputs for `memory` tool recall mode. */
export interface RecallModeInput {
  query?: string;
  scope?: MemoryScope;
  limit?: number;
  sessionID?: string;
  directory: string;
  projectTag: string;
  client?: unknown;
}

/**
 * Executes `memory` mode `recall`: runs relevance search with configured scope/threshold,
 * registers deduped hits for persistent system-context injection, and returns a JSON summary.
 */
export async function executeRecallMode(input: RecallModeInput): Promise<string> {
  const query = input.query?.trim();
  if (!query) return JSON.stringify({ success: false, error: "query required" });
  if (!CONFIG.chatMessage.enabled) {
    return JSON.stringify({
      success: false,
      error: "recall mode requires chatMessage injection to be enabled",
    });
  }
  const sessionID = input.sessionID;
  if (!sessionID) {
    return JSON.stringify({
      success: false,
      error: "recall requires an active session context",
    });
  }
  if (
    isInternalStructuredSession(sessionID) ||
    (!CONFIG.chatMessage.captureChildSessions &&
      input.client &&
      (await isChildSession(input.client, sessionID)))
  ) {
    return JSON.stringify({
      success: false,
      error:
        "recall is unavailable in this session type (child/internal sessions do not receive injected context)",
    });
  }
  const limit =
    typeof input.limit === "number" && Number.isFinite(input.limit)
      ? Math.max(1, Math.min(20, Math.trunc(input.limit)))
      : 5;
  const hits = await searchMemoriesForRecall(input.projectTag, sessionID, query, {
    maxMemories: limit,
    ...(input.scope ? { scope: input.scope } : {}),
  });
  const { added, skippedIds } = registerInjectedHits(sessionID, "recall", hits, input.directory);
  const addedIds = new Set(added.map((memory) => memory.id));
  log("Memory recall registered", {
    sessionID,
    found: hits.length,
    added: added.length,
    skipped: skippedIds.length,
  });
  if (added.length > 0) {
    log("Memory context injected", {
      sessionID,
      source: "recall-mode",
      count: added.length,
      ids: added.map((memory) => memory.id),
    });
  }
  return JSON.stringify({
    success: true,
    query,
    count: hits.length,
    injected: added.length,
    alreadyInjected: skippedIds.length,
    message:
      added.length > 0
        ? `${added.length} memories registered for automatic injection into subsequent model context`
        : "No new memories registered (already injected or no hits above the configured threshold)",
    results: hits.map((r) => ({
      id: r.id,
      content: r.memory,
      similarity: Math.round((r.similarity ?? 0) * 100),
      injected: addedIds.has(r.id),
    })),
  });
}
