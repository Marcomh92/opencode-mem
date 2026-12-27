import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { join } from "node:path";

// Drives the real prompts/recall/tool-recall modules in a subprocess with
// mocked config/search collaborators (tests/fork/fixtures/dcp-trigger-scenario.mjs),
// following the tests/host fixture pattern. Temp dirs isolate the sidecar dir.

const base = mkdtempSync(join(tmpdir(), "fork-dcp-trigger-"));
let result: any;

afterAll(() => rmSync(base, { recursive: true, force: true }));

beforeAll(() => {
  const child = Bun.spawnSync([
    process.execPath,
    fileURLToPath(new URL("./fixtures/dcp-trigger-scenario.mjs", import.meta.url)),
    join(base, "sidecars"),
    join(base, "other-sidecars"),
    join(base, "project"),
    join(base, "other-project"),
  ]);
  const stderr = child.stderr.toString();
  // Do not assert empty stderr (runtime diagnostics vary by environment);
  // surface it in failure messages instead.
  expect(child.exitCode, stderr || child.stdout.toString()).toBe(0);
  result = JSON.parse(child.stdout.toString().trim());
});

describe("DCP sidecar trigger lifecycle (MOD-2)", () => {
  test("missing sidecar is observed, then first populated sidecar triggers (not baseline)", () => {
    expect(result.a_missing).toBeNull();
    expect(result.a_observedMissing).toBe(true);
    expect(result.a_trigger).toMatchObject({
      source: "dcp-sidecar",
      blockId: 1,
      summary: "alpha summary",
    });
    expect(typeof result.a_trigger.sidecarChangeKey).toBe("string");
  });

  test("sidecarChangeKey commits only after successful apply; observedMissing clears", () => {
    expect(result.a_keyBeforeApply).toBeNull();
    expect(result.a_apply).toBe(true);
    expect(result.a_keyAfterApply).toBe(true);
    expect(result.a_observedMissingAfterApply).toBe(false);
    expect(result.a_repeat).toBeNull();
  });

  test("post-compression apply registers recall hits for the session and bumps the injection version", () => {
    expect(result.a_activeIds).toEqual(["hit1", "hit2"]);
    expect(result.a_versionAfterApply).toBeGreaterThan(result.a_versionBeforeApply);
    expect(result.logs).toContain("Memory context injected");
    expect(result.logs).toContain("DCP sidecar change detected");
  });

  test("empty sidecar after missing becomes baseline; later populated sidecar triggers", () => {
    expect(result.b_missing).toBeNull();
    expect(result.b_empty).toBeNull();
    expect(result.b_baselineRecorded).toBe(true);
    expect(result.b_trigger).toMatchObject({ blockId: 1, summary: "bravo summary" });
  });

  test("pre-existing populated sidecar is baseline; changed summary triggers; unapplied trigger is re-offered", () => {
    expect(result.c_first).toBeNull();
    expect(result.c_trigger).toMatchObject({ summary: "charlie v2" });
    // key was the v1 baseline before c_redetect/apply
    expect(result.c_redetect).toMatchObject({ summary: "charlie v2" });
    expect(result.c_redetect.sidecarChangeKey).toBe(result.c_trigger.sidecarChangeKey);
    expect(result.c_apply).toBe(true);
    expect(result.c_afterApply).toBeNull();
    expect(result.logs).toContain("DCP sidecar baseline recorded");
  });

  test("disabled watch neither triggers nor commits the key", () => {
    expect(result.c_whileDisabled).toBeNull();
    expect(result.c_keyBeforeApply).not.toBe(result.c_trigger?.sidecarChangeKey);
  });

  test("dcpSidecarDir override isolates detection; returning to the populated dir does not retrigger", () => {
    expect(result.f_baseline).toBeNull();
    expect(result.f_otherDir).toBeNull();
    expect(result.f_observedMissingInOtherDir).toBe(true);
    expect(result.f_backHome).toBeNull();
    expect(result.f_observedMissingCleared).toBe(false);
  });
});

describe("MOD-1 memory recall mode", () => {
  test("gates: query required, session required, internal session refused, disabled injection refused", () => {
    expect(result.recall_noQuery).toMatchObject({ success: false, error: "query required" });
    expect(result.recall_noSession.success).toBe(false);
    expect(result.recall_noSession.error).toContain("active session");
    expect(result.recall_internal.success).toBe(false);
    expect(result.recall_internal.error).toContain("unavailable in this session type");
    expect(result.recall_disabled.success).toBe(false);
    expect(result.recall_disabled.error).toContain("chatMessage injection");
    expect(result.recall_child.success).toBe(false);
    expect(result.recall_child.error).toContain("unavailable in this session type");
  });

  test("scope is forwarded to the recall search", () => {
    expect(result.recall_scope.success).toBe(true);
    expect(result.recall_scopeSeen).toBe("all-projects");
  });

  test("first recall registers deduped hits; second identical recall adds none", () => {
    expect(result.recall_first).toMatchObject({
      success: true,
      count: 2,
      injected: 2,
      alreadyInjected: 0,
    });
    expect(result.recall_second).toMatchObject({ success: true, injected: 0, alreadyInjected: 2 });
    expect(result.recall_ownerActive).toEqual(["hit1:recall", "hit2:recall"]);
  });

  test("limit is clamped: 999 -> 20 searches, 0 -> 1", () => {
    expect(result.recall_limitSeen).toBe(20);
    expect(result.recall_limitZeroSeen).toBe(1);
    expect(result.recall_limitZero.success).toBe(true);
  });
});

describe("MOD-1 auto-trigger observer", () => {
  test("disabled by default: discovery paths recorded but edit does not fire", () => {
    expect(result.auto_disabledSearches).toBe(0);
    expect(result.auto_disabledFlag).toBe(false);
    expect(result.auto_touchedPaths).toContain("src/a.ts");
    // grep and glob are discovery tools too: pattern/path inputs recorded.
    expect(result.auto_touchedPaths).toContain("src/grep-target.ts");
    expect(result.auto_touchedPaths).toContain("src/**/*.ts");
  });

  test("enabled: first trigger-tool fires once with prompt+paths query, later trigger tools do not refire", () => {
    expect(result.auto_afterEnableSearches).toBe(1);
    expect(result.auto_onceOnlySearches).toBe(1);
    expect(result.auto_query).toContain("fix the parser bug");
    expect(result.auto_query).toContain("src/b.ts");
    // Tracked discovery paths (not just the edit call's own paths) reach the query.
    expect(result.auto_query).toContain("src/a.ts");
    expect(result.auto_query).toContain("src/grep-target.ts");
    expect(result.auto_query).toContain("src/**/*.ts");
  });

  test("path-only query (no authored prompt) still triggers for a fresh session", () => {
    expect(result.auto_patchQuery).toBe("src/d.ts");
  });

  test("non-trigger tools do not fire; patch (default list) does", () => {
    expect(result.auto_nonTriggerToolSearches).toBe(1);
    expect(result.auto_patchTriggerSearches).toBe(2);
  });

  test("owner isolation: same sessionID in another directory fires independently", () => {
    expect(result.auto_otherOwnerSearches).toBe(3);
  });

  test("configurable trigger tools replace the default list", () => {
    // edit no longer fires for T3, bash does
    expect(result.auto_customTools.afterBash).toBe(result.auto_customTools.afterEdit + 1);
  });
});

describe("system-context render merge", () => {
  test("render merges automatic + persistent deduped by id (automatic text wins)", () => {
    expect(result.rendered).toBe("AUTO1|PERSIST2");
  });
});
