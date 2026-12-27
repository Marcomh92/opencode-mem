import { describe, expect, test } from "bun:test";
import {
  DCP_TOOL_OMISSION_PLACEHOLDER,
  applyPruneToolPlaceholders,
  computeActiveStateKey,
  computeSidecarBlocksKey,
  isDcpControlMessage,
  isDcpIgnoredMessage,
  pickNewestSummaryBlock,
  reconstructCompressedView,
  replayActiveBlocks,
  type MemHostMessage,
} from "../../src/dcp/replay.js";
import { assistantMsg, hasIds, makeBlock, toolMsg, toolPart, userMsg } from "./helpers.js";

// Tier: T1 (replay mirrors DCP sync.ts; a wrong active set corrupts capture).
// Break vectors: sort ties, missing origin, deactivatedByUser, consumed
// release (incl. anchor claim held by a later block), anchor absent,
// includedBlockIds ignored, stored active:false reactivated (DCP recomputes),
// prune-by-presence (values/status/tool-name gates), reconstruction drops.

describe("replayActiveBlocks ordering", () => {
  test("sorts by createdAt asc then blockId asc regardless of input order", () => {
    const blocks = [
      makeBlock({ blockId: 3, createdAt: 100, compressMessageId: "o3" }),
      makeBlock({ blockId: 2, createdAt: 100, compressMessageId: "o2" }),
      makeBlock({ blockId: 1, createdAt: 50, compressMessageId: "o1" }),
    ];
    const result = replayActiveBlocks(blocks, hasIds(["o1", "o2", "o3"]));
    expect(result.activeBlocks.map((b) => b.blockId)).toEqual([1, 2, 3]);
  });

  test("later block overwrites an earlier anchor claim for the same anchor", () => {
    const blocks = [
      makeBlock({ blockId: 1, createdAt: 1, compressMessageId: "o1", anchorMessageId: "a" }),
      makeBlock({ blockId: 2, createdAt: 2, compressMessageId: "o2", anchorMessageId: "a" }),
    ];
    const result = replayActiveBlocks(blocks, hasIds(["o1", "o2", "a"]));
    expect(result.activeByAnchor.get("a")?.blockId).toBe(2);
  });
});

describe("replayActiveBlocks origin and deactivation gates", () => {
  test("missing compressMessageId (undefined or absent from messages) is inactive", () => {
    const blocks = [
      makeBlock({ blockId: 1, createdAt: 1, compressMessageId: undefined }),
      makeBlock({ blockId: 2, createdAt: 2, compressMessageId: "ghost" }),
      makeBlock({ blockId: 3, createdAt: 3, compressMessageId: "o3" }),
    ];
    const result = replayActiveBlocks(blocks, hasIds(["o3", "anchor-1"]));
    expect(result.activeBlocks.map((b) => b.blockId)).toEqual([3]);
  });

  test("deactivatedByUser block is inactive and claims no anchor", () => {
    const blocks = [
      makeBlock({ blockId: 1, createdAt: 1, deactivatedByUser: true, anchorMessageId: "a" }),
    ];
    const result = replayActiveBlocks(blocks, hasIds(["origin-1", "a"]));
    expect(result.activeBlocks).toEqual([]);
    expect(result.activeByAnchor.size).toBe(0);
    expect(result.dropSet.size).toBe(0);
  });

  test("stored active:false with valid origin is reactivated (DCP recomputes active in sync.ts)", () => {
    const blocks = [makeBlock({ blockId: 1, active: false })];
    const result = replayActiveBlocks(blocks, hasIds(["origin-1"]));
    expect(result.activeBlocks.map((b) => b.blockId)).toEqual([1]);
  });

  test("includedBlockIds has no effect on the active set", () => {
    const blocks = [
      makeBlock({ blockId: 1, createdAt: 1, includedBlockIds: [2] }),
      makeBlock({ blockId: 2, createdAt: 2, compressMessageId: "o2" }),
    ];
    const result = replayActiveBlocks(blocks, hasIds(["origin-1", "o2"]));
    expect(result.activeBlocks.map((b) => b.blockId)).toEqual([1, 2]);
  });
});

describe("replayActiveBlocks consumed blocks", () => {
  test("active block deactivates currently-active consumed blocks and releases their anchor claim", () => {
    const blocks = [
      makeBlock({
        blockId: 1,
        createdAt: 1,
        compressMessageId: "o1",
        anchorMessageId: "a1",
        effectiveMessageIds: ["x1"],
      }),
      makeBlock({
        blockId: 2,
        createdAt: 2,
        compressMessageId: "o2",
        anchorMessageId: "a2",
        consumedBlockIds: [1],
        effectiveMessageIds: ["x2"],
      }),
    ];
    const result = replayActiveBlocks(blocks, hasIds(["o1", "o2", "a1", "a2"]));
    expect(result.activeBlocks.map((b) => b.blockId)).toEqual([2]);
    expect(result.activeByAnchor.has("a1")).toBe(false);
    expect(result.activeByAnchor.get("a2")?.blockId).toBe(2);
    expect([...result.dropSet]).toEqual(["x2"]);
  });

  test("consumed release does not delete an anchor claim later taken by another block", () => {
    // B3 claims a1 after B1; B2 (created last) consumes B1 only. Replay order
    // is B1,B3,B2, so at consumption time the a1 claim belongs to B3.
    const blocks = [
      makeBlock({ blockId: 1, createdAt: 1, compressMessageId: "o1", anchorMessageId: "a" }),
      makeBlock({ blockId: 3, createdAt: 2, compressMessageId: "o3", anchorMessageId: "a" }),
      makeBlock({
        blockId: 2,
        createdAt: 3,
        compressMessageId: "o2",
        anchorMessageId: "b",
        consumedBlockIds: [1],
      }),
    ];
    const result = replayActiveBlocks(blocks, hasIds(["o1", "o2", "o3", "a", "b"]));
    expect(result.activeBlocks.map((b) => b.blockId)).toEqual([3, 2]);
    expect(result.activeByAnchor.get("a")?.blockId).toBe(3);
  });

  test("consuming a block that is not currently active is a no-op (later block can still activate)", () => {
    const blocks = [
      makeBlock({
        blockId: 2,
        createdAt: 1,
        compressMessageId: "o2",
        anchorMessageId: "b",
        consumedBlockIds: [1],
      }),
      makeBlock({ blockId: 1, createdAt: 2, compressMessageId: "o1", anchorMessageId: "a" }),
    ];
    const result = replayActiveBlocks(blocks, hasIds(["o1", "o2", "a", "b"]));
    expect(result.activeBlocks.map((b) => b.blockId)).toEqual([2, 1]);
  });
});

describe("replayActiveBlocks anchor claiming", () => {
  test("anchor claimed only when anchorMessageId present in messages", () => {
    const blocks = [
      makeBlock({ blockId: 1, createdAt: 1, compressMessageId: "o1", anchorMessageId: "absent" }),
      makeBlock({ blockId: 2, createdAt: 2, compressMessageId: "o2", anchorMessageId: undefined }),
      makeBlock({ blockId: 3, createdAt: 3, compressMessageId: "o3", anchorMessageId: "present" }),
    ];
    const result = replayActiveBlocks(blocks, hasIds(["o1", "o2", "o3", "present"]));
    expect(result.activeBlocks.map((b) => b.blockId)).toEqual([1, 2, 3]);
    expect([...result.activeByAnchor.keys()]).toEqual(["present"]);
  });

  test("dropSet is the union of effectiveMessageIds over active blocks only, ignoring blanks", () => {
    const blocks = [
      makeBlock({
        blockId: 1,
        createdAt: 1,
        compressMessageId: "o1",
        effectiveMessageIds: ["x", ""],
      }),
      makeBlock({
        blockId: 2,
        createdAt: 2,
        compressMessageId: "o2",
        effectiveMessageIds: ["y", "x"],
      }),
      makeBlock({
        blockId: 3,
        createdAt: 3,
        compressMessageId: "ghost",
        effectiveMessageIds: ["z"],
      }),
    ];
    const result = replayActiveBlocks(blocks, hasIds(["o1", "o2"]));
    expect([...result.dropSet].sort()).toEqual(["x", "y"]);
  });

  test("empty block list yields empty result", () => {
    const result = replayActiveBlocks([], () => true);
    expect(result.activeBlocks).toEqual([]);
    expect(result.dropSet.size).toBe(0);
  });
});

describe("state keys and newest summary", () => {
  test("computeActiveStateKey is order-insensitive and changes with summary, anchor and createdAt", () => {
    const a = makeBlock({ blockId: 1, summary: "s1" });
    const b = makeBlock({ blockId: 2, createdAt: 2, compressMessageId: "o2", summary: "s2" });
    expect(computeActiveStateKey([b, a])).toBe(computeActiveStateKey([a, b]));
    expect(computeActiveStateKey([makeBlock({ blockId: 1, summary: "changed" }), b])).not.toBe(
      computeActiveStateKey([a, b])
    );
    expect(
      computeActiveStateKey([makeBlock({ blockId: 1, summary: "s1", anchorMessageId: "other" }), b])
    ).not.toBe(computeActiveStateKey([a, b]));
    expect(
      computeActiveStateKey([makeBlock({ blockId: 1, summary: "s1", createdAt: 9999 }), b])
    ).not.toBe(computeActiveStateKey([a, b]));
    expect(computeActiveStateKey([])).toBe("");
  });

  test("computeSidecarBlocksKey sees deactivatedByUser and active flips invisible to active key inputs", () => {
    const base = makeBlock({ blockId: 1 });
    const flipped = makeBlock({ blockId: 1, deactivatedByUser: true });
    const inactive = makeBlock({ blockId: 1, active: false });
    expect(computeSidecarBlocksKey([flipped])).not.toBe(computeSidecarBlocksKey([base]));
    expect(computeSidecarBlocksKey([inactive])).not.toBe(computeSidecarBlocksKey([base]));
    expect(computeSidecarBlocksKey([base, makeBlock({ blockId: 2 })])).not.toBe(
      computeSidecarBlocksKey([base])
    );
  });

  test("pickNewestSummaryBlock skips inactive, user-deactivated and empty-summary blocks", () => {
    const blocks = [
      makeBlock({ blockId: 1, createdAt: 1, summary: "old" }),
      makeBlock({
        blockId: 2,
        createdAt: 3,
        summary: "newest overall but inactive",
        active: false,
      }),
      makeBlock({ blockId: 3, createdAt: 2, summary: "middle" }),
      makeBlock({ blockId: 4, createdAt: 4, summary: "" }),
      makeBlock({ blockId: 5, createdAt: 5, summary: "deactivated", deactivatedByUser: true }),
    ];
    expect(pickNewestSummaryBlock(blocks)?.blockId).toBe(3);
    expect(pickNewestSummaryBlock([])).toBeUndefined();
  });
});

describe("applyPruneToolPlaceholders (prune by presence)", () => {
  const keys = new Set(["call-1"]);

  test("completed pruned tool: output and content replaced, status/input/metadata preserved", () => {
    const msg = toolMsg("m", toolPart());
    const out = applyPruneToolPlaceholders(msg, keys);
    const state = out.parts![0]!.state as Record<string, unknown>;
    expect(state.output).toBe(DCP_TOOL_OMISSION_PLACEHOLDER);
    expect(state.content).toEqual([{ type: "text", text: DCP_TOOL_OMISSION_PLACEHOLDER }]);
    expect(state.status).toBe("completed");
    expect(state.input).toEqual({ command: "ls" });
    expect(state.metadata).toEqual({ exit: 0 });
    // original message untouched (no mutation leak)
    expect((msg.parts![0]!.state as any).output).toBe("original output");
  });

  test("prune decision is by key presence only: callID via part.id also matches", () => {
    const part = toolPart({ callID: undefined, id: "call-1" });
    const out = applyPruneToolPlaceholders(toolMsg("m", part), keys);
    expect((out.parts![0]!.state as any).output).toBe(DCP_TOOL_OMISSION_PLACEHOLDER);
  });

  test.each(["question", "edit", "write"])(
    "%s tool is never pruned even when its callID is a prune key",
    (tool) => {
      const out = applyPruneToolPlaceholders(toolMsg("m", toolPart({ tool })), keys);
      expect((out.parts![0]!.state as any).output).toBe("original output");
    }
  );

  test("non-completed tool part is not pruned", () => {
    const part = toolPart({
      state: { status: "running", input: {}, output: "partial" },
    });
    const out = applyPruneToolPlaceholders(toolMsg("m", part), keys);
    expect((out.parts![0]!.state as any).output).toBe("partial");
  });

  test("tool part without pruned callID, empty key set, and missing parts pass through", () => {
    const msg = toolMsg("m", toolPart({ callID: "other" }));
    expect((applyPruneToolPlaceholders(msg, keys).parts![0]!.state as any).output).toBe(
      "original output"
    );
    const msg2 = toolMsg("m", toolPart());
    expect((applyPruneToolPlaceholders(msg2, new Set()).parts![0]!.state as any).output).toBe(
      "original output"
    );
    expect(applyPruneToolPlaceholders({ info: { id: "x" } }, keys).parts).toBeUndefined();
  });

  test("completed part without a content field gains no content field", () => {
    const part = toolPart({ state: { status: "completed", input: {}, output: "o" } });
    const out = applyPruneToolPlaceholders(toolMsg("m", part), keys);
    const state = out.parts![0]!.state as Record<string, unknown>;
    expect(state.output).toBe(DCP_TOOL_OMISSION_PLACEHOLDER);
    expect("content" in state).toBe(false);
  });
});

describe("ignored/control message classification", () => {
  test("dcp_ignored via info metadata, part metadata, and legacy text marker", () => {
    expect(isDcpIgnoredMessage(userMsg("1", "hi", { metadata: { dcp_ignored: true } }))).toBe(true);
    expect(
      isDcpIgnoredMessage(
        userMsg("2", "hi", {}, [{ type: "text", text: "hi", metadata: { dcp_ignored: true } }])
      )
    ).toBe(true);
    expect(isDcpIgnoredMessage(userMsg("3", "▣ DCP | nudge"))).toBe(true);
    expect(isDcpIgnoredMessage(userMsg("4", "  ▣ DCP | leading spaces"))).toBe(true);
    expect(isDcpIgnoredMessage(userMsg("5", "normal"))).toBe(false);
    expect(isDcpIgnoredMessage(userMsg("6", "hi", { metadata: { dcp_ignored: false } }))).toBe(
      false
    );
  });

  test("control text only counts for user messages", () => {
    expect(isDcpControlMessage(userMsg("1", "<compress triggered manually>"))).toBe(true);
    expect(isDcpControlMessage(userMsg("2", "/dcp-compress"))).toBe(true);
    expect(isDcpControlMessage(userMsg("3", "  /dcp-compress please"))).toBe(true);
    expect(isDcpControlMessage(assistantMsg("4", "/dcp-compress"))).toBe(false);
    expect(isDcpControlMessage(userMsg("5", "please /dcp-compress later"))).toBe(false);
  });
});

describe("reconstructCompressedView", () => {
  test("summary inserted at anchor, drop-set skipped, anchor message itself kept when not dropped", () => {
    const messages: MemHostMessage[] = [
      userMsg("u1", "first"),
      assistantMsg("a1", "answer"),
      userMsg("u2", "second"),
      assistantMsg("o1", "origin"),
      userMsg("u3", "third"),
    ];
    const blocks = [
      makeBlock({
        blockId: 1,
        anchorMessageId: "u2",
        compressMessageId: "o1",
        effectiveMessageIds: ["u1", "a1"],
        summary: "SUM",
      }),
    ];
    const view = reconstructCompressedView({ blocks, messages });
    expect(view.entries.map((e) => e.kind)).toEqual(["summary", "message", "message", "message"]);
    const first = view.entries[0]!;
    expect(first.kind === "summary" && first.summary).toBe("SUM");
    const keptIds = view.entries
      .filter((e) => e.kind === "message")
      .map((e) => (e.kind === "message" ? e.message.info?.id : ""));
    expect(keptIds).toEqual(["u2", "o1", "u3"]);
  });

  test("dcp_ignored and control messages are dropped from the view", () => {
    const messages: MemHostMessage[] = [
      userMsg("u1", "real"),
      userMsg("u2", "<compress triggered manually>"),
      userMsg("u3", "nudge", { metadata: { dcp_ignored: true } }),
      userMsg("u4", "/dcp-compress"),
      assistantMsg("a1", "reply"),
    ];
    const view = reconstructCompressedView({ blocks: [], messages });
    const keptIds = view.entries.map((e) => (e.kind === "message" ? e.message.info?.id : "SUM"));
    expect(keptIds).toEqual(["u1", "a1"]);
  });

  test("block whose anchor has no preceding non-ignored user message is deactivated (coverage stays raw)", () => {
    // Anchor is the very first message and it is an assistant message: no user
    // message precedes it, so DCP emission would deactivate the block.
    const messages: MemHostMessage[] = [
      assistantMsg("a1", "cold start answer"),
      userMsg("u1", "later question"),
      assistantMsg("o1", "origin"),
    ];
    const blocks = [
      makeBlock({
        blockId: 1,
        anchorMessageId: "a1",
        compressMessageId: "o1",
        effectiveMessageIds: ["a1"],
        summary: "SUM",
      }),
    ];
    const view = reconstructCompressedView({ blocks, messages });
    expect(view.activeBlocks).toEqual([]);
    expect(view.entries.some((e) => e.kind === "summary")).toBe(false);
    const keptIds = view.entries.map((e) => (e.kind === "message" ? e.message.info?.id : "SUM"));
    expect(keptIds).toEqual(["a1", "u1", "o1"]);
  });

  test("preceding user message that is entirely control/ignored does not satisfy the anchor rule", () => {
    const messages: MemHostMessage[] = [
      userMsg("u0", "<compress triggered manually>"),
      assistantMsg("a1", "answer to control"),
      assistantMsg("o1", "origin"),
    ];
    const blocks = [
      makeBlock({
        blockId: 1,
        anchorMessageId: "a1",
        compressMessageId: "o1",
        effectiveMessageIds: ["a1"],
        summary: "SUM",
      }),
    ];
    const view = reconstructCompressedView({ blocks, messages });
    expect(view.activeBlocks).toEqual([]);
  });

  test("anchorless active block summary is appended in replay order after emitted messages", () => {
    const messages: MemHostMessage[] = [
      userMsg("u1", "hi"),
      assistantMsg("o1", "origin"),
      assistantMsg("o2", "origin2"),
    ];
    const blocks = [
      makeBlock({
        blockId: 2,
        createdAt: 2,
        anchorMessageId: "missing-2",
        compressMessageId: "o2",
        summary: "SUM2",
      }),
      makeBlock({
        blockId: 1,
        createdAt: 1,
        anchorMessageId: "missing-1",
        compressMessageId: "o1",
        summary: "SUM1",
      }),
    ];
    const view = reconstructCompressedView({ blocks, messages });
    const summaries = view.entries.filter((e) => e.kind === "summary");
    expect(summaries.map((e) => (e.kind === "summary" ? e.blockId : 0))).toEqual([1, 2]);
    expect(summaries.every((e) => e.kind === "summary" && e.anchorless)).toBe(true);
    expect(view.anchorlessBlocks.map((b) => b.blockId)).toEqual([1, 2]);
    // anchorless summaries come after every message entry
    const kinds = view.entries.map((e) => e.kind);
    expect(kinds.lastIndexOf("message")).toBeLessThan(kinds.indexOf("summary"));
  });

  test("block with anchorMessageId absent entirely is active and reported anchorless in reconstruction", () => {
    const messages: MemHostMessage[] = [userMsg("u1", "hi"), assistantMsg("o1", "origin")];
    const blocks = [
      makeBlock({
        blockId: 1,
        anchorMessageId: undefined,
        compressMessageId: "o1",
        summary: "NOANCHOR",
      }),
    ];
    const view = reconstructCompressedView({ blocks, messages });
    expect(view.activeBlocks.map((b) => b.blockId)).toEqual([1]);
    expect(view.anchorlessBlocks.map((b) => b.blockId)).toEqual([1]);
    const summaryEntry = view.entries.at(-1);
    expect(summaryEntry).toMatchObject({
      kind: "summary",
      blockId: 1,
      summary: "NOANCHOR",
      anchorless: true,
    });
    expect(summaryEntry?.kind === "summary" && "anchorMessageId" in summaryEntry).toBe(false);
  });

  test("active block with empty summary emits no summary entry but still drops coverage", () => {
    const messages: MemHostMessage[] = [
      userMsg("u1", "first"),
      userMsg("u2", "anchor"),
      assistantMsg("o1", "origin"),
    ];
    const blocks = [
      makeBlock({
        blockId: 1,
        anchorMessageId: "u2",
        compressMessageId: "o1",
        effectiveMessageIds: ["u1"],
        summary: "",
      }),
    ];
    const view = reconstructCompressedView({ blocks, messages });
    expect(view.entries.some((e) => e.kind === "summary")).toBe(false);
    expect(view.entries.map((e) => (e.kind === "message" ? e.message.info?.id : "S"))).toEqual([
      "u2",
      "o1",
    ]);
  });

  test("prune placeholders are applied inside the reconstructed view", () => {
    const messages: MemHostMessage[] = [
      userMsg("u1", "hi"),
      toolMsg("a1", toolPart()),
      assistantMsg("o1", "origin"),
    ];
    const view = reconstructCompressedView({
      blocks: [],
      messages,
      pruneToolKeys: new Set(["call-1"]),
    });
    const toolEntry = view.entries.find((e) => e.kind === "message" && e.message.info?.id === "a1");
    expect(
      toolEntry?.kind === "message" && (toolEntry.message.parts![0]!.state as any).output
    ).toBe(DCP_TOOL_OMISSION_PLACEHOLDER);
  });

  test("empty history and empty blocks produce an empty view", () => {
    const view = reconstructCompressedView({ blocks: [], messages: [] });
    expect(view.entries).toEqual([]);
    expect(view.activeStateKey).toBe("");
  });
});
