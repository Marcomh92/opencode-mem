import { describe, expect, test } from "bun:test";
import { reconstructCompressedView, type MemHostMessage } from "../../src/dcp/replay.js";
import { extractDcpBlocks, extractDcpPruneToolKeys } from "../../src/dcp/sidecar.js";
import { computeCompressedCaptureDelta } from "../../src/capture/compressed-capture.js";
import type { DcpPersistedState } from "../../src/dcp/types.js";

// Golden parity (plan criterion 8 / spec §8): a deterministic scripted sidecar
// + host history must reconstruct to the expected compressed capture view.
// Semantics mirror DCP sync.ts (replay), prune.ts (prune-by-presence) and
// emission (summary at anchor, drop-set, ignored/control filtering, anchorless
// appendix). Fixture cases, in order:
//  - B1 active, anchor m4, covers m1..m3 (bash tool inside dropped range)
//  - control message + dcp_ignored message dropped
//  - B2 active, anchor m7, covers m4..m6 (includes the B1 anchor message)
//  - tail bash tool (call-tail) pruned by presence. NOTE: the edit tool
//    (call-edit on m5) sits inside B2's dropped range, so this golden does
//    NOT evidence the "edit never pruned" rule — `call-edit` in
//    pruneToolKeys only proves key extraction. That rule is covered by
//    replay.test.ts (applyPruneToolPlaceholders suite).
//  - B3 anchorless (anchor m-missing) appended after the transcript
//  - B4 deactivatedByUser and B5 missing-origin never appear
// Accepted behavior pinned here (spec MOD-3 item 3, native tail beyond the
// last covered/captured ID): the capture delta is a high-water mark — the
// tail is only view messages with nativeIndex > boundaryIndex (m9 @12, the
// last covered message). Kept inter-block messages before that index
// (c1, m7, m8, c2) are therefore excluded from delta.tailMessageIds *by
// design* (accepted v1 boundary semantics, cf. golden m8: its pruned tool
// output is visible in the view but m8 itself is not in the capture tail).
// This test pins that behavior; it does not claim those messages are
// captured via summaries.

const sidecar = (await Bun.file(
  new URL("./fixtures/golden-sidecar.json", import.meta.url)
).json()) as DcpPersistedState;
const history = (await Bun.file(
  new URL("./fixtures/golden-history.json", import.meta.url)
).json()) as MemHostMessage[];
const expected = await Bun.file(new URL("./fixtures/golden-expected.json", import.meta.url)).json();

describe("golden fixture parity", () => {
  test("sidecar + history reconstruct to the expected compressed view and capture delta", () => {
    const blocks = extractDcpBlocks(sidecar);
    const pruneToolKeys = extractDcpPruneToolKeys(sidecar);
    const view = reconstructCompressedView({ blocks, messages: history, pruneToolKeys });
    const delta = computeCompressedCaptureDelta(view, history, {
      capturedBlockIds: [],
      capturedMessageIds: [],
    });

    const projectedEntries = view.entries.map((entry) => {
      if (entry.kind === "summary") {
        return {
          kind: "summary",
          blockId: entry.blockId,
          anchorMessageId: entry.anchorMessageId ?? null,
          anchorless: entry.anchorless,
          summary: entry.summary,
        };
      }
      const toolOutputs = (entry.message.parts ?? [])
        .filter((p) => p?.type === "tool")
        .map((p) => (p.state as Record<string, unknown> | undefined)?.output);
      return { kind: "message", id: entry.message.info?.id, toolOutputs };
    });

    expect({
      activeBlockIds: view.activeBlocks.map((b) => b.blockId),
      dropSet: [...view.dropSet].sort(),
      pruneToolKeys: [...view.pruneToolKeys].sort(),
      entries: projectedEntries,
      delta: {
        blockEntryIds: delta.blockEntries.map((e) => e.blockId),
        anchorlessBlockIds: [...delta.anchorlessBlockIds].sort((a, b) => a - b),
        blockIdsToMark: delta.blockIdsToMark,
        skippedBlockIds: delta.skippedBlockIds,
        coveredMessageIdsToMark: [...delta.coveredMessageIdsToMark].sort(),
        tailMessageIds: delta.tailMessageIds,
        boundaryIndex: delta.boundaryIndex,
      },
    }).toEqual(expected);
  });
});
