import type { MemPluginInput } from "../host/mem-host.js";
import { CONFIG } from "../config.js";
import { memoryClient } from "../memory/client.js";
import { buildMemoryProvenanceSuffix } from "../memory/memory-provenance.js";
import { getTags } from "../memory/tags.js";
import { log } from "../shared/logger.js";
import { resolveSessionAgent, resolveSessionModel } from "./sessions.js";

/** Fork: compression can be triggered by native compaction or by the DCP sidecar. */
export type CompressionTriggerSource = "native-compaction" | "dcp-sidecar";

export interface CompressionTrigger {
  source: CompressionTriggerSource;
  sessionID: string;
  /** DCP block that triggered a re-injection (dcp-sidecar source only). */
  blockId?: number;
  /** Newest active block summary used as the freshness query (dcp-sidecar only). */
  summary?: string;
  /** Sidecar active-set key to commit after the trigger is applied (dcp-sidecar only). */
  sidecarChangeKey?: string;
}

export interface CompressionTriggerHandlerDependencies {
  ctx: MemPluginInput;
  directory: string;
  isDisposed: () => boolean;
  canUseStorage: () => Promise<boolean>;
  /** Fork: DCP re-injection action (version bump + fresh relevance pass). */
  applyDcpReinjection: (trigger: CompressionTrigger) => Promise<boolean>;
}

/**
 * Single dispatch point for compression-trigger sources:
 * - `native-compaction` preserves upstream `session.compaction.ended` restoration
 *   (session-scoped memories re-injected as a no-reply synthetic prompt);
 * - `dcp-sidecar` re-injects through system context instead (see prompts hooks),
 *   never through synthetic prompts so DCP projection never sees it.
 */
export function createCompressionTriggerHandler(
  deps: CompressionTriggerHandlerDependencies
): (trigger: CompressionTrigger) => Promise<boolean> {
  const skipLog =
    (trigger: CompressionTrigger) =>
    (reason: string): false => {
      log(
        trigger.source === "dcp-sidecar"
          ? "DCP sidecar trigger skipped"
          : "Compaction trigger skipped",
        { source: trigger.source, sessionID: trigger.sessionID, reason }
      );
      return false;
    };
  return async (trigger: CompressionTrigger) => {
    const skipped = skipLog(trigger);
    if (deps.isDisposed()) return skipped("disposed");
    if (!CONFIG.compaction.enabled) return skipped("compaction.disabled");
    if (!(await deps.canUseStorage())) return skipped("storage.unavailable");
    if (trigger.source === "dcp-sidecar") {
      return deps.applyDcpReinjection(trigger);
    }
    await handleNativeCompaction(deps, trigger.sessionID);
    return true;
  };
}

async function handleNativeCompaction(
  deps: CompressionTriggerHandlerDependencies,
  sessionID: string
): Promise<void> {
  const { ctx, directory } = deps;
  try {
    const tags = getTags(directory);

    const memoriesResult = await memoryClient.searchMemoriesBySessionID(
      sessionID,
      tags.project.tag,
      CONFIG.compaction.memoryLimit
    );

    if (!memoriesResult.success || memoriesResult.results.length === 0) {
      return;
    }

    const memoryContext = formatMemoriesForCompaction(memoriesResult.results);
    const agent = await resolveSessionAgent(ctx.client, sessionID);
    if (!agent) {
      log("Compaction: skipped memory injection because session agent could not be resolved", {
        sessionID,
      });
      return;
    }
    const current = await resolveSessionModel(ctx.client, sessionID);

    await ctx.client.session.prompt({
      path: { id: sessionID },
      body: {
        parts: [
          {
            id: `prt-compaction-${Date.now()}`,
            type: "text",
            text: memoryContext,
            synthetic: true,
          },
        ],
        noReply: true,
        agent,
        ...(current ? { model: current.model } : {}),
        ...(current?.variant ? { variant: current.variant } : {}),
      },
    });

    if (ctx.client?.tui) {
      await ctx.client.tui
        .showToast({
          body: {
            title: "Memory Restored",
            message: `${memoriesResult.results.length} memories injected after compaction`,
            variant: "success",
            duration: 3000,
          },
        })
        .catch(() => {});
    }

    log("Compaction memory injected", {
      sessionID,
      count: memoriesResult.results.length,
      agent: agent ?? null,
      model: current ? `${current.model.providerID}/${current.model.modelID}` : null,
    });
  } catch (error) {
    log("Compaction handler error", { error: String(error) });
  }
}

const EMBEDDED_TAGS_FOOTER_RE = /\n*Tags: ([^\n]*)\s*$/;

function normalizeTagsKey(tags: string[]): string {
  return tags
    .map((tag) => tag.trim())
    .filter((tag) => tag.length > 0)
    .sort()
    .join("\0");
}

function stripMatchingEmbeddedTagsFooter(memory: string, tags: string[]): string {
  const footerMatch = memory.match(EMBEDDED_TAGS_FOOTER_RE);
  if (!footerMatch) return memory;
  const footerValue = footerMatch[1] ?? "";
  const embeddedTags = footerValue
    .split(",")
    .map((tag) => tag.trim())
    .filter((tag) => tag.length > 0);

  if (normalizeTagsKey(embeddedTags) !== normalizeTagsKey(tags)) {
    return memory;
  }

  return memory.replace(EMBEDDED_TAGS_FOOTER_RE, "");
}

export function formatMemoriesForCompaction(memories: any[]): string {
  let output = `## Restored Session Memory\n\n`;

  memories.forEach((m, i) => {
    const tags = Array.isArray(m.tags) ? m.tags : [];
    const body =
      tags.length > 0 ? stripMatchingEmbeddedTagsFooter(m.memory ?? "", tags) : (m.memory ?? "");

    output += `### Memory ${i + 1}${buildMemoryProvenanceSuffix(m)}\n`;
    output += `${body}\n\n`;
    if (tags.length > 0) {
      output += `Tags: ${tags.join(", ")}\n\n`;
    }
  });

  return output;
}
