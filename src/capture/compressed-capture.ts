import { createHash } from "node:crypto";
import type { CompressedView, MemHostMessage } from "../dcp/replay.js";
import {
  buildMarkdownContext,
  extractAIContent,
  getAutoCaptureMarkdownBudget,
} from "./capture-context.js";

export interface CaptureWatermarkView {
  capturedBlockIds: number[];
  capturedMessageIds: string[];
}

export interface BlockSummaryCaptureEntry {
  blockId: number;
  summary: string;
  anchorless: boolean;
}

export interface CompressedCaptureDelta {
  /** Uncaptured active block summaries (emitted + anchorless appendix) to summarize. */
  blockEntries: BlockSummaryCaptureEntry[];
  /** Raw native tail messages beyond the last covered/captured message id. */
  tailMessages: MemHostMessage[];
  tailMessageIds: string[];
  /** Block ids consumed by this capture (captured or skipped as already-raw-captured). */
  blockIdsToMark: number[];
  /** Blocks skipped because every covered message was already captured raw. */
  skippedBlockIds: number[];
  /** Effective message ids covered by captured blocks (marked consumed). */
  coveredMessageIdsToMark: string[];
  anchorlessBlockIds: number[];
  /** Highest native index that is covered or already captured (-1 when none). */
  boundaryIndex: number;
}

/**
 * Capture-once delta computation:
 * - block summaries not yet captured; a block whose entire effective coverage
 *   was already captured raw is skipped (so a raw-captured segment is never
 *   re-captured later as a block summary);
 * - raw native tail strictly after the last covered-or-captured message id.
 */
export function computeCompressedCaptureDelta(
  view: CompressedView,
  nativeMessages: MemHostMessage[],
  watermark: CaptureWatermarkView
): CompressedCaptureDelta {
  const nativeIds = new Set<string>();
  for (const message of nativeMessages) {
    const id = message.info?.id;
    if (typeof id === "string" && id) nativeIds.add(id);
  }
  const capturedMessages = new Set(watermark.capturedMessageIds);
  const capturedBlocks = new Set(watermark.capturedBlockIds);
  const anchorlessIds = new Set(view.anchorlessBlocks.map((block) => block.blockId));

  let boundaryIndex = -1;
  for (let index = 0; index < nativeMessages.length; index++) {
    const id = nativeMessages[index]?.info?.id;
    if (typeof id !== "string" || !id) continue;
    if (view.dropSet.has(id) || capturedMessages.has(id)) boundaryIndex = index;
  }

  const tailMessages: MemHostMessage[] = [];
  for (const entry of view.entries) {
    if (entry.kind !== "message") continue;
    if (entry.nativeIndex <= boundaryIndex) continue;
    tailMessages.push(entry.message);
  }
  const tailMessageIds = tailMessages
    .map((message) => message.info?.id)
    .filter((id): id is string => typeof id === "string" && id.length > 0);

  const blockEntries: BlockSummaryCaptureEntry[] = [];
  const blockIdsToMark: number[] = [];
  const skippedBlockIds: number[] = [];
  const coveredMessageIdsToMark: string[] = [];
  const blocksWithSummaryEntry = new Set<number>();

  for (const entry of view.entries) {
    if (entry.kind !== "summary") continue;
    blocksWithSummaryEntry.add(entry.blockId);
    if (capturedBlocks.has(entry.blockId)) continue;
    blockIdsToMark.push(entry.blockId);
    const summary = typeof entry.summary === "string" ? entry.summary.trim() : "";
    if (!summary) {
      skippedBlockIds.push(entry.blockId);
      continue;
    }
    const block = view.activeBlocks.find((candidate) => candidate.blockId === entry.blockId);
    const coverage = (block?.effectiveMessageIds ?? []).filter(
      (id): id is string => typeof id === "string" && nativeIds.has(id)
    );
    if (coverage.length > 0 && coverage.every((id) => capturedMessages.has(id))) {
      // Every covered message was already captured raw: never re-capture the
      // same segment later as a block summary.
      skippedBlockIds.push(entry.blockId);
      continue;
    }
    blockEntries.push({
      blockId: entry.blockId,
      summary: entry.summary,
      anchorless: entry.anchorless || anchorlessIds.has(entry.blockId),
    });
    coveredMessageIdsToMark.push(...coverage);
  }

  // Active blocks with an empty summary (anchorless with nothing to emit) are
  // still consumed so later idles do not re-evaluate them forever.
  for (const block of view.activeBlocks) {
    if (capturedBlocks.has(block.blockId)) continue;
    if (blocksWithSummaryEntry.has(block.blockId)) continue;
    blockIdsToMark.push(block.blockId);
    skippedBlockIds.push(block.blockId);
  }

  return {
    blockEntries,
    tailMessages,
    tailMessageIds,
    blockIdsToMark: [...new Set(blockIdsToMark)].sort((a, b) => a - b),
    skippedBlockIds: [...new Set(skippedBlockIds)],
    coveredMessageIdsToMark: [...new Set(coveredMessageIdsToMark)],
    anchorlessBlockIds: [...anchorlessIds],
    boundaryIndex,
  };
}

/** Builds the capture markdown context from block summaries + raw tail. */
export function buildCompressedCaptureContext(
  delta: CompressedCaptureDelta,
  userPromptText: string,
  latestMemory: string | null
): string {
  const textResponses: string[] = [];
  for (const entry of delta.blockEntries) {
    if (entry.anchorless) continue;
    textResponses.push(`[Compressed conversation segment #${entry.blockId}]\n${entry.summary}`);
  }
  const anchorless = delta.blockEntries.filter((entry) => entry.anchorless);
  if (anchorless.length > 0) {
    textResponses.push(
      [
        "## Anchorless Compressed Segments (anchor missing)",
        "---",
        ...anchorless.map(
          (entry) => `[Compressed anchorless segment #${entry.blockId}]\n${entry.summary}`
        ),
        "---",
      ].join("\n")
    );
  }
  const tail = extractAIContent(delta.tailMessages);
  textResponses.push(...tail.textResponses);
  return buildMarkdownContext(
    userPromptText,
    textResponses,
    tail.toolCalls,
    latestMemory,
    getAutoCaptureMarkdownBudget()
  );
}

/**
 * Deterministic prompt id for a compressed delta so a retried or replayed
 * capture maps to the same memory id instead of minting duplicates.
 */
export function stableCompressedPromptId(
  sessionID: string,
  delta: Pick<CompressedCaptureDelta, "blockIdsToMark" | "tailMessageIds">
): string {
  const seed = JSON.stringify({
    sessionID,
    blocks: [...delta.blockIdsToMark].sort((a, b) => a - b),
    messages: [...delta.tailMessageIds].sort(),
  });
  return `dcp_${createHash("sha256").update(seed).digest("hex").slice(0, 24)}`;
}
