/**
 * Copy-to-clipboard helper for the webview.
 *
 * Prefers the async Clipboard API, falls back to a hidden textarea, and lets
 * the extension host write the VS Code clipboard when neither browser path is
 * available.
 */

import type { WebviewMessage } from "../shared/protocol";

export type PostMessage = (message: WebviewMessage) => void;

export async function copyText(text: string, post: PostMessage): Promise<boolean> {
  try {
    if (
      typeof navigator !== "undefined" &&
      navigator.clipboard &&
      typeof navigator.clipboard.writeText === "function"
    ) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Permission denied or insecure context: try the selection fallback.
  }

  try {
    if (typeof document !== "undefined") {
      const area = document.createElement("textarea");
      area.value = text;
      area.setAttribute("readonly", "");
      area.setAttribute("aria-hidden", "true");
      area.style.position = "fixed";
      area.style.top = "-1000px";
      area.style.left = "-1000px";
      area.style.opacity = "0";
      document.body.appendChild(area);
      area.focus();
      area.select();
      area.setSelectionRange(0, text.length);
      const copied = typeof document.execCommand === "function" && document.execCommand("copy");
      area.remove();
      if (copied) {
        return true;
      }
    }
  } catch {
    // Fall through to the host clipboard.
  }

  post({ type: "copyText", text });
  return true;
}
