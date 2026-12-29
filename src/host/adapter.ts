import { isAbsolute, resolve } from "node:path";
import type { Context } from "@opencode/plugin/promise/plugin";
import type { Options } from "@opencode/plugin/promise/tool";
import { memoryToolDescription, type MemoryRuntime } from "../index.js";
import { backupModes } from "../runtime/backup-tool.js";
import { log } from "../shared/logger.js";
import { onSkillsChanged, skillsManager } from "../skills/skills-manager.js";
import { isCaptureEvidenceEvent } from "../capture/capture-evidence-events.js";
import { getTags } from "../memory/tags.js";
import { eventBelongsToLocation, normalizeHostEvent, toToolResult } from "./mem-host-client.js";

const memoryInput = {
  type: "object",
  properties: {
    mode: {
      type: "string",
      enum: [
        "add",
        "search",
        "recall",
        "profile",
        "list",
        "forget",
        "help",
        "migrate",
        "list-shards",
        "export",
        "import",
        ...backupModes,
      ],
    },
    local: { type: "boolean", description: "backup: force a local snapshot without syncing" },
    revision: { type: "string" },
    keys: { type: "array", items: { type: "string" } },
    replace: {
      type: "boolean",
      description: "Replace included data, deleting entries absent from the revision",
    },
    key: { type: "string" },
    choice: { type: "string", enum: ["local", "remote", "both"] },
    token: {
      type: "string",
      description: "Preview or conflict token; supply only after explicit user confirmation",
    },
    content: { type: "string" },
    query: { type: "string" },
    tags: { type: "string" },
    type: { type: "string" },
    memoryId: { type: "string" },
    limit: { type: "number" },
    scope: { type: "string", enum: ["project", "all-projects"] },
    fromPath: { type: "string" },
    fromHash: { type: "string" },
    outputPath: { type: "string" },
    inputPath: { type: "string" },
    dryRun: { type: "boolean" },
    allowLinkedSource: { type: "boolean" },
  },
  additionalProperties: false,
} as const;

export async function registerMemoryPlugin(ctx: Context, runtime: MemoryRuntime) {
  if (typeof ctx.session?.hook !== "function") {
    throw new Error(
      "opencode-mem: OpenCode v2 session.hook is required (OpenCode v1 / incomplete host APIs are unsupported)"
    );
  }
  if (typeof ctx.event?.subscribe !== "function") {
    throw new Error(
      "opencode-mem: OpenCode v2 event.subscribe is required (OpenCode v1 / incomplete host APIs are unsupported)"
    );
  }

  const controller = new AbortController();
  // Rendered system-context cache entry carries the injection revision it was
  // rendered at, so mid-turn recall hits / DCP re-injection invalidate it
  // without re-running the turn-start semantic search.
  const contexts = new Map<string, { text: string; version: number }>();
  const contextInFlight = new Map<string, Promise<unknown>>();
  const hookOrderLogged = new Set<string>();
  const messageIDs = new Map<string, string>();

  // Serialises context render/cache updates per session: the context hook fires
  // per tool-loop step and retry, and the DCP sidecar watcher can run alongside it.
  const withSessionLock = <T>(sessionID: string, task: () => Promise<T>): Promise<T> => {
    const previous = contextInFlight.get(sessionID) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(task);
    const cleanup = () => {
      if (contextInFlight.get(sessionID) === tracked) contextInFlight.delete(sessionID);
    };
    const tracked = next.then(cleanup, cleanup);
    contextInFlight.set(sessionID, tracked);
    return next;
  };
  const suppressed = new Set<string>();
  const memoryContext = runtime.memoryContext;
  /** Skill IDs last registered from opencode-mem DB (so we can remove stale ones). */
  const registeredSkillIds = new Set<string>();

  /**
   * Builds rendered context together with the injection revision it reflects.
   * If a concurrent hit changes the revision during an await, a render retries
   * once; otherwise the older revision is cached so the next hook re-renders
   * instead of labeling stale text as fresh.
   */
  const buildContextSnapshot = async (
    sessionID: string,
    allowRender: boolean
  ): Promise<{ text: string; version: number }> => {
    const loadFresh = async () =>
      allowRender
        ? ((await memoryContext.render?.(sessionID)) ?? (await memoryContext.load(sessionID)))
        : await memoryContext.load(sessionID);
    let versionAtStart = 0;
    let text = "";
    const attempts = allowRender ? 2 : 1;
    for (let attempt = 0; attempt < attempts; attempt++) {
      versionAtStart = memoryContext.version?.(sessionID) ?? 0;
      text = await loadFresh();
      const versionAfter = memoryContext.version?.(sessionID) ?? 0;
      if (versionAfter === versionAtStart) break;
    }
    return { text, version: versionAtStart };
  };

  async function registerDbSkills(): Promise<void> {
    if (!ctx.skill?.transform) return;

    const projectTag = getTags(ctx.location.directory).project.tag;
    let skills: Awaited<ReturnType<typeof skillsManager.list>> = [];
    try {
      skills = await skillsManager.list({
        enabledOnly: true,
        containerTag: projectTag,
      });
    } catch (error) {
      log("Failed to load skills for OpenCode registration", { error: String(error) });
      return;
    }

    if (controller.signal.aborted) return;
    const nextIds = new Set(skills.map((skill) => skill.id));

    await ctx.skill.transform((editor) => {
      for (const id of registeredSkillIds) {
        if (!nextIds.has(id) && editor.get(id)) {
          editor.remove(id);
        }
      }

      for (const skill of skills) {
        const path = skillsManager.skillPath(skill.id);
        const absolutePath = isAbsolute(path) ? path : resolve(path);
        const payload = {
          id: skill.id,
          name: skill.name,
          description: skill.description || undefined,
          autoinvoke: skill.autoinvoke,
          path: absolutePath,
          content: skill.content,
        } as any;

        if (editor.get(skill.id)) {
          editor.update(skill.id, (entry) => {
            entry.name = payload.name;
            entry.description = payload.description;
            entry.autoinvoke = payload.autoinvoke;
            entry.path = payload.path;
            entry.content = payload.content;
          });
        } else {
          editor.add(payload);
        }
      }
    });

    registeredSkillIds.clear();
    for (const id of nextIds) registeredSkillIds.add(id);
  }

  // `codemode` is the default when a runtime omits the field (OpenCode V2
  // treats an unset `codemode` the same way), so only explicit "direct" opts out.
  const memoryToolOptions: Options = {
    codemode: runtime.memoryToolExposure !== "direct",
  };
  await ctx.tool.transform((editor) =>
    editor.add({
      name: "memory",
      description: memoryToolDescription(),
      input: memoryInput as any,
      options: memoryToolOptions,
      execute: async (args: any, toolContext: any) =>
        toToolResult(
          await runtime.executeMemoryTool(args, {
            sessionID: toolContext.sessionID,
            messageID: toolContext.messageID,
            agent: toolContext.agent,
            directory: ctx.location.directory,
            worktree: ctx.location.project.directory,
            abort: new AbortController().signal,
            metadata() {},
            assertBackup:
              typeof ctx.permission?.assert === "function"
                ? (operation: string) =>
                    ctx.permission.assert({
                      sessionID: toolContext.sessionID,
                      agent: toolContext.agent,
                      action: "memory.backup",
                      resources: [operation],
                      source: {
                        type: "tool",
                        messageID: toolContext.messageID,
                        id: toolContext.id,
                      },
                    })
                : undefined,
          })
        ) as any,
    } as any)
  );

  const refreshSkills = async () => {
    try {
      if (runtime.storageReady && !(await runtime.storageReady)) return;
      if (controller.signal.aborted) return;
      await registerDbSkills();
      if (!controller.signal.aborted) await ctx.skill?.reload?.();
    } catch (error) {
      log("Failed to reload OpenCode skills", { error: String(error) });
    }
  };
  const unsubscribeSkills = onSkillsChanged(() => {
    void refreshSkills();
  });

  await ctx.session.hook("prompt", async (event) => {
    messageIDs.set(event.sessionID, event.messageID);
    const original = { type: "text", text: event.prompt.text };
    const output = { message: { id: event.messageID }, parts: [original] };

    try {
      if (!(await memoryContext.capturePrompt({ sessionID: event.sessionID }, output))) {
        suppressed.add(event.sessionID);
        return;
      }
      suppressed.delete(event.sessionID);
      await withSessionLock(event.sessionID, async () => {
        // System parts exist only for one request, so retain loaded context
        // across user turns unless refreshOnPrompt asks for a new load.
        if (memoryContext.refreshOnPrompt()) contexts.delete(event.sessionID);
        if (!contexts.has(event.sessionID)) {
          const snapshot = await buildContextSnapshot(event.sessionID, false);
          contexts.set(event.sessionID, snapshot);
        }
      });
    } catch (error) {
      contexts.delete(event.sessionID);
      log("V2 prompt memory context failed", { error: String(error) });
    }
  });

  const observeToolCall = runtime.observeToolCall;
  if (typeof ctx.tool?.hook === "function" && observeToolCall) {
    await ctx.tool.hook("execute.before", async (event) => {
      try {
        // Fire-and-forget: a slow recall search must not block the tool call,
        // and a rejected promise hook would surface as a host defect.
        void observeToolCall({
          sessionID: event.sessionID,
          tool: event.tool,
          input: event.input,
        }).catch((error) => {
          log("V2 tool observe hook failed", { error: String(error), tool: event.tool });
        });
      } catch (error) {
        log("V2 tool observe hook failed", { error: String(error), tool: event.tool });
      }
    });
  }

  await ctx.session.hook("context", async (event) => {
    if (!hookOrderLogged.has(event.sessionID)) {
      hookOrderLogged.add(event.sessionID);
      // One-line ordering probe (spec §9): compare timestamps with DCP's
      // "DCP v2 hook: enter". The memory plugin must run AFTER DCP so its
      // system part stays last and stable.
      log("Memory plugin context hook enter", { sessionID: event.sessionID, agent: event.agent });
    }
    if (!memoryContext.enabled()) {
      contexts.clear();
      if (memoryContext.clearAll) memoryContext.clearAll();
      else memoryContext.clear?.(event.sessionID);
    } else if (!suppressed.has(event.sessionID)) {
      await withSessionLock(event.sessionID, async () => {
        try {
          // Fork: DCP compression detection (sidecar watcher mtime fallback).
          // Runs before rendering so new hits land in this same request's context.
          await runtime.syncDcpCompression?.(event.sessionID);
        } catch (error) {
          log("V2 DCP compression sync failed", { error: String(error) });
        }
        const version = memoryContext.version?.(event.sessionID) ?? 0;
        const cached = contexts.get(event.sessionID);
        if (!cached || cached.version !== version) {
          try {
            // A stale entry re-renders the active injected set without re-running
            // the turn-start search; a missing entry rehydrates from the store
            // without replaying the prompt hook or persisting a plaintext copy.
            const snapshot = await buildContextSnapshot(event.sessionID, Boolean(cached));
            contexts.set(event.sessionID, snapshot);
          } catch (error) {
            log("V2 restored memory context failed", { error: String(error) });
          }
        }
      });
    }
    const injected = suppressed.has(event.sessionID)
      ? undefined
      : contexts.get(event.sessionID)?.text;
    if (injected) event.system.push({ type: "text", text: injected });

    // Pass the live SessionContext so thinking-disable (#253) mutates
    // event.options in place when this is the internal structured agent.
    await runtime.handleChatParams(
      {
        message: { id: messageIDs.get(event.sessionID) ?? event.sessionID },
        model: { providerID: event.model.providerID, id: event.model.id },
        agent: event.agent,
      },
      event
    );
  });

  const watcher = (async () => {
    if (!ctx.event?.subscribe) return;
    try {
      for await (const raw of ctx.event.subscribe({ signal: controller.signal })) {
        // Match handleEvent in index.ts before resolving a session on the global stream.
        const event = normalizeHostEvent(raw);
        if (
          !isCaptureEvidenceEvent(event.type) &&
          event.type !== "session.compaction.ended" &&
          event.type !== "provider.updated" &&
          event.type !== "model.updated"
        )
          continue;
        if (await eventBelongsToLocation(ctx, raw, memoryContext.ownsPendingCaptureSession)) {
          if (event.type === "session.compaction.ended" && event.properties?.sessionID) {
            contexts.delete(event.properties.sessionID);
          }
          await runtime.handleEvent({ event });
        }
      }
    } catch (error) {
      if (!controller.signal.aborted) {
        console.error("opencode-mem event bridge failed", error);
      }
    }
  })();

  // The host must be able to finish setup before the DB becomes available.
  if (runtime.storageReady) void refreshSkills();
  else await registerDbSkills();

  return async () => {
    unsubscribeSkills();
    controller.abort();
    await watcher;
    contexts.clear();
    contextInFlight.clear();
    hookOrderLogged.clear();
    messageIDs.clear();
    suppressed.clear();
    registeredSkillIds.clear();
    await runtime.dispose();
  };
}
