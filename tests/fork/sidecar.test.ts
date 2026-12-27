import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { dcpSidecarFilePath, resolveDcpSidecarDir } from "../../src/dcp/paths.js";
import {
  extractDcpBlocks,
  extractDcpPruneToolKeys,
  readDcpSidecar,
  resetDcpSidecarCache,
} from "../../src/dcp/sidecar.js";
import type { DcpPersistedState } from "../../src/dcp/types.js";
import { isolateForkTestLog } from "./helpers.js";

// Tier: T1-adjacent reader gate. Break vectors: wrong schema version, missing
// prune object, malformed JSON, non-object roots, missing file (never throw),
// block extraction coercion/skips, prune values ignored, path traversal in
// session ids, cache serving stale parse after file change.

let dir: string;
let restoreLog: (() => void) | undefined;
const originalXdg = process.env.XDG_DATA_HOME;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "fork-sidecar-"));
  restoreLog = isolateForkTestLog(join(dir, "fork-test.log"));
  resetDcpSidecarCache();
});

afterEach(async () => {
  restoreLog?.();
  restoreLog = undefined;
  if (originalXdg === undefined) delete process.env.XDG_DATA_HOME;
  else process.env.XDG_DATA_HOME = originalXdg;
  resetDcpSidecarCache();
  await rm(dir, { recursive: true, force: true });
});

function validState(overrides: Record<string, unknown> = {}): DcpPersistedState {
  return {
    forkSchemaVersion: 4,
    prune: {
      tools: { "call-1": 123 },
      messages: {
        blocksById: {
          "7": { blockId: 7, createdAt: 100, summary: "s", extra: "kept" },
          "8": { blockId: "8", createdAt: "200", summary: "s2" },
          bad1: { blockId: "nope", createdAt: 1 },
          bad2: { blockId: 9, createdAt: "never" },
          bad3: "not-an-object",
          bad4: [1, 2],
          "9": { createdAt: 300, summary: "key fallback id" },
        },
      },
    },
    ...overrides,
  } as unknown as DcpPersistedState;
}

async function writeSidecar(sessionID: string, content: string): Promise<void> {
  await writeFile(dcpSidecarFilePath(sessionID, dir), content, "utf8");
}

describe("dcpSidecarFilePath / resolveDcpSidecarDir", () => {
  test("override dir is resolved and joined with <session>.json", () => {
    expect(dcpSidecarFilePath("ses-1", dir)).toBe(join(dir, "ses-1.json"));
    expect(resolveDcpSidecarDir(dir)).toBe(dir);
  });

  test("blank override falls back to XDG_DATA_HOME builder", () => {
    process.env.XDG_DATA_HOME = join(dir, "xdg");
    expect(resolveDcpSidecarDir("   ")).toBe(
      join(dir, "xdg", "opencode", "storage", "plugin", "dcp")
    );
    expect(resolveDcpSidecarDir(undefined)).toBe(
      join(dir, "xdg", "opencode", "storage", "plugin", "dcp")
    );
  });

  test.each(["../evil", "a/b", "a\\b", "..", ".", ""])(
    "session id %j is sanitised so the file stays inside the sidecar dir",
    (sessionID) => {
      const path = dcpSidecarFilePath(sessionID, dir);
      expect(basename(path)).not.toContain("/");
      expect(basename(path)).not.toContain("\\");
      expect(path.startsWith(dir)).toBe(true);
      if (sessionID.includes("/") || sessionID.includes("\\")) {
        expect(basename(path)).toBe(`${encodeURIComponent(sessionID)}.json`);
      }
    }
  );
});

describe("extractDcpBlocks / extractDcpPruneToolKeys", () => {
  test("blocks are coerced to numeric ids; non-finite or non-object entries are skipped", () => {
    const blocks = extractDcpBlocks(validState());
    expect(blocks.map((b) => b.blockId)).toEqual([7, 8, 9]);
    expect(blocks[0]!.createdAt).toBe(100);
    expect(blocks[1]!.createdAt).toBe(200);
    // unknown extra fields tolerated
    expect((blocks[0] as any).extra).toBe("kept");
  });

  test("missing blocksById yields no blocks; missing tools yields empty key set", () => {
    const state = { forkSchemaVersion: 4, prune: {} } as DcpPersistedState;
    expect(extractDcpBlocks(state)).toEqual([]);
    expect(extractDcpPruneToolKeys(state)).toEqual(new Set());
    expect(extractDcpBlocks({} as DcpPersistedState)).toEqual([]);
  });

  test("prune tool keys are present regardless of stored token values (even 0/null)", () => {
    const state = {
      forkSchemaVersion: 4,
      prune: { tools: { a: 0, b: null, c: undefined } },
    } as unknown as DcpPersistedState;
    expect([...extractDcpPruneToolKeys(state)].sort()).toEqual(["a", "b", "c"]);
  });
});

describe("readDcpSidecar gates", () => {
  test("valid sidecar: ok with blocks, prune keys, path and signature", async () => {
    await writeSidecar("ses-ok", JSON.stringify(validState()));
    const result = await readDcpSidecar("ses-ok", dir, { useCache: false });
    expect(result.status).toBe("ok");
    if (result.status !== "ok") return;
    expect(result.blocks.map((b) => b.blockId)).toEqual([7, 8, 9]);
    expect([...result.pruneToolKeys]).toEqual(["call-1"]);
    expect(result.path).toBe(dcpSidecarFilePath("ses-ok", dir));
    expect(result.signature).toMatch(/^\d/);
  });

  test("missing file: status missing, never throws", async () => {
    const result = await readDcpSidecar("ses-absent", dir, { useCache: false });
    expect(result.status).toBe("missing");
  });

  test.each([
    ["wrong forkSchemaVersion", JSON.stringify(validState({ forkSchemaVersion: 3 }))],
    ["missing forkSchemaVersion", JSON.stringify({ prune: {} })],
    ["missing prune object", JSON.stringify({ forkSchemaVersion: 4 })],
    ["prune is null", JSON.stringify({ forkSchemaVersion: 4, prune: null })],
    ["prune is an array-ish string", JSON.stringify({ forkSchemaVersion: 4, prune: "x" })],
    ["prune is an array", JSON.stringify({ forkSchemaVersion: 4, prune: [] })],
    ["malformed JSON", "{not json"],
    ["array root", "[]"],
    ["null root", "null"],
    ["string root", '"hello"'],
  ])("rejects %s as unreadable without throwing", async (_name, content) => {
    await writeSidecar("ses-bad", content);
    const result = await readDcpSidecar("ses-bad", dir, { useCache: false });
    expect(result.status).toBe("unreadable");
  });

  test("sidecar in override dir is isolated from the default location", async () => {
    await writeSidecar("ses-iso", JSON.stringify(validState()));
    const other = await mkdtemp(join(tmpdir(), "fork-sidecar-other-"));
    try {
      const result = await readDcpSidecar("ses-iso", other, { useCache: false });
      expect(result.status).toBe("missing");
    } finally {
      await rm(other, { recursive: true, force: true });
    }
  });

  test("rewritten file is re-parsed (signature change defeats the cache)", async () => {
    await writeSidecar("ses-cache", JSON.stringify(validState()));
    const first = await readDcpSidecar("ses-cache", dir);
    expect(first.status).toBe("ok");
    const updated = validState();
    (updated.prune!.tools as Record<string, unknown>)["call-2"] = 1;
    await writeFile(
      dcpSidecarFilePath("ses-cache", dir),
      `${JSON.stringify(updated)}\n${" ".repeat(64)}`,
      "utf8"
    );
    const second = await readDcpSidecar("ses-cache", dir);
    expect(second.status).toBe("ok");
    if (second.status === "ok")
      expect([...second.pruneToolKeys].sort()).toEqual(["call-1", "call-2"]);
  });

  test("session id with separator reads back its own sanitised file", async () => {
    await mkdir(dir, { recursive: true });
    await writeSidecar("a/b", JSON.stringify(validState()));
    const result = await readDcpSidecar("a/b", dir, { useCache: false });
    expect(result.status).toBe("ok");
    expect(result.path).toBe(join(dir, `${encodeURIComponent("a/b")}.json`));
  });
});
