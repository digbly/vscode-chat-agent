/**
 * Contracts for the local agent loop, tool runtime and gateway transport.
 *
 * The extension host wires these pieces together; the webview never imports
 * this module. Tools receive a `ToolContext` and return a `ToolOutcome`.
 */

import type { ContextUsage, NoticeLevel, PermissionMode, TodoItem, TurnEndReason } from "../../shared/types";
import type { ApprovalGate } from "./approval";
import type { ImageBudget } from "./imageBudget";
import type { JobRegistry } from "./jobs";

export type { TurnEndReason };

// ---------------------------------------------------------------------------
// OpenAI-compatible wire types
// ---------------------------------------------------------------------------

export interface ToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

export type ModelContentPart =
  | { type: "text"; text: string }
  | { type: "image_url"; image_url: { url: string; detail?: "low" | "high" } };

export interface ModelMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string | ModelContentPart[] | null;
  tool_calls?: ToolCall[];
  tool_call_id?: string;
  /**
   * Stored reasoning for this assistant turn. Never sent back to the provider:
   * the client strips it before serializing a request.
   */
  reasoning?: string;
}

export interface ToolSchema {
  type: "function";
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

export interface TokenUsage {
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
}

/** Raw streaming chunks emitted by the gateway client. */
export type GatewayEvent =
  | { type: "text"; text: string }
  | { type: "reasoning"; text: string }
  | {
      type: "tool_call";
      index: number;
      id?: string;
      name?: string;
      argumentsDelta?: string;
    }
  | { type: "finish"; finishReason?: string }
  | { type: "usage"; usage: TokenUsage };

export interface ChatRequest {
  model: string;
  messages: ModelMessage[];
  tools?: ToolSchema[];
  reasoningEffort?: string;
  signal?: AbortSignal;
  /** Optional local conversation id sent as `X-Conversation-Id`. */
  conversationId?: string;
}

export interface ChatGateway {
  /**
   * Open one streaming completion. Implementations make one attempt and throw
   * `ApiError` on failure; the agent loop owns transient retries.
   */
  streamChat(request: ChatRequest): AsyncIterable<GatewayEvent>;
}

// ---------------------------------------------------------------------------
// Tool contract
// ---------------------------------------------------------------------------

export interface ApprovalRequest {
  command: string;
  cwd: string;
  risky: boolean;
  /** Machine-readable reason: `risky_pattern`, `outside_workspace`, ... */
  reason: string;
}

export type ApprovalDecision = "allow_once" | "allow_session" | "deny";

export interface AskUserQuestion {
  question: string;
  options?: string[];
  multiple?: boolean;
}

export interface AskUserAnswer {
  answer: string;
  skipped: boolean;
}

export interface ImageAttachment {
  dataUrl: string;
  detail?: "low" | "high";
  path?: string;
}

export interface ToolOutcome {
  ok: boolean;
  /** Text fed back to the model in the `tool` message. */
  output: string;
  /** Structured details for the transcript (never required by the model). */
  meta?: Record<string, unknown>;
  /** Image parts delivered in a follow-up user message (text tool messages cannot carry them). */
  images?: ImageAttachment[];
}

/**
 * Runtime context handed to every tool. The tool runtime shallow-copies this
 * object per call to attach a per-call abort signal and progress reporter.
 */
export interface ToolContext {
  /** Resolved workspace folder; empty string when no folder is open. */
  workspaceRoot: string;
  mode: PermissionMode;
  /** Per-call abort signal: the turn's signal plus this call's timeout. */
  signal: AbortSignal;
  jobs: JobRegistry;
  approvals: ApprovalGate;
  imageBudget: ImageBudget;
  todos: TodoItem[];
  /** Whether `read_image` may attach images (selected model accepts vision). */
  vision: boolean;
  allowPrivateFetch: boolean;
  /** Writable directory for spill files and other tool state. */
  storageDir: string;
  requestApproval(request: ApprovalRequest): Promise<ApprovalDecision>;
  askUser(question: AskUserQuestion): Promise<AskUserAnswer>;
  /** Report a progress line for the currently running tool call. */
  progress(text: string): void;
}

export interface ToolSpec {
  name: string;
  description: string;
  /** JSON Schema for the tool arguments. */
  parameters: Record<string, unknown>;
  /** Allowed in Read-only mode (file reads, search, web, todo, ask, present). */
  readOnly?: boolean;
  /** Mutates files; a successful call resets the repeat guard. */
  write?: boolean;
  /** Adjacent calls of this tool may overlap within one assistant step. */
  concurrencySafe?: boolean;
  /** Cooperative timeout budget in milliseconds. */
  timeoutMs?: number;
  /** Kept when the model window is too small to advertise every tool. */
  essential?: boolean;
  /** False when the tool does not need a workspace folder (default true). */
  needsWorkspace?: boolean;
  /** Extra availability gate evaluated by the tool runtime. */
  available?: (ctx: ToolContext) => boolean;
  /** One-line summary shown in the transcript (path, command, pattern...). */
  summary?: (args: Record<string, unknown>) => string;
  execute(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolOutcome> | ToolOutcome;
}

// ---------------------------------------------------------------------------
// Agent loop contract
// ---------------------------------------------------------------------------

export interface ContextPolicyOverrides {
  windowTokens?: number;
  outputTokens?: number;
  thresholdRatio?: number;
  retainRatio?: number;
  headroomTokens?: number;
}

export interface AgentRuntime {
  /** Tool schemas advertised for the current step. */
  schemas(): ToolSchema[];
  /** Human-readable one-line summary for a tool call. */
  summarize(name: string, rawArguments: string): string;
  isConcurrencySafe(name: string): boolean;
  isWriteTool(name: string): boolean;
  toolTimeoutMs(name: string): number;
  execute(
    name: string,
    rawArguments: string,
    hooks: { callId: string; progress: (text: string) => void },
  ): Promise<ToolOutcome>;
}

export interface RunAgentOptions {
  gateway: ChatGateway;
  model: string;
  messages: ModelMessage[];
  runtime: AgentRuntime;
  signal: AbortSignal;
  reasoningLevel?: string;
  context?: ContextPolicyOverrides;
  /** Overrides for tests; defaults mirror the desktop client. */
  retryDelaysMs?: number[];
  maxIdenticalToolCalls?: number;
  maxTextLoopRepeats?: number;
  /** Prefixes of leading messages pinned by the context fitter (compaction checkpoint). */
  pinnedPrefixes?: string[];
  /**
   * Enable automatic compaction (DSH-style): oversized tool results are pruned
   * and older history is summarized before a request would cross the context
   * budget, and once more after a provider context-overflow rejection.
   */
  autoCompact?: boolean;
  /** Extra summarization attempts while pressure remains (default 1). */
  autoCompactRetries?: number;
}

export type AgentEvent =
  | { type: "text"; text: string }
  | { type: "thinking"; text: string }
  | {
      type: "tool_start";
      callId: string;
      name: string;
      arguments: string;
      summary: string;
    }
  | { type: "tool_progress"; callId: string; text: string }
  | {
      type: "tool_end";
      callId: string;
      name: string;
      ok: boolean;
      output: string;
      meta?: Record<string, unknown>;
      denied?: boolean;
    }
  | { type: "usage"; usage: TokenUsage }
  | { type: "context"; usage: ContextUsage }
  | {
      type: "retrying";
      attempt: number;
      total: number;
      delaySeconds: number;
      reason: string;
    }
  | { type: "repeat_reminder"; tool: string; count: number }
  | {
      type: "compacted";
      /** `pressure` = before a request; `overflow` = after a context-length rejection. */
      trigger: "pressure" | "overflow";
      /** Groups replaced by the checkpoint (0 when only tool results were pruned). */
      compactedTurns: number;
      /** Estimated tokens freed by summarization (0 when only pruned). */
      savedTokens: number;
      /** Oversized tool results rewritten as head/tail stubs. */
      prunedToolResults: number;
      prunedChars: number;
    }
  | { type: "notice"; text: string; level: NoticeLevel }
  | {
      type: "turn_end";
      reason: TurnEndReason;
      finishReason?: string;
      /** Extra context for the host: tool name for `repeat`, error text for `error`. */
      detail?: string;
      /** Full logical history after this turn (including assistant/tool/image messages). */
      messages: ModelMessage[];
    };

export interface CompactionResult {
  messages: ModelMessage[];
  compactedTurns: number;
  savedTokens: number;
}
