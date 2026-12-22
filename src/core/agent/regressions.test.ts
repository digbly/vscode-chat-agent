/**
 * Focused regression tests for review fixes in the agent core and tools:
 * approval bypasses, search globs and runaway regexes, read paging limits,
 * CRLF edits, cancelled tool execution, repeat-guard resets and spill pruning.
 */

import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  ApprovalGate,
  approvalReasonFor,
  isRisky,
  isUninspectable,
  reachesOutsideProject,
} from "./approval";
import { BUILTIN_TOOLS } from "./tools";
import { resolveShell } from "./shell";
import { createToolRuntime } from "./toolRuntime";
import { finalizeToolOutput, pruneOldSpills, resolveSpillDir } from "./toolOutput";
import type { ToolContext, ToolOutcome } from "./types";

describe("approval gate hardening", () => {
  const root = "/work/project";

  it("asks for shell syntax that hid outside paths or destructive commands", () => {
    const riskyCases = [
      'echo hi\nrm -rf dist',
      "git -C . push --force origin main",
      "git -C . reset --hard",
      "timeout 5 rm -rf dist",
      "echo hi && rm -rf dist",
      "xargs rm -rf",
      "del /s /q dist",
    ];
    for (const command of riskyCases) {
      expect(isRisky(command), command).toBe(true);
    }
    const outsideCases = [
      'cat "/tmp/secret file"',
      "curl -o/tmp/out https://example.com",
      "env FOO=/tmp/x touch y",
      "cat ~root/.bashrc",
      "echo %TEMP%\\x",
      "cp ./a /tmp/b",
    ];
    for (const command of outsideCases) {
      expect(reachesOutsideProject(command, root, root), command).toBe(true);
    }
  });

  it("asks instead of assuming safe for constructs it cannot inspect", () => {
    for (const command of [
      "cmd /c del /s /q dist",
      `bash -c "cat /etc/passwd"`,
      `sh -c 'cd /tmp && cat secret'`,
      `python3 -c "import os; os.remove('/etc/hosts')"`,
      "node -e \"require('fs').writeFileSync('/tmp/x','y')\"",
      'eval "rm -rf /tmp/x"',
      "echo $(pwd)",
      "echo `whoami`",
      "cat <<EOF\nhello\nEOF",
      "echo 'unterminated",
      "cmd /c dir",
    ]) {
      expect(isUninspectable(command), command).toBe(true);
      const reason = approvalReasonFor(command, root, root);
      expect(reason?.reason, command).toContain("uninspectable_command");
    }
    // Ordinary commands still run without a prompt.
    expect(approvalReasonFor("ls src && cat src/a.ts", root, root)).toBeNull();
    expect(approvalReasonFor("node scripts/build.js", root, root)).toBeNull();
    expect(approvalReasonFor("git status", root, root)).toBeNull();
  });
});

describe("core tool regressions", () => {
  let root: string;
  let storage: string;
  let jobs: import("./jobs").JobRegistry;
  let ctx: ToolContext;

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "digbly-reg-"));
    storage = await mkdtemp(path.join(tmpdir(), "digbly-reg-store-"));
    const { JobRegistry } = await import("./jobs");
    const { ImageBudget } = await import("./imageBudget");
    jobs = new JobRegistry();
    ctx = {
      workspaceRoot: root,
      mode: "workspace_write",
      signal: new AbortController().signal,
      jobs,
      approvals: new ApprovalGate(),
      imageBudget: new ImageBudget(),
      todos: [],
      vision: true,
      allowPrivateFetch: false,
      storageDir: storage,
      requestApproval: async () => "allow_once",
      askUser: async () => ({ answer: "", skipped: true }),
      progress: () => undefined,
    };
  });

  afterEach(async () => {
    await jobs.dispose().catch(() => undefined);
    await rm(root, { recursive: true, force: true });
    await rm(storage, { recursive: true, force: true });
  });

  async function call(name: string, args: Record<string, unknown>, target: ToolContext = ctx): Promise<ToolOutcome> {
    const rt = createToolRuntime({ specs: BUILTIN_TOOLS, ctx: target });
    return rt.execute(name, JSON.stringify(args), { callId: "c1", progress: () => undefined });
  }

  it("caps read to 2,000 lines even with an explicit end_line", async () => {
    const lines = Array.from({ length: 2_500 }, (_, index) => `line ${index + 1}`).join("\n");
    await writeFile(path.join(root, "long.txt"), lines, "utf8");
    const result = await call("read", { path: "long.txt", start_line: 1, end_line: 2_500 });
    expect(result.ok).toBe(true);
    expect(result.output).toContain("lines 1-2000 of 2500");
    expect(result.output).toContain("call again with start_line=2001");
    expect(result.output).not.toContain("line 2001\t");
  });

  it("applies an edit copied from read output to a CRLF file and keeps CRLF", async () => {
    await writeFile(path.join(root, "crlf.ts"), "const a = 1;\r\nconst b = 2;\r\n", "utf8");
    const result = await call("edit", {
      path: "crlf.ts",
      old_string: "const a = 1;\nconst b = 2;",
      new_string: "const a = 1;\nconst c = 3;",
    });
    expect(result.ok).toBe(true);
    expect(await readFile(path.join(root, "crlf.ts"), "utf8")).toBe("const a = 1;\r\nconst c = 3;\r\n");
  });

  it("supports brace and path globs in grep include filters", async () => {
    await mkdir(path.join(root, "src"), { recursive: true });
    await writeFile(path.join(root, "src", "a.ts"), "// TODO alpha\n", "utf8");
    await writeFile(path.join(root, "src", "b.tsx"), "// TODO beta\n", "utf8");
    await writeFile(path.join(root, "other.js"), "// TODO gamma\n", "utf8");
    const brace = await call("grep", { pattern: "TODO", include: "*.{ts,tsx}" });
    expect(brace.ok).toBe(true);
    expect(brace.output).toContain("src/a.ts:1");
    expect(brace.output).toContain("src/b.tsx:1");
    expect(brace.output).not.toContain("other.js");
    const scoped = await call("grep", { pattern: "TODO", include: "src/**/*.ts" });
    expect(scoped.ok).toBe(true);
    expect(scoped.output).toContain("src/a.ts:1");
    expect(scoped.output).not.toContain("src/b.tsx");
  });

  it("stops a pathological grep regex within the time budget", async () => {
    await writeFile(path.join(root, "evil.txt"), `${"a".repeat(34)}!\n`, "utf8");
    const started = Date.now();
    const result = await call("grep", { pattern: "^(a+)+$" });
    expect(Date.now() - started).toBeLessThan(8_000);
    expect(result.ok).toBe(false);
    expect(result.output).toMatch(/took too long/);
  });

  it("does not start a background job when the turn is already aborted", async () => {
    const abort = new AbortController();
    abort.abort();
    const marker = path.join(root, "marker.txt");
    const result = await call(
      "bash",
      { command: `touch "${marker}"`, run_in_background: true },
      { ...ctx, signal: abort.signal },
    );
    expect(result.ok).toBe(false);
    expect(result.output).toContain("stopped");
    expect(jobs.list()).toHaveLength(0);
    await expect(readFile(marker, "utf8")).rejects.toThrow();
  });

  it("only write/edit reset the repeat guard, not bash", () => {
    const byName = new Map(BUILTIN_TOOLS.map((tool) => [tool.name, tool]));
    expect(byName.get("write")?.write).toBe(true);
    expect(byName.get("edit")?.write).toBe(true);
    expect(byName.get("bash")?.write).not.toBe(true);
  });

  it("prunes spill files older than the retention window", async () => {
    const spillDir = resolveSpillDir(storage);
    await mkdir(spillDir, { recursive: true });
    const oldFile = path.join(spillDir, "old.txt");
    const freshFile = path.join(spillDir, "fresh.txt");
    await writeFile(oldFile, "old", "utf8");
    await writeFile(freshFile, "fresh", "utf8");
    const past = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
    await utimes(oldFile, past, past);
    await pruneOldSpills(spillDir);
    await expect(readFile(oldFile, "utf8")).rejects.toThrow();
    expect(await readFile(freshFile, "utf8")).toBe("fresh");
    // Oversized output still spills and stays bounded for the model.
    const large = "x".repeat(30_000);
    const final = await finalizeToolOutput("bash", { ok: true, output: large }, { spillDir });
    expect(final.output.length).toBeLessThan(large.length);
    expect(final.spillPath).toBeTruthy();
  });

  it("resolves one shell consistently for foreground, background and prompt", () => {
    expect(resolveShell("linux", { SHELL: "/usr/bin/zsh" })).toBe("/usr/bin/zsh");
    expect(resolveShell("linux", { SHELL: "" })).toBe("/bin/bash");
    expect(resolveShell("win32", {})).toBe("cmd.exe");
  });
});
