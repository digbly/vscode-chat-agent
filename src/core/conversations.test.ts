import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  ConversationStore,
  createConversation,
  deriveTitle,
  parseConversation,
  type StoredConversation,
} from "./conversations";

describe("conversations", () => {
  let directory: string;
  let store: ConversationStore;

  beforeEach(async () => {
    directory = await mkdtemp(path.join(tmpdir(), "digbly-conv-"));
    store = new ConversationStore(directory);
  });

  afterEach(async () => {
    await rm(directory, { recursive: true, force: true });
  });

  it("drops invalid messages and repairs tool-call pairing when parsing", () => {
    const parsed = parseConversation({
      id: "conv-1",
      title: "Loaded",
      createdAt: 1,
      updatedAt: 2,
      messages: [
        { role: "user", content: "hi" },
        { role: "assistant", content: null, tool_calls: "not-an-array" },
        { role: "assistant", content: null, tool_calls: [
          { id: "c1", type: "function", function: { name: "read", arguments: "{}" } },
          { id: "c2", type: "function", function: { name: "read", arguments: "{}" } },
          { id: "bad", type: "function", function: { name: 42, arguments: "{}" } },
        ] },
        { role: "tool", tool_call_id: "c1", content: "file contents" },
        { role: "tool", tool_call_id: "ghost", content: "orphan" },
        { role: "wizard", content: "unknown role" },
      ],
    });
    expect(parsed).not.toBeNull();
    expect(parsed!.messages).toEqual([
      { role: "user", content: "hi" },
      { role: "assistant", content: "" },
      {
        role: "assistant",
        content: "",
        tool_calls: [{ id: "c1", type: "function", function: { name: "read", arguments: "{}" } }],
      },
      { role: "tool", tool_call_id: "c1", content: "file contents" },
    ]);
  });

  it("writes no temp files behind and keeps concurrent saves intact", async () => {
    const first = createConversation("/work/a");
    first.messages = [{ role: "user", content: "one" }];
    const second = createConversation("/work/a");
    second.messages = [{ role: "user", content: "two" }];
    await Promise.all([store.save(first), store.save(second), store.save(first)]);
    expect((await store.load(first.id))?.messages).toEqual([{ role: "user", content: "one" }]);
    expect((await store.load(second.id))?.messages).toEqual([{ role: "user", content: "two" }]);
    const entries = await readdir(directory);
    expect(entries.filter((entry) => entry.endsWith(".tmp"))).toEqual([]);
  });

  it("saves, loads, lists and deletes a conversation", async () => {
    const conversation = createConversation("/work/a");
    conversation.title = "Fix login";
    conversation.messages = [{ role: "user", content: "fix login" }];
    conversation.items = [{ kind: "user", id: "u1", ts: 1, text: "fix login" }];
    await store.save(conversation);

    const loaded = await store.load(conversation.id);
    expect(loaded).toEqual(conversation);

    const listed = await store.list("/work/a");
    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({ id: conversation.id, title: "Fix login" });
    expect(await store.list("/work/b")).toEqual([]);
    expect(await store.list(null)).toEqual([]);

    await store.delete(conversation.id);
    expect(await store.load(conversation.id)).toBeNull();
    expect(await store.list("/work/a")).toEqual([]);
  });

  it("sorts newest first across workspaces", async () => {
    const older = createConversation("/work/a");
    older.updatedAt = 100;
    const newer = createConversation("/work/a");
    newer.updatedAt = 200;
    const other = createConversation("/work/b");
    other.updatedAt = 300;
    await store.save(older);
    await store.save(newer);
    await store.save(other);

    const listed = await store.list("/work/a");
    expect(listed.map((item) => item.id)).toEqual([newer.id, older.id]);
  });

  it("filters conversations without a workspace folder", async () => {
    const noFolder = createConversation();
    await store.save(noFolder);
    expect((await store.list(null)).map((item) => item.id)).toEqual([noFolder.id]);
    expect(await store.list("/work")).toEqual([]);
  });

  it("skips corrupt files and rejects path-like ids", async () => {
    const good = createConversation("/work");
    await store.save(good);
    await writeFile(path.join(directory, "broken.json"), "{not json", "utf8");
    await writeFile(path.join(directory, "evil.json"), JSON.stringify({ id: "../escape" }), "utf8");
    const filesBefore = (await readdir(directory)).sort();
    expect(filesBefore.length).toBeLessThanOrEqual(3);
    expect((await store.list("/work")).map((item) => item.id)).toEqual([good.id]);
    await expect(store.load("../escape")).rejects.toThrow("Invalid conversation id");
    expect(parseConversation({ id: "bad/id" })).toBeNull();
  });

  it("derives a bounded single-line title", () => {
    expect(deriveTitle("  hello \n world  ")).toBe("hello world");
    const long = "x".repeat(200);
    expect(deriveTitle(long)).toHaveLength(80);
    expect(deriveTitle(long).endsWith("…")).toBe(true);
    expect(deriveTitle("   ")).toBe("New conversation");
  });

  it("round-trips an empty history and tolerates missing fields", () => {
    const parsed = parseConversation({ id: "abc123" });
    expect(parsed).toMatchObject({
      id: "abc123",
      title: "New conversation",
      messages: [],
      items: [],
    });
    const conversation: StoredConversation = createConversation();
    expect(parseConversation(JSON.parse(JSON.stringify(conversation)))).not.toBeNull();
  });
});
