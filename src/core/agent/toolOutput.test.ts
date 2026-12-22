import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  MAX_TOOL_OUTPUT_CHARS,
  TOOL_OUTPUT_HEAD_CHARS,
  TOOL_OUTPUT_TAIL_CHARS,
  finalizeToolOutput,
  resolveSpillDir,
  spillFileName,
  stripAnsi,
} from "./toolOutput";

describe("tool output finalizer", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "digbly-toolout-"));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("leaves small output and tool-owned output untouched", async () => {
    const small = { ok: true, output: "hello" };
    expect((await finalizeToolOutput("bash", small, { spillDir: dir })).output).toBe("hello");
    const read = { ok: true, output: "x".repeat(MAX_TOOL_OUTPUT_CHARS + 10) };
    expect((await finalizeToolOutput("read", read, { spillDir: dir })).output).toBe(read.output);
    expect((await finalizeToolOutput("read_image", read, { spillDir: dir })).output).toBe(read.output);
    expect((await finalizeToolOutput("ask_user_question", read, { spillDir: dir })).output).toBe(read.output);
  });

  it("strips ANSI escape sequences", () => {
    expect(stripAnsi("\u001b[31mred\u001b[0m plain")).toBe("red plain");
    expect(stripAnsi("\u001b]0;title\u0007text")).toBe("text");
    expect(stripAnsi("no escapes")).toBe("no escapes");
  });

  it("bounds oversized output with exact omitted count and spills the full text", async () => {
    const full = `START-${"a".repeat(MAX_TOOL_OUTPUT_CHARS)}-END`;
    const result = await finalizeToolOutput("bash", { ok: true, output: full, meta: { exitCode: 0 } }, { spillDir: dir });
    const omitted = full.length - TOOL_OUTPUT_HEAD_CHARS - TOOL_OUTPUT_TAIL_CHARS;
    expect(result.output).toContain(`${omitted} characters omitted`);
    expect(result.output.startsWith(full.slice(0, TOOL_OUTPUT_HEAD_CHARS))).toBe(true);
    expect(result.output.endsWith(full.slice(-TOOL_OUTPUT_TAIL_CHARS))).toBe(true);
    expect(result.meta).toMatchObject({ exitCode: 0, spillPath: result.spillPath });
    const spillPath = resolveSpillDir(dir) === dir ? result.spillPath : result.spillPath;
    expect(spillPath).toBeTruthy();
    expect(await readFile(String(spillPath), "utf8")).toBe(full);
  });

  it("still bounds output when the spill file cannot be written", async () => {
    const blocker = path.join(dir, "blocker");
    await writeFile(blocker, "not a directory", "utf8");
    const full = "b".repeat(MAX_TOOL_OUTPUT_CHARS + 500);
    const result = await finalizeToolOutput("grep", { ok: false, output: full }, { spillDir: path.join(blocker, "sub") });
    expect(result.output.length).toBeLessThan(full.length);
    expect(result.output).toContain("could not be saved to a spill file");
    expect(result.output).toContain("characters omitted");
    expect(result.spillPath).toBeUndefined();
  });

  it("generates safe unique spill filenames", () => {
    const first = spillFileName("../weird tool name");
    const second = spillFileName("../weird tool name");
    expect(first).not.toBe(second);
    expect(first).toMatch(/^[A-Za-z0-9_.-]+\.txt$/);
    expect(first).not.toContain("/");
  });
});
