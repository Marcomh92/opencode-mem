import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { CONFIG } from "../config.js";
import { log } from "../shared/logger.js";

/** Which transcript source produced the most recent capture for a session. */
export type TranscriptMode = "native" | "compressed" | "evidence";

export interface SessionCaptureWatermark {
  /** DCP block ids whose summaries (or raw-covered content) were already captured. */
  capturedBlockIds: number[];
  /** Native host message ids already consumed by a capture (raw or block-covered). */
  capturedMessageIds: string[];
  /** Last transcript mode logged for retention/sidecar-expiry transition logs. */
  lastTranscriptMode?: TranscriptMode;
  updatedAt: number;
}

const MAX_CAPTURED_MESSAGE_IDS = 5000;

export function emptyCaptureWatermark(): SessionCaptureWatermark {
  return { capturedBlockIds: [], capturedMessageIds: [], updatedAt: 0 };
}

function watermarkDir(): string {
  const base = CONFIG.storagePath || ".";
  return join(base, "dcp-capture-watermarks");
}

function safeSessionId(sessionID: string): string {
  return sessionID.replace(/[^A-Za-z0-9._-]/g, "_");
}

export function captureWatermarkPath(sessionID: string): string {
  return join(watermarkDir(), `${safeSessionId(sessionID)}.json`);
}

export function sanitizeWatermark(raw: unknown): SessionCaptureWatermark {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return emptyCaptureWatermark();
  const record = raw as Record<string, unknown>;
  const blockIds = Array.isArray(record.capturedBlockIds)
    ? record.capturedBlockIds.filter(
        (value): value is number => typeof value === "number" && Number.isFinite(value)
      )
    : [];
  const messageIds = Array.isArray(record.capturedMessageIds)
    ? record.capturedMessageIds
        .filter((value): value is string => typeof value === "string" && value.length > 0)
        .slice(-MAX_CAPTURED_MESSAGE_IDS)
    : [];
  const mode = record.lastTranscriptMode;
  return {
    capturedBlockIds: [...new Set(blockIds)].sort((a, b) => a - b),
    capturedMessageIds: [...new Set(messageIds)],
    ...(mode === "native" || mode === "compressed" || mode === "evidence"
      ? { lastTranscriptMode: mode }
      : {}),
    updatedAt:
      typeof record.updatedAt === "number" && Number.isFinite(record.updatedAt)
        ? record.updatedAt
        : 0,
  };
}

/** Loads a session watermark; missing files start empty silently, unreadable ones log. */
export async function loadCaptureWatermark(sessionID: string): Promise<SessionCaptureWatermark> {
  const path = captureWatermarkPath(sessionID);
  try {
    const raw = await readFile(path, "utf8");
    return sanitizeWatermark(JSON.parse(raw));
  } catch (error: unknown) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code !== "ENOENT") {
      log("DCP capture watermark load failed", { sessionID, path, error: String(error) });
    }
    return emptyCaptureWatermark();
  }
}

/** Best-effort atomic write (tmp + rename); failure is logged and never fails capture. */
export async function saveCaptureWatermark(
  sessionID: string,
  watermark: SessionCaptureWatermark
): Promise<void> {
  const path = captureWatermarkPath(sessionID);
  const sanitized = sanitizeWatermark({ ...watermark, updatedAt: Date.now() });
  const tmp = `${path}.tmp-${process.pid}-${Date.now()}`;
  try {
    await mkdir(watermarkDir(), { recursive: true });
    await writeFile(tmp, `${JSON.stringify(sanitized, null, 2)}\n`, "utf8");
    await rename(tmp, path);
  } catch (error) {
    await unlink(tmp).catch(() => {});
    log("DCP capture watermark save failed", { sessionID, path, error: String(error) });
  }
}
