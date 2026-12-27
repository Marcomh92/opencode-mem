import type { MemPluginInput } from "../host/mem-host.js";
import { CONFIG } from "../config.js";
import { log, serializeError } from "../shared/logger.js";
import { sanitizeMemoryContent } from "../memory/privacy.js";
import { getTags } from "../memory/tags.js";
import { userPromptManager, type UserPrompt } from "../profile/user-prompt/user-prompt-manager.js";
import { getResponseMessageIds } from "./capture-context.js";
import { generateSummary } from "./capture-summary.js";
import { persistAutoCaptureMemory } from "./capture-persistence.js";
import {
  buildCompressedCaptureContext,
  computeCompressedCaptureDelta,
  stableCompressedPromptId,
} from "./compressed-capture.js";
import {
  loadCaptureWatermark,
  saveCaptureWatermark,
  type SessionCaptureWatermark,
  type TranscriptMode,
} from "./capture-watermark.js";
import { isDcpControlText, reconstructCompressedView } from "../dcp/replay.js";
import { readDcpSidecar } from "../dcp/sidecar.js";
import { showCaptureErrorToast, showCaptureSuccessToast } from "./capture-toasts.js";

const RETRY_BASE_DELAY_MS = 2000;

export interface CompressedCaptureHost {
  unavailable: boolean;
  messages?: any[];
}

export interface CompressedCaptureDependencies {
  capturePrompt: (
    ctx: MemPluginInput,
    sessionID: string,
    directory: string,
    prompt: UserPrompt,
    maxRetries: number,
    host: CompressedCaptureHost,
    preferSavedEvidence?: boolean,
    memoryId?: string | null
  ) => Promise<boolean>;
  isMissingSessionError: (error: unknown) => boolean;
  getLatestProjectMemory: (containerTag: string) => Promise<string | null>;
}

function logTranscriptModeTransition(
  sessionID: string,
  watermark: SessionCaptureWatermark,
  mode: TranscriptMode
): boolean {
  if (watermark.lastTranscriptMode === mode) return false;
  log("DCP capture transcript mode transition", {
    sessionID,
    from: watermark.lastTranscriptMode ?? null,
    to: mode,
  });
  watermark.lastTranscriptMode = mode;
  return true;
}

async function recordWatermarkConsumption(
  sessionID: string,
  watermark: SessionCaptureWatermark,
  consumption: { blockIds?: number[]; messageIds?: string[]; mode: TranscriptMode }
): Promise<void> {
  const blocks = new Set(watermark.capturedBlockIds);
  for (const id of consumption.blockIds ?? []) blocks.add(id);
  const messages = new Set(watermark.capturedMessageIds);
  for (const id of consumption.messageIds ?? []) {
    if (typeof id === "string" && id) messages.add(id);
  }
  watermark.capturedBlockIds = [...blocks].sort((a, b) => a - b);
  watermark.capturedMessageIds = [...messages];
  watermark.lastTranscriptMode = consumption.mode;
  await saveCaptureWatermark(sessionID, watermark);
}

/**
 * MOD-3 compressed-transcript capture: reconstructs the DCP compressed view
 * from sidecar + native history, captures only new block summaries and the raw
 * tail (capture-once watermark), and falls back to configured evidence/native
 * capture when the sidecar is missing/expired/unreadable.
 */
export async function runCompressedAutoCapture(
  ctx: MemPluginInput,
  sessionID: string,
  directory: string,
  prompts: UserPrompt[],
  maxRetries: number,
  preferSavedEvidence: boolean,
  deps: CompressedCaptureDependencies
): Promise<void> {
  const candidates = prompts.filter(
    (prompt) =>
      !prompt.projectPath ||
      prompt.projectPath.replace(/\\/g, "/") === directory.replace(/\\/g, "/")
  );
  if (candidates.length === 0) return;

  const watermark = await loadCaptureWatermark(sessionID);
  const tags = getTags(directory);

  const runFallback = async (reason: string, nativeMessages?: any[]): Promise<void> => {
    const mode: TranscriptMode = CONFIG.compressedFallback === "native" ? "native" : "evidence";
    log("DCP sidecar fallback", { sessionID, reason, fallback: mode });
    const transitioned = logTranscriptModeTransition(sessionID, watermark, mode);

    if (mode === "native") {
      let messages = nativeMessages;
      if (!messages && !preferSavedEvidence) {
        try {
          const response = await ctx.client.session.messages({ path: { id: sessionID } });
          if ("error" in response && deps.isMissingSessionError((response as any).error)) {
            messages = undefined;
          } else if (Array.isArray(response.data)) {
            messages = response.data;
          }
        } catch (error) {
          if (!deps.isMissingSessionError(error)) {
            log("DCP fallback native fetch failed", { sessionID, error: String(error) });
          }
        }
      }
      const host: CompressedCaptureHost = { unavailable: false, messages };
      const consumedMessageIds: string[] = [];
      for (const prompt of candidates) {
        const consumed = await deps.capturePrompt(
          ctx,
          sessionID,
          directory,
          prompt,
          maxRetries,
          host,
          preferSavedEvidence
        );
        if (!consumed) continue;
        const transcript = host.messages ?? messages;
        const responseIds = transcript ? getResponseMessageIds(transcript, prompt.messageId) : [];
        consumedMessageIds.push(...(responseIds.length > 0 ? responseIds : [prompt.messageId]));
      }
      if (consumedMessageIds.length > 0) {
        await recordWatermarkConsumption(sessionID, watermark, {
          messageIds: consumedMessageIds,
          mode,
        });
      } else if (transitioned) {
        await saveCaptureWatermark(sessionID, watermark);
      }
      return;
    }

    const host: CompressedCaptureHost = { unavailable: false };
    const consumedMessageIds: string[] = [];
    for (const prompt of candidates) {
      const consumed = await deps.capturePrompt(
        ctx,
        sessionID,
        directory,
        prompt,
        maxRetries,
        host,
        true
      );
      if (consumed) consumedMessageIds.push(prompt.messageId);
    }
    if (consumedMessageIds.length > 0) {
      await recordWatermarkConsumption(sessionID, watermark, {
        messageIds: consumedMessageIds,
        mode,
      });
    } else if (transitioned) {
      await saveCaptureWatermark(sessionID, watermark);
    }
  };

  if (preferSavedEvidence) {
    await runFallback("saved_evidence_requested");
    return;
  }

  let nativeMessages: any[] | undefined;
  try {
    const response = await ctx.client.session.messages({ path: { id: sessionID } });
    if ("error" in response && deps.isMissingSessionError((response as any).error)) {
      await runFallback("session_not_found");
      return;
    }
    if (!Array.isArray(response.data)) {
      await runFallback("native_history_unavailable");
      return;
    }
    nativeMessages = response.data;
  } catch (error) {
    if (deps.isMissingSessionError(error)) {
      await runFallback("session_not_found");
      return;
    }
    log("DCP compressed capture native fetch failed", { sessionID, error: String(error) });
    await runFallback("native_fetch_failed");
    return;
  }

  const sidecar = await readDcpSidecar(sessionID, CONFIG.dcpSidecarDir);
  if (sidecar.status !== "ok") {
    await runFallback(`sidecar_${sidecar.status}: ${sidecar.reason}`, nativeMessages);
    return;
  }

  const view = reconstructCompressedView({
    blocks: sidecar.blocks,
    messages: nativeMessages,
    pruneToolKeys: sidecar.pruneToolKeys,
  });
  const newAnchorlessBlocks = view.anchorlessBlocks.filter(
    (block) => !watermark.capturedBlockIds.includes(block.blockId)
  );
  if (newAnchorlessBlocks.length > 0) {
    log("DCP anchorless active blocks appended to capture", {
      sessionID,
      count: newAnchorlessBlocks.length,
      blockIds: newAnchorlessBlocks.map((block) => block.blockId),
      anchorless: true,
    });
  }

  const transitioned = logTranscriptModeTransition(sessionID, watermark, "compressed");
  const delta = computeCompressedCaptureDelta(view, nativeMessages, watermark);
  if (delta.skippedBlockIds.length > 0) {
    log("DCP compressed capture skipped already-captured blocks", {
      sessionID,
      blockIds: delta.skippedBlockIds,
    });
  }

  if (delta.blockEntries.length === 0 && delta.tailMessages.length === 0) {
    const nativeIds = new Set(
      nativeMessages
        .map((message) => message?.info?.id)
        .filter((id): id is string => typeof id === "string" && id.length > 0)
    );
    const consumable = candidates.filter((prompt) => nativeIds.has(prompt.messageId));
    const unconsumable = candidates.filter((prompt) => !nativeIds.has(prompt.messageId));
    if (unconsumable.length > 0) {
      log("DCP compressed capture: leaving prompts without transcript message pending", {
        sessionID,
        promptIds: unconsumable.map((prompt) => prompt.id),
      });
    }
    log("DCP compressed capture: no new segments", {
      sessionID,
      pendingPrompts: candidates.length,
      consumedPrompts: consumable.length,
    });
    if (consumable.length > 0) {
      await userPromptManager.markMultipleAsCaptured(consumable.map((prompt) => prompt.id));
    }
    if (transitioned || delta.blockIdsToMark.length > 0) {
      await recordWatermarkConsumption(sessionID, watermark, {
        blockIds: delta.blockIdsToMark,
        mode: "compressed",
      });
    }
    return;
  }

  const claimed: UserPrompt[] = [];
  for (const prompt of candidates) {
    if (await userPromptManager.claimPrompt(prompt.id)) claimed.push(prompt);
  }
  if (claimed.length === 0) {
    if (transitioned) await saveCaptureWatermark(sessionID, watermark);
    return;
  }

  const claimedIds = new Set(claimed.map((prompt) => prompt.id));
  const representative = claimed[0]!;
  const stablePromptId = stableCompressedPromptId(sessionID, delta);
  const promptForModel = { ...representative, id: stablePromptId };
  const userPromptText = claimed
    .map((prompt) => sanitizeMemoryContent(prompt.content))
    .filter((text) => !isDcpControlText(text) && !text.trimStart().startsWith("▣ DCP |"))
    .join("\n\n---\n\n");
  let attempt = Math.max(...claimed.map((prompt) => prompt.capture_attempts || 0));
  let phase: "context" | "summary" | "persist" = "context";
  let watermarkPersisted = !transitioned;

  const persistWatermark = async (consumption: {
    blockIds?: number[];
    messageIds?: string[];
    mode: TranscriptMode;
  }): Promise<void> => {
    await recordWatermarkConsumption(sessionID, watermark, consumption);
    watermarkPersisted = true;
  };

  try {
    const latestMemory = await deps.getLatestProjectMemory(tags.project.tag);
    const context = buildCompressedCaptureContext(delta, userPromptText, latestMemory);

    while (attempt < maxRetries) {
      attempt++;
      try {
        phase = "summary";
        let summaryResult: { summary: string; type: string; tags: string[] } | null;
        try {
          summaryResult = await generateSummary(
            ctx,
            context,
            sessionID,
            directory,
            userPromptText,
            promptForModel
          );
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          throw new Error(`Summary generation failed: ${message}`, { cause: error });
        }

        if (!summaryResult || summaryResult.type === "skip") {
          log("Auto-capture skipped", {
            sessionID,
            promptIds: [...claimedIds],
            source: "compressed",
            type: summaryResult?.type,
          });
          await userPromptManager.markMultipleAsCaptured([...claimedIds]);
          claimedIds.clear();
          await persistWatermark({
            blockIds: delta.blockIdsToMark,
            messageIds: [...delta.coveredMessageIdsToMark, ...delta.tailMessageIds],
            mode: "compressed",
          });
          return;
        }

        const summaryWithTags =
          summaryResult.tags && summaryResult.tags.length > 0
            ? `${summaryResult.summary}\n\nTags: ${summaryResult.tags.join(", ")}`
            : summaryResult.summary;

        phase = "persist";
        const persistMeta = {
          source: "auto-capture" as const,
          type: summaryResult.type as any,
          tags: summaryResult.tags,
          sessionID,
          promptId: stablePromptId,
          captureTimestamp: Date.now(),
          displayName: tags.project.displayName,
          userName: tags.project.userName,
          userEmail: tags.project.userEmail,
          projectPath: tags.project.projectPath,
          projectName: tags.project.projectName,
          gitRepoUrl: tags.project.gitRepoUrl,
        };

        const result = await persistAutoCaptureMemory(
          ctx,
          directory,
          sessionID,
          promptForModel,
          summaryWithTags,
          summaryResult.type,
          summaryResult.tags || [],
          tags.project.tag,
          persistMeta
        );
        if (!result.success) {
          throw new Error(`Memory persistence failed: ${result.error || "database write failed"}`);
        }

        if (result.id) {
          await userPromptManager.linkMemoryToPrompt(representative.id, result.id);
        }
        const promptIds = [...claimedIds];
        await userPromptManager.markMultipleAsCaptured(promptIds);
        claimedIds.clear();
        await persistWatermark({
          blockIds: delta.blockIdsToMark,
          messageIds: [...delta.coveredMessageIdsToMark, ...delta.tailMessageIds],
          mode: "compressed",
        });
        log("Auto-capture memory persisted", {
          sessionID,
          promptId: representative.id,
          promptIds,
          memoryId: result.id,
          action: result.action,
          source: "compressed",
          blockIds: delta.blockIdsToMark,
        });
        await showCaptureSuccessToast(ctx, result.action || "add");
        return;
      } catch (error) {
        for (const prompt of claimed) {
          await userPromptManager.recordFailedAttempt(prompt.id);
        }
        if (attempt < maxRetries) {
          log(`Auto-capture warning (attempt ${attempt}/${maxRetries})`, {
            phase,
            source: "compressed",
            ...serializeError(error),
          });
          await new Promise((resolve) =>
            setTimeout(resolve, RETRY_BASE_DELAY_MS * Math.pow(2, attempt - 1))
          );
        } else {
          throw error;
        }
      }
    }
  } catch (error) {
    log(`Auto-capture final error after ${attempt} attempts`, {
      phase,
      source: "compressed",
      ...serializeError(error),
    });
    await showCaptureErrorToast(ctx, error);
  } finally {
    if (!watermarkPersisted) {
      await saveCaptureWatermark(sessionID, watermark).catch((error) => {
        log("DCP capture watermark save failed", { sessionID, error: String(error) });
      });
    }
    for (const promptId of claimedIds) {
      try {
        await userPromptManager.releaseClaim(promptId);
      } catch (releaseErr) {
        log(
          `Failed to release captured=2 claim for prompt ${promptId}: ${
            releaseErr instanceof Error ? releaseErr.message : String(releaseErr)
          }`
        );
      }
    }
  }
}
