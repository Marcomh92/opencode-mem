// Scenario driver for tests/fork/dcp-trigger-lifecycle.test.ts.
// Mocks host/config/search collaborators (project fixture pattern) and drives
// the REAL prompts hooks, recall tool, tool-recall observer, sidecar reader
// against temp dirs passed as argv[2] (sidecar dir) and argv[3] (project dir).
// Prints one JSON object to stdout.
import { mock } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const sidecarDir = process.argv[2];
const otherSidecarDir = process.argv[3];
const projectDir = process.argv[4];
const otherProjectDir = process.argv[5];
mkdirSync(sidecarDir, { recursive: true });
mkdirSync(otherSidecarDir, { recursive: true });

const url = (rel) => new URL(`../../../src/${rel}.js`, import.meta.url).href;

const logs = [];
const searchCalls = [];

const CONFIG = {
  dcpSidecarWatchEnabled: true,
  dcpSidecarDir: sidecarDir,
  transcriptSource: "native",
  compressedFallback: "evidence",
  recallAutoTriggerEnabled: false,
  recallAutoTriggerTools: ["edit", "write", "patch"],
  injectProfile: false,
  chatMessage: {
    enabled: true,
    captureChildSessions: false,
    filterInjectedPrompts: true,
    injectionMarkers: [],
    maxMemories: 3,
  },
  compaction: { enabled: true, memoryLimit: 10 },
  memory: { defaultScope: "project" },
};

mock.module(url("config"), () => ({
  CONFIG,
  initConfig: () => {},
  isConfigured: () => true,
}));

mock.module(url("memory/memory-recall"), () => ({
  searchMemoriesForRecall: async (tag, sessionID, query, opts) => {
    searchCalls.push({ tag, sessionID, query, maxMemories: opts?.maxMemories, scope: opts?.scope });
    return [
      { id: "hit1", memory: "hit one", similarity: 0.9 },
      { id: "hit2", memory: "hit two", similarity: 0.8 },
    ];
  },
  loadRecallMemoriesForSession: async () => [],
}));

mock.module(url("memory/context"), () => ({
  formatContextForPrompt: async (_userId, projectMemories) =>
    (projectMemories.results ?? []).map((r) => r.memory).join("|"),
}));

mock.module(url("profile/user-prompt/user-prompt-manager"), () => ({
  userPromptManager: {
    savePrompt: async () => {},
    getLatestPromptTextForSession: async () => null,
    getPreviousPromptTextsForSession: async () => [],
    hasPendingCaptureSession: () => false,
  },
}));

mock.module(url("ai/opencode-provider"), () => ({
  isInternalStructuredSession: (id) => String(id).startsWith("internal-"),
  rememberSessionModel: () => {},
}));

mock.module(url("runtime/sessions"), () => ({
  isInternalCaptureSession: async () => false,
  isChildSession: async (_client, sessionID) => String(sessionID).startsWith("child-"),
  isStructuredSummaryPromptMessage: () => false,
}));

mock.module(url("runtime/providers"), () => ({
  applyStructuredOutputChatParams: () => {},
}));

mock.module(url("memory/tags"), () => ({
  getTags: () => ({ project: { tag: "proj-tag" }, user: { userEmail: "u@example.com" } }),
}));

mock.module(url("shared/logger"), () => ({
  log: (message, payload) => logs.push({ message, payload }),
  serializeError: (error) => ({ error: String(error) }),
}));

const { createPromptHooks } = await import(url("runtime/prompts"));
const { executeRecallMode } = await import(url("runtime/recall-tool"));
const { createToolRecallObserver } = await import(url("runtime/tool-recall"));
const {
  getSessionInjectionState,
  getInjectionVersion,
  getOrCreateDcpState,
  getActiveInjectedMemories,
  noteAuthoredPrompt,
  recordAutomaticInjection,
  registerInjectedHits,
} = await import(url("memory/session-injected"));
const { resetDcpSidecarCache } = await import(url("dcp/sidecar"));

const tags = { project: { tag: "proj-tag" }, user: { userEmail: "u@example.com" } };
const hooks = createPromptHooks(
  { directory: projectDir, client: {} },
  tags,
  async () => true,
  () => false,
  () => {},
  new Map()
);
const mc = hooks.memoryContext;

function writeSidecar(sessionID, blocks, dir = sidecarDir) {
  const state = {
    forkSchemaVersion: 4,
    prune: {
      tools: {},
      messages: { blocksById: Object.fromEntries(blocks.map((b) => [String(b.blockId), b])) },
    },
  };
  writeFileSync(join(dir, `${sessionID}.json`), JSON.stringify(state), "utf8");
  resetDcpSidecarCache();
}

const block = (id, summary, createdAt = id * 1000) => ({
  blockId: id,
  createdAt,
  anchorMessageId: `anchor-${id}`,
  compressMessageId: `origin-${id}`,
  effectiveMessageIds: [],
  summary,
});

const out = {};

// --- A: missing observation, then first populated sidecar must trigger ---
getSessionInjectionState("A", projectDir);
out.a_missing = await mc.detectDcpCompressionTrigger("A");
out.a_observedMissing = getOrCreateDcpState("A", false, projectDir)?.observedMissing === true;
writeSidecar("A", [block(1, "alpha summary")]);
out.a_trigger = await mc.detectDcpCompressionTrigger("A");
out.a_keyBeforeApply = getOrCreateDcpState("A", false, projectDir)?.changeKey ?? null;
out.a_versionBeforeApply = getInjectionVersion("A", projectDir);
out.a_apply = await mc.applyDcpCompressionTrigger(out.a_trigger);
out.a_versionAfterApply = getInjectionVersion("A", projectDir);
out.a_keyAfterApply =
  getOrCreateDcpState("A", false, projectDir)?.changeKey === out.a_trigger.sidecarChangeKey;
out.a_observedMissingAfterApply =
  getOrCreateDcpState("A", false, projectDir)?.observedMissing === true;
out.a_repeat = await mc.detectDcpCompressionTrigger("A");
out.a_activeIds = getActiveInjectedMemories("A", projectDir).map((m) => m.id);

// --- B: empty sidecar after missing becomes baseline, later block triggers ---
getSessionInjectionState("B", projectDir);
out.b_missing = await mc.detectDcpCompressionTrigger("B");
writeSidecar("B", []);
out.b_empty = await mc.detectDcpCompressionTrigger("B");
out.b_baselineRecorded = typeof getOrCreateDcpState("B", false, projectDir)?.changeKey === "string";
writeSidecar("B", [block(1, "bravo summary")]);
out.b_trigger = await mc.detectDcpCompressionTrigger("B");

// --- C: pre-existing populated sidecar is baseline; change triggers; disabled watch does not commit ---
getSessionInjectionState("C", projectDir);
writeSidecar("C", [block(1, "charlie v1")]);
out.c_first = await mc.detectDcpCompressionTrigger("C");
writeSidecar("C", [block(1, "charlie v2")]);
CONFIG.dcpSidecarWatchEnabled = false;
out.c_whileDisabled = await mc.detectDcpCompressionTrigger("C");
CONFIG.dcpSidecarWatchEnabled = true;
out.c_trigger = await mc.detectDcpCompressionTrigger("C");
out.c_keyBeforeApply = getOrCreateDcpState("C", false, projectDir)?.changeKey ?? null;
// detect again before apply: same trigger must be re-offered (not committed)
out.c_redetect = await mc.detectDcpCompressionTrigger("C");
out.c_apply = await mc.applyDcpCompressionTrigger(out.c_trigger);
out.c_afterApply = await mc.detectDcpCompressionTrigger("C");

// --- F: dcpSidecarDir override isolation ---
getSessionInjectionState("F", projectDir);
writeSidecar("F", [block(1, "foxtrot summary")]);
out.f_baseline = await mc.detectDcpCompressionTrigger("F");
CONFIG.dcpSidecarDir = otherSidecarDir;
out.f_otherDir = await mc.detectDcpCompressionTrigger("F");
out.f_observedMissingInOtherDir =
  getOrCreateDcpState("F", false, projectDir)?.observedMissing === true;
CONFIG.dcpSidecarDir = sidecarDir;
out.f_backHome = await mc.detectDcpCompressionTrigger("F");
out.f_observedMissingCleared =
  getOrCreateDcpState("F", false, projectDir)?.observedMissing === true;

// --- MOD-1 recall mode ---
const parse = (s) => JSON.parse(s);
out.recall_noQuery = parse(
  await executeRecallMode({ query: "  ", sessionID: "R1", directory: projectDir, projectTag: "t" })
);
out.recall_noSession = parse(
  await executeRecallMode({ query: "q", directory: projectDir, projectTag: "t" })
);
out.recall_internal = parse(
  await executeRecallMode({
    query: "q",
    sessionID: "internal-x",
    directory: projectDir,
    projectTag: "t",
  })
);
out.recall_first = parse(
  await executeRecallMode({
    query: "q",
    sessionID: "R1",
    directory: projectDir,
    projectTag: "t",
    limit: 999,
  })
);
out.recall_limitSeen = searchCalls.at(-1)?.maxMemories;
out.recall_second = parse(
  await executeRecallMode({ query: "q", sessionID: "R1", directory: projectDir, projectTag: "t" })
);
out.recall_limitZero = parse(
  await executeRecallMode({
    query: "q",
    sessionID: "R2",
    directory: projectDir,
    projectTag: "t",
    limit: 0,
  })
);
out.recall_limitZeroSeen = searchCalls.at(-1)?.maxMemories;
CONFIG.chatMessage.enabled = false;
out.recall_disabled = parse(
  await executeRecallMode({ query: "q", sessionID: "R3", directory: projectDir, projectTag: "t" })
);
CONFIG.chatMessage.enabled = true;
out.recall_ownerActive = getActiveInjectedMemories("R1", projectDir).map(
  (m) => `${m.id}:${m.source}`
);
out.recall_child = parse(
  await executeRecallMode({
    query: "q",
    sessionID: "child-1",
    directory: projectDir,
    projectTag: "t",
    client: {},
  })
);
out.recall_scope = parse(
  await executeRecallMode({
    query: "scoped q",
    sessionID: "R4",
    directory: projectDir,
    projectTag: "t",
    scope: "all-projects",
  })
);
out.recall_scopeSeen = searchCalls.at(-1)?.scope ?? null;

// --- MOD-1 auto-trigger observer ---
const observer = createToolRecallObserver({
  directory: projectDir,
  containerTag: "t",
  canUseStorage: async () => true,
});
noteAuthoredPrompt("T1", "fix the parser bug", projectDir);
const searchesBefore = searchCalls.length;
await observer({ sessionID: "T1", tool: "read", input: { path: "src/a.ts" } });
await observer({
  sessionID: "T1",
  tool: "grep",
  input: { pattern: "needle", path: "src/grep-target.ts" },
});
await observer({ sessionID: "T1", tool: "glob", input: { pattern: "src/**/*.ts" } });
await observer({ sessionID: "T1", tool: "edit", input: { path: "src/b.ts" } });
out.auto_disabledSearches = searchCalls.length - searchesBefore;
out.auto_disabledFlag = getSessionInjectionState("T1", projectDir).autoTriggered;
out.auto_touchedPaths = [...getSessionInjectionState("T1", projectDir).touchedPaths];

CONFIG.recallAutoTriggerEnabled = true;
await observer({ sessionID: "T1", tool: "edit", input: { path: "src/b.ts" } });
out.auto_afterEnableSearches = searchCalls.length - searchesBefore;
await observer({ sessionID: "T1", tool: "write", input: { path: "src/c.ts" } });
out.auto_onceOnlySearches = searchCalls.length - searchesBefore;
out.auto_query = searchCalls.at(-1)?.query ?? null;

await observer({ sessionID: "T2", tool: "bash", input: { command: "ls" } });
out.auto_nonTriggerToolSearches = searchCalls.length - searchesBefore;
await observer({ sessionID: "T2", tool: "patch", input: { path: "src/d.ts" } });
out.auto_patchTriggerSearches = searchCalls.length - searchesBefore;
out.auto_patchQuery = searchCalls.at(-1)?.query ?? null;

// owner isolation: same session id under another directory triggers independently
const observer2 = createToolRecallObserver({
  directory: otherProjectDir,
  containerTag: "t",
  canUseStorage: async () => true,
});
await observer2({ sessionID: "T1", tool: "edit", input: { path: "src/z.ts" } });
out.auto_otherOwnerSearches = searchCalls.length - searchesBefore;

// configurable trigger tools
CONFIG.recallAutoTriggerTools = ["bash"];
await observer({ sessionID: "T3", tool: "edit", input: { path: "src/e.ts" } });
const t3AfterEdit = searchCalls.length;
await observer({ sessionID: "T3", tool: "bash", input: { path: "src/e.ts", command: "make" } });
out.auto_customTools = {
  afterEdit: t3AfterEdit - searchesBefore,
  afterBash: searchCalls.length - searchesBefore,
};
CONFIG.recallAutoTriggerTools = ["edit", "write", "patch"];

// --- prompts render merges automatic + persistent deduped by id ---
getSessionInjectionState("P1", projectDir);
recordAutomaticInjection("P1", [{ id: "m1", memory: "AUTO1", similarity: 0.5 }], projectDir);
registerInjectedHits(
  "P1",
  "recall",
  [
    { id: "m1", memory: "DUP" },
    { id: "m2", memory: "PERSIST2" },
  ],
  projectDir
);
out.rendered = await mc.render("P1");

out.logs = logs.map((l) => l.message);
console.log(JSON.stringify(out));
