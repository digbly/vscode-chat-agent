/**
 * Typed messages exchanged over the webview `postMessage` bridge.
 */

import type {
  ApprovalDecision,
  AuthState,
  ContextUsage,
  ModelInfo,
  NoticeLevel,
  PendingPrompt,
  PermissionMode,
  TodoItem,
  TurnEndReason,
  UiState,
  UserInfo,
} from "./types";

export type { ApprovalDecision };

/** Extension host -> webview. */
export type HostMessage =
  | { type: "state"; state: UiState }
  | { type: "turnStarted" }
  | { type: "textDelta"; text: string }
  | { type: "reasoningDelta"; text: string }
  | {
      type: "toolStart";
      callId: string;
      name: string;
      args: string;
      summary: string;
    }
  | { type: "toolProgress"; callId: string; text: string }
  | {
      type: "toolEnd";
      callId: string;
      name: string;
      ok: boolean;
      output: string;
      meta?: Record<string, unknown>;
      denied?: boolean;
    }
  | { type: "notice"; text: string; level: NoticeLevel }
  | { type: "pendingPrompt"; prompt: PendingPrompt | null }
  | { type: "todos"; todos: TodoItem[] }
  | { type: "context"; context: ContextUsage }
  | {
      type: "turnEnded";
      reason: TurnEndReason;
      error?: string;
    }
  | { type: "fileMatches"; query: string; files: string[] }
  | { type: "authState"; auth: AuthState; user?: UserInfo }
  | { type: "models"; models: ModelInfo[]; loading: boolean; error?: string }
  | { type: "toast"; text: string; level: NoticeLevel };

/** Webview -> extension host. */
export type WebviewMessage =
  | { type: "ready" }
  | { type: "signIn" }
  | { type: "signOut" }
  | { type: "send"; text: string; attachments: string[] }
  | { type: "stop" }
  | { type: "newConversation" }
  | { type: "selectConversation"; id: string }
  | { type: "deleteConversation"; id: string }
  | { type: "renameConversation"; id: string; title: string }
  | { type: "compact" }
  | { type: "approvalDecision"; requestId: string; decision: ApprovalDecision }
  | { type: "questionAnswer"; requestId: string; answer: string; skipped: boolean }
  | { type: "setModel"; model: string; reasoningLevel?: string }
  | { type: "setReasoning"; level: string }
  | { type: "setPermissionMode"; mode: PermissionMode }
  | {
      type: "updateSetting";
      key: "language" | "apiBaseUrl" | "allowPrivateWebFetch" | "autoCompact";
      value: string | boolean;
    }
  | { type: "refreshModels" }
  | { type: "openFile"; path: string; line?: number }
  | { type: "openUrl"; url: string }
  | { type: "queryFiles"; query: string }
  | { type: "copyText"; text: string };
