/**
 * Shared types between the extension host and the webview.
 *
 * This module must stay free of Node and VS Code imports so both bundles can
 * use it.
 */

export type PermissionMode = "read_only" | "workspace_write" | "full_access";

/** Permission modes in picker order; shared by host validation and the UI. */
export const PERMISSION_MODES: readonly PermissionMode[] = [
  "read_only",
  "workspace_write",
  "full_access",
];

/** Decision returned by the approval card for a shell command. */
export type ApprovalDecision = "allow_once" | "allow_session" | "deny";

export interface ModelInfo {
  id: string;
  alias: string;
  contextWindow?: number;
  maxTokens?: number;
  reasoningLevels: string[];
  vision: boolean;
}

export interface UserInfo {
  id: string;
  email: string;
  fullName?: string;
}

export interface TodoItem {
  content: string;
  status: "pending" | "in_progress" | "completed";
}

export interface ContextUsage {
  /** Estimated tokens the next request would use, including schemas. */
  usedTokens: number;
  /** Context window of the selected model. */
  windowTokens: number;
  /** `usedTokens / windowTokens` in percent, rounded. */
  percent: number;
}

export interface TranscriptItemBase {
  id: string;
  ts: number;
}

export interface UserTranscriptItem extends TranscriptItemBase {
  kind: "user";
  text: string;
  /** Workspace-relative paths attached with @file. */
  attachments?: string[];
}

export interface AssistantTranscriptItem extends TranscriptItemBase {
  kind: "assistant";
  text: string;
  reasoning?: string;
  /** True while this answer is still streaming. */
  streaming?: boolean;
}

export type ToolStatus = "running" | "done" | "error" | "denied";

export interface ToolTranscriptItem extends TranscriptItemBase {
  kind: "tool";
  callId: string;
  name: string;
  /** Raw JSON arguments as sent by the model. */
  args: string;
  /** One-line human-readable summary (path, command, pattern...). */
  summary: string;
  status: ToolStatus;
  output?: string;
  meta?: Record<string, unknown>;
}

export interface NoticeTranscriptItem extends TranscriptItemBase {
  kind: "notice";
  text: string;
  level: "info" | "warning" | "error";
}

export type TranscriptItem =
  | UserTranscriptItem
  | AssistantTranscriptItem
  | ToolTranscriptItem
  | NoticeTranscriptItem;

export interface ConversationMeta {
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  workspaceRoot?: string;
}

export interface UiConversation extends ConversationMeta {
  items: TranscriptItem[];
  model?: string;
  reasoningLevel?: string;
  permissionMode?: PermissionMode;
}

export interface AuthState {
  signedIn: boolean;
  user?: UserInfo;
  /** True while a sign-in flow or initial session check is running. */
  busy?: boolean;
  error?: string;
}

export interface ApprovalPrompt {
  requestId: string;
  command: string;
  cwd: string;
  risky: boolean;
  /** Short machine-readable reason (`outside_workspace`, `risky_pattern`, ...). */
  reason: string;
}

export interface QuestionPrompt {
  requestId: string;
  question: string;
  options?: string[];
  multiple: boolean;
}

export type PendingPrompt =
  | { kind: "approval"; approval: ApprovalPrompt }
  | { kind: "question"; question: QuestionPrompt };

export interface UiSettings {
  apiBaseUrl: string;
  oauthClientId: string;
  allowPrivateWebFetch: boolean;
  /** Auto-compact history when a request would cross the context budget. */
  autoCompact: boolean;
  defaultModel: string;
  defaultReasoningLevel: string;
  defaultPermissionMode: PermissionMode;
  language: string;
}

export interface UiState {
  locale: string;
  workspace: { name: string; root: string } | null;
  auth: AuthState;
  models: ModelInfo[];
  modelsLoading: boolean;
  modelsError?: string;
  model: string;
  reasoningLevel: string;
  permissionMode: PermissionMode;
  conversation: UiConversation | null;
  conversations: ConversationMeta[];
  busy: boolean;
  queuedCount: number;
  context: ContextUsage;
  settings: UiSettings;
  todos: TodoItem[];
  pendingPrompt: PendingPrompt | null;
  version: string;
  /** True when a turn can be compacted manually (`/compact`). */
  canCompact: boolean;
}

export type TurnEndReason =
  | "complete"
  | "stopped"
  | "error"
  | "truncated"
  | "looped"
  | "repeat"
  | "overflow";

export type NoticeLevel = "info" | "warning" | "error";
