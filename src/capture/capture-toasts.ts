import type { MemPluginInput } from "../host/mem-host.js";
import { CONFIG } from "../config.js";
import { serializeError } from "../shared/logger.js";

export async function showCaptureSuccessToast(ctx: MemPluginInput, action: string): Promise<void> {
  if (!CONFIG.showAutoCaptureToasts) return;
  const toastByAction: Record<string, { title: string; message: string }> = {
    add: {
      title: "Memory Captured",
      message: "Project memory saved from conversation",
    },
    update: {
      title: "Memory Updated",
      message: "Similar existing memory was rewritten with current facts",
    },
    supersede: {
      title: "Memory Superseded",
      message: "New memory saved; outdated entry moved to trash",
    },
  };
  const toast = toastByAction[action] ?? toastByAction.add!;
  await ctx.client?.tui
    .showToast({
      body: {
        title: toast.title,
        message: toast.message,
        variant: "success",
        duration: 3000,
      },
    })
    .catch(() => {});
}

export async function showCaptureErrorToast(ctx: MemPluginInput, error: unknown): Promise<void> {
  if (!CONFIG.showErrorToasts) return;
  const errMsg = serializeError(error).error;
  const shortReason = errMsg.length > 100 ? errMsg.substring(0, 100) + "..." : errMsg;
  await ctx.client?.tui
    .showToast({
      body: {
        title: "Auto Capture Failed",
        message: shortReason,
        variant: "error",
        duration: 5000,
      },
    })
    .catch(() => {});
}
