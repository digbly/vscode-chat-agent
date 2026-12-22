/**
 * Sidebar view provider and editor-tab chat panel. Both are thin wrappers that
 * attach a `WebviewBridge` to the controller; the controller owns all state.
 */

import * as vscode from "vscode";

import type { ChatController } from "./controller";
import { WebviewBridge } from "./webviewBridge";

export class ChatViewProvider implements vscode.WebviewViewProvider {
  static readonly viewId = "digbly.chatView";

  private bridge: WebviewBridge | null = null;

  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly controller: ChatController,
  ) {}

  resolveWebviewView(webviewView: vscode.WebviewView): void {
    if (this.bridge) {
      this.bridge.dispose();
    }
    const bridge = new WebviewBridge(webviewView.webview, this.controller, this.extensionUri, "sidebar");
    this.bridge = bridge;
    webviewView.onDidDispose(() => {
      if (this.bridge === bridge) {
        this.bridge = null;
      }
      bridge.dispose();
    });
  }
}

export class ChatPanelManager implements vscode.Disposable {
  private panel: vscode.WebviewPanel | null = null;
  private bridge: WebviewBridge | null = null;
  private readonly disposables: vscode.Disposable[] = [];

  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly controller: ChatController,
  ) {
    this.disposables.push(
      vscode.workspace.onDidChangeWorkspaceFolders(() => {
        // Keep the hidden editor panel attached to the same controller; its
        // state catches up when the user next reveals it.
      }),
    );
  }

  open(): void {
    if (this.panel) {
      this.panel.reveal(vscode.ViewColumn.Active);
      return;
    }
    const panel = vscode.window.createWebviewPanel(
      "digbly.chat",
      "Digbly",
      vscode.ViewColumn.Active,
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [vscode.Uri.joinPath(this.extensionUri, "dist")],
      },
    );
    panel.iconPath = vscode.Uri.joinPath(this.extensionUri, "media", "digbly-icon.png");
    const bridge = new WebviewBridge(panel.webview, this.controller, this.extensionUri, "editor");
    this.panel = panel;
    this.bridge = bridge;
    panel.onDidDispose(() => {
      if (this.bridge === bridge) {
        this.bridge = null;
      }
      if (this.panel === panel) {
        this.panel = null;
      }
      bridge.dispose();
    });
  }

  dispose(): void {
    this.bridge?.dispose();
    this.bridge = null;
    this.panel?.dispose();
    this.panel = null;
    for (const disposable of this.disposables.splice(0)) {
      disposable.dispose();
    }
  }
}
