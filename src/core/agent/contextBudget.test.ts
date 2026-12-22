import { describe, expect, it } from "vitest";

import {
  AGGRESSIVE_STUB_HEAD_CHARS,
  COMPACTION_HEADING,
  DROPPED_NOTE,
  KEEP_RECENT_GROUPS,
  OMITTED_SUFFIX,
  STUB_HEAD_CHARS,
  estimateMessageTokens,
  estimateRequestTokens,
  estimateSchemasTokens,
  estimateTextTokens,
  fitMessages,
  measureContext,
  pruneToolResults,
  resolveContextPolicy,
} from "./contextBudget";
import type { ModelMessage, ToolSchema } from "./types";

const user = (text: string): ModelMessage => ({ role: "user", content: text });
const assistant = (text: string): ModelMessage => ({ role: "assistant", content: text });
const toolResult = (id: string, content: string): ModelMessage => ({
  role: "tool",
  tool_call_id: id,
  content,
});
const toolCallTurn = (id: string, content: string): ModelMessage[] => [
  { role: "assistant", content: null, tool_calls: [{ id, type: "function", function: { name: "read", arguments: "{}" } }] },
  toolResult(id, content),
];

describe("removal note retention", () => {
  it("keeps a single merged removal note across repeated trims and pins the checkpoint", () => {
    const policy = resolveContextPolicy({
      windowTokens: 2_000,
      outputTokens: 200,
      headroomTokens: 0,
      thresholdRatio: 0.8,
      retainRatio: 0.16,
    });
    const messages: ModelMessage[] = [{ role: "system", content: "system prompt" }];
    messages.push({ role: "user", content: `${COMPACTION_HEADING}\n\nprevious summary` });
    for (let index = 0; index < 20; index += 1) {
      messages.push({ role: "user", content: `turn ${index} ${"detail ".repeat(60)}` });
      messages.push({ role: "assistant", content: `answer ${index} ${"result ".repeat(60)}` });
    }
    const notePattern = /^\[\d+ earlier messages were removed/;
    const first = fitMessages(messages, policy, { pinnedPrefixes: [COMPACTION_HEADING] });
    const firstNotes = first.filter(
      (message) => message.role === "user" && typeof message.content === "string" && notePattern.test(message.content),
    );
    expect(firstNotes).toHaveLength(1);
    // System, removal note, then the pinned checkpoint.
    expect(first[0]?.role).toBe("system");
    expect(notePattern.test(String(first[1]?.content))).toBe(true);
    expect(String(first[2]?.content).startsWith(COMPACTION_HEADING)).toBe(true);

    const secondInput: ModelMessage[] = [...first, { role: "user", content: `turn 20 ${"detail ".repeat(60)}` }];
    const second = fitMessages(secondInput, policy, { pinnedPrefixes: [COMPACTION_HEADING] });
    const secondNotes = second.filter(
      (message) => message.role === "user" && typeof message.content === "string" && notePattern.test(message.content),
    );
    expect(secondNotes).toHaveLength(1);
    expect(second[1]?.role).toBe("user");
    expect(notePattern.test(String(second[1]?.content))).toBe(true);
    const checkpointIndex = second.findIndex(
      (message) => message.role === "user" && typeof message.content === "string" && message.content.startsWith(COMPACTION_HEADING),
    );
    expect(checkpointIndex).toBeGreaterThan(1);
    // Repeated trims merge the counts rather than stacking notes.
    const count = Number.parseInt(/\[(\d+)/.exec(String(secondNotes[0]!.content))?.[1] ?? "0", 10);
    const firstCount = Number.parseInt(/\[(\d+)/.exec(String(firstNotes[0]!.content))?.[1] ?? "0", 10);
    expect(count).toBeGreaterThanOrEqual(firstCount);
  });
});

describe("context policy", () => {
  it("resolves defaults and overrides", () => {
    const policy = resolveContextPolicy();
    expect(policy.windowTokens).toBe(256_000);
    expect(policy.outputTokens).toBe(16_000);
    expect(policy.headroomTokens).toBe(60_000);
    expect(policy.budgetTokens).toBe(Math.min(204_800, 256_000 - 16_000 - 60_000));

    const small = resolveContextPolicy({ windowTokens: 12_000, outputTokens: 1_000, headroomTokens: 100 });
    expect(small.budgetTokens).toBe(Math.min(Math.floor(12_000 * 0.8), 12_000 - 1_000 - 100));
    expect(small.retainTokens).toBe(Math.floor(11_000 * 0.16));

    const tiny = resolveContextPolicy({ windowTokens: 2_000, outputTokens: 0 });
    expect(tiny.budgetTokens).toBeGreaterThan(0);
    expect(tiny.headroomTokens).toBe(Math.floor(2_000 / 4));
  });
});

describe("context estimates", () => {
  it("prices text, messages, schemas and vision parts", () => {
    expect(estimateTextTokens("")).toBe(0);
    expect(estimateTextTokens("abc")).toBe(1);
    expect(estimateTextTokens("a".repeat(300))).toBe(100);
    expect(estimateMessageTokens(user("a".repeat(300)))).toBe(104);
    expect(
      estimateMessageTokens({
        role: "user",
        content: [
          { type: "text", text: "a".repeat(30) },
          { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } },
        ],
      }),
    ).toBe(1_514);
    const schemas: ToolSchema[] = [
      { type: "function", function: { name: "t", description: "d", parameters: { type: "object" } } },
    ];
    expect(estimateSchemasTokens(schemas)).toBeGreaterThan(0);
    expect(estimateRequestTokens([])).toBe(0);
  });

  it("measures usage against the window", () => {
    const policy = resolveContextPolicy({ windowTokens: 1_000 });
    const usage = measureContext([user("a".repeat(1_500))], [], policy);
    expect(usage.usedTokens).toBe(504);
    expect(usage.windowTokens).toBe(1_000);
    expect(usage.percent).toBe(50);
    const full = measureContext([user("a".repeat(300_000))], [], policy);
    expect(full.percent).toBe(100);
  });
});

describe("fitMessages", () => {
  it("returns an equivalent copy when everything fits and never mutates input", () => {
    const messages = [user("hi"), assistant("hello")];
    const fitted = fitMessages(messages, resolveContextPolicy());
    expect(fitted).toEqual(messages);
    expect(fitted[0]).not.toBe(messages[0]);
  });

  it("stubs older large tool results and keeps the newest groups verbatim", () => {
    const policy = resolveContextPolicy({ windowTokens: 40_000, outputTokens: 0, headroomTokens: 0 });
    const large = "z".repeat(10_000);
    const messages: ModelMessage[] = [user("start")];
    for (let index = 0; index < 10; index += 1) {
      messages.push(...toolCallTurn(`call-${index}`, large));
    }
    const fitted = fitMessages(messages, policy);
    const tools = fitted.filter((message) => message.role === "tool");
    expect(tools).toHaveLength(10);
    // The newest KEEP_RECENT_GROUPS stay verbatim; older groups are stubbed.
    for (const tool of tools.slice(-KEEP_RECENT_GROUPS)) {
      expect(tool.content).toBe(large);
    }
    for (const tool of tools.slice(0, tools.length - KEEP_RECENT_GROUPS)) {
      const content = tool.content as string;
      expect(content).toContain("characters omitted");
      expect(content.startsWith("z".repeat(STUB_HEAD_CHARS))).toBe(true);
      expect(content.length).toBeLessThan(large.length);
    }
    // No group was dropped because stubbing alone fit the budget.
    expect(fitted.some((message) => String(message.content).includes("earlier messages were removed"))).toBe(false);
    // Pairing is intact: every assistant tool call has a following tool reply.
    for (let index = 0; index < fitted.length; index += 1) {
      const message = fitted[index]!;
      if (message.tool_calls) {
        expect(fitted[index + 1]?.tool_call_id).toBe(message.tool_calls[0]!.id);
      }
    }
    expect(estimateRequestTokens(fitted)).toBeLessThanOrEqual(policy.budgetTokens);
  });

  it("aggressive mode stubs every tool result, including the newest", () => {
    const policy = resolveContextPolicy({ windowTokens: 1_000, outputTokens: 100, headroomTokens: 100 });
    const large = "q".repeat(5_000);
    const messages = [user("start"), ...toolCallTurn("c1", large)];
    const fitted = fitMessages(messages, policy, { aggressive: true });
    const tool = fitted.find((message) => message.role === "tool")!;
    expect(tool.content).toContain("characters omitted");
    expect((tool.content as string).length).toBeLessThan(large.length);
    expect((tool.content as string).startsWith("q".repeat(AGGRESSIVE_STUB_HEAD_CHARS))).toBe(true);
  });

  it("drops the oldest whole groups with a note after the system block when still too large", () => {
    const policy = resolveContextPolicy({ windowTokens: 400, outputTokens: 0, headroomTokens: 0 });
    const messages: ModelMessage[] = [
      { role: "system", content: "system rules" },
      user("old turn one"),
    ];
    for (let index = 0; index < 6; index += 1) {
      messages.push(...toolCallTurn(`call-${index}`, "y".repeat(600)));
    }
    messages.push(user("latest question"));
    const fitted = fitMessages(messages, policy);
    expect(fitted[0]!.role).toBe("system");
    expect(fitted[1]!.role).toBe("user");
    expect(String(fitted[1]!.content)).toMatch(/earlier messages were removed/);
    expect(fitted.at(-1)).toMatchObject({ role: "user", content: "latest question" });
    // The note is not part of the system prefix (keeps it cache-stable).
    expect(fitted[0]!.content).toBe("system rules");
    // Surviving assistant tool calls still pair with their tool replies.
    const assistantCalls = fitted.flatMap((message) => message.tool_calls ?? []);
    const toolIds = fitted.filter((message) => message.role === "tool").map((message) => message.tool_call_id);
    expect(toolIds).toEqual(assistantCalls.map((call) => call.id));
  });

  it("keeps a leading compaction checkpoint pinned when it fits", () => {
    const policy = resolveContextPolicy({ windowTokens: 5_000, outputTokens: 500, headroomTokens: 100 });
    const large = "x".repeat(10_000);
    const messages: ModelMessage[] = [
      { role: "system", content: "sys" },
      { role: "user", content: `${COMPACTION_HEADING}\n\nshort summary of old work` },
      user("next question"),
      assistant("next answer"),
    ];
    for (let index = 0; index < 10; index += 1) {
      messages.push(...toolCallTurn(`call-${index}`, large));
    }
    const fitted = fitMessages(messages, policy, { pinnedPrefixes: [COMPACTION_HEADING] });
    expect(fitted[0]!.role).toBe("system");
    expect(fitted.some((message) => String(message.content).startsWith(COMPACTION_HEADING))).toBe(true);
    expect(fitted.some((message) => String(message.content).includes("earlier messages were removed"))).toBe(true);
    expect(estimateRequestTokens(fitted)).toBeLessThanOrEqual(policy.budgetTokens);
  });

  it("keeps the newest KEEP_RECENT_GROUPS groups verbatim", () => {
    const policy = resolveContextPolicy({ windowTokens: 36_000, outputTokens: 0, headroomTokens: 0 });
    const large = "m".repeat(10_000);
    const messages: ModelMessage[] = [user("start")];
    for (let index = 0; index < KEEP_RECENT_GROUPS + 4; index += 1) {
      messages.push(...toolCallTurn(`c-${index}`, large));
    }
    const fitted = fitMessages(messages, policy);
    const tools = fitted.filter((message) => message.role === "tool");
    expect(tools.filter((message) => message.content === large)).toHaveLength(KEEP_RECENT_GROUPS);
    expect((tools[0]!.content as string)).toContain("characters omitted");
  });
});

void DROPPED_NOTE;

describe("pruneToolResults", () => {
  it("rewrites only over-budget tool results, idempotently", () => {
    const long = "x".repeat(10_000);
    const short = "y".repeat(100);
    const messages: ModelMessage[] = [
      { role: "user", content: "hi" },
      { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "echo", arguments: "{}" } }] },
      { role: "tool", tool_call_id: "c1", content: long },
      { role: "tool", tool_call_id: "c2", content: short },
      { role: "user", content: "z".repeat(20_000) },
    ];
    const result = pruneToolResults(messages);
    expect(result.prunedToolResults).toBe(1);
    expect(result.charsRemoved).toBeGreaterThan(0);
    expect(String(messages[2]!.content)).toContain(OMITTED_SUFFIX);
    expect(String(messages[2]!.content).startsWith("x".repeat(4096))).toBe(true);
    expect(String(messages[2]!.content).endsWith("x".repeat(1024))).toBe(true);
    expect(messages[3]!.content).toBe(short);
    // Non-tool messages are never pruned by this pass.
    expect(messages[4]!.content).toBe("z".repeat(20_000));
    // A second pass is a no-op (already-pruned output is left alone).
    expect(pruneToolResults(messages).prunedToolResults).toBe(0);
  });
});
