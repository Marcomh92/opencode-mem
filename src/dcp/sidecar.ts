import { readFile, stat } from "node:fs/promises";
import { CONFIG } from "../config.js";
import { log } from "../shared/logger.js";
import { dcpSidecarFilePath } from "./paths.js";
import {
  DCP_FORK_SCHEMA_VERSION,
  type DcpCompressionBlock,
  type DcpPersistedState,
} from "./types.js";

export type ReadDcpSidecarResult =
  | {
      status: "ok";
      state: DcpPersistedState;
      path: string;
      signature: string;
      blocks: DcpCompressionBlock[];
      pruneToolKeys: Set<string>;
    }
  | {
      status: "missing" | "unreadable";
      path: string;
      reason: string;
      signature?: string;
    };

const MAX_PARSE_CACHE_ENTRIES = 200;
const parseCache = new Map<string, { signature: string; state: DcpPersistedState | null }>();

function rememberParsed(path: string, signature: string, state: DcpPersistedState | null): void {
  parseCache.delete(path);
  parseCache.set(path, { signature, state });
  while (parseCache.size > MAX_PARSE_CACHE_ENTRIES) {
    const oldest = parseCache.keys().next().value;
    if (oldest === undefined) break;
    parseCache.delete(oldest);
  }
}

export function resetDcpSidecarCache(): void {
  parseCache.clear();
}

function parseSidecarState(raw: string, path: string, sessionID: string): DcpPersistedState | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    log("DCP sidecar parse failed", { sessionID, path, error: String(error) });
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    log("DCP sidecar invalid shape", { sessionID, path });
    return null;
  }
  const state = parsed as DcpPersistedState;
  // Mirror DCP's own strict forkSchemaVersion gate: an unknown layout is
  // treated as unreadable so capture falls back instead of misreading fields.
  if (state.forkSchemaVersion !== DCP_FORK_SCHEMA_VERSION) {
    log("DCP sidecar schema version unsupported", {
      sessionID,
      path,
      forkSchemaVersion: state.forkSchemaVersion,
      expected: DCP_FORK_SCHEMA_VERSION,
    });
    return null;
  }
  if (!state.prune || typeof state.prune !== "object" || Array.isArray(state.prune)) {
    log("DCP sidecar missing prune state", { sessionID, path });
    return null;
  }
  return state;
}

/** Extracts and validates compression blocks from `prune.messages.blocksById`. */
export function extractDcpBlocks(state: DcpPersistedState): DcpCompressionBlock[] {
  const raw = state.prune?.messages?.blocksById;
  if (!raw || typeof raw !== "object") return [];
  const blocks: DcpCompressionBlock[] = [];
  for (const [key, value] of Object.entries(raw)) {
    if (!value || typeof value !== "object" || Array.isArray(value)) continue;
    const block = value as Record<string, unknown>;
    const blockId = Number(block.blockId ?? key);
    const createdAt = Number(block.createdAt);
    if (!Number.isFinite(blockId) || !Number.isFinite(createdAt)) continue;
    blocks.push({ ...(block as DcpCompressionBlock), blockId, createdAt });
  }
  return blocks;
}

/** `prune.tools` keys are the decision input; stored token values are never read. */
export function extractDcpPruneToolKeys(state: DcpPersistedState): Set<string> {
  const tools = state.prune?.tools;
  if (!tools || typeof tools !== "object") return new Set();
  return new Set(Object.keys(tools));
}

/**
 * Reads and parses the DCP sidecar for a session. The parsed object is cached
 * by (path, mtime, ctime, size) in a bounded LRU-ish map; a parse failure is
 * returned as `unreadable` and never throws. The directory is re-resolved on
 * every call.
 */
export async function readDcpSidecar(
  sessionID: string,
  overrideDir: string | undefined = CONFIG.dcpSidecarDir,
  options: { useCache?: boolean } = {}
): Promise<ReadDcpSidecarResult> {
  const path = dcpSidecarFilePath(sessionID, overrideDir);
  try {
    const stats = await stat(path);
    const signature = `${stats.mtimeMs}:${stats.ctimeMs}:${stats.size}`;
    if (options.useCache !== false) {
      const cached = parseCache.get(path);
      if (cached?.signature === signature) {
        if (!cached.state) {
          return { status: "unreadable", path, signature, reason: "invalid sidecar (cached)" };
        }
        return {
          status: "ok",
          state: cached.state,
          path,
          signature,
          blocks: extractDcpBlocks(cached.state),
          pruneToolKeys: extractDcpPruneToolKeys(cached.state),
        };
      }
    }
    const raw = await readFile(path, "utf8");
    const state = parseSidecarState(raw, path, sessionID);
    rememberParsed(path, signature, state);
    if (!state) return { status: "unreadable", path, signature, reason: "invalid sidecar" };
    return {
      status: "ok",
      state,
      path,
      signature,
      blocks: extractDcpBlocks(state),
      pruneToolKeys: extractDcpPruneToolKeys(state),
    };
  } catch (error: unknown) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT") {
      parseCache.delete(path);
      return { status: "missing", path, reason: "sidecar file missing" };
    }
    log("DCP sidecar read failed", { sessionID, path, error: String(error) });
    return { status: "unreadable", path, reason: String(error) };
  }
}
