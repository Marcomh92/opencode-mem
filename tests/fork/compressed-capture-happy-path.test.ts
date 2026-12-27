import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { join } from "node:path";

// S1 (reviewer suggestion): drive the compressed main branch end-to-end in a
// subprocess (claim -> generateSummary -> persist -> markMultipleAsCaptured
// -> watermark). Asserts the summary is built from the block summary + raw
// tail, persist receives the stable prompt id, prompts are marked (not
// deleted), the watermark records covered+tail ids and compressed mode, and
// a second identical run captures nothing new (capture-once).

const base = mkdtempSync(join(tmpdir(), "fork-compressed-happy-"));
let result: any;

afterAll(() => rmSync(base, { recursive: true, force: true }));

beforeAll(() => {
  const child = Bun.spawnSync([
    process.execPath,
    fileURLToPath(new URL("./fixtures/compressed-capture-scenario.mjs", import.meta.url)),
    join(base, "storage"),
    join(base, "sidecars"),
    join(base, "project"),
  ]);
  const stderr = child.stderr.toString();
  expect(child.exitCode, stderr || child.stdout.toString()).toBe(0);
  result = JSON.parse(child.stdout.toString().trim());
});

describe("runCompressedAutoCapture main branch", () => {
  test("first run: one summary from block+tail context, one persist with stable prompt id, prompt marked and linked", () => {
    expect(result.calls.summary).toBe(1);
    expect(result.calls.persistIds).toHaveLength(1);
    expect(result.calls.persistIds[0]).toMatch(/^dcp_[0-9a-f]{24}$/);
    expect(result.calls.contexts[0]).toContain("SUM1");
    expect(result.calls.contexts[0]).toContain("later answer");
    expect(result.calls.marked).toContain("p1");
    expect(result.calls.linked).toEqual([["p1", "mem-1"]]);
    expect(result.calls.released).toBe(0);
  });

  test("watermark after first run records block, covered+tail ids and compressed mode", () => {
    expect(result.watermarkAfterFirst).toMatchObject({
      capturedBlockIds: [1],
      lastTranscriptMode: "compressed",
    });
    expect(result.watermarkAfterFirst.capturedMessageIds).toEqual(
      expect.arrayContaining(["u1", "a1", "u2", "o1", "u3", "a2"])
    );
    expect(result.watermarkAfterFirst.capturedMessageIds).toHaveLength(6);
  });

  test("second run captures nothing new (no second summary/persist) but still marks the fresh prompt captured", () => {
    expect(result.calls.summary).toBe(1);
    expect(result.calls.persistIds).toHaveLength(1);
    expect(result.calls.marked).toEqual(expect.arrayContaining(["p1", "p2"]));
  });
});
