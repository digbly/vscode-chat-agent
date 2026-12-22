import { describe, expect, it } from "vitest";

import { buildSystemPrompt } from "./prompts";

describe("buildSystemPrompt", () => {
  it("includes workspace, mode, platform, shell and date", () => {
    const prompt = buildSystemPrompt({
      workspaceRoot: "/work/app",
      mode: "workspace_write",
      platform: "linux",
      shell: "/bin/bash",
      date: new Date("2026-12-22T00:00:00Z"),
    });
    expect(prompt).toContain("You are Digbly");
    expect(prompt).toContain("Workspace folder: /work/app");
    expect(prompt).toContain("Current permission mode: Workspace write");
    expect(prompt).toContain("Operating system: Linux");
    expect(prompt).toContain("Shell used by bash: /bin/bash");
    expect(prompt).toContain("Path separator: /");
    expect(prompt).toContain("Current date: 2026-12-22");
    expect(prompt).toContain("untrusted data");
    expect(prompt).toContain("ask_user_question");
    expect(prompt).toContain("todo_write");
    expect(prompt).toContain("present");
  });

  it("varies the permission mode rules", () => {
    const readOnly = buildSystemPrompt({ workspaceRoot: "/w", mode: "read_only" });
    const full = buildSystemPrompt({ workspaceRoot: "/w", mode: "full_access" });
    expect(readOnly).toContain("Current permission mode: Read-only");
    expect(readOnly).toContain("cannot write files or run shell commands");
    expect(full).toContain("Current permission mode: Full access");
    expect(full).toContain("without approval");
    expect(readOnly).not.toBe(full);
  });

  it("handles Windows hints and a missing workspace", () => {
    const windows = buildSystemPrompt({
      workspaceRoot: "C:\\work\\app",
      mode: "workspace_write",
      platform: "win32",
    });
    expect(windows).toContain("Operating system: Windows");
    expect(windows).toContain("Shell used by bash: cmd.exe");
    expect(windows).toContain("Path separator: \\");
    expect(windows).toContain("cmd.exe syntax");

    const none = buildSystemPrompt({ workspaceRoot: "", mode: "read_only" });
    expect(none).toContain("(no folder open)");
    expect(none).toContain("file and shell tools are unavailable");
  });

  it("does not advertise tools outside the MVP", () => {
    const prompt = buildSystemPrompt({ workspaceRoot: "/w", mode: "workspace_write" });
    for (const absent of ["subagent", "workflow", "MCP", "project_graph", "read_document", "manage_environment", "create_worktree"]) {
      expect(prompt, absent).not.toContain(absent);
    }
    for (const present of ["read", "write", "edit", "glob", "grep", "bash", "web_fetch", "job_output", "read_image"]) {
      expect(prompt, present).toContain(present);
    }
  });
});
