import { createHash } from "node:crypto";
import type { DcpCompressionBlock } from "./types.js";

/** Minimal mem-host message shape shared by capture reconstruction and tests. */
export interface MemHostMessage {
  info?: {
    id?: string;
    role?: string;
    summary?: boolean;
    metadata?: Record<string, unknown>;
    [key: string]: unknown;
  };
  parts?: Array<Record<string, unknown>>;
}

export const DCP_TOOL_OMISSION_PLACEHOLDER =
  "[Output removed to save context - information superseded or no longer needed]";

export interface ReplayResult {
  /** Active blocks after the sync replay, in replay order (createdAt asc, blockId asc). */
  activeBlocks: DcpCompressionBlock[];
  /** Active block whose anchor is a given message id; later blocks overwrite earlier claims. */
  activeByAnchor: Map<string, DcpCompressionBlock>;
  /** Union of `effectiveMessageIds` over active blocks (DCP emission drop-set). */
  dropSet: Set<string>;
}

/**
 * Mirrors DCP `lib/messages/sync.ts` active-set replay exactly:
 * - blocks sorted by `(createdAt asc, blockId asc)`;
 * - an inactive/deactivated block is skipped;
 * - origin check: `compressMessageId` must be present in the current messages;
 * - `deactivatedByUser` blocks are inactive;
 * - an active block deactivates its currently-active `consumedBlockIds` and
 *   removes their anchor claims;
 * - the anchor is claimed only when `anchorMessageId` is present in messages,
 *   and a later block overwrites an earlier claim.
 * `includedBlockIds` is ignored (no semantic readers in DCP).
 */
export function replayActiveBlocks(
  blocks: DcpCompressionBlock[],
  hasMessage: (messageId: string) => boolean
): ReplayResult {
  const sorted = [...blocks].sort((a, b) => a.createdAt - b.createdAt || a.blockId - b.blockId);
  const active = new Map<number, DcpCompressionBlock>();
  const activeByAnchor = new Map<string, DcpCompressionBlock>();

  for (const block of sorted) {
    if (!block.compressMessageId || !hasMessage(block.compressMessageId)) continue;
    if (block.deactivatedByUser) continue;

    for (const consumedId of block.consumedBlockIds ?? []) {
      const consumed = active.get(consumedId);
      if (!consumed) continue;
      active.delete(consumedId);
      if (
        consumed.anchorMessageId &&
        activeByAnchor.get(consumed.anchorMessageId)?.blockId === consumedId
      ) {
        activeByAnchor.delete(consumed.anchorMessageId);
      }
    }

    active.set(block.blockId, block);
    if (block.anchorMessageId && hasMessage(block.anchorMessageId)) {
      activeByAnchor.set(block.anchorMessageId, block);
    }
  }

  const activeBlocks = [...active.values()].sort(
    (a, b) => a.createdAt - b.createdAt || a.blockId - b.blockId
  );
  const dropSet = new Set<string>();
  for (const block of activeBlocks) {
    for (const id of block.effectiveMessageIds ?? []) {
      if (typeof id === "string" && id) dropSet.add(id);
    }
  }
  return { activeBlocks, activeByAnchor, dropSet };
}

/**
 * Stable key over the active block set (ids, timestamps, anchors, summary
 * hashes). Compression events change this key; unrelated sidecar writes
 * (nudges, token counters, lastUpdated) do not.
 */
export function computeActiveStateKey(activeBlocks: DcpCompressionBlock[]): string {
  return [...activeBlocks]
    .sort((a, b) => a.blockId - b.blockId)
    .map((block) => {
      const summaryHash = block.summary
        ? createHash("sha1").update(block.summary).digest("hex")
        : "";
      return `${block.blockId}:${block.createdAt}:${block.anchorMessageId ?? ""}:${summaryHash}`;
    })
    .join("|");
}

/**
 * Sidecar-level change key used by the sidecar watcher (MOD-2). Unlike
 * `computeActiveStateKey` this works without native message ids, so it also
 * sees block deactivation/deletion and `deactivatedByUser` flips.
 */
export function computeSidecarBlocksKey(blocks: DcpCompressionBlock[]): string {
  return [...blocks]
    .sort((a, b) => a.blockId - b.blockId)
    .map((block) => {
      const summaryHash = block.summary
        ? createHash("sha1").update(block.summary).digest("hex")
        : "";
      return [
        block.blockId,
        block.createdAt,
        block.active === false ? 0 : 1,
        block.deactivatedByUser ? 1 : 0,
        block.anchorMessageId ?? "",
        block.compressMessageId ?? "",
        summaryHash,
      ].join(":");
    })
    .join("|");
}

/** Newest block with a non-empty summary that is not user-deactivated. */
export function pickNewestSummaryBlock(
  blocks: DcpCompressionBlock[]
): DcpCompressionBlock | undefined {
  return [...blocks]
    .filter(
      (block) =>
        block.active !== false &&
        !block.deactivatedByUser &&
        typeof block.summary === "string" &&
        block.summary.length > 0
    )
    .sort((a, b) => a.createdAt - b.createdAt || a.blockId - b.blockId)
    .at(-1);
}

export function messageText(message: MemHostMessage): string {
  return (message.parts ?? [])
    .filter((part) => part?.type === "text" && typeof part.text === "string")
    .map((part) => part.text as string)
    .join("\n");
}

/** Mirrors DCP's non-model filtering (`metadata.dcp_ignored` or the legacy text marker). */
export function isDcpIgnoredMessage(message: MemHostMessage): boolean {
  if (message.info?.metadata?.dcp_ignored === true) return true;
  for (const part of message.parts ?? []) {
    if (part?.metadata && (part.metadata as Record<string, unknown>).dcp_ignored === true) {
      return true;
    }
  }
  return messageText(message).trimStart().startsWith("▣ DCP |");
}

/** DCP manual-trigger control prompt text (`/dcp-compress` / trigger marker). */
export function isDcpControlText(text: string): boolean {
  const trimmed = text.trimStart();
  if (!trimmed) return false;
  return trimmed.startsWith("<compress triggered manually>") || trimmed.startsWith("/dcp-compress");
}

/** DCP manual-trigger control prompts (`/dcp-compress` / trigger marker) are not user work. */
export function isDcpControlMessage(message: MemHostMessage): boolean {
  if (message.info?.role !== "user") return false;
  return isDcpControlText(messageText(message));
}

/** Mirrors DCP `isIgnoredUserMessage`: empty or all synthetic/ignored text parts. */
function isIgnoredUserMessage(message: MemHostMessage): boolean {
  if (message.info?.role !== "user") return false;
  if (isDcpIgnoredMessage(message) || isDcpControlMessage(message)) return true;
  const parts = message.parts ?? [];
  if (parts.length === 0) return true;
  for (const part of parts) {
    if (part?.type === "text") {
      if (!part.ignored && !part.synthetic) return false;
      continue;
    }
    return false;
  }
  return true;
}

function findLastUserMessage(
  messages: MemHostMessage[],
  startIndex: number
): MemHostMessage | null {
  for (let i = Math.min(startIndex, messages.length - 1); i >= 0; i--) {
    const message = messages[i];
    if (!message?.info || message.info.role !== "user") continue;
    if (!isIgnoredUserMessage(message)) return message;
  }
  return null;
}

function toolPartCallId(part: Record<string, unknown>): string | undefined {
  const id = part.id ?? part.callID;
  return typeof id === "string" && id ? id : undefined;
}

const PRUNED_OUTPUTS_UNSUPPORTED = new Set(["question", "edit", "write"]);

/**
 * Capture-grade tool omission mirroring DCP `prune.ts`: a completed tool part
 * whose callID is a `prune.tools` key has its `state.output` replaced with the
 * omission placeholder; status/input/error are preserved and unsupported tools
 * (`question`, `edit`, `write`) are never pruned.
 */
export function applyPruneToolPlaceholders(
  message: MemHostMessage,
  pruneToolKeys: Set<string>
): MemHostMessage {
  if (pruneToolKeys.size === 0 || !Array.isArray(message.parts)) return message;
  let changed = false;
  const parts = message.parts.map((part) => {
    if (!part || part.type !== "tool") return part;
    const toolName =
      typeof part.tool === "string" ? part.tool : typeof part.name === "string" ? part.name : "";
    if (toolName && PRUNED_OUTPUTS_UNSUPPORTED.has(toolName)) return part;
    const callId = toolPartCallId(part);
    if (!callId || !pruneToolKeys.has(callId)) return part;
    const state = part.state as Record<string, unknown> | undefined;
    if (!state || state.status !== "completed") return part;
    changed = true;
    const nextState: Record<string, unknown> = {
      ...state,
      output: DCP_TOOL_OMISSION_PLACEHOLDER,
    };
    // V2 completed tool parts carry their result in `state.content`; replace it
    // too so the original output cannot leak through capture evidence.
    if (Array.isArray(state.content) || "content" in state) {
      nextState.content = [{ type: "text", text: DCP_TOOL_OMISSION_PLACEHOLDER }];
    }
    return {
      ...part,
      state: nextState,
    };
  });
  if (!changed) return message;
  return { ...message, parts };
}

export interface CompressedViewSummaryEntry {
  kind: "summary";
  blockId: number;
  anchorMessageId?: string;
  summary: string;
  /** Active block whose anchor was absent, appended after the emitted transcript. */
  anchorless: boolean;
}

export interface CompressedViewMessageEntry {
  kind: "message";
  message: MemHostMessage;
  /** Position of the message in the native host history. */
  nativeIndex: number;
}

export type CompressedViewEntry = CompressedViewSummaryEntry | CompressedViewMessageEntry;

export interface CompressedView {
  entries: CompressedViewEntry[];
  activeBlocks: DcpCompressionBlock[];
  activeByAnchor: Map<string, DcpCompressionBlock>;
  dropSet: Set<string>;
  anchorlessBlocks: DcpCompressionBlock[];
  pruneToolKeys: Set<string>;
  activeStateKey: string;
}

export interface ReconstructCompressedViewOptions {
  blocks: DcpCompressionBlock[];
  messages: MemHostMessage[];
  pruneToolKeys?: Set<string>;
}

/**
 * Reconstructs the capture-grade compressed view: emits active block summaries
 * at their anchors, skips the active drop-set, drops DCP-ignored/control
 * messages, applies `prune.tools` omission placeholders, and appends active
 * anchorless blocks (summary never emitted in the model view) as an appendix.
 */
export function reconstructCompressedView(
  options: ReconstructCompressedViewOptions
): CompressedView {
  const messages = options.messages ?? [];
  const pruneToolKeys = options.pruneToolKeys ?? new Set<string>();
  const messageIndexById = new Map<string, number>();
  for (let index = 0; index < messages.length; index++) {
    const id = messages[index]?.info?.id;
    if (typeof id === "string" && id) messageIndexById.set(id, index);
  }
  const hasMessage = (id: string) => messageIndexById.has(id);
  const replay = replayActiveBlocks(options.blocks ?? [], hasMessage);
  // Mirror DCP `prune.ts`: an active block whose anchor has no preceding
  // non-ignored user message is deactivated during emission, so its coverage
  // stays raw. Anchorless blocks remain in the capture appendix.
  const effectiveActiveBlocks = replay.activeBlocks.filter((block) => {
    if (!block.anchorMessageId) return true;
    const anchorIndex = messageIndexById.get(block.anchorMessageId);
    if (anchorIndex === undefined) return true;
    return findLastUserMessage(messages, anchorIndex) !== null;
  });
  const effectiveIds = new Set(effectiveActiveBlocks.map((block) => block.blockId));
  const activeBlocks = effectiveActiveBlocks;
  const activeByAnchor = new Map(
    [...replay.activeByAnchor].filter(([, block]) => effectiveIds.has(block.blockId))
  );
  const dropSet = new Set<string>();
  for (const block of activeBlocks) {
    for (const id of block.effectiveMessageIds ?? []) {
      if (typeof id === "string" && id) dropSet.add(id);
    }
  }
  const emittedSummaryBlockIds = new Set<number>();
  const entries: CompressedViewEntry[] = [];

  for (let index = 0; index < messages.length; index++) {
    const message = messages[index]!;
    const messageId = message.info?.id;
    if (typeof messageId === "string") {
      const anchorBlock = activeByAnchor.get(messageId);
      const summary = anchorBlock?.summary;
      if (anchorBlock && typeof summary === "string" && summary.length > 0) {
        entries.push({
          kind: "summary",
          blockId: anchorBlock.blockId,
          anchorMessageId: messageId,
          summary,
          anchorless: false,
        });
        emittedSummaryBlockIds.add(anchorBlock.blockId);
      }
    }
    if (typeof messageId === "string" && dropSet.has(messageId)) continue;
    if (isDcpIgnoredMessage(message)) continue;
    if (isDcpControlMessage(message)) continue;
    entries.push({
      kind: "message",
      message: applyPruneToolPlaceholders(message, pruneToolKeys),
      nativeIndex: index,
    });
  }

  const anchorlessBlocks = activeBlocks.filter(
    (block) => !emittedSummaryBlockIds.has(block.blockId)
  );
  for (const block of anchorlessBlocks) {
    if (typeof block.summary === "string" && block.summary.length > 0) {
      entries.push({
        kind: "summary",
        blockId: block.blockId,
        ...(block.anchorMessageId ? { anchorMessageId: block.anchorMessageId } : {}),
        summary: block.summary,
        anchorless: true,
      });
    }
  }

  return {
    entries,
    activeBlocks,
    activeByAnchor,
    dropSet,
    anchorlessBlocks,
    pruneToolKeys,
    activeStateKey: computeActiveStateKey(activeBlocks),
  };
}
