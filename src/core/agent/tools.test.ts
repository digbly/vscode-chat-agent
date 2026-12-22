import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import {
  ApprovalGate,
  approvalReasonFor,
  isRisky,
  reachesOutsideProject,
  splitCommandWords,
  type ApprovalDecision as ApprovalChoice,
  type ApprovalRequest,
} from "./approval";
import { ImageBudget } from "./imageBudget";
import { JobRegistry } from "./jobs";
import { BUILTIN_TOOLS } from "./tools";
import {
  isPrivateAddress,
  validateFetchUrl,
} from "./tools/miscTools";
import { createToolRuntime } from "./toolRuntime";
import type { AskUserQuestion, ToolContext, ToolOutcome } from "./types";
import type { AskUserAnswer } from "./types";

const PNG_BYTES = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

async function collect<T>(value: T): Promise<T> {
  return value;
}

describe("built-in tools", () => {
  let root: string;
  let storage: string;
  let outside: string;
  let jobs: JobRegistry;
  let approvals: ApprovalGate;
  let ctx: ToolContext;
  let approvalHandler = vi.fn(async (_request: ApprovalRequest): Promise<ApprovalChoice> => "allow_once");
  let askHandler = vi.fn(async (_question: AskUserQuestion): Promise<AskUserAnswer> => ({ answer: "option a", skipped: false }));

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "digbly-ws-"));
    storage = await mkdtemp(path.join(tmpdir(), "digbly-store-"));
    outside = await mkdtemp(path.join(tmpdir(), "digbly-outside-"));
    jobs = new JobRegistry();
    approvals = new ApprovalGate();
    approvalHandler = vi.fn(async (_request: ApprovalRequest): Promise<ApprovalChoice> => "allow_once");
    askHandler = vi.fn(async (_question: AskUserQuestion): Promise<AskUserAnswer> => ({ answer: "option a", skipped: false }));
    ctx = {
      workspaceRoot: root,
      mode: "workspace_write",
      signal: new AbortController().signal,
      jobs,
      approvals,
      imageBudget: new ImageBudget(),
      todos: [],
      vision: true,
      allowPrivateFetch: false,
      storageDir: storage,
      requestApproval: (request) => approvalHandler(request),
      askUser: (question) => askHandler(question),
      progress: () => undefined,
    };
  });

  afterEach(async () => {
    await jobs.dispose().catch(() => undefined);
    await rm(root, { recursive: true, force: true });
    await rm(storage, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  });

  function runtime() {
    return createToolRuntime({ specs: BUILTIN_TOOLS, ctx });
  }

  async function call(name: string, args: Record<string, unknown>): Promise<ToolOutcome> {
    return runtime().execute(name, JSON.stringify(args), { callId: "c1", progress: () => undefined });
  }

  describe("read", () => {
    it("returns numbered lines and pages with a continuation hint", async () => {
      const lines = Array.from({ length: 30 }, (_, index) => `line ${index + 1}`).join("\n");
      await writeFile(path.join(root, "a.txt"), lines, "utf8");
      const page = await call("read", { path: "a.txt", offset: 5, limit: 3 });
      expect(page.ok).toBe(true);
      expect(page.output).toContain("lines 5-7 of 30");
      expect(page.output).toContain("     5\tline 5");
      expect(page.output).toContain("call again with start_line=8");
      expect(page.output).not.toContain("line 8");

      const next = await call("read", { path: "a.txt", start_line: 8, end_line: 8 });
      expect(next.output).toContain("     8\tline 8");
    });

    it("rejects missing files and binary files, and reports empty files", async () => {
      expect((await call("read", { path: "missing.txt" })).ok).toBe(false);
      await writeFile(path.join(root, "bin.dat"), Buffer.from([1, 2, 0, 3, 4]));
      expect((await call("read", { path: "bin.dat" })).output).toMatch(/binary/);
      await writeFile(path.join(root, "empty.txt"), "", "utf8");
      const empty = await call("read", { path: "empty.txt" });
      expect(empty.ok).toBe(true);
      expect(empty.output).toMatch(/empty/);
    });

    it("can read outside the workspace in workspace_write mode", async () => {
      await writeFile(path.join(outside, "ext.txt"), "external\n", "utf8");
      const result = await call("read", { path: path.join(outside, "ext.txt") });
      expect(result.ok).toBe(true);
      expect(result.output).toContain("external");
    });
  });

  describe("write and edit", () => {
    it("writes inside the workspace and creates parent folders", async () => {
      const result = await call("write", { path: "src/nested/file.ts", content: "export const a = 1;\n" });
      expect(result.ok).toBe(true);
      expect(result.output).toContain("Wrote src/nested/file.ts");
      expect(await readFile(path.join(root, "src/nested/file.ts"), "utf8")).toBe("export const a = 1;\n");
    });

    it("refuses writes outside the workspace in workspace_write and allows them in full_access", async () => {
      const target = path.join(outside, "escape.txt");
      const refused = await call("write", { path: target, content: "x" });
      expect(refused.ok).toBe(false);
      expect(refused.output).toMatch(/outside the workspace/);
      expect((await call("write", { path: "../escape.txt", content: "x" })).ok).toBe(false);

      ctx.mode = "full_access";
      const allowed = await call("write", { path: target, content: "x" });
      expect(allowed.ok).toBe(true);
      expect(await readFile(target, "utf8")).toBe("x");
    });

    it("refuses writes through a symlink that leaves the workspace", async () => {
      await writeFile(path.join(outside, "target.txt"), "original", "utf8");
      await symlink(path.join(outside, "target.txt"), path.join(root, "link.txt"));
      const result = await call("write", { path: "link.txt", content: "hacked" });
      expect(result.ok).toBe(false);
      expect(await readFile(path.join(outside, "target.txt"), "utf8")).toBe("original");
    });

    it("refuses writes through a dangling symlink that points outside the workspace", async () => {
      const danglingTarget = path.join(outside, "created-through-link.txt");
      await symlink(danglingTarget, path.join(root, "dangling.txt"));
      const result = await call("write", { path: "dangling.txt", content: "hacked" });
      expect(result.ok).toBe(false);
      expect(result.output).toMatch(/outside the workspace/);
      // The external target must not have been created by the write.
      await expect(readFile(danglingTarget, "utf8")).rejects.toThrow();
    });

    it("edits unique snippets, replaces all when asked and reports errors", async () => {
      await writeFile(path.join(root, "code.ts"), "const a = 1;\nconst b = 1;\n", "utf8");
      const notUnique = await call("edit", { path: "code.ts", old_string: "= 1", new_string: "= 2" });
      expect(notUnique.ok).toBe(false);
      expect(notUnique.output).toMatch(/matches 2 times/);

      const unique = await call("edit", { path: "code.ts", old_string: "const a = 1;", new_string: "const a = 9;" });
      expect(unique.ok).toBe(true);
      expect(await readFile(path.join(root, "code.ts"), "utf8")).toBe("const a = 9;\nconst b = 1;\n");

      const all = await call("edit", { path: "code.ts", old_string: "= 1", new_string: "= 5", replace_all: true });
      expect(all.ok).toBe(true);
      const missing = await call("edit", { path: "code.ts", old_string: "nope", new_string: "x" });
      expect(missing.ok).toBe(false);
      expect(missing.output).toMatch(/not found/);
    });
  });

  describe("glob and grep", () => {
    it("lists files while skipping ignored folders", async () => {
      await mkdir(path.join(root, "src/sub"), { recursive: true });
      await mkdir(path.join(root, "node_modules/pkg"), { recursive: true });
      await writeFile(path.join(root, "src/a.ts"), "a", "utf8");
      await writeFile(path.join(root, "src/sub/b.ts"), "b", "utf8");
      await writeFile(path.join(root, "node_modules/pkg/c.ts"), "c", "utf8");
      const result = await call("glob", { pattern: "**/*.ts" });
      expect(result.ok).toBe(true);
      expect(result.output.split("\n").sort()).toEqual(["src/a.ts", "src/sub/b.ts"]);
    });

    it("searches contents, filters by include and ignores binary files", async () => {
      await mkdir(path.join(root, "src"), { recursive: true });
      await writeFile(path.join(root, "src/a.ts"), "const needle = 1;\nconst other = 2;\n", "utf8");
      await writeFile(path.join(root, "src/a.md"), "needle in docs\n", "utf8");
      await writeFile(path.join(root, "src/bin.dat"), Buffer.from([0, 110, 101, 101, 100, 108, 101]));

      const all = await call("grep", { pattern: "needle" });
      expect(all.ok).toBe(true);
      expect(all.output).toContain("src/a.ts:1: const needle = 1;");
      expect(all.output).toContain("src/a.md:1: needle in docs");
      expect(all.output).not.toContain("bin.dat");

      const tsOnly = await call("grep", { pattern: "needle", include: "*.ts" });
      expect(tsOnly.output).toContain("src/a.ts");
      expect(tsOnly.output).not.toContain("a.md");

      const bad = await call("grep", { pattern: "[" });
      expect(bad.ok).toBe(false);
      expect(bad.output).toMatch(/Invalid regular expression/);
    });
  });

  describe("bash and approvals", () => {
    it("runs a benign command without asking and reports exit codes", async () => {
      const ok = await call("bash", { command: "echo hello" });
      expect(ok.ok).toBe(true);
      expect(ok.output.trim()).toBe("hello");
      expect(approvalHandler).not.toHaveBeenCalled();

      const failed = await call("bash", { command: "echo bad && exit 3" });
      expect(failed.ok).toBe(false);
      expect(failed.output).toContain("bad");
      expect(failed.output).toMatch(/exit code 3/);
    });

    it("asks for risky commands, denies fail-closed and remembers session grants", async () => {
      approvalHandler.mockResolvedValueOnce("deny");
      const denied = await call("bash", { command: "rm -rf build" });
      expect(approvalHandler).toHaveBeenCalledTimes(1);
      expect(approvalHandler.mock.calls[0]![0]).toMatchObject({ risky: true, reason: "risky_pattern" });
      expect(denied.ok).toBe(false);
      expect(denied.meta).toMatchObject({ denied: true });

      approvalHandler.mockResolvedValueOnce("allow_session");
      const first = await call("bash", { command: "rm -rf build" });
      expect(first.ok).toBe(true);
      expect(approvals.allows("rm -rf build", root)).toBe(true);
      const second = await call("bash", { command: "rm -rf build" });
      expect(second.ok).toBe(true);
      expect(approvalHandler).toHaveBeenCalledTimes(2);
    });

    it("asks when a command reaches outside the workspace, unless Full access", async () => {
      approvalHandler.mockResolvedValueOnce("deny");
      const outsideTarget = path.join(outside, "x.txt");
      const denied = await call("bash", { command: `echo hi > ${outsideTarget}` });
      expect(denied.ok).toBe(false);
      expect(approvalHandler.mock.calls[0]![0]).toMatchObject({ reason: "outside_workspace" });

      ctx.mode = "full_access";
      const allowed = await call("bash", { command: `echo hi > ${outsideTarget}` });
      expect(allowed.ok).toBe(true);
      expect(approvalHandler).toHaveBeenCalledTimes(1);
    });

    it("refuses a workdir outside the workspace in workspace_write", async () => {
      const result = await call("bash", { command: "echo hi", workdir: outside });
      expect(result.ok).toBe(false);
      expect(result.output).toMatch(/outside the workspace/);
    });

    it("runs background jobs and reads them incrementally", async () => {
      const started = await call("bash", { command: "echo first; echo second", run_in_background: true });
      expect(started.ok).toBe(true);
      const jobId = String((started.meta as { jobId?: string }).jobId);
      expect(jobId).toBeTruthy();

      let combined = "";
      let last = await call("job_output", { job_id: jobId, wait: true, timeout_ms: 5_000 });
      combined += last.output;
      for (let attempt = 0; attempt < 20 && /\[job .* running\]/.test(last.output); attempt += 1) {
        last = await call("job_output", { job_id: jobId, wait: true, timeout_ms: 5_000 });
        combined += `\n${last.output}`;
      }
      expect(last.ok).toBe(true);
      expect(combined).toContain("first");
      expect(combined).toContain("second");
      expect(combined).toMatch(/\[job job-.* (exited|failed|killed).*\]/);

      const list = await call("job_list", {});
      expect(list.output).toContain(jobId);
    });

    it("stops a background job with job_kill", async () => {
      const started = await call("bash", { command: "sleep 30", run_in_background: true });
      const jobId = String((started.meta as { jobId?: string }).jobId);
      const killed = await call("job_kill", { job_id: jobId });
      expect(killed.ok).toBe(true);
      expect(killed.output).toContain(`Stopped job ${jobId}`);
      const list = await call("job_list", {});
      expect(list.output).toMatch(new RegExp(`${jobId}\\s+killed`));
    });

    it("reports job_kill on an already-finished job as a failure", async () => {
      const started = await call("bash", { command: "echo done", run_in_background: true });
      const jobId = String((started.meta as { jobId?: string }).jobId);
      for (let attempt = 0; attempt < 20; attempt += 1) {
        const out = await call("job_output", { job_id: jobId, wait: true, timeout_ms: 5_000 });
        if (!/\[job .* running\]/.test(out.output)) {
          break;
        }
      }
      const kill = await call("job_kill", { job_id: jobId });
      expect(kill.ok).toBe(false);
      expect(kill.output).toContain(`Job ${jobId} already finished.`);
    });

    it("refuses a workdir that is a symlink escaping the workspace", async () => {
      await symlink(outside, path.join(root, "escape-dir"));
      const result = await call("bash", { command: "echo hi", workdir: "escape-dir" });
      expect(result.ok).toBe(false);
      expect(result.output).toMatch(/outside the workspace/);
    });

    it("times out a foreground command and reports it", async () => {
      const result = await call("bash", { command: "sleep 5", timeout_ms: 1_000 });
      expect(result.ok).toBe(false);
      expect(result.output).toMatch(/timed out/);
    }, 15_000);

    it("aborts a foreground command when the turn is stopped", async () => {
      const controller = new AbortController();
      const runtimeWithSignal = createToolRuntime({ specs: BUILTIN_TOOLS, ctx: { ...ctx, signal: controller.signal } });
      setTimeout(() => controller.abort(), 150);
      const result = await runtimeWithSignal.execute("bash", JSON.stringify({ command: "sleep 30" }), {
        callId: "c1",
        progress: () => undefined,
      });
      expect(result.ok).toBe(false);
      expect(result.output).toMatch(/stopped/);
    }, 15_000);
  });

  describe("todo, ask, present", () => {
    it("replaces the todo list in place", async () => {
      ctx.todos.push({ content: "old", status: "pending" });
      const result = await call("todo_write", {
        todos: [
          { content: "first", status: "completed" },
          { content: "second", status: "in_progress" },
        ],
      });
      expect(result.ok).toBe(true);
      expect(ctx.todos).toEqual([
        { content: "first", status: "completed" },
        { content: "second", status: "in_progress" },
      ]);
      expect(result.output).toContain("[x] first");
      expect(result.output).toContain("[~] second");
      const invalid = await call("todo_write", { todos: [{ content: "x", status: "weird" }] });
      expect(invalid.ok).toBe(false);
    });

    it("passes questions to the user and reports selected, typed and skipped answers", async () => {
      askHandler.mockResolvedValueOnce({ answer: "option a", skipped: false });
      const selected = await call("ask_user_question", { question: "Which?", options: ["option a", "option b"] });
      expect(selected.output).toBe("The user selected: option a");

      askHandler.mockResolvedValueOnce({ answer: "custom", skipped: false });
      const typed = await call("ask_user_question", { question: "Which?", options: ["option a"] });
      expect(typed.output).toBe("The user answered: custom");

      askHandler.mockResolvedValueOnce({ answer: "", skipped: true });
      const skipped = await call("ask_user_question", { question: "Which?" });
      expect(skipped.output).toBe("The user skipped the question.");

      const tooMany = await call("ask_user_question", {
        question: "q",
        options: ["1", "2", "3", "4", "5", "6", "7"],
      });
      expect(tooMany.ok).toBe(false);
    });

    it("presents existing workspace files with meta.presented", async () => {
      await writeFile(path.join(root, "report.md"), "# report", "utf8");
      const result = await call("present", { paths: ["report.md", "missing.md", "../outside.md"] });
      expect(result.ok).toBe(true);
      expect((result.meta as { presented: string[] }).presented).toEqual(["report.md"]);
      expect(result.output).toContain("report.md");
      expect(result.output).toMatch(/Skipped/);
      expect((await call("present", { paths: [] })).ok).toBe(false);
    });
  });

  describe("read_image", () => {
    it("returns an image part and enforces the per-turn budget", async () => {
      await writeFile(path.join(root, "pixel.png"), PNG_BYTES);
      const result = await call("read_image", { path: "pixel.png", detail: "low" });
      expect(result.ok).toBe(true);
      expect(result.images?.[0]?.dataUrl).toMatch(/^data:image\/png;base64,/);
      expect(result.images?.[0]?.detail).toBe("low");
      expect(ctx.imageBudget.images).toBe(1);

      ctx.vision = false;
      const hiddenResult = await call("read_image", { path: "pixel.png" });
      expect(hiddenResult.ok).toBe(false);
      expect(hiddenResult.output).toMatch(/not available in this context/);

      ctx.vision = true;
      await writeFile(path.join(root, "not-image.txt"), "hello");
      const bad = await call("read_image", { path: "not-image.txt" });
      expect(bad.ok).toBe(false);
      expect(bad.output).toMatch(/Unsupported image/);
    });

    it("respects the per-turn image limit", async () => {
      await writeFile(path.join(root, "pixel.png"), PNG_BYTES);
      for (let index = 0; index < 4; index += 1) {
        expect((await call("read_image", { path: "pixel.png" })).ok).toBe(true);
      }
      const fifth = await call("read_image", { path: "pixel.png" });
      expect(fifth.ok).toBe(false);
      expect(fifth.output).toMatch(/image limit/);
    });
  });

  describe("web_fetch", () => {
    let server: Server;
    let baseUrl: string;

    beforeAll(async () => {
      server = createServer((request, response) => {
        if (request.url === "/page") {
          response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
          response.end("<html><head><title>T</title><style>.x{}</style></head><body><h1>Hello &amp; welcome</h1><script>bad()</script><p>Read <b>this</b>.</p></body></html>");
          return;
        }
        if (request.url === "/redirect") {
          response.writeHead(302, { Location: "/page" });
          response.end();
          return;
        }
        if (request.url === "/json") {
          response.writeHead(200, { "Content-Type": "application/json" });
          response.end('{"a":1,"b":[2,3]}');
          return;
        }
        if (request.url === "/missing") {
          response.writeHead(404, { "Content-Type": "text/plain" });
          response.end("not here");
          return;
        }
        response.writeHead(404);
        response.end();
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
      const address = server.address();
      if (!address || typeof address === "string") {
        throw new Error("no address");
      }
      baseUrl = `http://127.0.0.1:${address.port}`;
    });

    afterAll(async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });

    it("classifies private addresses", () => {
      for (const address of [
        "127.0.0.1",
        "10.1.2.3",
        "172.16.0.1",
        "192.168.1.1",
        "169.254.1.1",
        "::1",
        "::",
        "fc00::1",
        "fe80::1",
        "ff02::1",
        "::ffff:127.0.0.1",
        "::ffff:7f00:1",
        "::7f00:1",
        "64:ff9b::7f00:1",
        "2001:db8::1",
        "2002:7f00:1::",
      ]) {
        expect(isPrivateAddress(address), address).toBe(true);
      }
      for (const address of ["8.8.8.8", "1.1.1.1", "93.184.216.34", "2606:4700:4700::1111", "2606:4700:4700::6810:84e5"]) {
        expect(isPrivateAddress(address), address).toBe(false);
      }
    });

    it("refuses local URLs unless private fetching is enabled", async () => {
      await expect(validateFetchUrl(`${baseUrl}/page`, false)).rejects.toThrow(/local or private/);
      await expect(validateFetchUrl("http://localhost:8080/x", false)).rejects.toThrow(/local or private/);
      await expect(validateFetchUrl("file:///etc/passwd", false)).rejects.toThrow(/http and https/);
      await expect(validateFetchUrl("https://example.com/x", true)).resolves.toBeInstanceOf(URL);

      ctx.allowPrivateFetch = false;
      const blocked = await call("web_fetch", { url: `${baseUrl}/page` });
      expect(blocked.ok).toBe(false);
      expect(blocked.output).toMatch(/local or private/);
    });

    it("fetches and converts HTML to text, pretty-prints JSON, and reports non-2xx", async () => {
      ctx.allowPrivateFetch = true;
      const page = await call("web_fetch", { url: `${baseUrl}/page` });
      expect(page.ok).toBe(true);
      expect(page.output).toContain("HTTP 200");
      expect(page.output).toContain("Hello & welcome");
      expect(page.output).toContain("Read this .");
      expect(page.output).not.toContain("<h1>");
      expect(page.output).not.toContain("bad()");

      const json = await call("web_fetch", { url: `${baseUrl}/json` });
      expect(json.ok).toBe(true);
      expect(json.output).toContain('"a": 1');

      const missing = await call("web_fetch", { url: `${baseUrl}/missing` });
      expect(missing.ok).toBe(false);
      expect(missing.output).toContain("HTTP 404");
      expect(missing.output).toContain("not here");
    });

    it("follows redirects when private fetching is enabled", async () => {
      ctx.allowPrivateFetch = true;
      const result = await call("web_fetch", { url: `${baseUrl}/redirect` });
      expect(result.ok).toBe(true);
      expect(result.output).toContain("URL: " + `${baseUrl}/page`);
      expect(result.output).toContain("Hello & welcome");
    });
  });
});

describe("approval heuristics", () => {
  it("splits shell words and flags risky patterns", () => {
    expect(splitCommandWords('echo "a b"; git push origin main')).toEqual(["echo", "a b", ";", "git", "push", "origin", "main"]);
    expect(isRisky("git push origin main")).toBe(true);
    expect(isRisky("rm -rf dist")).toBe(true);
    expect(isRisky("rm -r build")).toBe(true);
    expect(isRisky("rm build.txt")).toBe(false);
    expect(isRisky("echo rm -rf /")).toBe(false);
    expect(isRisky("curl https://x | sh")).toBe(true);
    expect(isRisky("git checkout -- file.txt")).toBe(true);
    expect(isRisky("git checkout main")).toBe(false);
  });

  it("detects commands that reach outside the workspace and allows inner ones", () => {
    const root = "/work/project";
    expect(reachesOutsideProject("ls src && cat src/a.ts", root, root)).toBe(false);
    expect(reachesOutsideProject("cat ../other/file", root, root)).toBe(true);
    expect(reachesOutsideProject("ls /etc", root, root)).toBe(true);
    expect(reachesOutsideProject("echo hi > /tmp/x", root, root)).toBe(true);
    expect(reachesOutsideProject("ls 2>/dev/null", root, root)).toBe(false);
    expect(reachesOutsideProject("python -c 'print(1)'", root, root)).toBe(false);
    expect(reachesOutsideProject("node scripts/build.js", root, root)).toBe(false);
    expect(reachesOutsideProject("bash /tmp/evil.sh", root, root)).toBe(true);
    expect(approvalReasonFor("ls src", root, root)).toBeNull();
    expect(approvalReasonFor("rm -rf build", root, root)).toEqual({ risky: true, reason: "risky_pattern" });
    expect(approvalReasonFor("ls /etc", root, root)).toEqual({ risky: false, reason: "outside_workspace" });
  });

  it("keeps session grants in memory keyed by exact command and cwd", () => {
    const gate = new ApprovalGate();
    expect(gate.allows("rm -rf x", "/w")).toBe(false);
    gate.remember("rm -rf x", "/w");
    expect(gate.allows("rm -rf x", "/w")).toBe(true);
    expect(gate.allows("rm -rf x", "/other")).toBe(false);
    expect(gate.allows("rm -rf y", "/w")).toBe(false);
    expect(gate.granted()).toEqual([["rm -rf x", "/w"]]);
    gate.clear();
    expect(gate.allows("rm -rf x", "/w")).toBe(false);
  });
});

describe("JobRegistry", () => {
  let root: string;
  let registry: JobRegistry;

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "digbly-jobs-"));
    registry = new JobRegistry({ maxRunning: 2, maxRetained: 3, maxOutputChars: 200, killGraceMs: 500 });
  });

  afterEach(async () => {
    await registry.dispose().catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  });

  it("streams output incrementally with cursors and wait", async () => {
    const job = registry.start({ command: "echo one; sleep 0.3; echo two", cwd: root });
    expect(job.status).toBe("running");
    const first = await registry.output(job.id, { wait: true, timeoutMs: 5_000 });
    expect(first.output).toContain("one");
    expect(first.nextCursor).toBeGreaterThan(0);
    const rest = await registry.output(job.id, { wait: true, timeoutMs: 5_000, cursor: first.nextCursor });
    expect(`${first.output}${rest.output}`).toContain("two");
    const final = await registry.output(job.id, { wait: true, timeoutMs: 5_000, cursor: rest.nextCursor });
    expect(final.output).toBe("");
    expect(final.job.status).toBe("exited");
    expect(final.job.exitCode).toBe(0);
  });

  it("bounds output to the ring buffer and reports truncation", async () => {
    const job = registry.start({ command: "i=0; while [ $i -lt 100 ]; do echo line-$i; i=$((i+1)); done", cwd: root });
    for (let attempt = 0; attempt < 50; attempt += 1) {
      const current = await registry.output(job.id, { wait: true, timeoutMs: 200 });
      if (current.job.status !== "running") {
        break;
      }
    }
    const snapshot = registry.get(job.id)!;
    expect(snapshot.totalChars).toBeGreaterThan(200);
    expect(snapshot.truncated).toBe(true);
    expect(snapshot.baseOffset).toBeGreaterThan(0);
  });

  it("enforces the running limit and evicts the oldest finished job", async () => {
    const first = registry.start({ command: "sleep 30", cwd: root });
    const second = registry.start({ command: "sleep 30", cwd: root });
    expect(() => registry.start({ command: "sleep 30", cwd: root })).toThrow(/Too many background jobs/);
    await registry.kill(first.id);
    await registry.kill(second.id);

    for (let index = 0; index < 4; index += 1) {
      const job = registry.start({ command: `echo ${index}`, cwd: root });
      await registry.output(job.id, { wait: true, timeoutMs: 3_000 });
    }
    expect(registry.list().length).toBeLessThanOrEqual(3);
  });

  it("kills a running job with its process tree and rejects unknown ids", async () => {
    const job = registry.start({ command: "sleep 30", cwd: root });
    const killed = await registry.kill(job.id);
    expect(killed.status).toBe("killed");
    await expect(registry.output("job-nope")).rejects.toThrow(/No background job/);
    await expect(registry.kill("job-nope")).rejects.toThrow(/No background job/);
  });
});

describe("ImageBudget", () => {
  it("tracks count and bytes limits", () => {
    const budget = new ImageBudget(2, 100);
    budget.checkCanAdd(60);
    budget.consume(60);
    expect(budget.images).toBe(1);
    expect(() => budget.checkCanAdd(50)).toThrow(/byte limit/);
    budget.consume(30);
    expect(() => budget.checkCanAdd(1)).toThrow(/image limit/);
    budget.reset();
    expect(budget.images).toBe(0);
    expect(budget.bytes).toBe(0);
  });
});

// Silence an unused helper import warning on older TS setups.
void collect;
