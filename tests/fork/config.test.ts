import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isolateForkTestLog } from "./helpers.js";
import { buildConfig } from "../../src/config/build.js";
import { DEFAULTS } from "../../src/config/defaults.js";
import {
  DEFAULT_RECALL_TRIGGER_TOOLS,
  normalizeCompressedFallback,
  normalizeRecallAutoTriggerTools,
  normalizeTranscriptSource,
} from "../../src/config/normalize.js";
import { startAutoUpdate } from "../../src/shared/auto-update.js";

// Several normalize*/startAutoUpdate paths call the real logger; redirect it
// to a temp file so this suite never appends to/rotates the real user log.
const configLogDir = mkdtempSync(join(tmpdir(), "fork-config-log-"));
const configLogFile = join(configLogDir, "fork-test.log");
const restoreConfigLog = isolateForkTestLog(configLogFile);
afterAll(() => {
  restoreConfigLog();
  rmSync(configLogDir, { recursive: true, force: true });
});

// Tier: T2. Fork keys must default safely (native transcript, watch off,
// auto-trigger off) because a wrong default silently changes capture/recall
// for every user. Break vectors: unknown enum values, blank sidecar dir,
// non-array/blank/duplicate trigger tools, autoUpdate default + fork guard.

describe("fork config defaults", () => {
  test("transcriptSource defaults to native, compressedFallback to evidence", () => {
    expect(DEFAULTS.transcriptSource).toBe("native");
    expect(DEFAULTS.compressedFallback).toBe("evidence");
  });

  test("dcpSidecarWatchEnabled and recallAutoTriggerEnabled default false", () => {
    expect(DEFAULTS.dcpSidecarWatchEnabled).toBe(false);
    expect(DEFAULTS.recallAutoTriggerEnabled).toBe(false);
  });

  test("recallAutoTriggerTools defaults to edit/write/patch (a copy, not the shared array)", () => {
    expect(DEFAULTS.recallAutoTriggerTools).toEqual(["edit", "write", "patch"]);
    expect(DEFAULTS.recallAutoTriggerTools).not.toBe(DEFAULT_RECALL_TRIGGER_TOOLS as unknown);
  });

  test("autoUpdate defaults false in the fork", () => {
    expect(DEFAULTS.autoUpdate).toBe(false);
  });

  test("dcpSidecarDir has no default override", () => {
    expect(DEFAULTS.dcpSidecarDir).toBeUndefined();
  });
});

describe("normalizeTranscriptSource / normalizeCompressedFallback", () => {
  test("valid values pass through; undefined keeps the safe default", () => {
    expect(normalizeTranscriptSource("compressed")).toBe("compressed");
    expect(normalizeTranscriptSource("native")).toBe("native");
    expect(normalizeTranscriptSource(undefined)).toBe("native");
    expect(normalizeCompressedFallback("native")).toBe("native");
    expect(normalizeCompressedFallback("evidence")).toBe("evidence");
    expect(normalizeCompressedFallback(undefined)).toBe("evidence");
  });

  test.each(["bogus", "", 42, null, true])(
    "unknown transcriptSource %j falls back to native",
    (value) => {
      expect(normalizeTranscriptSource(value)).toBe("native");
    }
  );

  test.each(["bogus", "", 42, null])(
    "unknown compressedFallback %j falls back to evidence",
    (value) => {
      expect(normalizeCompressedFallback(value)).toBe("evidence");
    }
  );
});

describe("normalizeRecallAutoTriggerTools", () => {
  test("undefined uses defaults", () => {
    expect(normalizeRecallAutoTriggerTools(undefined)).toEqual(["edit", "write", "patch"]);
  });

  test("entries are trimmed, lowercased and deduped in first-seen order", () => {
    expect(normalizeRecallAutoTriggerTools([" Edit ", "WRITE", "edit", "bash"])).toEqual([
      "edit",
      "write",
      "bash",
    ]);
  });

  test("non-array and all-blank inputs fall back to defaults", () => {
    expect(normalizeRecallAutoTriggerTools("edit")).toEqual(["edit", "write", "patch"]);
    expect(normalizeRecallAutoTriggerTools([])).toEqual(["edit", "write", "patch"]);
    expect(normalizeRecallAutoTriggerTools([" ", 42, null])).toEqual(["edit", "write", "patch"]);
  });

  test("non-string entries are ignored when usable entries exist", () => {
    expect(normalizeRecallAutoTriggerTools(["grep", 7, "Glob"])).toEqual(["grep", "glob"]);
  });
});

describe("buildConfig fork keys", () => {
  test("empty file config yields fork defaults", () => {
    const cfg = buildConfig({} as any);
    expect(cfg.transcriptSource).toBe("native");
    expect(cfg.compressedFallback).toBe("evidence");
    expect(cfg.dcpSidecarWatchEnabled).toBe(false);
    expect(cfg.recallAutoTriggerEnabled).toBe(false);
    expect(cfg.recallAutoTriggerTools).toEqual(["edit", "write", "patch"]);
    expect(cfg.autoUpdate).toBe(false);
    expect(cfg.dcpSidecarDir).toBeUndefined();
  });

  test("explicit fork values are honored; blank dcpSidecarDir becomes undefined", () => {
    const cfg = buildConfig({
      transcriptSource: "compressed",
      compressedFallback: "native",
      dcpSidecarWatchEnabled: true,
      recallAutoTriggerEnabled: true,
      recallAutoTriggerTools: ["Bash"],
      dcpSidecarDir: "  ",
      autoUpdate: true,
    } as any);
    expect(cfg.transcriptSource).toBe("compressed");
    expect(cfg.compressedFallback).toBe("native");
    expect(cfg.dcpSidecarWatchEnabled).toBe(true);
    expect(cfg.recallAutoTriggerEnabled).toBe(true);
    expect(cfg.recallAutoTriggerTools).toEqual(["bash"]);
    expect(cfg.dcpSidecarDir).toBeUndefined();
    // Explicit true is preserved in config; the runtime fork guard (below)
    // is what neutralises it.
    expect(cfg.autoUpdate).toBe(true);
  });

  test("invalid enum values in file config fall back instead of throwing", () => {
    const cfg = buildConfig({
      transcriptSource: "sideways",
      compressedFallback: "sideways",
    } as any);
    expect(cfg.transcriptSource).toBe("native");
    expect(cfg.compressedFallback).toBe("evidence");
  });
});

describe("fork auto-update guard", () => {
  test("disabled logs nothing; enabled logs the fork notice exactly once and never touches the network", () => {
    const ctx = { client: { tui: { showToast: async () => undefined } } } as any;
    const notice = "Fork build: npm auto-update disabled";
    const readLog = () => {
      try {
        return readFileSync(configLogFile, "utf8");
      } catch {
        return "";
      }
    };
    const originalFetch = globalThis.fetch;
    let fetchCalls = 0;
    globalThis.fetch = (async () => {
      fetchCalls++;
      throw new Error("network must not be touched by the fork guard");
    }) as unknown as typeof fetch;
    try {
      const before = (readLog().match(new RegExp(notice, "g")) ?? []).length;
      expect(() => startAutoUpdate(ctx, false)).not.toThrow();
      expect((readLog().match(new RegExp(notice, "g")) ?? []).length).toBe(before);

      expect(() => startAutoUpdate(ctx, true)).not.toThrow();
      expect(() => startAutoUpdate(ctx, true)).not.toThrow();
      expect((readLog().match(new RegExp(notice, "g")) ?? []).length).toBe(before + 1);
      expect(fetchCalls).toBe(0);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
