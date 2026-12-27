import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  countDcpSidecars,
  probeDcpSidecar,
  startDcpSidecarWatcher,
} from "../../src/dcp/watcher.js";
import { isolateForkTestLog } from "./helpers.js";

// S1 (reviewer suggestion), watcher slice: deterministic count/probe checks
// plus one bounded watch-delivery poll. The debounce window is 250ms in
// production; we poll up to 3s rather than sleeping a fixed/flaky interval.

let dir: string;
let restoreLog: (() => void) | undefined;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "fork-watcher-"));
  restoreLog = isolateForkTestLog(join(dir, "fork-test.log"));
});

afterEach(async () => {
  restoreLog?.();
  restoreLog = undefined;
  await rm(dir, { recursive: true, force: true });
});

describe("countDcpSidecars", () => {
  test("counts only .json files; missing dir counts 0", async () => {
    expect(countDcpSidecars(dir)).toBe(0);
    await writeFile(join(dir, "a.json"), "{}", "utf8");
    await writeFile(join(dir, "b.json"), "{}", "utf8");
    await writeFile(join(dir, "c.txt"), "x", "utf8");
    await writeFile(join(dir, "d.json.tmp"), "x", "utf8");
    expect(countDcpSidecars(dir)).toBe(2);
    expect(countDcpSidecars(join(dir, "missing"))).toBe(0);
  });
});

describe("probeDcpSidecar", () => {
  test("logs resolved dir, existence and sidecar count", async () => {
    await writeFile(join(dir, "ses-1.json"), "{}", "utf8");
    probeDcpSidecar(dir);
    const logText = await readFile(join(dir, "fork-test.log"), "utf8");
    expect(logText).toContain("DCP sidecar probe");
    expect(logText).toContain(`"sidecars":1`);
    expect(logText).toContain(`"exists":true`);
  });
});

describe("startDcpSidecarWatcher", () => {
  test("delivers a debounced change for a written sidecar and close() is idempotent", async () => {
    const seen: string[] = [];
    const handle = startDcpSidecarWatcher({
      onSessionChange: (sessionID) => seen.push(sessionID),
      overrideDir: () => dir,
    });
    try {
      await writeFile(join(dir, "ses-watch.json"), "{}", "utf8");
      const deadline = Date.now() + 3000;
      while (seen.length === 0 && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      expect(seen).toContain("ses-watch");
    } finally {
      handle.close();
      // Second close must be a harmless no-op.
      expect(() => handle.close()).not.toThrow();
    }
  });

  test("close() before any delivery prevents callbacks", async () => {
    const seen: string[] = [];
    const handle = startDcpSidecarWatcher({
      onSessionChange: (sessionID) => seen.push(sessionID),
      overrideDir: () => dir,
    });
    handle.close();
    await writeFile(join(dir, "ses-after-close.json"), "{}", "utf8");
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(seen).toEqual([]);
  });
});
