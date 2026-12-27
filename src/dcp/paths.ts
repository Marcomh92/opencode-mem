import { homedir } from "node:os";
import { join, resolve } from "node:path";

/**
 * Mirrors DCP's sidecar directory builder exactly
 * (`lib/state/persistence.ts:75-83`): env-or-homedir, resolved per call so an
 * `XDG_DATA_HOME` change is observed without a restart. The optional fork
 * override (`dcpSidecarDir`) is intended for tests and non-standard installs.
 */
export function resolveDcpSidecarDir(override?: string): string {
  if (typeof override === "string" && override.trim().length > 0) {
    return resolve(override.trim());
  }
  const dataHome = process.env.XDG_DATA_HOME || join(homedir(), ".local", "share");
  return join(dataHome, "opencode", "storage", "plugin", "dcp");
}

function safeSessionFilename(sessionID: string): string {
  if (!sessionID || /[\\/\0]/.test(sessionID) || sessionID === "." || sessionID === "..") {
    return encodeURIComponent(sessionID);
  }
  return sessionID;
}

/** Resolves the sidecar JSON path for a session, guarding against path separators in the ID. */
export function dcpSidecarFilePath(sessionID: string, override?: string): string {
  return join(resolveDcpSidecarDir(override), `${safeSessionFilename(sessionID)}.json`);
}
