import type { MemPart, MemPluginInput } from "../host/mem-host.js";
import { formatContextForPrompt } from "../memory/context.js";
import {
  loadRecallMemoriesForSession,
  searchMemoriesForRecall,
  type RecallMemory,
} from "../memory/memory-recall.js";
import {
  bumpInjectionVersion,
  clearSessionInjectionState,
  getActiveInjectedMemories,
  getInjectionVersion,
  getOrCreateDcpState,
  hasSessionInjectionState,
  noteAuthoredPrompt,
  peekSessionInjectionState,
  recordAutomaticInjection,
  registerInjectedHits,
  resetAllSessionInjectionState,
} from "../memory/session-injected.js";
import {
  computeSidecarBlocksKey,
  isDcpControlText,
  pickNewestSummaryBlock,
} from "../dcp/replay.js";
import { readDcpSidecar } from "../dcp/sidecar.js";
import type { CompressionTrigger } from "./compression-trigger.js";
import { buildRecallQuery } from "../memory/recall-query.js";
import { getTags } from "../memory/tags.js";
import { sanitizeMemoryContent } from "../memory/privacy.js";
import { userPromptManager } from "../profile/user-prompt/user-prompt-manager.js";
import { isConfigured, CONFIG, initConfig } from "../config.js";
import { log } from "../shared/logger.js";
import { filterInjectedParts } from "../capture/injected-prompt-filter.js";
import { isInternalStructuredSession, rememberSessionModel } from "../ai/opencode-provider.js";
import {
  isInternalCaptureSession,
  isChildSession,
  isStructuredSummaryPromptMessage,
} from "./sessions.js";
import { applyStructuredOutputChatParams } from "./providers.js";

export function createPromptHooks(
  ctx: MemPluginInput,
  tags: ReturnType<typeof getTags>,
  canUseStorage: () => Promise<boolean>,
  isDisposed: () => boolean,
  cancelPendingIdleCapture: (sessionID: string, reason: string) => void,
  latestAuthoredPrompts: Map<string, string>
) {
  const { directory } = ctx;
  // Multi-location processes share this module graph; scope session state by location.
  const owner = directory;
  const LATEST_AUTHORED_PROMPTS_LIMIT = 1000;

  // Capture remains tied to authored prompts. The V2 context hook can rebuild
  // request context when its in-memory session cache is lost on host/plugin reload.
  const capturePrompt = async (
    sessionID: string,
    messageID: string,
    parts: MemPart[]
  ): Promise<boolean> => {
    initConfig(directory, { onlyIfChanged: true });
    if (!isConfigured() || !CONFIG.chatMessage.enabled) return false;

    const textParts = parts.filter(
      (p): p is MemPart & { type: "text"; text: string } => p.type === "text"
    );

    if (textParts.length === 0) return false;

    // Host- and plugin-injected blocks can arrive in the same parts array as
    // real user input. Recording them would train both
    // auto-capture and profile learning on another plugin's boilerplate.
    const authoredParts = CONFIG.chatMessage.filterInjectedPrompts
      ? filterInjectedParts(textParts, CONFIG.chatMessage.injectionMarkers)
      : textParts;

    if (authoredParts.length === 0) return false;
    const userMessage = authoredParts.map((p) => p.text).join("\n");
    if (!userMessage.trim()) return false;
    // DCP notifications/control prompts are plugin traffic, never authored input.
    if (userMessage.trimStart().startsWith("▣ DCP |") || isDcpControlText(userMessage)) {
      return false;
    }

    if (isStructuredSummaryPromptMessage(userMessage) || isInternalStructuredSession(sessionID)) {
      return false;
    }

    // Orchestrator child sessions (task/subagent) have a parentID; their
    // "user" messages are parent-agent prompts, not human input. Skipping the
    // save keeps them out of auto-capture and profile learning. Like other
    // non-authored turns, a false return also skips memory-context injection
    // for that turn (the V2 prompt hook suppresses it).
    if (!CONFIG.chatMessage.captureChildSessions && (await isChildSession(ctx.client, sessionID))) {
      log("skipping child-session prompt capture", { sessionID });
      return false;
    }

    if (
      !latestAuthoredPrompts.has(sessionID) &&
      latestAuthoredPrompts.size >= LATEST_AUTHORED_PROMPTS_LIMIT
    ) {
      const oldest = latestAuthoredPrompts.keys().next().value;
      if (oldest !== undefined) latestAuthoredPrompts.delete(oldest);
    }
    if (!(await canUseStorage())) return false;
    const sanitizedPrompt = sanitizeMemoryContent(userMessage).trim();
    latestAuthoredPrompts.set(sessionID, sanitizedPrompt);
    noteAuthoredPrompt(sessionID, sanitizedPrompt, owner);
    await userPromptManager.savePrompt(sessionID, messageID, directory, userMessage);
    return true;
  };

  const formatActiveContext = async (sessionID: string): Promise<string> => {
    const records = getActiveInjectedMemories(sessionID, owner);
    // Still format an empty project-memory payload so injectProfile can emit
    // <user_profile> on its own (e.g. chatMessage.maxMemories: 0).
    const projectMemories = {
      results: records.map((m) => ({
        similarity: m.similarity,
        selection: m.selection,
        memory: m.memory,
        id: m.id,
        createdAt: m.createdAt,
        projectName: m.projectName,
      })),
      total: records.length,
      timing: 0,
    };

    const userId = tags.user.userEmail || null;
    return formatContextForPrompt(userId, projectMemories);
  };

  const gatherAutomaticMemories = async (sessionID: string): Promise<RecallMemory[]> => {
    const latest = await userPromptManager
      .getLatestPromptTextForSession(sessionID)
      .catch(() => null);
    const queryText = await buildRecallQuery(
      latest ?? latestAuthoredPrompts.get(sessionID) ?? null,
      () => userPromptManager.getPreviousPromptTextsForSession(sessionID),
      CONFIG.chatMessage.injectionMarkers
    );
    return loadRecallMemoriesForSession(tags.project.tag, sessionID, queryText);
  };

  const loadMemoryContext = async (sessionID: string): Promise<string> => {
    initConfig(directory, { onlyIfChanged: true });
    const memories = await gatherAutomaticMemories(sessionID);
    recordAutomaticInjection(sessionID, memories, owner);
    if (memories.length > 0) {
      log("Memory context injected", {
        sessionID,
        source: "turn-start",
        count: memories.length,
        ids: memories.map((m) => m.id),
      });
    }
    return formatActiveContext(sessionID);
  };

  const MAX_DCP_COMPRESSION_QUERY_CHARS = 1500;

  const buildDcpCompressionQuery = (summary: string): string =>
    sanitizeMemoryContent(summary)
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, MAX_DCP_COMPRESSION_QUERY_CHARS);

  /**
   * Shared MOD-1/MOD-2: source-aware compression handler action for DCP. Unlike
   * native compaction restoration, this never publishes a synthetic user prompt;
   * the next context hook renders the updated active set into system context.
   */
  const applyDcpCompressionTrigger = async (trigger: CompressionTrigger): Promise<boolean> => {
    initConfig(directory, { onlyIfChanged: true });
    const sessionID = trigger.sessionID;
    if (!peekSessionInjectionState(sessionID, owner)) return false;
    const summary = typeof trigger.summary === "string" ? trigger.summary : "";
    const query = buildDcpCompressionQuery(summary);
    const maxMemories = CONFIG.chatMessage.maxMemories ?? 3;
    let found = 0;
    let added = 0;
    let addedIds: string[] = [];
    if (query && maxMemories > 0) {
      try {
        const hits = await searchMemoriesForRecall(tags.project.tag, sessionID, query, {
          maxMemories,
        });
        found = hits.length;
        const registered = registerInjectedHits(sessionID, "post-compression", hits, owner);
        added = registered.added.length;
        addedIds = registered.added.map((memory) => memory.id);
      } catch (error) {
        log("DCP post-compression recall failed", { sessionID, error: String(error) });
      }
    }
    // Mirrors native compaction's cache invalidation: the adapter re-renders the
    // session's active recall set (automatic + persistent + fresh hits).
    bumpInjectionVersion(sessionID, owner);
    const active = getActiveInjectedMemories(sessionID, owner).length;
    log("Memory context re-injected after DCP compression", {
      sessionID,
      blockId: trigger.blockId ?? null,
      found,
      added,
      active,
    });
    if (active > 0) {
      // Re-render with no new hits still re-injects the active set, so count it.
      log("Memory context injected", {
        sessionID,
        source: "post-compression",
        count: added,
        active,
        ids: addedIds,
      });
    }
    if (trigger.sidecarChangeKey !== undefined) {
      const dcpState = getOrCreateDcpState(sessionID, false, owner);
      if (dcpState) {
        dcpState.changeKey = trigger.sidecarChangeKey;
        dcpState.observedMissing = false;
      }
    }
    return true;
  };

  /**
   * Sidecar change detection (MOD-2). Returns a trigger when the DCP active
   * block set changed since the last observation; the first observation records
   * the baseline only. Missing/unreadable sidecars never advance the baseline.
   */
  const detectDcpCompressionTrigger = async (
    sessionID: string
  ): Promise<CompressionTrigger | null> => {
    initConfig(directory, { onlyIfChanged: true });
    if (
      !CONFIG.dcpSidecarWatchEnabled ||
      !CONFIG.chatMessage.enabled ||
      !CONFIG.compaction.enabled ||
      isDisposed()
    ) {
      return null;
    }
    const dcpState = getOrCreateDcpState(sessionID, false, owner);
    if (!dcpState) return null;
    const sidecar = await readDcpSidecar(sessionID, CONFIG.dcpSidecarDir);
    if (sidecar.status !== "ok") {
      if (!dcpState.observedMissing) {
        dcpState.observedMissing = true;
        log("DCP sidecar missing observation", {
          sessionID,
          status: sidecar.status,
          path: sidecar.path,
        });
      }
      return null;
    }
    const key = computeSidecarBlocksKey(sidecar.blocks);
    if (dcpState.changeKey === undefined) {
      if (dcpState.observedMissing && sidecar.blocks.length > 0) {
        // First readable sidecar after a missing period belongs to this session's
        // first compression (fresh session or manual trigger), so trigger instead
        // of swallowing it as a restart baseline.
        const newest = pickNewestSummaryBlock(sidecar.blocks);
        log("DCP sidecar change detected", {
          sessionID,
          path: sidecar.path,
          blockId: newest?.blockId ?? null,
          blocks: sidecar.blocks.length,
          firstAfterMissing: true,
        });
        return {
          source: "dcp-sidecar",
          sessionID,
          sidecarChangeKey: key,
          ...(newest ? { blockId: newest.blockId, summary: newest.summary } : {}),
        };
      }
      // Empty sidecars (nudges/sweeps) and pre-existing sidecars at restart
      // become the baseline instead of triggering a re-injection.
      dcpState.changeKey = key;
      dcpState.observedMissing = false;
      log("DCP sidecar baseline recorded", {
        sessionID,
        path: sidecar.path,
        blocks: sidecar.blocks.length,
      });
      return null;
    }
    if (dcpState.changeKey === key) {
      if (dcpState.observedMissing) dcpState.observedMissing = false;
      return null;
    }
    // The key is committed by applyDcpCompressionTrigger only after the trigger
    // is actually applied, so skipped/dropped triggers can be retried.
    const newest = pickNewestSummaryBlock(sidecar.blocks);
    log("DCP sidecar change detected", {
      sessionID,
      path: sidecar.path,
      blockId: newest?.blockId ?? null,
      blocks: sidecar.blocks.length,
    });
    return {
      source: "dcp-sidecar",
      sessionID,
      sidecarChangeKey: key,
      ...(newest ? { blockId: newest.blockId, summary: newest.summary } : {}),
    };
  };

  const canUseMemoryContext = async (sessionID: string): Promise<boolean> => {
    initConfig(directory, { onlyIfChanged: true });
    if (
      !isConfigured() ||
      !CONFIG.chatMessage.enabled ||
      isInternalStructuredSession(sessionID) ||
      (await isInternalCaptureSession(ctx.client, sessionID)) ||
      // Same child-session gate as capture: after plugin reload the V2
      // context hook can rehydrate via load() without going through
      // capturePrompt, so skip injection for orchestrator children too.
      (!CONFIG.chatMessage.captureChildSessions && (await isChildSession(ctx.client, sessionID)))
    ) {
      return false;
    }
    return canUseStorage();
  };

  return {
    memoryContext: {
      ownsPendingCaptureSession: async (sessionID: string) =>
        !isDisposed() &&
        isConfigured() &&
        CONFIG.autoCaptureEnabled &&
        (await canUseStorage()) &&
        userPromptManager.hasPendingCaptureSession(sessionID, directory),
      enabled: () => {
        initConfig(directory, { onlyIfChanged: true });
        return isConfigured() && CONFIG.chatMessage.enabled === true;
      },
      // relevant/both always re-query on each authored turn (issue #460)
      refreshOnPrompt: () => true,
      capturePrompt: async (
        input: { sessionID: string },
        output: { message: { id: string }; parts: MemPart[] }
      ) => {
        // The prompt hook is the "the user is back in this session" signal, so
        // it also opts out of a summary that is still waiting to run. Gated on
        // config because dropping it changes long-standing default behaviour.
        if (CONFIG.autoCaptureIdleResetOnPrompt === true) {
          cancelPendingIdleCapture(input.sessionID, "authored prompt in idle session");
        }
        return capturePrompt(input.sessionID, output.message.id, output.parts);
      },
      load: async (sessionID: string) => {
        if (!(await canUseMemoryContext(sessionID))) return "";
        return loadMemoryContext(sessionID);
      },
      // Re-renders the session's active injected set without re-running the
      // turn-start search; used when recall hits or a DCP compression bump the
      // injection version mid-turn.
      render: async (sessionID: string) => {
        if (!(await canUseMemoryContext(sessionID))) return "";
        if (!hasSessionInjectionState(sessionID, owner)) return loadMemoryContext(sessionID);
        return formatActiveContext(sessionID);
      },
      version: (sessionID: string) => getInjectionVersion(sessionID, owner),
      // Mirrors the adapter's context cache clear when chatMessage injection is
      // disabled so a later re-enable cannot resurrect stale session hits.
      clear: (sessionID: string) => clearSessionInjectionState(sessionID, owner),
      clearAll: () => resetAllSessionInjectionState(owner),
      detectDcpCompressionTrigger,
      applyDcpCompressionTrigger,
    },
    handleChatParams: async (
      input: {
        agent?: unknown;
        message: { id: string };
        model?: { providerID?: string; id?: string };
      },
      output?: { options?: Record<string, unknown> }
    ) => {
      applyStructuredOutputChatParams(input, output);

      const sessionModel = input?.model;
      if (typeof sessionModel?.providerID === "string" && typeof sessionModel?.id === "string") {
        // Keep the host-resolved model for inherit on idle paths (profile
        // learning, dedup, …). OpenCode v2 no longer writes model.json (#453).
        rememberSessionModel(sessionModel.providerID, sessionModel.id);
      }

      if (!isConfigured() || CONFIG.opencodeModel !== "inherit") return;

      const model = input.model;
      if (typeof model?.providerID !== "string" || typeof model?.id !== "string") return;

      try {
        if (!(await canUseStorage())) return;
        await userPromptManager.setPromptModel(input.message.id, model.providerID, model.id);
      } catch (error) {
        log("chat.params: ERROR", { error: String(error) });
      }
    },
  };
}
