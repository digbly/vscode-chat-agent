/**
 * Pure state reducer for the host-driven chat state.
 *
 * The extension host owns the authoritative `UiState`, but streaming deltas
 * update a local transcript between snapshots. When a snapshot arrives for the
 * same conversation and its items are a prefix of the local items, the local
 * items win so no streamed token is lost.
 */

import type { HostMessage } from "../shared/protocol";
import type {
  AssistantTranscriptItem,
  NoticeTranscriptItem,
  ToolTranscriptItem,
  TranscriptItem,
  UiState,
  UserTranscriptItem,
} from "../shared/types";

export interface PresentedFile {
  path: string;
  description?: string;
}

let localIdSequence = 0;

function nextLocalId(prefix: string): string {
  localIdSequence += 1;
  return `${prefix}-local-${Date.now().toString(36)}-${localIdSequence}`;
}

function sameAttachments(a: string[] | undefined, b: string[] | undefined): boolean {
  const left = a ?? [];
  const right = b ?? [];
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

/** True when the incoming snapshot item carries no more data than the local item. */
function incomingIsPrefix(incoming: TranscriptItem, local: TranscriptItem): boolean {
  if (incoming.kind !== local.kind) {
    return false;
  }
  switch (incoming.kind) {
    case "user": {
      const localUser = local as UserTranscriptItem;
      return incoming.text === localUser.text && sameAttachments(incoming.attachments, localUser.attachments);
    }
    case "assistant": {
      const localAssistant = local as AssistantTranscriptItem;
      return (
        localAssistant.text.startsWith(incoming.text) &&
        (localAssistant.reasoning ?? "").startsWith(incoming.reasoning ?? "")
      );
    }
    case "tool": {
      const localTool = local as ToolTranscriptItem;
      return (
        incoming.callId === localTool.callId &&
        incoming.name === localTool.name &&
        (localTool.output ?? "").startsWith(incoming.output ?? "")
      );
    }
    case "notice": {
      const localNotice = local as NoticeTranscriptItem;
      return incoming.text === localNotice.text && incoming.level === localNotice.level;
    }
  }
}

/**
 * Merge a fresh snapshot's items with local items.
 *
 * The local transcript keeps its own IDs for every item the snapshot confirms
 * (so toggled thinking blocks and scroll position survive the next message),
 * local streamed deltas that the snapshot has not caught up with are kept, and
 * newly appended host items are added. Returns null when the snapshot is not a
 * prefix-compatible view of local state and should replace it entirely.
 */
export function mergeLocalItems(
  local: TranscriptItem[],
  incoming: TranscriptItem[],
): TranscriptItem[] | null {
  const shared = Math.min(local.length, incoming.length);
  for (let index = 0; index < shared; index += 1) {
    const incomingItem = incoming[index];
    const localItem = local[index];
    if (!incomingItem || !localItem || !incomingIsPrefix(incomingItem, localItem)) {
      return null;
    }
  }
  if (incoming.length <= local.length) {
    // Snapshot is the same length or shorter: keep local items (and any local
    // streaming extras the snapshot has not caught up with yet).
    return local.map((localItem, index) => {
      const incomingItem = incoming[index];
      if (!incomingItem) {
        return localItem;
      }
      return reconcileLocalItem(localItem, incomingItem);
    });
  }
  // Snapshot has new tail items (for example the next user message): keep the
  // confirmed local prefix with its original IDs and append the incoming tail.
  const prefix = local.map((localItem, index) => {
    const incomingItem = incoming[index];
    return incomingItem ? reconcileLocalItem(localItem, incomingItem) : localItem;
  });
  return [...prefix, ...incoming.slice(local.length)];
}

/** Server-authoritative terminal/streaming facts applied to a local item. */
function reconcileLocalItem(localItem: TranscriptItem, incomingItem: TranscriptItem): TranscriptItem {
  if (localItem.kind === "assistant" && incomingItem.kind === "assistant") {
    // The host is authoritative about whether the answer is still streaming,
    // while the local item keeps the longer text/reasoning.
    const streaming = localItem.streaming === true && incomingItem.streaming === true;
    if (streaming === (localItem.streaming === true)) {
      return localItem;
    }
    return { ...localItem, streaming };
  }
  if (localItem.kind === "tool" && incomingItem.kind === "tool") {
    // A terminal tool state in the snapshot replaces a lingering local
    // running state (for example if a toolEnd event was missed).
    if (localItem.status === "running" && incomingItem.status !== "running") {
      return {
        ...localItem,
        status: incomingItem.status,
        output: incomingItem.output ?? localItem.output,
        meta: incomingItem.meta ?? localItem.meta,
      };
    }
    return localItem;
  }
  return localItem;
}

/**
 * Apply a `state` snapshot. When the same conversation is already loaded and
 * the snapshot's transcript is a prefix of the local one, keep the local items
 * so streamed deltas are not rolled back; everything else is authoritative.
 */
export function mergeSnapshot(previous: UiState | null, next: UiState): UiState {
  if (
    !previous ||
    !previous.conversation ||
    !next.conversation ||
    previous.conversation.id !== next.conversation.id
  ) {
    return next;
  }
  const items = mergeLocalItems(previous.conversation.items, next.conversation.items);
  if (!items) {
    return next;
  }
  return {
    ...next,
    conversation: { ...next.conversation, items },
  };
}

function withConversation(
  state: UiState | null,
  update: (items: TranscriptItem[]) => TranscriptItem[],
): UiState | null {
  if (!state || !state.conversation) {
    return state;
  }
  const items = update(state.conversation.items);
  if (items === state.conversation.items) {
    return state;
  }
  return {
    ...state,
    conversation: { ...state.conversation, items },
  };
}

function appendAssistantDelta(
  state: UiState | null,
  field: "text" | "reasoning",
  delta: string,
): UiState | null {
  return withConversation(state, (items) => {
    const last = items[items.length - 1];
    if (last && last.kind === "assistant" && last.streaming === true) {
      const updated: AssistantTranscriptItem =
        field === "text"
          ? { ...last, text: last.text + delta }
          : { ...last, reasoning: (last.reasoning ?? "") + delta };
      return [...items.slice(0, -1), updated];
    }
    const created: AssistantTranscriptItem = {
      kind: "assistant",
      id: nextLocalId("assistant"),
      ts: Date.now(),
      text: field === "text" ? delta : "",
      ...(field === "reasoning" ? { reasoning: delta } : {}),
      streaming: true,
    };
    return [...items, created];
  });
}

function clearStreaming(items: TranscriptItem[]): TranscriptItem[] {
  let changed = false;
  const next = items.map((item) => {
    if (item.kind === "assistant" && item.streaming === true) {
      changed = true;
      return { ...item, streaming: false };
    }
    return item;
  });
  return changed ? next : items;
}

function toolStatusOf(message: { ok: boolean; denied?: boolean }): ToolTranscriptItem["status"] {
  return message.denied ? "denied" : message.ok ? "done" : "error";
}

/** Reduce one host message into the UI state. */
export function chatReducer(state: UiState | null, message: HostMessage): UiState | null {
  switch (message.type) {
    case "state":
      return mergeSnapshot(state, message.state);

    case "turnStarted":
      return state ? { ...state, busy: true } : state;

    case "textDelta":
      return appendAssistantDelta(state, "text", message.text);

    case "reasoningDelta":
      return appendAssistantDelta(state, "reasoning", message.text);

    case "toolStart":
      return withConversation(state, (items) => {
        const cleared = clearStreaming(items);
        const started: ToolTranscriptItem = {
          kind: "tool",
          id: message.callId || nextLocalId("tool"),
          ts: Date.now(),
          callId: message.callId,
          name: message.name,
          args: message.args,
          summary: message.summary,
          status: "running",
        };
        let found = false;
        const next = cleared.map((item) => {
          if (item.kind === "tool" && item.callId === message.callId) {
            found = true;
            return {
              ...item,
              name: message.name,
              args: message.args,
              summary: message.summary,
              status: "running" as const,
            };
          }
          return item;
        });
        return found ? next : [...cleared, started];
      });

    case "toolProgress":
      return withConversation(state, (items) => {
        let changed = false;
        const next = items.map((item) => {
          if (item.kind === "tool" && item.callId === message.callId) {
            changed = true;
            return { ...item, meta: { ...(item.meta ?? {}), progress: message.text } };
          }
          return item;
        });
        return changed ? next : items;
      });

    case "toolEnd":
      return withConversation(state, (items) => {
        const status = toolStatusOf(message);
        let found = false;
        const next = items.map((item) => {
          if (item.kind === "tool" && item.callId === message.callId) {
            found = true;
            return {
              ...item,
              status,
              output: message.output,
              meta: message.meta ?? item.meta,
            };
          }
          return item;
        });
        if (found) {
          return next;
        }
        const fallback: ToolTranscriptItem = {
          kind: "tool",
          id: message.callId || nextLocalId("tool"),
          ts: Date.now(),
          callId: message.callId,
          name: message.name,
          args: "",
          summary: "",
          status,
          output: message.output,
          ...(message.meta ? { meta: message.meta } : {}),
        };
        return [...items, fallback];
      });

    case "notice":
      return withConversation(state, (items) => {
        const notice: NoticeTranscriptItem = {
          kind: "notice",
          id: nextLocalId("notice"),
          ts: Date.now(),
          text: message.text,
          level: message.level,
        };
        return [...items, notice];
      });

    case "pendingPrompt":
      return state ? { ...state, pendingPrompt: message.prompt } : state;

    case "todos":
      return state ? { ...state, todos: message.todos } : state;

    case "context":
      return state ? { ...state, context: message.context } : state;

    case "turnEnded": {
      if (!state) {
        return state;
      }
      const conversation = state.conversation
        ? { ...state.conversation, items: clearStreaming(state.conversation.items) }
        : null;
      return { ...state, busy: false, pendingPrompt: null, conversation };
    }

    case "authState":
      return state
        ? {
            ...state,
            auth: { ...message.auth, user: message.user ?? message.auth.user },
          }
        : state;

    case "models":
      return state
        ? {
            ...state,
            models: message.models,
            modelsLoading: message.loading,
            modelsError: message.error,
          }
        : state;

    // Handled outside the reducer: transient toasts and file-match results are
    // view-local UI state.
    case "fileMatches":
    case "toast":
      return state;

    default:
      return state;
  }
}

/** Files delivered by the `present` tool: meta.presented or meta.files. */
export function presentedFiles(meta: Record<string, unknown> | undefined): PresentedFile[] {
  if (!meta) {
    return [];
  }
  const raw = Array.isArray(meta.presented)
    ? meta.presented
    : Array.isArray(meta.files)
      ? meta.files
      : [];
  const files: PresentedFile[] = [];
  for (const entry of raw) {
    if (typeof entry === "string") {
      const path = entry.trim();
      if (path) {
        files.push({ path });
      }
    } else if (entry && typeof entry === "object") {
      const record = entry as { path?: unknown; description?: unknown };
      if (typeof record.path === "string" && record.path.trim()) {
        const path = record.path.trim();
        const description =
          typeof record.description === "string" && record.description.trim()
            ? record.description.trim()
            : undefined;
        files.push(description ? { path, description } : { path });
      }
    }
    if (files.length >= 8) {
      break;
    }
  }
  return files;
}

/** Latest progress text for a running tool row, if the host sent any. */
export function toolProgressText(meta: Record<string, unknown> | undefined): string | undefined {
  const progress = meta?.progress;
  return typeof progress === "string" && progress.trim() ? progress : undefined;
}
