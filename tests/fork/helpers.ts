import type { MemHostMessage } from "../../src/dcp/replay.js";
import type { DcpCompressionBlock } from "../../src/dcp/types.js";

/** Deterministic block factory for fork tests. */
export function makeBlock(overrides: Partial<DcpCompressionBlock> = {}): DcpCompressionBlock {
  return {
    blockId: 1,
    createdAt: 1000,
    compressMessageId: "origin-1",
    anchorMessageId: "anchor-1",
    effectiveMessageIds: [],
    summary: "summary-1",
    ...overrides,
  };
}

export function userMsg(
  id: string,
  text: string,
  extra: Partial<MemHostMessage["info"]> = {},
  parts?: Array<Record<string, unknown>>
): MemHostMessage {
  return {
    info: { id, role: "user", ...extra },
    parts: parts ?? [{ type: "text", text }],
  };
}

export function assistantMsg(
  id: string,
  text: string,
  parts?: Array<Record<string, unknown>>
): MemHostMessage {
  return {
    info: { id, role: "assistant" },
    parts: parts ?? [{ type: "text", text }],
  };
}

export function toolPart(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: "tool",
    tool: "bash",
    callID: "call-1",
    state: {
      status: "completed",
      input: { command: "ls" },
      output: "original output",
      content: [{ type: "text", text: "original output" }],
      metadata: { exit: 0 },
    },
    ...overrides,
  };
}

export function toolMsg(id: string, part: Record<string, unknown>): MemHostMessage {
  return { info: { id, role: "assistant" }, parts: [part] };
}

/**
 * Redirects the production logger to a temp file for the duration of a test
 * file/scope (logger resolves OPENCODE_MEM_LOG_FILE per call and re-inits on
 * directory change), so fork tests never rotate/append the real user log.
 * Returns a restore function.
 */
export function isolateForkTestLog(logFile: string): () => void {
  const previous = process.env.OPENCODE_MEM_LOG_FILE;
  process.env.OPENCODE_MEM_LOG_FILE = logFile;
  return () => {
    if (previous === undefined) delete process.env.OPENCODE_MEM_LOG_FILE;
    else process.env.OPENCODE_MEM_LOG_FILE = previous;
  };
}

/** hasMessage predicate backed by a fixed id set (replay tests). */
export function hasIds(ids: string[]): (id: string) => boolean {
  const set = new Set(ids);
  return (id: string) => set.has(id);
}
