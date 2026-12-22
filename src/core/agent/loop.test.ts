import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { ApiError } from "../errors";
import { ApprovalGate } from "./approval";
import { COMPACTION_HEADING, OMITTED_SUFFIX } from "./contextBudget";
import { ImageBudget } from "./imageBudget";
import { JobRegistry } from "./jobs";
import { EMPTY_ANSWER_NOTICE, runAgent } from "./loop";
import { createToolRuntime } from "./toolRuntime";
import type {
  AgentEvent,
  ChatGateway,
  ChatRequest,
  GatewayEvent,
  ModelMessage,
  ToolContext,
  ToolOutcome,
  ToolSpec,
} from "./types";

type ScriptStep =
  | GatewayEvent[]
  | ((request: ChatRequest) => AsyncIterable<GatewayEvent> | GatewayEvent[]);

class FakeGateway implements ChatGateway {
  readonly requests: ChatRequest[] = [];
  private readonly steps: ScriptStep[] = [];

  push(...steps: ScriptStep[]): this {
    this.steps.push(...steps);
    return this;
  }

  async *streamChat(request: ChatRequest): AsyncIterable<GatewayEvent> {
    this.requests.push({ ...request, messages: request.messages.map((message) => ({ ...message })) });
    const step = this.steps.shift();
    if (!step) {
      throw new Error("FakeGateway ran out of scripted steps");
    }
    if (typeof step === "function") {
      const produced = step(request);
      if (Symbol.asyncIterator in produced) {
        for await (const event of produced as AsyncIterable<GatewayEvent>) {
          yield event;
        }
      } else {
        for (const event of produced) {
          yield event;
        }
      }
      return;
    }
    for (const event of step) {
      yield event;
    }
  }
}

const text = (value: string): GatewayEvent => ({ type: "text", text: value });
const finish = (reason?: string): GatewayEvent => ({ type: "finish", finishReason: reason });
const toolCall = (index: number, id: string, name: string, args: string): GatewayEvent => ({
  type: "tool_call",
  index,
  id,
  name,
  argumentsDelta: args,
});

function echoSpec(name: string, extra: Partial<ToolSpec> = {}): ToolSpec {
  return {
    name,
    description: `${name} tool`,
    parameters: { type: "object", properties: {} },
    readOnly: true,
    concurrencySafe: true,
    summary: () => name,
    execute: (args): ToolOutcome => ({ ok: true, output: `${name}:${JSON.stringify(args)}` }),
    ...extra,
  };
}

async function collect(iterator: AsyncGenerator<AgentEvent>): Promise<AgentEvent[]> {
  const events: AgentEvent[] = [];
  for await (const event of iterator) {
    events.push(event);
  }
  return events;
}

function turnEnd(events: AgentEvent[]): Extract<AgentEvent, { type: "turn_end" }> {
  const found = events.find((event): event is Extract<AgentEvent, { type: "turn_end" }> => event.type === "turn_end");
  if (!found) {
    throw new Error("expected a turn_end event");
  }
  return found;
}

describe("runAgent", () => {
  let dir: string;
  let jobs: JobRegistry;
  let ctx: ToolContext;

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "digbly-loop-"));
    jobs = new JobRegistry();
    ctx = {
      workspaceRoot: dir,
      mode: "workspace_write",
      signal: new AbortController().signal,
      jobs,
      approvals: new ApprovalGate(),
      imageBudget: new ImageBudget(),
      todos: [],
      vision: true,
      allowPrivateFetch: false,
      storageDir: dir,
      requestApproval: async () => "allow_once",
      askUser: async () => ({ answer: "ok", skipped: false }),
      progress: () => undefined,
    };
  });

  afterEach(async () => {
    await jobs.dispose().catch(() => undefined);
    await rm(dir, { recursive: true, force: true });
  });

  function runtime(specs: ToolSpec[] = [echoSpec("echo")]) {
    return createToolRuntime({ specs, ctx });
  }

  it("streams a text answer and ends complete", async () => {
    const gateway = new FakeGateway().push([text("Hello"), text(" world"), finish("stop")]);
    const events = await collect(
      runAgent({
        gateway,
        model: "test-model",
        messages: [{ role: "system", content: "sys" }, { role: "user", content: "hi" }],
        runtime: runtime(),
        signal: ctx.signal,
      }),
    );
    expect(events.filter((event) => event.type === "text").map((event) => (event as { text: string }).text)).toEqual([
      "Hello",
      " world",
    ]);
    const end = turnEnd(events);
    expect(end.reason).toBe("complete");
    expect(end.messages).toEqual([
      { role: "system", content: "sys" },
      { role: "user", content: "hi" },
      { role: "assistant", content: "Hello world" },
    ]);
    expect(gateway.requests).toHaveLength(1);
    expect(gateway.requests[0]!.tools?.map((tool) => tool.function.name)).toEqual(["echo"]);
    expect(events.some((event) => event.type === "context")).toBe(true);
  });

  it("runs a tool round-trip and pairs tool_results with tool_calls", async () => {
    const gateway = new FakeGateway()
      .push([toolCall(0, "call-1", "echo", '{"x":1}'), finish("tool_calls")])
      .push([text("done"), finish("stop")]);
    const events = await collect(
      runAgent({
        gateway,
        model: "test-model",
        messages: [{ role: "user", content: "go" }],
        runtime: runtime(),
        signal: ctx.signal,
      }),
    );
    expect(events.some((event) => event.type === "tool_start" && event.callId === "call-1")).toBe(true);
    const toolEnd = events.find((event): event is Extract<AgentEvent, { type: "tool_end" }> => event.type === "tool_end");
    expect(toolEnd).toMatchObject({ callId: "call-1", name: "echo", ok: true, output: 'echo:{"x":1}' });

    const second = gateway.requests[1]!;
    const roles = second.messages.map((message) => message.role);
    expect(roles).toEqual(["user", "assistant", "tool"]);
    expect(second.messages[1]!.tool_calls?.[0]).toMatchObject({ id: "call-1", function: { name: "echo", arguments: '{"x":1}' } });
    expect(second.messages[2]).toMatchObject({ tool_call_id: "call-1", content: 'echo:{"x":1}' });

    const end = turnEnd(events);
    expect(end.reason).toBe("complete");
    expect(end.messages.at(-1)).toEqual({ role: "assistant", content: "done" });
  });

  it("reports invalid JSON and unknown tools as error tool results and continues", async () => {
    const gateway = new FakeGateway()
      .push([
        toolCall(0, "c1", "echo", "{bad json"),
        toolCall(1, "c2", "missing_tool", "{}"),
        finish("tool_calls"),
      ])
      .push([text("recovered"), finish("stop")]);
    const events = await collect(
      runAgent({
        gateway,
        model: "test-model",
        messages: [{ role: "user", content: "go" }],
        runtime: runtime(),
        signal: ctx.signal,
      }),
    );
    const ends = events.filter((event): event is Extract<AgentEvent, { type: "tool_end" }> => event.type === "tool_end");
    expect(ends).toHaveLength(2);
    expect(ends[0]!.ok).toBe(false);
    expect(ends[0]!.output).toMatch(/valid JSON/);
    expect(ends[1]!.ok).toBe(false);
    expect(ends[1]!.output).toMatch(/Unknown tool/);
    expect(turnEnd(events).reason).toBe("complete");
    expect(gateway.requests).toHaveLength(2);
  });

  it("hides write tools in read-only mode and refuses them at dispatch", async () => {
    ctx.mode = "read_only";
    const writeSpec = echoSpec("write_thing", { write: true, readOnly: false, concurrencySafe: false });
    const gateway = new FakeGateway()
      .push([toolCall(0, "c1", "write_thing", "{}"), finish("tool_calls")])
      .push([text("ok"), finish("stop")]);
    const events = await collect(
      runAgent({
        gateway,
        model: "test-model",
        messages: [{ role: "user", content: "go" }],
        runtime: runtime([echoSpec("echo"), writeSpec]),
        signal: ctx.signal,
      }),
    );
    expect(gateway.requests[0]!.tools?.map((tool) => tool.function.name)).toEqual(["echo"]);
    const toolEnd = events.find((event): event is Extract<AgentEvent, { type: "tool_end" }> => event.type === "tool_end");
    expect(toolEnd?.ok).toBe(false);
    expect(toolEnd?.output).toMatch(/Read-only/);
  });

  it("stops on abort and keeps a valid history with partial text", async () => {
    const controller = new AbortController();
    const gateway = new FakeGateway().push(async function* () {
      yield text("partial ");
      controller.abort();
      yield text("never");
      yield finish("stop");
    } as unknown as ScriptStep);
    const events = await collect(
      runAgent({
        gateway,
        model: "test-model",
        messages: [{ role: "user", content: "go" }],
        runtime: runtime(),
        signal: controller.signal,
      }),
    );
    expect(events.filter((event) => event.type === "text")).toHaveLength(1);
    const end = turnEnd(events);
    expect(end.reason).toBe("stopped");
    expect(end.messages.at(-1)).toEqual({ role: "assistant", content: "partial " });
  });

  it("retries a transient failure only before any visible output", async () => {
    const gateway = new FakeGateway()
      .push(() => {
        throw new ApiError("upstream down", { status: 503, retryable: true });
      })
      .push([text("recovered"), finish("stop")]);
    const events = await collect(
      runAgent({
        gateway,
        model: "test-model",
        messages: [{ role: "user", content: "go" }],
        runtime: runtime(),
        signal: ctx.signal,
        retryDelaysMs: [0, 0],
      }),
    );
    expect(events.some((event) => event.type === "retrying" && event.attempt === 1)).toBe(true);
    expect(turnEnd(events).reason).toBe("complete");
    expect(gateway.requests).toHaveLength(2);
  });

  it("does not retry after visible output; an error turn keeps the partial answer", async () => {
    const gateway = new FakeGateway().push(async function* () {
      yield text("half ");
      throw new ApiError("connection dropped", { status: 503, retryable: true });
    } as unknown as ScriptStep);
    const events = await collect(
      runAgent({
        gateway,
        model: "test-model",
        messages: [{ role: "user", content: "go" }],
        runtime: runtime(),
        signal: ctx.signal,
        retryDelaysMs: [0],
      }),
    );
    const end = turnEnd(events);
    expect(end.reason).toBe("error");
    expect(end.messages.at(-1)).toEqual({ role: "assistant", content: "half " });
    expect(gateway.requests).toHaveLength(1);
  });

  it("stops before the 11th identical tool call and pairs every requested call", async () => {
    let executions = 0;
    const counting = echoSpec("echo", {
      execute: () => {
        executions += 1;
        return { ok: true, output: "same" };
      },
    });
    const steps: ScriptStep[] = [];
    for (let index = 0; index < 11; index += 1) {
      steps.push([toolCall(0, `c-${index}`, "echo", '{"x":1}'), finish("tool_calls")]);
    }
    const gateway = new FakeGateway().push(...steps);
    const events = await collect(
      runAgent({
        gateway,
        model: "test-model",
        messages: [{ role: "user", content: "loop" }],
        runtime: runtime([counting]),
        signal: ctx.signal,
      }),
    );
    const end = turnEnd(events);
    expect(end.reason).toBe("repeat");
    expect(end.detail).toBe("echo");
    expect(executions).toBe(10);
    // Every assistant tool_call in the returned history has a tool result.
    const assistantCalls = end.messages.flatMap((message) => message.tool_calls ?? []);
    const toolIds = end.messages.filter((message) => message.role === "tool").map((message) => message.tool_call_id);
    expect(toolIds).toEqual(assistantCalls.map((call) => call.id));
  });

  it("resets the repeat count after a successful write", async () => {
    let executions = 0;
    const writer = echoSpec("write_thing", {
      write: true,
      readOnly: false,
      concurrencySafe: false,
      execute: () => {
        executions += 1;
        return { ok: true, output: "written" };
      },
    });
    const gateway = new FakeGateway()
      .push([toolCall(0, "w1", "write_thing", "{}"), finish("tool_calls")])
      .push([toolCall(0, "w2", "write_thing", "{}"), finish("tool_calls")])
      .push([toolCall(0, "w3", "write_thing", "{}"), finish("tool_calls")])
      .push([text("done"), finish("stop")]);
    const events = await collect(
      runAgent({
        gateway,
        model: "test-model",
        messages: [{ role: "user", content: "go" }],
        runtime: runtime([writer]),
        signal: ctx.signal,
      }),
    );
    expect(turnEnd(events).reason).toBe("complete");
    expect(executions).toBe(3);
  });

  it("stops when the answer repeats the same block and keeps the partial answer in history", async () => {
    const block = "This is a repeated line of output.";
    const gateway = new FakeGateway().push([
      text(`${block}\n`),
      text(`${block}\n`),
      text(`${block}\n`),
      finish("stop"),
    ]);
    const events = await collect(
      runAgent({
        gateway,
        model: "test-model",
        messages: [{ role: "user", content: "go" }],
        runtime: runtime(),
        signal: ctx.signal,
      }),
    );
    const end = turnEnd(events);
    expect(end.reason).toBe("looped");
    expect(end.messages.at(-1)).toEqual({
      role: "assistant",
      content: `${block}\n${block}\n${block}\n`,
    });
  });

  it("treats length truncation as truncated and drops unfinished tool calls", async () => {
    const gateway = new FakeGateway().push([
      text("cut off"),
      toolCall(0, "c1", "echo", '{"x":'),
      finish("length"),
    ]);
    const events = await collect(
      runAgent({
        gateway,
        model: "test-model",
        messages: [{ role: "user", content: "go" }],
        runtime: runtime(),
        signal: ctx.signal,
      }),
    );
    expect(events.some((event) => event.type === "tool_start")).toBe(false);
    const end = turnEnd(events);
    expect(end.reason).toBe("truncated");
    expect(end.messages.at(-1)).toEqual({ role: "assistant", content: "cut off" });
  });

  it("retries a context overflow once with an aggressive refit", async () => {
    const longToolResult = "x".repeat(20_000);
    const messages: ModelMessage[] = [
      { role: "user", content: "go" },
      { role: "assistant", content: null, tool_calls: [{ id: "old", type: "function", function: { name: "echo", arguments: "{}" } }] },
      { role: "tool", tool_call_id: "old", content: longToolResult },
      { role: "assistant", content: "more" },
      { role: "user", content: "again" },
    ];
    const gateway = new FakeGateway()
      .push(() => {
        throw new ApiError("context_length_exceeded", { status: 400, contextOverflow: true });
      })
      .push([text("fits now"), finish("stop")]);
    const events = await collect(
      runAgent({
        gateway,
        model: "test-model",
        messages,
        runtime: runtime(),
        signal: ctx.signal,
        context: { windowTokens: 12_000, outputTokens: 1_000, headroomTokens: 100 },
      }),
    );
    expect(turnEnd(events).reason).toBe("complete");
    expect(gateway.requests).toHaveLength(2);
    const secondTool = gateway.requests[1]!.messages.find((message) => message.role === "tool");
    expect(String(secondTool?.content)).toContain("omitted");
    expect(secondTool?.content).not.toBe(longToolResult);
    // The caller's message list is never mutated.
    expect(messages[2]!.content).toBe(longToolResult);
  });

  it("ends overflow when the aggressive retry still overflows", async () => {
    const gateway = new FakeGateway()
      .push(() => {
        throw new ApiError("context window exceeded", { status: 400, contextOverflow: true });
      })
      .push(() => {
        throw new ApiError("context window exceeded", { status: 400, contextOverflow: true });
      });
    const events = await collect(
      runAgent({
        gateway,
        model: "test-model",
        messages: [{ role: "user", content: "go" }],
        runtime: runtime(),
        signal: ctx.signal,
      }),
    );
    expect(turnEnd(events).reason).toBe("overflow");
    expect(gateway.requests).toHaveLength(2);
  });

  it("executes adjacent concurrency-safe calls in one batch and reports results in call order", async () => {
    const order: string[] = [];
    const slow = echoSpec("slow", {
      execute: async (args) => {
        order.push(`start:${String(args.id)}`);
        await new Promise((resolve) => setTimeout(resolve, String(args.id) === "a" ? 30 : 5));
        order.push(`end:${String(args.id)}`);
        return { ok: true, output: String(args.id) };
      },
    });
    const gateway = new FakeGateway()
      .push([
        toolCall(0, "c-a", "slow", '{"id":"a"}'),
        toolCall(1, "c-b", "slow", '{"id":"b"}'),
        finish("tool_calls"),
      ])
      .push([text("done"), finish("stop")]);
    const events = await collect(
      runAgent({
        gateway,
        model: "test-model",
        messages: [{ role: "user", content: "go" }],
        runtime: runtime([slow]),
        signal: ctx.signal,
      }),
    );
    // Both start before either ends: they overlap.
    expect(order.slice(0, 2).sort()).toEqual(["start:a", "start:b"]);
    const ends = events.filter((event): event is Extract<AgentEvent, { type: "tool_end" }> => event.type === "tool_end");
    expect(ends.map((event) => event.callId)).toEqual(["c-a", "c-b"]);
    expect(turnEnd(events).reason).toBe("complete");
  });

  it("attaches tool images as a user message after all tool results", async () => {
    const imageSpec = echoSpec("read_image_like", {
      execute: () => ({
        ok: true,
        output: "Loaded image",
        images: [{ dataUrl: "data:image/png;base64,AAAA", detail: "low" }],
      }),
    });
    const gateway = new FakeGateway()
      .push([toolCall(0, "img", "read_image_like", "{}"), finish("tool_calls")])
      .push([text("I see it"), finish("stop")]);
    const events = await collect(
      runAgent({
        gateway,
        model: "test-model",
        messages: [{ role: "user", content: "look" }],
        runtime: runtime([imageSpec]),
        signal: ctx.signal,
      }),
    );
    expect(turnEnd(events).reason).toBe("complete");
    const second = gateway.requests[1]!;
    const lastTwo = second.messages.slice(-2);
    expect(lastTwo[0]!.role).toBe("tool");
    expect(lastTwo[1]!.role).toBe("user");
    expect(Array.isArray(lastTwo[1]!.content)).toBe(true);
  });

  it("emits a notice and an empty assistant message for an empty answer", async () => {
    const gateway = new FakeGateway().push([finish("stop")]);
    const events = await collect(
      runAgent({
        gateway,
        model: "test-model",
        messages: [{ role: "user", content: "go" }],
        runtime: runtime(),
        signal: ctx.signal,
      }),
    );
    expect(events).toContainEqual({ type: "notice", text: EMPTY_ANSWER_NOTICE, level: "warning" });
    const end = turnEnd(events);
    expect(end.reason).toBe("complete");
    expect(end.messages.at(-1)).toEqual({ role: "assistant", content: "" });
  });

  describe("automatic compaction (DSH-style)", () => {
    const smallContext = {
      windowTokens: 2_000,
      outputTokens: 200,
      headroomTokens: 0,
      thresholdRatio: 0.8,
      retainRatio: 0.16,
    };
    const summary = (value = "Short summary of earlier work."): ScriptStep => [text(value), finish("stop")];

    function longConversation(turns: number): ModelMessage[] {
      const messages: ModelMessage[] = [{ role: "system", content: "sys" }];
      for (let index = 0; index < turns; index += 1) {
        messages.push({ role: "user", content: `user turn ${index}: ${"detail ".repeat(60)}` });
        messages.push({
          role: "assistant",
          content: null,
          tool_calls: [{ id: `call-${index}`, type: "function", function: { name: "echo", arguments: "{}" } }],
        });
        messages.push({ role: "tool", tool_call_id: `call-${index}`, content: `result ${index}: ${"line ".repeat(40)}` });
        messages.push({ role: "assistant", content: `answer ${index}: ${"result ".repeat(60)}` });
      }
      messages.push({ role: "user", content: "current question" });
      return messages;
    }

    it("compacts under pressure before the request instead of silently dropping history", async () => {
      // 5 turns sit just over the small budget so one compaction pass relieves
      // the pressure (the loop retries a second pass only if still over).
      const messages = longConversation(5);
      const snapshot = JSON.stringify(messages);
      const gateway = new FakeGateway().push(summary(), [text("Done."), finish("stop")]);
      const events = await collect(
        runAgent({
          gateway,
          model: "test-model",
          messages,
          runtime: runtime(),
          signal: ctx.signal,
          context: smallContext,
          autoCompact: true,
        }),
      );
      const compacted = events.find((event): event is Extract<AgentEvent, { type: "compacted" }> => event.type === "compacted");
      expect(compacted).toMatchObject({ trigger: "pressure", prunedToolResults: 0 });
      expect(compacted!.compactedTurns).toBeGreaterThan(0);
      expect(compacted!.savedTokens).toBeGreaterThan(0);
      // Summarization calls carry no tools; the actual step then receives the
      // checkpoint instead of raw old history (a second compaction attempt may
      // run while pressure remains, as configured by autoCompactRetries).
      const summaryRequests = gateway.requests.filter((request) => request.tools === undefined);
      expect(summaryRequests.length).toBeGreaterThanOrEqual(1);
      expect(gateway.requests[0]!.tools).toBeUndefined();
      const requestMessages = gateway.requests.at(-1)!.messages;
      expect(gateway.requests.at(-1)!.tools).toBeDefined();
      expect(requestMessages[1]?.role).toBe("user");
      expect(String(requestMessages[1]?.content).startsWith(COMPACTION_HEADING)).toBe(true);
      expect(requestMessages.length).toBeLessThan(messages.length);
      expect(turnEnd(events).reason).toBe("complete");
      expect(String(turnEnd(events).messages[1]?.content).startsWith(COMPACTION_HEADING)).toBe(true);
      // The caller's list is never mutated.
      expect(JSON.stringify(messages)).toBe(snapshot);
    });

    it("prunes oversized tool results first and skips summarization when that relieves pressure", async () => {
      const huge = "x".repeat(24_000);
      const messages: ModelMessage[] = [
        { role: "system", content: "sys" },
        { role: "user", content: "read the log" },
        {
          role: "assistant",
          content: null,
          tool_calls: [{ id: "call-1", type: "function", function: { name: "echo", arguments: "{}" } }],
        },
        { role: "tool", tool_call_id: "call-1", content: huge },
        { role: "user", content: "what next?" },
      ];
      const gateway = new FakeGateway().push([text("Done."), finish("stop")]);
      const events = await collect(
        runAgent({
          gateway,
          model: "test-model",
          messages,
          runtime: runtime(),
          signal: ctx.signal,
          context: {
            windowTokens: 6_000,
            outputTokens: 200,
            headroomTokens: 0,
            thresholdRatio: 0.8,
            retainRatio: 0.16,
          },
          autoCompact: true,
        }),
      );
      const compacted = events.find((event): event is Extract<AgentEvent, { type: "compacted" }> => event.type === "compacted");
      expect(compacted).toMatchObject({
        trigger: "pressure",
        compactedTurns: 0,
        prunedToolResults: 1,
      });
      // No summarization call: the pruned request fits the budget.
      expect(gateway.requests).toHaveLength(1);
      const toolMessage = gateway.requests[0]!.messages.find((message) => message.role === "tool");
      expect(String(toolMessage?.content)).toContain(OMITTED_SUFFIX);
      expect(turnEnd(events).reason).toBe("complete");
    });

    it("recovers from a context-overflow rejection by compacting and retrying once", async () => {
      const messages = longConversation(8);
      const gateway = new FakeGateway()
        .push(() => {
          throw new ApiError("context window exceeded", { status: 400, contextOverflow: true });
        })
        .push(summary("Condensed history."))
        .push([text("Recovered."), finish("stop")]);
      const events = await collect(
        runAgent({
          gateway,
          model: "test-model",
          messages,
          runtime: runtime(),
          signal: ctx.signal,
          autoCompact: true,
        }),
      );
      const compacted = events.find((event): event is Extract<AgentEvent, { type: "compacted" }> => event.type === "compacted");
      expect(compacted).toMatchObject({ trigger: "overflow" });
      expect(compacted!.compactedTurns).toBeGreaterThan(0);
      expect(gateway.requests).toHaveLength(3);
      expect(gateway.requests[1]!.tools).toBeUndefined();
      expect(gateway.requests[2]!.tools).toBeDefined();
      const retried = gateway.requests[2]!.messages;
      expect(String(retried[1]?.content).startsWith(COMPACTION_HEADING)).toBe(true);
      const end = turnEnd(events);
      expect(end.reason).toBe("complete");
      expect(String(end.messages[1]?.content).startsWith(COMPACTION_HEADING)).toBe(true);
    });

    it("falls back to the aggressive refit when there is no compactable history", async () => {
      const gateway = new FakeGateway()
        .push(() => {
          throw new ApiError("context window exceeded", { status: 400, contextOverflow: true });
        })
        .push(() => {
          throw new ApiError("context window exceeded", { status: 400, contextOverflow: true });
        });
      const events = await collect(
        runAgent({
          gateway,
          model: "test-model",
          messages: [{ role: "user", content: "go" }],
          runtime: runtime(),
          signal: ctx.signal,
          autoCompact: true,
        }),
      );
      expect(events.some((event) => event.type === "compacted")).toBe(false);
      expect(gateway.requests).toHaveLength(2);
      expect(turnEnd(events).reason).toBe("overflow");
    });

    it("does nothing when autoCompact is disabled", async () => {
      const messages = longConversation(8);
      const gateway = new FakeGateway().push([text("Done."), finish("stop")]);
      const events = await collect(
        runAgent({
          gateway,
          model: "test-model",
          messages,
          runtime: runtime(),
          signal: ctx.signal,
          context: smallContext,
          autoCompact: false,
        }),
      );
      expect(events.some((event) => event.type === "compacted")).toBe(false);
      // Only the main request ran; fitMessages trimmed the history in memory.
      expect(gateway.requests).toHaveLength(1);
      expect(turnEnd(events).reason).toBe("complete");
    });

    it("continues the turn when the summarization request fails", async () => {
      const messages = longConversation(8);
      const gateway = new FakeGateway()
        .push(() => {
          throw new ApiError("summarizer unavailable", { status: 503, retryable: true });
        })
        .push([text("Done anyway."), finish("stop")]);
      const events = await collect(
        runAgent({
          gateway,
          model: "test-model",
          messages,
          runtime: runtime(),
          signal: ctx.signal,
          context: smallContext,
          autoCompact: true,
        }),
      );
      expect(events.some((event) => event.type === "compacted")).toBe(false);
      expect(gateway.requests).toHaveLength(2);
      expect(gateway.requests[0]!.tools).toBeUndefined();
      expect(turnEnd(events).reason).toBe("complete");
    });
  });

  it("forwards usage events", async () => {
    const gateway = new FakeGateway().push([
      text("hi"),
      { type: "usage", usage: { promptTokens: 10, completionTokens: 2, totalTokens: 12 } },
      finish("stop"),
    ]);
    const events = await collect(
      runAgent({
        gateway,
        model: "test-model",
        messages: [{ role: "user", content: "go" }],
        runtime: runtime(),
        signal: ctx.signal,
      }),
    );
    expect(events.some((event) => event.type === "usage" && event.usage.totalTokens === 12)).toBe(true);
  });
});
