/**
 * Localized labels for protocol values (tool names, tool statuses, permission
 * modes, reasoning levels). Every translated string is a literal `t(locale,
 * "...")` call so the i18n extractor can collect it.
 */

import { t } from "../i18n";
import type { PermissionMode, ToolStatus } from "../shared/types";

export function toolLabel(locale: string, name: string): string {
  switch (name) {
    case "read":
      return t(locale, "Read file");
    case "read_image":
      return t(locale, "Read image");
    case "write":
      return t(locale, "Write file");
    case "edit":
      return t(locale, "Edit file");
    case "glob":
      return t(locale, "Find files");
    case "grep":
      return t(locale, "Search files");
    case "bash":
      return t(locale, "Run command");
    case "job_list":
      return t(locale, "List background jobs");
    case "job_output":
      return t(locale, "Read job output");
    case "job_kill":
      return t(locale, "Stop background job");
    case "todo_write":
      return t(locale, "Update to-dos");
    case "ask_user_question":
      return t(locale, "Ask a question");
    case "present":
      return t(locale, "Present files");
    case "web_fetch":
      return t(locale, "Fetch URL");
    default:
      return name;
  }
}

export function toolStatusLabel(locale: string, status: ToolStatus): string {
  switch (status) {
    case "running":
      return t(locale, "Running");
    case "done":
      return t(locale, "Done");
    case "error":
      return t(locale, "Failed");
    case "denied":
      return t(locale, "Denied");
  }
}

export function permissionModeLabel(locale: string, mode: PermissionMode): string {
  switch (mode) {
    case "read_only":
      return t(locale, "Read-only");
    case "workspace_write":
      return t(locale, "Workspace write");
    case "full_access":
      return t(locale, "Full access");
  }
}

export function permissionModeDescription(locale: string, mode: PermissionMode): string {
  switch (mode) {
    case "read_only":
      return t(locale, "Read files only; no writes and no shell commands.");
    case "workspace_write":
      return t(
        locale,
        "Write inside the workspace folder and run commands; risky or outside commands need approval.",
      );
    case "full_access":
      return t(locale, "Write anywhere and run commands without approval.");
  }
}

export function reasoningLabel(locale: string, level: string): string {
  switch (level) {
    case "low":
      return t(locale, "Low");
    case "medium":
      return t(locale, "Medium");
    case "high":
      return t(locale, "High");
    default:
      return level;
  }
}

export function todoStatusLabel(locale: string, status: "pending" | "in_progress" | "completed"): string {
  switch (status) {
    case "pending":
      return t(locale, "Pending");
    case "in_progress":
      return t(locale, "In progress");
    case "completed":
      return t(locale, "Completed");
  }
}
