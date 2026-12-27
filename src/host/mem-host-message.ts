import { randomUUID } from "node:crypto";

/**
 * Maps a V2 host session-context message into the V1-shaped message the
 * memory runtime consumes. User/synthetic/system metadata (e.g. DCP's
 * `metadata.dcp_ignored`) is preserved so capture reconstruction can filter it.
 */
export function toMemHostMessage(message: any, sessionID: string): any {
  if (message.type === "user" || message.type === "synthetic" || message.type === "system") {
    return {
      info: {
        id: message.id,
        sessionID,
        role: "user",
        agent: message.agent,
        ...(message.metadata ? { metadata: message.metadata } : {}),
      },
      parts: [
        {
          id: `${message.id}-text`,
          sessionID,
          messageID: message.id,
          type: "text",
          text: message.text ?? "",
          synthetic: message.type !== "user",
        },
      ],
    };
  }
  if (message.type === "assistant") {
    return {
      info: {
        id: message.id,
        sessionID,
        role: "assistant",
        agent: message.agent,
        mode: message.agent,
      },
      parts: (message.content ?? []).map((part: any, index: number) => ({
        id: part.id ?? `${message.id}-${index}`,
        sessionID,
        messageID: message.id,
        ...part,
      })),
    };
  }
  if (message.type === "compaction") {
    return {
      info: {
        id: message.id,
        sessionID,
        role: "assistant",
        summary: true,
        mode: "compaction",
      },
      parts: [],
    };
  }
  return {
    info: { id: message.id ?? randomUUID(), sessionID, role: "assistant" },
    parts: [],
  };
}
