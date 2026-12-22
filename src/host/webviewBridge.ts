/**
 * One VS Code webview talking to the controller: CSP HTML, ready handshake and
 * typed message plumbing. The sidebar view and the editor panel each own one
 * bridge.
 */

import { randomBytes } from "node:crypto";
import * as vscode from "vscode";

import type { ChatController } from "./controller";
import type { HostMessage, WebviewMessage } from "../shared/protocol";

function nonce(): string {
  return randomBytes(16).toString("base64").replace(/[^A-Za-z0-9]/g, "");
}

export type WebviewLocation = "sidebar" | "editor";

/** Build the CSP-locked HTML document for a chat webview. */
export function buildWebviewHtml(
  webview: vscode.Webview,
  extensionUri: vscode.Uri,
  location: WebviewLocation = "sidebar",
): string {
  const scriptUri = webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, "dist", "webview.js"));
  const styleUri = webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, "dist", "webview.css"));
  const scriptNonce = nonce();
  const csp = [
    "default-src 'none'",
    `style-src ${webview.cspSource} 'unsafe-inline'`,
    `img-src ${webview.cspSource} data: https:`,
    `font-src ${webview.cspSource}`,
    `script-src 'nonce-${scriptNonce}'`,
  ].join("; ");
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta http-equiv="Content-Security-Policy" content="${csp}" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <link rel="stylesheet" href="${styleUri}" />
  <title>Digbly</title>
</head>
<body data-location="${location}">
  <div id="root"></div>
  <script nonce="${scriptNonce}" src="${scriptUri}"></script>
</body>
</html>`;
}

function isWebviewMessage(value: unknown): value is WebviewMessage {
  return (
    typeof value === "object" &&
    value !== null &&
    "type" in value &&
    typeof (value as { type?: unknown }).type === "string"
  );
}

export class WebviewBridge implements vscode.Disposable {
  private ready = false;
  private disposed = false;
  private readonly subscriptions: vscode.Disposable[] = [];

  constructor(
    private readonly webview: vscode.Webview,
    private readonly controller: ChatController,
    extensionUri: vscode.Uri,
    location: WebviewLocation = "sidebar",
  ) {
    this.webview.options = {
      enableScripts: true,
      localResourceRoots: [vscode.Uri.joinPath(extensionUri, "dist")],
    };
    this.webview.html = buildWebviewHtml(this.webview, extensionUri, location);
    this.subscriptions.push(
      this.webview.onDidReceiveMessage((raw: unknown) => {
        void this.receive(raw);
      }),
    );
    this.controller.attachBridge(this);
  }

  private async receive(raw: unknown): Promise<void> {
    if (this.disposed || !isWebviewMessage(raw)) {
      return;
    }
    if (raw.type === "ready") {
      this.ready = true;
      this.controller.onViewReady(this);
      return;
    }
    if (!this.ready) {
      return;
    }
    try {
      await this.controller.onWebviewMessage(raw);
    } catch (error) {
      const text = error instanceof Error ? error.message : String(error);
      this.controller.notifyError(text);
    }
  }

  post(message: HostMessage): void {
    if (this.disposed || !this.ready) {
      return;
    }
    void Promise.resolve(this.webview.postMessage(message)).catch(() => undefined);
  }

  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.ready = false;
    for (const subscription of this.subscriptions.splice(0)) {
      subscription.dispose();
    }
    this.controller.detachBridge(this);
  }
}
