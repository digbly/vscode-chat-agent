/**
 * Webview entry. Acquires the VS Code API, renders the React chat app, and owns
 * the host-message listener for the lifetime of the page.
 *
 * Window messages are buffered until the app mounts and subscribes, so posting
 * the `ready` handshake right after `root.render` can never lose an immediate
 * `state` reply.
 */

import { createRoot } from "react-dom/client";

import "./styles.css";
import { App } from "./App";
import type { HostMessage, WebviewMessage } from "../shared/protocol";

interface VsCodeApi {
  postMessage(message: unknown): void;
}

declare function acquireVsCodeApi(): VsCodeApi;

const vscode = acquireVsCodeApi();

/** Host messages waiting for the React app to subscribe on mount. */
const pendingMessages: HostMessage[] = [];
let hostListener: ((message: HostMessage) => void) | null = null;

window.addEventListener("message", (event: MessageEvent) => {
  const message = event.data as HostMessage | null;
  if (
    !message ||
    typeof message !== "object" ||
    typeof (message as { type?: unknown }).type !== "string"
  ) {
    return;
  }
  if (hostListener) {
    hostListener(message);
  } else {
    pendingMessages.push(message);
  }
});

function post(message: WebviewMessage): void {
  vscode.postMessage(message);
}

/**
 * Register the host-message handler and replay messages that arrived before
 * React mounted. Returns an unsubscribe function.
 */
function listen(handler: (message: HostMessage) => void): () => void {
  hostListener = handler;
  for (const message of pendingMessages.splice(0)) {
    handler(message);
  }
  return () => {
    if (hostListener === handler) {
      hostListener = null;
    }
  };
}

const container = document.getElementById("root");
if (container) {
  createRoot(container).render(<App post={post} listen={listen} />);
  post({ type: "ready" });
}
