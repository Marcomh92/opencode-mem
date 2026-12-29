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
  normalizeMemoryToolExposure,
  normalizeRecallAutoTriggerTools,
  normalizeTranscriptSource,
} from "../../src/config/normalize.js";
import { startAutoUpdate } from "../../src/shared/auto-update.js";
import type { MemoryToolExposure as BarrelMemoryToolExposure } from "../../src/config.js";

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

  test("memoryToolExposure defaults to codemode", () => {
    expect(DEFAULTS.memoryToolExposure).toBe("codemode");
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

describe("normalizeMemoryToolExposure", () => {
  test("exact valid values pass through; undefined keeps the codemode default", () => {
    expect(normalizeMemoryToolExposure("direct")).toBe("direct");
    expect(normalizeMemoryToolExposure("codemode")).toBe("codemode");
    expect(normalizeMemoryToolExposure(undefined)).toBe("codemode");
  });

  test.each(["bogus", "", true, 42, null])(
    "unknown memoryToolExposure %j falls back to codemode",
    (value) => {
      expect(normalizeMemoryToolExposure(value)).toBe("codemode");
    }
  );

  // Only the exact string "direct" opts out; a lenient trim/case-fold here
  // would silently change exposure for configs that never asked for it.
  test.each(["Direct", "DIRECT", "direct ", " direct", "Codemode", "codemode "])(
    "near-miss memoryToolExposure %j falls back to codemode",
    (value) => {
      expect(normalizeMemoryToolExposure(value)).toBe("codemode");
    }
  );

  test("unknown values log the fallback once; valid/undefined values stay silent", () => {
    const readLog = () => {
      try {
        return readFileSync(configLogFile, "utf8");
      } catch {
        return "";
      }
    };
    const count = (needle: string) => readLog().split(needle).length - 1;
    const bogusMessage = 'unknown memoryToolExposure value "bogus"; using "codemode".';
    const before = count(bogusMessage);

    normalizeMemoryToolExposure("bogus");
    expect(count(bogusMessage)).toBe(before + 1);
    const afterInvalid = readLog();

    expect(normalizeMemoryToolExposure(undefined)).toBe("codemode");
    expect(normalizeMemoryToolExposure("codemode")).toBe("codemode");
    expect(normalizeMemoryToolExposure("direct")).toBe("direct");
    expect(readLog()).toBe(afterInvalid);
  });

  // Dynamic import (after the module-top log isolation above) so the barrel's
  // startup config I/O in src/config.ts runs under the temp log, not the real
  // one; the type import at the top is erased and has no runtime side effect.
  test("src/config barrel re-exports normalizeMemoryToolExposure and the MemoryToolExposure type", async () => {
    const barrel = await import("../../src/config.js");
    const exposure: BarrelMemoryToolExposure = "direct";
    expect(barrel.normalizeMemoryToolExposure).toBe(normalizeMemoryToolExposure);
    expect(barrel.normalizeMemoryToolExposure(exposure)).toBe("direct");
    expect(barrel.normalizeMemoryToolExposure("codemode")).toBe("codemode");
    expect(barrel.normalizeMemoryToolExposure(undefined)).toBe("codemode");
    expect(barrel.normalizeMemoryToolExposure("bogus")).toBe("codemode");
  });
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
    expect(cfg.memoryToolExposure).toBe("codemode");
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

  test.each(["direct", "codemode"] as const)(
    "explicit memoryToolExposure %j in file config is honored",
    (value) => {
      expect(buildConfig({ memoryToolExposure: value } as any).memoryToolExposure).toBe(value);
    }
  );

  test.each(["bogus", "", true, 42, null])(
    "invalid memoryToolExposure %j in file config falls back to codemode instead of throwing",
    (value) => {
      expect(buildConfig({ memoryToolExposure: value } as any).memoryToolExposure).toBe("codemode");
    }
  );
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
