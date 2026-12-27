import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CONFIG } from "../../src/config.js";
import { runCompressedAutoCapture } from "../../src/capture/compressed-auto-capture.js";
import { loadCaptureWatermark } from "../../src/capture/capture-watermark.js";
import { isolateForkTestLog } from "./helpers.js";

// Tier: T1-adjacent (fallback consumption writes the capture watermark).
// Pins: sidecar-missing fallback records consumed prompt ids + transcript
// mode in the watermark; a later fallback-mode change transitions the
// recorded mode without losing earlier consumption. DOCUMENTED LIMITATION
// L1 (native path never writes the compressed watermark) is pinned
// behaviorally in native-watermark-limitation.test.ts.

let dir: string;
let sidecarDir: string;
let restoreLog: (() => void) | undefined;
const saved: Record<string, unknown> = {};

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "fork-fallback-"));
  restoreLog = isolateForkTestLog(join(dir, "fork-test.log"));
  sidecarDir = join(dir, "sidecars");
  for (const key of ["storagePath", "dcpSidecarDir", "compressedFallback"]) {
    saved[key] = (CONFIG as any)[key];
  }
  CONFIG.storagePath = dir;
  CONFIG.dcpSidecarDir = sidecarDir;
  CONFIG.compressedFallback = "evidence";
});

afterEach(async () => {
  restoreLog?.();
  restoreLog = undefined;
  for (const [key, value] of Object.entries(saved)) (CONFIG as any)[key] = value;
  await rm(dir, { recursive: true, force: true });
});

function fakeCtx() {
  return {
    client: {
      session: {
        messages: async () => ({
          data: [
            { info: { id: "m1", role: "user" }, parts: [{ type: "text", text: "hello" }] },
            { info: { id: "m2", role: "assistant" }, parts: [{ type: "text", text: "hi" }] },
          ],
        }),
      },
    },
  } as any;
}

function makePrompts(): any[] {
  return [{ id: "p1", messageId: "m1", content: "hello", projectPath: dir }];
}

function deps(captureResult: boolean, seen?: { preferSavedEvidence?: boolean }[]) {
  return {
    capturePrompt: async (
      _ctx: unknown,
      _s: string,
      _d: string,
      _p: unknown,
      _r: number,
      host: any,
      preferSavedEvidence?: boolean
    ) => {
      if (seen)
        seen.push({ preferSavedEvidence: preferSavedEvidence ?? host?.preferSavedEvidence });
      return captureResult;
    },
    isMissingSessionError: () => false,
    getLatestProjectMemory: async () => null,
  } as any;
}

describe("runCompressedAutoCapture fallback watermarking", () => {
  test("missing sidecar + evidence fallback: consumed prompt id and evidence mode are recorded", async () => {
    const seen: { preferSavedEvidence?: boolean }[] = [];
    await runCompressedAutoCapture(
      fakeCtx(),
      "ses-ev",
      dir,
      makePrompts(),
      1,
      false,
      deps(true, seen)
    );
    expect(seen).toEqual([{ preferSavedEvidence: true }]);
    const wm = await loadCaptureWatermark("ses-ev");
    expect(wm.capturedMessageIds).toEqual(["m1"]);
    expect(wm.lastTranscriptMode).toBe("evidence");
    expect(wm.capturedBlockIds).toEqual([]);
  });

  test("fallback that consumes nothing records no message ids but still records the mode transition", async () => {
    await runCompressedAutoCapture(
      fakeCtx(),
      "ses-none",
      dir,
      makePrompts(),
      1,
      false,
      deps(false)
    );
    const wm = await loadCaptureWatermark("ses-none");
    expect(wm.capturedMessageIds).toEqual([]);
    expect(wm.lastTranscriptMode).toBe("evidence");
  });

  test("switching compressedFallback to native transitions recorded mode and keeps prior consumption", async () => {
    await runCompressedAutoCapture(fakeCtx(), "ses-mode", dir, makePrompts(), 1, false, deps(true));
    expect((await loadCaptureWatermark("ses-mode")).lastTranscriptMode).toBe("evidence");

    CONFIG.compressedFallback = "native";
    await runCompressedAutoCapture(fakeCtx(), "ses-mode", dir, makePrompts(), 1, false, deps(true));
    const wm = await loadCaptureWatermark("ses-mode");
    expect(wm.lastTranscriptMode).toBe("native");
    expect(wm.capturedMessageIds).toContain("m1");
  });
});

// L1 behavioral pin lives in native-watermark-limitation.test.ts.
