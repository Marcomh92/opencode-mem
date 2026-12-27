// Scenario driver for tests/fork/native-watermark-limitation.test.ts.
// Drives the REAL performAutoCapture native path (transcriptSource "native")
// with mocked prompt-manager/summary/persistence collaborators and asserts
// (via stdout JSON) that a capture ran while NO compressed watermark file
// was created — the documented L1 limitation, tested behaviorally.
import { mock } from "bun:test";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";

const storagePath = process.argv[2];
const projectDir = process.argv[3];
mkdirSync(storagePath, { recursive: true });
mkdirSync(projectDir, { recursive: true });

const url = (rel) => new URL(`../../../src/${rel}.js`, import.meta.url).href;
const calls = { claimed: 0, summary: 0, persist: 0, deleted: 0 };

const CONFIG = {
  transcriptSource: "native",
  compressedFallback: "evidence",
  dcpSidecarDir: join(storagePath, "sidecars"),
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

mock.module(url("memory/client"), () => ({
  memoryClient: {
    listMemories: async () => ({ success: true, memories: [] }),
    getEmbeddingInitError: () => undefined,
    warmup: async () => {},
    close() {},
  },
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

mock.module(url("shared/logger"), () => ({
  log: () => {},
  serializeError: (error) => ({ error: String(error) }),
}));

const prompt = {
  id: "prompt-1",
  messageId: "m1",
  content: "hello",
  projectPath: projectDir,
  capture_attempts: 0,
};

mock.module(url("profile/user-prompt/user-prompt-manager"), () => ({
  userPromptManager: {
    getUncapturedPromptsForSession: async () => [prompt],
    claimPrompt: async () => {
      calls.claimed++;
      return true;
    },
    deletePrompt: async () => {
      calls.deleted++;
    },
    getCaptureEvidence: async () => null,
    markMultipleAsCaptured: async () => {},
    recordFailedAttempt: async () => {},
    releaseClaim: async () => {},
  },
}));

mock.module(url("capture/capture-summary"), () => ({
  generateSummary: async () => {
    calls.summary++;
    return { summary: "", type: "skip", tags: [] };
  },
  buildCaptureSystemPrompt: () => "",
}));

mock.module(url("capture/capture-persistence"), () => ({
  persistAutoCaptureMemory: async () => {
    calls.persist++;
    return { success: true, id: "mem-1", action: "add" };
  },
  updateCapturedMemory: async () => ({ success: true }),
}));

mock.module(url("capture/capture-toasts"), () => ({
  showCaptureSuccessToast: async () => {},
  showCaptureErrorToast: async () => {},
}));

const { performAutoCapture, awaitCaptureDrain } = await import(url("capture/auto-capture"));

const ctx = {
  client: {
    session: {
      messages: async () => ({
        data: [
          { info: { id: "m1", role: "user" }, parts: [{ type: "text", text: "hello" }] },
          { info: { id: "m2", role: "assistant" }, parts: [{ type: "text", text: "hi there" }] },
        ],
      }),
    },
  },
};

await performAutoCapture(ctx, "ses-native", projectDir);
await awaitCaptureDrain();

const watermarkDir = join(storagePath, "dcp-capture-watermarks");
console.log(
  JSON.stringify({
    calls,
    watermarkFileExists: existsSync(join(watermarkDir, "ses-native.json")),
    watermarkDirExists: existsSync(watermarkDir),
  })
);
