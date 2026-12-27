import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { join } from "node:path";

// DOCUMENTED LIMITATION L1 (behavioral pin, replaces the former source-text
// grep): the upstream native capture path (transcriptSource "native", the
// default) captures prompts but never writes the compressed capture
// watermark; only the compressed/fallback module
// (src/capture/compressed-auto-capture.ts) persists it. Consequence: after
// capturing natively, a later switch to compressed capture starts from an
// empty watermark (see compressed-fallback-watermark.test.ts for the
// compressed side writing it). Drive the real performAutoCapture in a
// subprocess with mocked collaborators.

const base = mkdtempSync(join(tmpdir(), "fork-native-l1-"));
let result: any;

afterAll(() => rmSync(base, { recursive: true, force: true }));

beforeAll(() => {
  const child = Bun.spawnSync([
    process.execPath,
    fileURLToPath(new URL("./fixtures/native-capture-scenario.mjs", import.meta.url)),
    join(base, "storage"),
    join(base, "project"),
  ]);
  const stderr = child.stderr.toString();
  expect(child.exitCode, stderr || child.stdout.toString()).toBe(0);
  result = JSON.parse(child.stdout.toString().trim());
});

describe("DOCUMENTED LIMITATION L1 (native-mode watermark)", () => {
  test("native capture ran (claimed + summarized) but wrote no compressed watermark", () => {
    expect(result.calls.claimed).toBe(1);
    expect(result.calls.summary).toBe(1);
    expect(result.calls.deleted).toBeGreaterThanOrEqual(1);
    expect(result.watermarkFileExists).toBe(false);
    expect(result.watermarkDirExists).toBe(false);
  });
});
