import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { classifyLogMessage, collectDailyStats } from "../../src/memory/stats-service.js";
import {
  clearSessionInjectionState,
  getActiveInjectedMemories,
  getOrCreateDcpState,
  getSessionInjectionState,
  peekSessionInjectionState,
  recordAutomaticInjection,
  registerInjectedHits,
  resetAllSessionInjectionState,
} from "../../src/memory/session-injected.js";
import { isolateForkTestLog } from "./helpers.js";

// Defensive log isolation (stats/config imports can reach the real logger):
// redirect to a temp file for this file's lifetime.
const statsLogDir = mkdtempSync(join(tmpdir(), "fork-stats-log-"));
const restoreStatsLog = isolateForkTestLog(join(statsLogDir, "fork-test.log"));
afterAll(() => {
  restoreStatsLog();
  rmSync(statsLogDir, { recursive: true, force: true });
});

// Stats classification (fork: projectInjections) + session-injected registry
// (MOD-1 dedupe/owner isolation + MOD-2 dcp state). Break vectors: prefix
// collisions, zero-filled days, out-of-window lines, malformed lines,
// automatic-vs-persistent dedupe, blank ids, owner scoping, LRU caps avoided
// by unique session ids and explicit cleanup.

const OWNER = "/fork-test-owner";
const OTHER = "/fork-test-other";

afterEach(() => {
  resetAllSessionInjectionState(OWNER);
  resetAllSessionInjectionState(OTHER);
});

function hit(id: string, memory = `memory ${id}`) {
  return { id, memory, similarity: 0.9 };
}

describe("classifyLogMessage projectInjections", () => {
  test("Memory context injected lines classify as projectInjections (all fork sources)", () => {
    expect(classifyLogMessage("Memory context injected")).toEqual({
      counter: "projectInjections",
    });
    expect(classifyLogMessage("Memory context injected: extra")).toEqual({
      counter: "projectInjections",
    });
    // near-miss prefixes must not be counted (e.g. re-injected log line)
    expect(classifyLogMessage("Memory context re-injected after DCP compression")).toEqual({});
    expect(classifyLogMessage("Memory recall registered")).toEqual({});
  });

  test("existing counters are unchanged", () => {
    expect(classifyLogMessage("Auto-capture memory persisted")).toEqual({ counter: "captures" });
    expect(classifyLogMessage("Compaction memory injected")).toEqual({
      counter: "compactionInjections",
    });
  });
});

describe("collectDailyStats projectInjections", () => {
  test("increments only the matching day and zero-fills the rest of the window", () => {
    const logDir = mkdtempSync(join(tmpdir(), "fork-stats-"));
    try {
      const now = new Date(2026, 0, 10, 12, 0, 0);
      const ts = (day: string, time: string) => `[${day}T${time}+00:00]`;
      writeFileSync(
        join(logDir, "opencode-mem-2026-01-09.log"),
        [
          `${ts("2026-01-09", "10:00:00.000")} Memory context injected: {"source":"turn-start"}`,
          `${ts("2026-01-09", "10:01:00.000")} Memory context injected: {"source":"recall-mode"}`,
          `${ts("2026-01-09", "10:02:00.000")} Memory context re-injected after DCP compression: {}`,
          "not a log line at all",
          `[2026-01-09T10:03:00.000] Memory context injected: {"bad timestamp offset"}`,
        ].join("\n")
      );
      writeFileSync(
        join(logDir, "opencode-mem.log"),
        `${ts("2026-01-10", "09:00:00.000")} Memory context injected: {"source":"post-compression"}\n`
      );
      const daily = collectDailyStats({ logDir, days: 3, now });
      expect(daily.map((d) => d.date)).toEqual(["2026-01-08", "2026-01-09", "2026-01-10"]);
      expect(daily.map((d) => d.projectInjections)).toEqual([0, 2, 1]);
      expect(daily[0]).toMatchObject({ captures: 0, errors: {} });
    } finally {
      rmSync(logDir, { recursive: true, force: true });
    }
  });
});

describe("session-injected registry", () => {
  test("registerInjectedHits dedupes against automatic and persistent sets, skips blank ids", () => {
    recordAutomaticInjection("s1", [hit("a")], OWNER);
    const first = registerInjectedHits("s1", "recall", [hit("a"), hit("b"), hit(" ")], OWNER);
    expect(first.added.map((m) => m.id)).toEqual(["b"]);
    expect(first.skippedIds).toEqual(["a"]);
    const second = registerInjectedHits("s1", "auto-trigger", [hit("b"), hit("c")], OWNER);
    expect(second.added.map((m) => m.id)).toEqual(["c"]);
    expect(second.skippedIds).toEqual(["b"]);
    expect(second.added[0]!.source).toBe("auto-trigger");
  });

  test("getActiveInjectedMemories merges automatic + persistent deduped by id, automatic first", () => {
    recordAutomaticInjection("s2", [hit("a", "auto A"), hit("b", "auto B")], OWNER);
    registerInjectedHits(
      "s2",
      "recall",
      [hit("b", "persistent B"), hit("c", "persistent C")],
      OWNER
    );
    const active = getActiveInjectedMemories("s2", OWNER);
    expect(active.map((m) => m.id)).toEqual(["a", "b", "c"]);
    expect(active[1]!.memory).toBe("auto B");
  });

  test("owner isolation: same sessionID under different owners keeps separate state", () => {
    registerInjectedHits("shared", "recall", [hit("x")], OWNER);
    registerInjectedHits("shared", "recall", [hit("y")], OTHER);
    expect(getActiveInjectedMemories("shared", OWNER).map((m) => m.id)).toEqual(["x"]);
    expect(getActiveInjectedMemories("shared", OTHER).map((m) => m.id)).toEqual(["y"]);
    expect(peekSessionInjectionState("shared", "/never-registered")).toBeUndefined();
    resetAllSessionInjectionState(OTHER);
    expect(getActiveInjectedMemories("shared", OWNER).map((m) => m.id)).toEqual(["x"]);
  });

  test("no-owner state is separate from owner-scoped state", () => {
    registerInjectedHits("plain", "recall", [hit("p")]);
    expect(getActiveInjectedMemories("plain").map((m) => m.id)).toEqual(["p"]);
    expect(getActiveInjectedMemories("plain", OWNER)).toEqual([]);
    clearSessionInjectionState("plain");
    expect(getActiveInjectedMemories("plain")).toEqual([]);
  });

  test("version bumps only when hits are actually added", () => {
    const state = getSessionInjectionState("ver", OWNER);
    const v0 = state.version;
    registerInjectedHits("ver", "recall", [hit("a")], OWNER);
    expect(state.version).toBe(v0 + 1);
    registerInjectedHits("ver", "recall", [hit("a")], OWNER);
    expect(state.version).toBe(v0 + 1);
    registerInjectedHits("ver", "recall", [], OWNER);
    expect(state.version).toBe(v0 + 1);
  });

  test("dcp state: peek does not create; getOrCreate(true) creates and persists", () => {
    expect(getOrCreateDcpState("dcp-sess", false, OWNER)).toBeUndefined();
    expect(peekSessionInjectionState("dcp-sess", OWNER)).toBeUndefined();
    const dcp = getOrCreateDcpState("dcp-sess", true, OWNER)!;
    dcp.changeKey = "k1";
    dcp.observedMissing = true;
    const again = getOrCreateDcpState("dcp-sess", false, OWNER)!;
    expect(again.changeKey).toBe("k1");
    expect(again.observedMissing).toBe(true);
    // other owner unaffected
    expect(getOrCreateDcpState("dcp-sess", false, OTHER)).toBeUndefined();
  });
});
