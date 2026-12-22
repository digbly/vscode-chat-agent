/**
 * Extension entry point: wires the controller, webviews and commands.
 */

import * as vscode from "vscode";

import { ChatController } from "./host/controller";
import { ChatPanelManager, ChatViewProvider } from "./host/views";

export function activate(context: vscode.ExtensionContext): void {
  const controller = new ChatController(context);
  const panels = new ChatPanelManager(context.extensionUri, controller);
  const provider = new ChatViewProvider(context.extensionUri, controller);

  context.subscriptions.push(
    controller,
    panels,
    vscode.window.registerWebviewViewProvider(ChatViewProvider.viewId, provider, {
      webviewOptions: { retainContextWhenHidden: true },
    }),
    vscode.commands.registerCommand("digbly.openChat", async () => {
      try {
        await vscode.commands.executeCommand(`${ChatViewProvider.viewId}.focus`);
      } catch {
        await vscode.commands.executeCommand("workbench.view.extension.diggly");
      }
    }),
    vscode.commands.registerCommand("digbly.openChatInEditor", () => {
      panels.open();
    }),
    vscode.commands.registerCommand("digbly.newConversation", async () => {
      await vscode.commands.executeCommand("digbly.openChat");
      await controller.onWebviewMessage({ type: "newConversation" });
    }),
    vscode.commands.registerCommand("digbly.signIn", () => controller.onWebviewMessage({ type: "signIn" })),
    vscode.commands.registerCommand("digbly.signOut", () => controller.onWebviewMessage({ type: "signOut" })),
    vscode.commands.registerCommand("digbly.compactConversation", () =>
      controller.onWebviewMessage({ type: "compact" }),
    ),
    vscode.commands.registerCommand("digbly.openSettings", () =>
      vscode.commands.executeCommand("workbench.action.openSettings", "digbly"),
    ),
  );

  void controller.initialize().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    void vscode.window.showErrorMessage(`Digbly failed to start: ${message}`);
  });
}

export function deactivate(): void {
  // Disposables registered on the extension context clean up the controller.
}
