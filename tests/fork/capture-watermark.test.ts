import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { CONFIG } from "../../src/config.js";
import {
  captureWatermarkPath,
  emptyCaptureWatermark,
  loadCaptureWatermark,
  sanitizeWatermark,
  saveCaptureWatermark,
} from "../../src/capture/capture-watermark.js";
import { reconstructCompressedView, type MemHostMessage } from "../../src/dcp/replay.js";
import {
  computeCompressedCaptureDelta,
  stableCompressedPromptId,
} from "../../src/capture/compressed-capture.js";
import { assistantMsg, isolateForkTestLog, makeBlock, userMsg } from "./helpers.js";

// Tier: T1 (watermark decides capture-once; re-capture duplicates memories,
// skipping loses segments). Break vectors: non-finite/duplicate ids, invalid
// mode, over-long id lists, corrupt file on disk, tmp litter after save,
// partial-overlap block (ACCEPTED v1 behavior L2: some raw-captured + new
// messages => summary captured once), fully raw-captured block skipped,
// tail beyond covered/captured boundary only.

let dir: string;
let restoreLog: (() => void) | undefined;
let originalStoragePath: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "fork-watermark-"));
  restoreLog = isolateForkTestLog(join(dir, "fork-test.log"));
  originalStoragePath = CONFIG.storagePath;
  CONFIG.storagePath = dir;
});

afterEach(async () => {
  restoreLog?.();
  restoreLog = undefined;
  CONFIG.storagePath = originalStoragePath;
  await rm(dir, { recursive: true, force: true });
});

describe("sanitizeWatermark", () => {
  test("non-object inputs yield the empty watermark", () => {
    for (const raw of [null, undefined, "x", 42, [1, 2]]) {
      expect(sanitizeWatermark(raw)).toEqual(emptyCaptureWatermark());
    }
  });

  test("block ids: finite numbers only, deduped and sorted; strings/NaN/Infinity dropped", () => {
    const out = sanitizeWatermark({
      capturedBlockIds: [3, 1, 3, "2", Number.NaN, Number.POSITIVE_INFINITY, 2.5],
      capturedMessageIds: ["a", "", 7, "b", "a"],
      lastTranscriptMode: "compressed",
      updatedAt: 123,
    });
    expect(out.capturedBlockIds).toEqual([1, 2.5, 3]);
    expect(out.capturedMessageIds).toEqual(["a", "b"]);
    expect(out.lastTranscriptMode).toBe("compressed");
    expect(out.updatedAt).toBe(123);
  });

  test("invalid mode and non-finite updatedAt are dropped", () => {
    const out = sanitizeWatermark({
      capturedBlockIds: [],
      capturedMessageIds: [],
      lastTranscriptMode: "bogus",
      updatedAt: "soon",
    });
    expect("lastTranscriptMode" in out).toBe(false);
    expect(out.updatedAt).toBe(0);
  });

  test("message id list is bounded to the last 5000 entries", () => {
    const ids = Array.from({ length: 5100 }, (_, i) => `m${i}`);
    const out = sanitizeWatermark({ capturedBlockIds: [], capturedMessageIds: ids });
    expect(out.capturedMessageIds).toHaveLength(5000);
    expect(out.capturedMessageIds[0]).toBe("m100");
    expect(out.capturedMessageIds.at(-1)).toBe("m5099");
  });
});

describe("watermark persistence", () => {
  test("save then load round-trips; no .tmp files remain", async () => {
    await saveCaptureWatermark("ses-1", {
      capturedBlockIds: [2, 1],
      capturedMessageIds: ["m1"],
      lastTranscriptMode: "compressed",
      updatedAt: 0,
    });
    const loaded = await loadCaptureWatermark("ses-1");
    expect(loaded.capturedBlockIds).toEqual([1, 2]);
    expect(loaded.capturedMessageIds).toEqual(["m1"]);
    expect(loaded.updatedAt).toBeGreaterThan(0);
    const wmDir = join(dir, "dcp-capture-watermarks");
    const files = await readdir(wmDir);
    expect(files).toEqual(["ses-1.json"]);
  });

  test("missing watermark file loads empty without throwing", async () => {
    expect(await loadCaptureWatermark("ses-none")).toEqual(emptyCaptureWatermark());
  });

  test("corrupt watermark file loads empty (logged, not thrown)", async () => {
    const path = captureWatermarkPath("ses-corrupt");
    await mkdir(join(dir, "dcp-capture-watermarks"), { recursive: true });
    await writeFile(path, "{broken", "utf8");
    expect(await loadCaptureWatermark("ses-corrupt")).toEqual(emptyCaptureWatermark());
  });

  test("session id with path-hostile characters maps to a flat sanitised filename", async () => {
    const path = captureWatermarkPath("../evil ses");
    // The sanitised name is a direct child of the watermark dir (no traversal
    // segment), even though leading dots survive the character allowlist.
    const wmDir = join(dir, "dcp-capture-watermarks");
    expect(path.startsWith(wmDir)).toBe(true);
    expect(basename(path)).toBe(".._evil_ses.json");
    expect(dirname(path)).toBe(wmDir);
    await saveCaptureWatermark("../evil ses", emptyCaptureWatermark());
    expect(existsSync(path)).toBe(true);
  });
});

// Shared delta scenario: B1 anchor u2 covers u1,a1; tail u3,a2,o1(origin).
function deltaSetup() {
  const messages: MemHostMessage[] = [
    userMsg("u1", "first"),
    assistantMsg("a1", "answer"),
    userMsg("u2", "second"),
    assistantMsg("o1", "origin"),
    userMsg("u3", "third"),
    assistantMsg("a2", "later answer"),
  ];
  const blocks = [
    makeBlock({
      blockId: 1,
      anchorMessageId: "u2",
      compressMessageId: "o1",
      effectiveMessageIds: ["u1", "a1"],
      summary: "SUM1",
    }),
  ];
  const view = reconstructCompressedView({ blocks, messages });
  return { messages, view };
}

describe("computeCompressedCaptureDelta", () => {
  test("untouched watermark: block summary captured, covered ids marked, tail after boundary", () => {
    const { messages, view } = deltaSetup();
    const delta = computeCompressedCaptureDelta(view, messages, {
      capturedBlockIds: [],
      capturedMessageIds: [],
    });
    expect(delta.blockEntries.map((e) => e.blockId)).toEqual([1]);
    expect(delta.blockIdsToMark).toEqual([1]);
    expect(delta.coveredMessageIdsToMark).toEqual(["u1", "a1"]);
    expect(delta.skippedBlockIds).toEqual([]);
    // boundary = last covered/captured index (a1 @1); view messages after it
    // (u2 anchor kept, origin, tail) are the raw tail.
    expect(delta.boundaryIndex).toBe(1);
    expect(delta.tailMessageIds).toEqual(["u2", "o1", "u3", "a2"]);
  });

  test("already-captured block is not re-captured and its coverage still bounds the tail", () => {
    const { messages, view } = deltaSetup();
    const delta = computeCompressedCaptureDelta(view, messages, {
      capturedBlockIds: [1],
      capturedMessageIds: ["u1", "a1"],
    });
    expect(delta.blockEntries).toEqual([]);
    expect(delta.blockIdsToMark).toEqual([]);
    expect(delta.tailMessageIds).toEqual(["u2", "o1", "u3", "a2"]);
  });

  test("ACCEPTED v1 partial overlap (L2): block with some raw-captured coverage + new messages is captured as summary once", () => {
    const { messages, view } = deltaSetup();
    // u1 was captured raw earlier; a1 (also covered) was not.
    const delta = computeCompressedCaptureDelta(view, messages, {
      capturedBlockIds: [],
      capturedMessageIds: ["u1"],
    });
    expect(delta.blockEntries.map((e) => e.blockId)).toEqual([1]);
    expect(delta.skippedBlockIds).toEqual([]);
    expect(delta.coveredMessageIdsToMark).toEqual(["u1", "a1"]);
  });

  test("fully raw-captured block is skipped as a summary but still marked consumed", () => {
    const { messages, view } = deltaSetup();
    const delta = computeCompressedCaptureDelta(view, messages, {
      capturedBlockIds: [],
      capturedMessageIds: ["u1", "a1"],
    });
    expect(delta.blockEntries).toEqual([]);
    expect(delta.skippedBlockIds).toEqual([1]);
    expect(delta.blockIdsToMark).toEqual([1]);
  });

  test("raw tail beyond captured boundary is consumed even when the block is already captured", () => {
    const { messages, view } = deltaSetup();
    const delta = computeCompressedCaptureDelta(view, messages, {
      capturedBlockIds: [1],
      capturedMessageIds: ["u1", "a1", "u2", "o1"],
    });
    expect(delta.tailMessageIds).toEqual(["u3", "a2"]);
  });

  test("anchorless block entry is flagged anchorless and empty-summary active blocks are consumed", () => {
    const messages: MemHostMessage[] = [
      userMsg("u1", "hi"),
      assistantMsg("o1", "origin"),
      assistantMsg("o2", "origin2"),
    ];
    const blocks = [
      makeBlock({ blockId: 1, anchorMessageId: "missing", compressMessageId: "o1", summary: "AL" }),
      makeBlock({
        blockId: 2,
        createdAt: 2,
        anchorMessageId: "also-missing",
        compressMessageId: "o2",
        summary: "",
      }),
    ];
    const view = reconstructCompressedView({ blocks, messages });
    const delta = computeCompressedCaptureDelta(view, messages, {
      capturedBlockIds: [],
      capturedMessageIds: [],
    });
    expect(delta.blockEntries).toEqual([{ blockId: 1, summary: "AL", anchorless: true }]);
    expect(delta.blockIdsToMark).toEqual([1, 2]);
    expect(delta.skippedBlockIds).toEqual([2]);
    expect([...delta.anchorlessBlockIds].sort((a, b) => a - b)).toEqual([1, 2]);
  });

  test("stableCompressedPromptId is deterministic and sensitive to blocks/messages/session", () => {
    const a = stableCompressedPromptId("s1", {
      blockIdsToMark: [2, 1],
      tailMessageIds: ["b", "a"],
    });
    const b = stableCompressedPromptId("s1", {
      blockIdsToMark: [1, 2],
      tailMessageIds: ["a", "b"],
    });
    const c = stableCompressedPromptId("s2", {
      blockIdsToMark: [1, 2],
      tailMessageIds: ["a", "b"],
    });
    expect(a).toBe(b);
    expect(a).not.toBe(c);
    expect(a).toMatch(/^dcp_[0-9a-f]{24}$/);
  });
});
