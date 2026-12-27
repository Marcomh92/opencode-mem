import { existsSync, readdirSync, watch, type FSWatcher } from "node:fs";
import { CONFIG } from "../config.js";
import { log } from "../shared/logger.js";
import { resolveDcpSidecarDir } from "./paths.js";

const WATCH_DEBOUNCE_MS = 250;
const WATCH_RETRY_MS = 1000;

export interface DcpSidecarWatcherHandle {
  close(): void;
  /** Re-resolves the sidecar directory and reattaches the watch if it changed. */
  refresh(): void;
}

/** Counts sidecar JSON files in a directory (0 when missing/unreadable). */
export function countDcpSidecars(dir: string): number {
  try {
    return readdirSync(dir).filter((name) => name.endsWith(".json")).length;
  } catch {
    return 0;
  }
}

/** Startup probe: logs the resolved dir and sidecar count once so path mistakes fail loudly. */
export function probeDcpSidecar(overrideDir: string | undefined = CONFIG.dcpSidecarDir): void {
  const dir = resolveDcpSidecarDir(overrideDir);
  log("DCP sidecar probe", {
    dir,
    overridden: Boolean(overrideDir),
    exists: existsSync(dir),
    sidecars: countDcpSidecars(dir),
    transcriptSource: CONFIG.transcriptSource,
    sidecarWatchEnabled: CONFIG.dcpSidecarWatchEnabled,
  });
}

/**
 * Watches the DCP sidecar directory for atomic-rename writes. Non-`.json`
 * files (tmp files, sweeps) are ignored; changed session ids are debounced and
 * forwarded to the runtime's idempotent per-session sync. The directory is
 * re-resolved via DCP's builder when `refresh()` is called or on watch error;
 * a missing directory or watch error retries on an unref'd timer.
 */
export function startDcpSidecarWatcher(options: {
  onSessionChange: (sessionID: string) => void;
  overrideDir?: () => string | undefined;
}): DcpSidecarWatcherHandle {
  let watcher: FSWatcher | undefined;
  let watchedDir: string | undefined;
  let attachedDir: string | undefined;
  let waitingDir: string | undefined;
  let closed = false;
  const pendingSessions = new Set<string>();
  let debounceTimer: ReturnType<typeof setTimeout> | undefined;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;

  const flush = () => {
    debounceTimer = undefined;
    const sessions = [...pendingSessions];
    pendingSessions.clear();
    for (const sessionID of sessions) {
      if (closed) return;
      try {
        options.onSessionChange(sessionID);
      } catch (error) {
        log("DCP sidecar watcher callback failed", { sessionID, error: String(error) });
      }
    }
  };

  const schedule = (sessionID: string) => {
    pendingSessions.add(sessionID);
    if (debounceTimer) return;
    debounceTimer = setTimeout(flush, WATCH_DEBOUNCE_MS);
    // Do not keep the host process alive only for a watch debounce.
    debounceTimer.unref?.();
  };

  const closeWatcher = () => {
    try {
      watcher?.close();
    } catch {
      // already closed
    }
    watcher = undefined;
    watchedDir = undefined;
    attachedDir = undefined;
  };

  const scheduleRetry = () => {
    if (closed || retryTimer) return;
    retryTimer = setTimeout(() => {
      retryTimer = undefined;
      attach();
    }, WATCH_RETRY_MS);
    // Retrying must not keep the host process alive.
    retryTimer.unref?.();
  };

  const attach = () => {
    if (closed) return;
    const dir = resolveDcpSidecarDir(options.overrideDir?.() ?? CONFIG.dcpSidecarDir);
    if (dir === watchedDir && watcher) return;
    closeWatcher();
    watchedDir = dir;
    if (!existsSync(dir)) {
      if (waitingDir !== dir) {
        waitingDir = dir;
        log("DCP sidecar watcher waiting for directory", { dir });
      }
      scheduleRetry();
      return;
    }
    waitingDir = undefined;
    try {
      watcher = watch(dir, { persistent: false }, (_eventType, filename) => {
        const name = filename?.toString();
        if (!name || !name.endsWith(".json")) return;
        const sessionID = name.slice(0, -".json".length);
        if (!sessionID) return;
        schedule(sessionID);
      });
      watcher.on("error", (error) => {
        log("DCP sidecar watcher error", { dir, error: String(error) });
        closeWatcher();
        scheduleRetry();
      });
      if (attachedDir !== dir) {
        attachedDir = dir;
        log("DCP sidecar watcher attached", { dir });
      }
    } catch (error) {
      log("DCP sidecar watcher unavailable", { dir, error: String(error) });
      watcher = undefined;
      scheduleRetry();
    }
  };

  attach();

  return {
    refresh: attach,
    close() {
      closed = true;
      if (debounceTimer) clearTimeout(debounceTimer);
      debounceTimer = undefined;
      if (retryTimer) clearTimeout(retryTimer);
      retryTimer = undefined;
      waitingDir = undefined;
      pendingSessions.clear();
      closeWatcher();
    },
  };
}
