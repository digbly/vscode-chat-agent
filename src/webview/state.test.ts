import { describe, expect, it } from "vitest";

import type { HostMessage } from "../shared/protocol";
import type {
  AssistantTranscriptItem,
  NoticeTranscriptItem,
  ToolTranscriptItem,
  TranscriptItem,
  UiConversation,
  UiState,
  UserTranscriptItem,
} from "../shared/types";
import { chatReducer, mergeLocalItems, presentedFiles, toolProgressText } from "./state";

function conversation(overrides: Partial<UiConversation> = {}): UiConversation {
  return {
    id: "conv-1",
    title: "Test conversation",
    createdAt: 1,
    updatedAt: 1,
    items: [],
    ...overrides,
  };
}

function baseState(overrides: Partial<UiState> = {}): UiState {
  return {
    locale: "en",
    workspace: { name: "demo", root: "/tmp/demo" },
    auth: { signedIn: true, user: { id: "u", email: "dev@example.com" } },
    models: [],
    modelsLoading: false,
    model: "model-a",
    reasoningLevel: "",
    permissionMode: "workspace_write",
    conversation: conversation(),
    conversations: [],
    busy: false,
    queuedCount: 0,
    context: { usedTokens: 0, windowTokens: 1000, percent: 0 },
    settings: {
      apiBaseUrl: "http://127.0.0.1:8000/v1",
      oauthClientId: "digbly-vscode",
      allowPrivateWebFetch: false,
      autoCompact: true,
      defaultModel: "",
      defaultReasoningLevel: "",
      defaultPermissionMode: "workspace_write",
      language: "auto",
    },
    todos: [],
    pendingPrompt: null,
    version: "0.1.0",
    canCompact: false,
    ...overrides,
  };
}

function userItem(text: string, id = "u1"): UserTranscriptItem {
  return { kind: "user", id, ts: 1, text };
}

function assistantItem(
  text: string,
  extra: Partial<AssistantTranscriptItem> = {},
): AssistantTranscriptItem {
  return { kind: "assistant", id: "a1", ts: 2, text, ...extra };
}

function apply(state: UiState, ...messages: HostMessage[]): UiState {
  let next = state;
  for (const message of messages) {
    next = chatReducer(next, message) ?? next;
  }
  return next;
}

function itemsOf(state: UiState): TranscriptItem[] {
  return state.conversation?.items ?? [];
}

describe("chatReducer streaming", () => {
  it("appends text and reasoning deltas to a trailing streaming assistant item", () => {
    let state = baseState({ conversation: conversation({ items: [userItem("hi")] }) });
    state = apply(
      state,
      { type: "textDelta", text: "Hel" },
      { type: "textDelta", text: "lo" },
      { type: "reasoningDelta", text: "plan" },
      { type: "reasoningDelta", text: "ning" },
    );
    const items = itemsOf(state);
    expect(items).toHaveLength(2);
    const assistant = items[1] as AssistantTranscriptItem;
    expect(assistant.kind).toBe("assistant");
    expect(assistant.text).toBe("Hello");
    expect(assistant.reasoning).toBe("planning");
    expect(assistant.streaming).toBe(true);
  });

  it("starts a new assistant item after a tool call instead of reviving the old one", () => {
    let state = baseState({
      conversation: conversation({ items: [userItem("check")] }),
      busy: true,
    });
    state = apply(
      state,
      { type: "textDelta", text: "One moment." },
      {
        type: "toolStart",
        callId: "call-1",
        name: "read",
        args: '{"path":"a.ts"}',
        summary: "a.ts",
      },
      { type: "toolEnd", callId: "call-1", name: "read", ok: true, output: "file text" },
      { type: "textDelta", text: "Done." },
    );
    const items = itemsOf(state);
    expect(items.map((item) => item.kind)).toEqual(["user", "assistant", "tool", "assistant"]);
    const first = items[1] as AssistantTranscriptItem;
    const second = items[3] as AssistantTranscriptItem;
    expect(first).toMatchObject({ text: "One moment.", streaming: false });
    expect(second).toMatchObject({ text: "Done.", streaming: true });
    expect(second.id).not.toBe(first.id);
  });

  it("tracks tool start, progress, end status and present metadata", () => {
    let state = baseState({
      conversation: conversation({ items: [userItem("run"), assistantItem("Running it", { streaming: true })] }),
      busy: true,
    });
    state = apply(
      state,
      {
        type: "toolStart",
        callId: "call-1",
        name: "bash",
        args: '{"command":"npm test"}',
        summary: "npm test",
      },
      { type: "toolProgress", callId: "call-1", text: "running tests..." },
    );
    let tool = itemsOf(state)[2] as ToolTranscriptItem;
    expect(tool).toMatchObject({ kind: "tool", callId: "call-1", name: "bash", status: "running" });
    expect(toolProgressText(tool.meta)).toBe("running tests...");
    expect((itemsOf(state)[1] as AssistantTranscriptItem).streaming).toBe(false);

    state = apply(state, {
      type: "toolEnd",
      callId: "call-1",
      name: "bash",
      ok: true,
      output: "all green",
      meta: { presented: ["src/a.ts", { path: "src/b.ts", description: "Second file" }] },
    });
    tool = itemsOf(state)[2] as ToolTranscriptItem;
    expect(tool.status).toBe("done");
    expect(tool.output).toBe("all green");
    expect(presentedFiles(tool.meta)).toEqual([
      { path: "src/a.ts" },
      { path: "src/b.ts", description: "Second file" },
    ]);
  });

  it("maps denied and failed tool ends to their own statuses", () => {
    let state = baseState({ conversation: conversation({ items: [userItem("go")] }), busy: true });
    state = apply(
      state,
      { type: "toolStart", callId: "c1", name: "bash", args: "{}", summary: "rm" },
      { type: "toolEnd", callId: "c1", name: "bash", ok: false, output: "no", denied: true },
      { type: "toolStart", callId: "c2", name: "read", args: "{}", summary: "x" },
      { type: "toolEnd", callId: "c2", name: "read", ok: false, output: "boom" },
    );
    const tools = itemsOf(state).filter((item): item is ToolTranscriptItem => item.kind === "tool");
    expect(tools.map((item) => item.status)).toEqual(["denied", "error"]);
  });

  it("appends notices, prompt, todos, context and clears streaming on turnEnded", () => {
    const prompt = {
      kind: "approval" as const,
      approval: {
        requestId: "req-1",
        command: "rm -rf /tmp/x",
        cwd: "/tmp",
        risky: true,
        reason: "risky_pattern",
      },
    };
    let state = baseState({
      conversation: conversation({ items: [userItem("do it"), assistantItem("Working", { streaming: true })] }),
      busy: true,
      pendingPrompt: prompt,
    });
    state = apply(
      state,
      { type: "notice", text: "Heads up", level: "warning" },
      { type: "todos", todos: [{ content: "Step", status: "in_progress" }] },
      { type: "context", context: { usedTokens: 250, windowTokens: 1000, percent: 25 } },
      { type: "turnEnded", reason: "stopped" },
    );
    expect(state.busy).toBe(false);
    expect(state.pendingPrompt).toBeNull();
    expect(state.todos).toEqual([{ content: "Step", status: "in_progress" }]);
    expect(state.context).toEqual({ usedTokens: 250, windowTokens: 1000, percent: 25 });
    const items = itemsOf(state);
    expect(items).toHaveLength(3);
    expect(items[2]).toMatchObject({ kind: "notice", text: "Heads up", level: "warning" });
    expect((items[1] as AssistantTranscriptItem).streaming).toBe(false);
  });
});

describe("chatReducer state snapshots", () => {
  it("keeps local streaming items when the snapshot is a prefix of them", () => {
    const localItems = [
      userItem("hi"),
      assistantItem("Hello wo", { id: "local-a", reasoning: "think", streaming: true }),
    ];
    let state = baseState({
      conversation: conversation({ items: localItems }),
      busy: true,
      model: "model-a",
    });
    const snapshot = baseState({
      conversation: conversation({
        title: "Renamed by host",
        items: [
          userItem("hi"),
          assistantItem("Hello ", { id: "host-a", reasoning: "think", streaming: true }),
        ],
      }),
      busy: true,
      model: "model-b",
      context: { usedTokens: 30, windowTokens: 1000, percent: 3 },
    });
    state = apply(state, { type: "state", state: snapshot });
    // Non-transcript fields are authoritative.
    expect(state.model).toBe("model-b");
    expect(state.context.percent).toBe(3);
    expect(state.conversation?.title).toBe("Renamed by host");
    // Streamed tokens and local item ids survive the lagging snapshot.
    const items = itemsOf(state);
    expect(items).toHaveLength(2);
    const assistant = items[1] as AssistantTranscriptItem;
    expect(assistant.id).toBe("local-a");
    expect(assistant.text).toBe("Hello wo");
    expect(assistant.streaming).toBe(true);
  });

  it("does not duplicate tool rows when a snapshot includes the running tool", () => {
    let state = baseState({
      conversation: conversation({ items: [userItem("run")] }),
      busy: true,
    });
    state = apply(
      state,
      { type: "textDelta", text: "Checking" },
      { type: "toolStart", callId: "call-1", name: "read", args: '{"path":"a.ts"}', summary: "a.ts" },
    );
    const localIds = itemsOf(state).map((item) => item.id);
    const snapshot = baseState({
      conversation: conversation({
        items: [
          userItem("run"),
          assistantItem("Checking", { id: "host-a", streaming: false }),
          {
            kind: "tool",
            id: "call-1",
            ts: 3,
            callId: "call-1",
            name: "read",
            args: '{"path":"a.ts"}',
            summary: "a.ts",
            status: "running",
          },
        ],
      }),
      busy: true,
      queuedCount: 1,
    });
    state = apply(state, { type: "state", state: snapshot });
    const items = itemsOf(state);
    expect(items.map((item) => item.kind)).toEqual(["user", "assistant", "tool"]);
    expect(items.map((item) => item.id)).toEqual(localIds);
    expect(state.queuedCount).toBe(1);
  });

  it("applies a completed streaming flag from an equal-length snapshot without losing text", () => {
    let state = baseState({
      conversation: conversation({ items: [userItem("hi"), assistantItem("Final answer", { id: "local-a", streaming: true })] }),
      busy: true,
    });
    state = apply(state, {
      type: "state",
      state: baseState({
        conversation: conversation({
          items: [userItem("hi"), assistantItem("Final answer", { id: "host-a", streaming: false })],
        }),
        busy: false,
      }),
    });
    const assistant = itemsOf(state)[1] as AssistantTranscriptItem;
    expect(assistant.id).toBe("local-a");
    expect(assistant.text).toBe("Final answer");
    expect(assistant.streaming).toBe(false);
    expect(state.busy).toBe(false);
  });

  it("replaces local items when the snapshot has more items than locally known", () => {
    const state = baseState({
      conversation: conversation({ items: [userItem("hi"), assistantItem("Hel", { id: "local-a", streaming: true })] }),
      busy: true,
    });
    const snapshot = baseState({
      conversation: conversation({
        items: [
          userItem("hi"),
          assistantItem("Hello there", { id: "host-a", streaming: false }),
          { kind: "notice", id: "host-n", ts: 5, text: "Stopped", level: "info" },
        ],
      }),
      busy: false,
    });
    const next = apply(state, { type: "state", state: snapshot });
    expect(itemsOf(next).map((item) => item.id)).toEqual(["u1", "host-a", "host-n"]);
    expect((itemsOf(next)[1] as AssistantTranscriptItem).text).toBe("Hello there");
  });

  it("keeps local ids and toggled state when a snapshot appends the next user message", () => {
    let state = baseState({
      conversation: conversation({
        items: [
          userItem("hi"),
          assistantItem("Hello", { id: "local-a", streaming: false }),
          { kind: "notice", id: "local-n", ts: 5, text: "Stopped", level: "info" },
        ],
      }),
      busy: false,
    });
    state = apply(state, {
      type: "state",
      state: baseState({
        conversation: conversation({
          items: [
            userItem("hi"),
            assistantItem("Hello", { id: "host-a", streaming: false }),
            { kind: "notice", id: "host-n", ts: 5, text: "Stopped", level: "info" },
            userItem("follow-up", "u2"),
          ],
        }),
        busy: true,
      }),
    });
    const items = itemsOf(state);
    expect(items.map((item) => item.id)).toEqual(["u1", "local-a", "local-n", "u2"]);
    expect((items[3] as UserTranscriptItem).text).toBe("follow-up");
    expect(state.busy).toBe(true);
  });

  it("still replaces items when a longer snapshot disagrees with the local prefix", () => {
    const state = baseState({
      conversation: conversation({
        items: [userItem("hi"), assistantItem("Hel", { id: "local-a", streaming: true })],
      }),
      busy: true,
    });
    const next = apply(state, {
      type: "state",
      state: baseState({
        conversation: conversation({
          items: [
            userItem("hi"),
            assistantItem("Hello there", { id: "host-a", streaming: false }),
            userItem("next", "u2"),
          ],
        }),
      }),
    });
    expect(itemsOf(next).map((item) => item.id)).toEqual(["u1", "host-a", "u2"]);
  });

  it("replaces items when the conversation id changes", () => {
    const state = baseState({
      conversation: conversation({ id: "conv-1", items: [userItem("old"), assistantItem("old answer")] }),
    });
    const next = apply(state, {
      type: "state",
      state: baseState({
        conversation: conversation({ id: "conv-2", items: [userItem("new", "u2")] }),
      }),
    });
    expect(next.conversation?.id).toBe("conv-2");
    expect(itemsOf(next)).toHaveLength(1);
    expect((itemsOf(next)[0] as UserTranscriptItem).text).toBe("new");
  });

  it("ignores deltas before any conversation state exists", () => {
    const empty = baseState({ conversation: null });
    const next = apply(empty, { type: "textDelta", text: "lost" });
    expect(next.conversation).toBeNull();
  });

  it("updates auth and model-list slices from incremental messages", () => {
    let state = baseState();
    state = apply(
      state,
      { type: "authState", auth: { signedIn: true }, user: { id: "u2", email: "new@example.com" } },
      { type: "models", models: [], loading: true },
    );
    expect(state.auth.user?.email).toBe("new@example.com");
    expect(state.modelsLoading).toBe(true);
    state = apply(state, {
      type: "models",
      models: [{ id: "m", alias: "M", reasoningLevels: ["low"], vision: false }],
      loading: false,
      error: "boom",
    });
    expect(state.models).toHaveLength(1);
    expect(state.modelsError).toBe("boom");
  });
});

describe("transcript helpers", () => {
  it("treats an empty or shorter matching snapshot as a prefix", () => {
    const local: TranscriptItem[] = [userItem("hi"), assistantItem("Hello", { id: "local-a" })];
    expect(mergeLocalItems(local, [])).toEqual(local);
    const shorter = mergeLocalItems(local, [userItem("hi")]);
    expect(shorter).toHaveLength(2);
    expect(shorter?.[1]).toBe(local[1]);
  });

  it("rejects a snapshot whose content diverges", () => {
    const local: TranscriptItem[] = [userItem("hi"), assistantItem("Hello", { id: "local-a" })];
    expect(mergeLocalItems(local, [userItem("different")])).toBeNull();
    expect(
      mergeLocalItems(local, [userItem("hi"), assistantItem("Hello!", { id: "host-a" })]),
    ).toBeNull();
  });

  it("accepts presented file lists from meta.presented or meta.files", () => {
    expect(presentedFiles(undefined)).toEqual([]);
    expect(presentedFiles({ presented: ["a.ts"] })).toEqual([{ path: "a.ts" }]);
    expect(presentedFiles({ files: ["b.ts", 42, "", { path: " " }] })).toEqual([{ path: "b.ts" }]);
    expect(presentedFiles({ presented: [{ path: "c.ts", description: "Docs" }] })).toEqual([
      { path: "c.ts", description: "Docs" },
    ]);
  });

  it("ignores blank progress text", () => {
    expect(toolProgressText(undefined)).toBeUndefined();
    expect(toolProgressText({ progress: "  " })).toBeUndefined();
    expect(toolProgressText({ progress: "step 1" })).toBe("step 1");
  });

  it("appends a fallback tool row when toolEnd arrives without toolStart", () => {
    const state = baseState({ conversation: conversation({ items: [userItem("go")] }), busy: true });
    const next = apply(state, {
      type: "toolEnd",
      callId: "missing-call",
      name: "read",
      ok: false,
      output: "failed",
    });
    const tool = itemsOf(next)[1] as ToolTranscriptItem;
    expect(tool).toMatchObject({
      kind: "tool",
      callId: "missing-call",
      name: "read",
      status: "error",
      output: "failed",
    });
  });

  it("keeps a local notice when the host snapshot includes the same notice with another id", () => {
    let state = baseState({ conversation: conversation({ items: [userItem("hi")] }) });
    state = apply(state, { type: "notice", text: "Stopped", level: "info" });
    const localNotice = itemsOf(state)[1] as NoticeTranscriptItem;
    expect(localNotice.kind).toBe("notice");
    const snapshot = baseState({
      conversation: conversation({
        items: [
          userItem("hi"),
          { kind: "notice", id: "host-notice", ts: 9, text: "Stopped", level: "info" },
        ],
      }),
    });
    state = apply(state, { type: "state", state: snapshot });
    expect(itemsOf(state)).toHaveLength(2);
    expect(itemsOf(state)[1]?.id).toBe(localNotice.id);
  });
});
