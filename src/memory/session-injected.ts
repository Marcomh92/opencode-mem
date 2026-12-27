import type { RecallMemory } from "./memory-recall.js";

/** Where an injected memory came from (recorded for diagnostics and logs only). */
export type InjectionSource = "auto" | "recall" | "auto-trigger" | "post-compression";

export interface InjectedMemory extends RecallMemory {
  source: InjectionSource;
}

export interface SessionDcpState {
  /** Last sidecar active-set key processed (baseline or compression trigger). */
  changeKey?: string;
  /** A missing/unreadable sidecar was observed; the next readable one is a trigger, not a baseline. */
  observedMissing?: boolean;
}

export interface SessionInjectionState {
  /** Owning plugin location identity (directory) for multi-location isolation. */
  owner?: string;
  /** Memories selected by the latest turn-start relevance pass. */
  automatic: InjectedMemory[];
  /** Session-scoped hits registered by the recall tool, auto-trigger and DCP re-injection. */
  persistent: Map<string, InjectedMemory>;
  /** Monotonic revision; the host adapter re-renders system context when it changes. */
  version: number;
  /** One-shot post-discovery auto-trigger already attempted for this session. */
  autoTriggered: boolean;
  originalPrompt?: string;
  touchedPaths: string[];
  /** Fork: DCP sidecar change-detection state. */
  dcp: SessionDcpState;
}

const MAX_SESSIONS = 200;
const MAX_PERSISTENT_MEMORIES = 50;
const MAX_TOUCHED_PATHS = 40;
const MAX_ORIGINAL_PROMPT_CHARS = 2000;

const sessions = new Map<string, SessionInjectionState>();

function scopedKey(sessionID: string, owner?: string): string {
  const trimmedOwner = typeof owner === "string" ? owner.trim() : "";
  return trimmedOwner ? `${trimmedOwner}\u0000${sessionID}` : sessionID;
}

function createState(owner?: string): SessionInjectionState {
  const trimmedOwner = typeof owner === "string" ? owner.trim() : "";
  return {
    ...(trimmedOwner ? { owner: trimmedOwner } : {}),
    automatic: [],
    persistent: new Map(),
    version: 0,
    autoTriggered: false,
    touchedPaths: [],
    dcp: {},
  };
}

function touch(existing: SessionInjectionState, key: string): void {
  // Refresh LRU position.
  sessions.delete(key);
  sessions.set(key, existing);
}

/** Returns the session state, creating it and evicting the oldest session past the cap. */
export function getSessionInjectionState(sessionID: string, owner?: string): SessionInjectionState {
  const key = scopedKey(sessionID, owner);
  const existing = sessions.get(key);
  if (existing) {
    touch(existing, key);
    return existing;
  }
  const state = createState(owner);
  sessions.set(key, state);
  if (sessions.size > MAX_SESSIONS) {
    const oldest = sessions.keys().next().value;
    if (oldest !== undefined) sessions.delete(oldest);
  }
  return state;
}

/** Reads existing state without creating an entry for unknown sessions. */
export function peekSessionInjectionState(
  sessionID: string,
  owner?: string
): SessionInjectionState | undefined {
  const key = scopedKey(sessionID, owner);
  const existing = sessions.get(key);
  if (existing) touch(existing, key);
  return existing;
}

export function hasSessionInjectionState(sessionID: string, owner?: string): boolean {
  return sessions.has(scopedKey(sessionID, owner));
}

function activeIds(state: SessionInjectionState): Set<string> {
  const ids = new Set<string>();
  for (const memory of state.automatic) {
    const id = typeof memory.id === "string" ? memory.id.trim() : "";
    if (id) ids.add(id);
  }
  for (const id of state.persistent.keys()) ids.add(id);
  return ids;
}

function bumpVersion(state: SessionInjectionState): void {
  state.version += 1;
}

/** Forces the adapter to re-render system context (e.g. post-compression invalidation). */
export function bumpInjectionVersion(sessionID: string, owner?: string): void {
  bumpVersion(getSessionInjectionState(sessionID, owner));
}

/** Replaces the turn-start automatic set; persistent session hits are kept. */
export function recordAutomaticInjection(
  sessionID: string,
  memories: RecallMemory[],
  owner?: string
): void {
  const state = getSessionInjectionState(sessionID, owner);
  state.automatic = memories.map((memory) => ({ ...memory, source: "auto" }));
  bumpVersion(state);
}

/**
 * Registers delta hits for system-context injection, skipping any memory id that is
 * already in the session's active injected set (automatic or persistent).
 */
export function registerInjectedHits(
  sessionID: string,
  source: Exclude<InjectionSource, "auto">,
  memories: RecallMemory[],
  owner?: string
): { added: InjectedMemory[]; skippedIds: string[] } {
  const state = getSessionInjectionState(sessionID, owner);
  const seen = activeIds(state);
  const added: InjectedMemory[] = [];
  const skippedIds: string[] = [];
  for (const memory of memories) {
    const id = String(memory.id ?? "").trim();
    if (!id || seen.has(id)) {
      if (id) skippedIds.push(id);
      continue;
    }
    seen.add(id);
    const record: InjectedMemory = { ...memory, id, source };
    state.persistent.set(id, record);
    added.push(record);
  }
  while (state.persistent.size > MAX_PERSISTENT_MEMORIES) {
    const oldest = state.persistent.keys().next().value;
    if (oldest === undefined) break;
    state.persistent.delete(oldest);
  }
  if (added.length > 0) bumpVersion(state);
  return { added, skippedIds };
}

/** Active injected memories, automatic first, de-duplicated by id (when present). */
export function getActiveInjectedMemories(sessionID: string, owner?: string): InjectedMemory[] {
  const state = peekSessionInjectionState(sessionID, owner);
  if (!state) return [];
  const out: InjectedMemory[] = [];
  const seen = new Set<string>();
  for (const memory of [...state.automatic, ...state.persistent.values()]) {
    const id = typeof memory.id === "string" ? memory.id.trim() : "";
    if (id && seen.has(id)) continue;
    if (id) seen.add(id);
    out.push(memory);
  }
  return out;
}

/** Monotonic per-session revision used to invalidate the adapter's rendered cache. */
export function getInjectionVersion(sessionID: string, owner?: string): number {
  return peekSessionInjectionState(sessionID, owner)?.version ?? 0;
}

/** Keeps the first authored prompt of the session for post-discovery auto-trigger queries. */
export function noteAuthoredPrompt(sessionID: string, promptText: string, owner?: string): void {
  const trimmed = promptText.trim();
  if (!trimmed) return;
  const state = getSessionInjectionState(sessionID, owner);
  if (!state.originalPrompt) {
    state.originalPrompt = trimmed.slice(0, MAX_ORIGINAL_PROMPT_CHARS);
  }
}

/** Remembers paths/patterns touched by discovery tool calls (bounded, newest kept). */
export function recordTouchedPaths(sessionID: string, paths: string[], owner?: string): void {
  const cleaned = paths
    .map((path) => path.trim())
    .filter((path) => path.length > 0)
    .slice(0, MAX_TOUCHED_PATHS);
  if (cleaned.length === 0) return;
  const state = getSessionInjectionState(sessionID, owner);
  for (const path of cleaned) {
    const existingIndex = state.touchedPaths.indexOf(path);
    if (existingIndex >= 0) state.touchedPaths.splice(existingIndex, 1);
    state.touchedPaths.push(path);
  }
  if (state.touchedPaths.length > MAX_TOUCHED_PATHS) {
    state.touchedPaths.splice(0, state.touchedPaths.length - MAX_TOUCHED_PATHS);
  }
}

export function clearSessionInjectionState(sessionID: string, owner?: string): void {
  sessions.delete(scopedKey(sessionID, owner));
}

/** DCP change-detection state for an existing session; creates one when requested. */
export function getOrCreateDcpState(
  sessionID: string,
  create: boolean,
  owner?: string
): SessionDcpState | undefined {
  const state = create
    ? getSessionInjectionState(sessionID, owner)
    : peekSessionInjectionState(sessionID, owner);
  if (!state) return undefined;
  state.dcp ??= {};
  return state.dcp;
}

/** Clears session entries for one plugin location, or every session when no owner is given. */
export function resetAllSessionInjectionState(owner?: string): void {
  if (owner === undefined) {
    sessions.clear();
    return;
  }
  const trimmedOwner = owner.trim();
  for (const [key, state] of sessions) {
    if (state.owner === trimmedOwner) sessions.delete(key);
  }
}
