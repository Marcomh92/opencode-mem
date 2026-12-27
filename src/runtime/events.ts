import type { MemPluginInput } from "../host/mem-host.js";
import { isSessionExecutionTerminal } from "../host/mem-host-client.js";
import { performAutoCapture } from "../capture/auto-capture.js";
import { isCaptureEvidenceEvent } from "../capture/capture-evidence-events.js";
import { CaptureEvidenceRecorder } from "../capture/capture-evidence.js";
import { performUserProfileLearning } from "../profile/user-memory-learning.js";
import { isConfigured, CONFIG } from "../config.js";
import { log } from "../shared/logger.js";
import { isInternalCaptureSession } from "./sessions.js";
import type { CompressionTrigger } from "./compression-trigger.js";

export { formatMemoriesForCompaction } from "./compression-trigger.js";

interface EventDependencies {
  ctx: MemPluginInput;
  canUseStorage: () => Promise<boolean>;
  isDisposed: () => boolean;
  isServerOwner: () => boolean;
  captureEvidence: CaptureEvidenceRecorder;
  cancelPendingIdleCapture: (sessionID: string) => void;
  pluginLifetime: AbortController;
  runCoalescedRefresh: () => Promise<void>;
  idleTimers: Map<string, ReturnType<typeof setTimeout>>;
  autoCaptureIdleDelayMs: () => number;
  /** Fork: source-aware compression trigger dispatcher (see compression-trigger.ts). */
  handleCompressionTrigger?: (trigger: CompressionTrigger) => Promise<boolean>;
}
export function createEventHandler({
  ctx,
  canUseStorage,
  isDisposed,
  isServerOwner,
  captureEvidence,
  cancelPendingIdleCapture,
  pluginLifetime,
  runCoalescedRefresh,
  idleTimers,
  autoCaptureIdleDelayMs,
  handleCompressionTrigger,
}: EventDependencies) {
  const { directory } = ctx;
  return async (input: { event: { type: string; properties?: any } }) => {
    const event = input.event;
    if (
      (isCaptureEvidenceEvent(event.type) || event.type === "session.compaction.ended") &&
      !(await canUseStorage())
    )
      return;
    if (!isDisposed() && isConfigured() && CONFIG.autoCaptureEnabled) {
      try {
        await captureEvidence.observe(event);
      } catch (error) {
        log("Capture evidence preservation failed", { error: String(error) });
      }
      if (event.type === "session.deleted") {
        const sessionID = event.properties?.sessionID ?? event.properties?.info?.id;
        if (typeof sessionID === "string") {
          // Deletion supersedes a pending idle debounce for the same session.
          cancelPendingIdleCapture(sessionID);
          // Evidence checkpoint is best-effort above; still attempt recovery.
          void performAutoCapture(ctx, sessionID, directory, {
            signal: pluginLifetime.signal,
            preferSavedEvidence: true,
          }).catch((error) => log("Deleted-session capture deferred", { error: String(error) }));
        }
      }
    }

    // Late host provider registration: user-config providers can appear
    // (or disappear) after plugin setup; refresh the connectivity snapshot.
    if (event.type === "provider.updated" || event.type === "model.updated") {
      if (!isDisposed()) runCoalescedRefresh();
      return;
    }

    // V2 execution-terminal events drive auto-capture and profile learning.
    if (isSessionExecutionTerminal(event.type)) {
      if (!isConfigured() || !CONFIG.autoCaptureEnabled) return;
      if (isDisposed()) return;
      const sessionID = event.properties?.sessionID;
      if (!sessionID) return;

      // Transient structured-output sessions must not re-trigger capture/learning
      // (that self-schedules an unbounded idle → LLM → idle loop).
      if (await isInternalCaptureSession(ctx.client, sessionID)) {
        log("Skipping idle processing for internal capture session", { sessionID });
        return;
      }

      // The internal-capture check above awaits: dispose may have run while it
      // was in flight. Never arm post-dispose timers.
      if (isDisposed()) return;

      // Same-session idles debounce into one capture; different sessions
      // each keep their own pending timer (see idleTimers comment above).
      // The debounce window itself is configurable: "autoCaptureIdleDelayMs".
      const existingTimer = idleTimers.get(sessionID);
      if (existingTimer) clearTimeout(existingTimer);

      const timer = setTimeout(async () => {
        try {
          idleTimers.delete(sessionID);
          await performAutoCapture(ctx, sessionID, directory, {
            signal: pluginLifetime.signal,
          });

          // Prompts are shared across projects, but web-server ownership tracks
          // whoever bound the port first and is never handed over while that
          // process stays reachable. Gating learning on it stalls the queue
          // whenever the owner stops seeing sessions, and disables learning
          // outright when the web server is off. Any active instance may learn;
          // performUserProfileLearning holds a cross-process lock internally.
          if (isDisposed()) return;
          await performUserProfileLearning(ctx, directory);

          // Retention cleanup stays owner-only: it is storage-wide maintenance
          // that has no reason to run once per active instance.
          if (isServerOwner()) {
            const { cleanupService } = await import("../memory/cleanup-service.js");
            if (await cleanupService.shouldRunCleanup()) await cleanupService.runCleanup();

            const { dreamingService } = await import("../memory/dreaming-service.js");
            await dreamingService.maybeRun(directory);
          }
        } catch (error) {
          log("Idle processing error", { error: String(error) });
        } finally {
          // Only drop the entry if it is still ours: a newer idle for this
          // session may have re-armed a fresh timer while we ran.
          if (idleTimers.get(sessionID) === timer) idleTimers.delete(sessionID);
        }
      }, autoCaptureIdleDelayMs());
      idleTimers.set(sessionID, timer);
      // Dispose may have cleared the map between the isDisposed() check above
      // and this set; never leave an orphan timer armed after cleanup.
      if (isDisposed()) {
        clearTimeout(timer);
        idleTimers.delete(sessionID);
      }
    }

    if (event.type === "session.compaction.ended") {
      const sessionID = event.properties?.sessionID;
      if (!isConfigured() || !CONFIG.compaction.enabled) return;
      if (!sessionID) return;
      // Source-aware trigger abstraction: native compaction keeps upstream
      // restoration; the DCP sidecar source re-injects via system context.
      await handleCompressionTrigger?.({ source: "native-compaction", sessionID });
    }
  };
}
