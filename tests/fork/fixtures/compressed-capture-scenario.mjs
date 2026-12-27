// Scenario driver for tests/fork/compressed-capture-happy-path.test.ts.
// Drives the REAL runCompressedAutoCapture main branch (claim -> summary ->
// persist -> mark-as-captured -> watermark) with mocked summary/persistence/
// prompt-manager collaborators, then re-runs to pin capture-once semantics.
import { mock } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const storagePath = process.argv[2];
const sidecarDir = process.argv[3];
const projectDir = process.argv[4];
mkdirSync(storagePath, { recursive: true });
mkdirSync(sidecarDir, { recursive: true });
mkdirSync(projectDir, { recursive: true });

const url = (rel) => new URL(`../../../src/${rel}.js`, import.meta.url).href;
const calls = {
  summary: 0,
  persistIds: [],
  marked: [],
  linked: [],
  claimed: 0,
  released: 0,
  contexts: [],
};

const CONFIG = {
  transcriptSource: "compressed",
  compressedFallback: "evidence",
  dcpSidecarDir: sidecarDir,
  storagePath,
  autoCaptureProviderStatus: { ready: true },
  autoCaptureMaxRetries: 1,
  autoCaptureMaxContextBytes: 131072,
};

mock.module(url("config"), () => ({
  CONFIG,
  initConfig: () => {},
  isConfigured: () => true,
}));

mock.module(url("shared/logger"), () => ({
  log: () => {},
  serializeError: (error) => ({ error: String(error) }),
}));

mock.module(url("memory/tags"), () => ({
  getTags: () => ({
    project: {
      tag: "proj-tag",
      displayName: "P",
      userName: "U",
      userEmail: "u@example.com",
      projectPath: projectDir,
      projectName: "P",
      gitRepoUrl: undefined,
    },
    user: { userEmail: "u@example.com" },
  }),
}));

mock.module(url("profile/user-prompt/user-prompt-manager"), () => ({
  userPromptManager: {
    claimPrompt: async () => {
      calls.claimed++;
      return true;
    },
    markMultipleAsCaptured: async (ids) => {
      calls.marked.push(...ids);
    },
    linkMemoryToPrompt: async (promptId, memoryId) => {
      calls.linked.push([promptId, memoryId]);
    },
    recordFailedAttempt: async () => {},
    releaseClaim: async () => {
      calls.released++;
    },
  },
}));

mock.module(url("capture/capture-summary"), () => ({
  generateSummary: async (_ctx, context) => {
    calls.summary++;
    calls.contexts.push(context);
    return { summary: "compressed memory", type: "context", tags: ["dcp"] };
  },
}));

mock.module(url("capture/capture-persistence"), () => ({
  persistAutoCaptureMemory: async (_ctx, _dir, _sessionID, promptForModel) => {
    calls.persistIds.push(promptForModel.id);
    return { success: true, id: "mem-1", action: "add" };
  },
}));

mock.module(url("capture/capture-toasts"), () => ({
  showCaptureSuccessToast: async () => {},
  showCaptureErrorToast: async () => {},
}));

// Deterministic sidecar: one active block covering u1+a1, anchored at u2.
writeFileSync(
  join(sidecarDir, "ses-comp.json"),
  JSON.stringify({
    forkSchemaVersion: 4,
    prune: {
      tools: {},
      messages: {
        blocksById: {
          1: {
            blockId: 1,
            createdAt: 1000,
            anchorMessageId: "u2",
            compressMessageId: "o1",
            effectiveMessageIds: ["u1", "a1"],
            summary: "SUM1",
          },
        },
      },
    },
  }),
  "utf8"
);

const { runCompressedAutoCapture } = await import(url("capture/compressed-auto-capture"));

const text = (id, role, value) => ({ info: { id, role }, parts: [{ type: "text", text: value }] });
const ctx = {
  client: {
    session: {
      messages: async () => ({
        data: [
          text("u1", "user", "first"),
          text("a1", "assistant", "answer"),
          text("u2", "user", "second"),
          text("o1", "assistant", "origin"),
          text("u3", "user", "third"),
          text("a2", "assistant", "later answer"),
        ],
      }),
    },
  },
};

const deps = {
  capturePrompt: async () => true,
  isMissingSessionError: () => false,
  getLatestProjectMemory: async () => null,
};

const prompt1 = {
  id: "p1",
  messageId: "u3",
  content: "third",
  projectPath: projectDir,
  capture_attempts: 0,
};
await runCompressedAutoCapture(ctx, "ses-comp", projectDir, [prompt1], 1, false, deps);

const watermarkPath = join(storagePath, "dcp-capture-watermarks", "ses-comp.json");
const watermarkAfterFirst = existsSync(watermarkPath)
  ? JSON.parse(readFileSync(watermarkPath, "utf8"))
  : null;

// Second run with a fresh prompt: everything already captured.
const prompt2 = {
  id: "p2",
  messageId: "u3",
  content: "third again",
  projectPath: projectDir,
  capture_attempts: 0,
};
await runCompressedAutoCapture(ctx, "ses-comp", projectDir, [prompt2], 1, false, deps);

console.log(
  JSON.stringify({
    calls: { ...calls, contexts: calls.contexts.map((c) => String(c).slice(0, 400)) },
    watermarkAfterFirst,
  })
);
