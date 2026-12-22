/**
 * Shell tools: `bash` and the background job tools (`job_list`, `job_output`,
 * `job_kill`).
 *
 * `bash` runs through `cmd.exe` on Windows and the user's POSIX shell
 * elsewhere, combining stdout/stderr. In Workspace write mode commands that
 * stay inside the workspace and are not risky run immediately; anything else
 * needs an explicit approval decision that fails closed. Background commands are
 * registered in the turn's `JobRegistry` and followed with the job tools.
 */

import { spawn, type ChildProcess } from "node:child_process";
import path from "node:path";
import { stat } from "node:fs/promises";
import { StringDecoder } from "node:string_decoder";

import type { ApprovalDecision } from "../approval";
import { approvalReasonFor } from "../approval";
import type { ToolOutcome, ToolSpec } from "../types";
import {
  ToolArgumentError,
  ToolPermissionError,
  isInside as isPathInside,
  optionalBoolean,
  optionalPositiveInt,
  optionalString,
  realPathThroughExistingAncestor,
  requireString,
} from "./paths";
import { toolError } from "./fileTools";
import { commandInvocation } from "../shell";

export const DEFAULT_COMMAND_TIMEOUT_MS = 120_000;
export const MIN_COMMAND_TIMEOUT_MS = 1_000;
export const MAX_COMMAND_TIMEOUT_MS = 630_000;
export const MAX_COMMAND_CHARS = 20_000;
export const MAX_FOREGROUND_OUTPUT_CHARS = 1_000_000;
export const MAX_JOB_WAIT_MS = 120_000;
export const DEFAULT_JOB_WAIT_MS = 60_000;
export const KILL_GRACE_MS = 2_000;

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Kill a running child and its process tree. */
function killProcessTree(child: ChildProcess, signal: NodeJS.Signals = "SIGTERM"): void {
  const pid = child.pid;
  if (!pid) {
    try {
      child.kill(signal);
    } catch {
      // Already gone.
    }
    return;
  }
  if (process.platform === "win32") {
    try {
      spawn("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
    } catch {
      try {
        child.kill();
      } catch {
        // Already gone.
      }
    }
    return;
  }
  try {
    process.kill(-pid, signal);
  } catch {
    try {
      child.kill(signal);
    } catch {
      // Already gone.
    }
  }
}

/** Parse the optional timeout from `timeout_ms` (preferred) or `timeout_seconds`. */
function commandTimeoutMs(args: Record<string, unknown>): number {
  const seconds = args.timeout_seconds;
  if (seconds !== undefined && seconds !== null) {
    if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds <= 0) {
      throw new ToolArgumentError("'timeout_seconds' must be a positive number.");
    }
    return Math.min(MAX_COMMAND_TIMEOUT_MS, Math.max(MIN_COMMAND_TIMEOUT_MS, Math.floor(seconds * 1000)));
  }
  const raw = optionalPositiveInt(args, "timeout_ms");
  if (raw === undefined) {
    return DEFAULT_COMMAND_TIMEOUT_MS;
  }
  return Math.min(MAX_COMMAND_TIMEOUT_MS, Math.max(MIN_COMMAND_TIMEOUT_MS, raw));
}

/** Resolve and validate the working directory for `bash`. */
async function resolveWorkdir(
  rawWorkdir: string | undefined,
  workspaceRoot: string,
  mode: Parameters<ToolSpec["execute"]>[1]["mode"],
): Promise<string> {
  const root = path.resolve(workspaceRoot);
  const candidate = rawWorkdir && rawWorkdir.trim()
    ? path.isAbsolute(rawWorkdir)
      ? path.normalize(rawWorkdir)
      : path.resolve(root, rawWorkdir)
    : root;
  let info;
  try {
    info = await stat(candidate);
  } catch {
    throw new ToolArgumentError(`Working directory not found: ${rawWorkdir ?? root}`);
  }
  if (!info.isDirectory()) {
    throw new ToolArgumentError(`Working directory is not a directory: ${rawWorkdir ?? root}`);
  }
  if (mode === "workspace_write") {
    // Check the real path so a symlink inside the workspace cannot redirect the
    // command to a directory outside it.
    const realRoot = await realPathThroughExistingAncestor(root);
    const realCandidate = await realPathThroughExistingAncestor(candidate);
    if (!isPathInside(root, candidate) || !isPathInside(realRoot, realCandidate)) {
      throw new ToolPermissionError(
        `The working directory "${rawWorkdir}" is outside the workspace folder. Workspace write mode only runs commands inside it; switch to Full access to work elsewhere.`,
      );
    }
  }
  return candidate;
}

interface ForegroundResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  output: string;
  timedOut: boolean;
  aborted: boolean;
  outputTruncated: boolean;
}

function runForeground(
  command: string,
  cwd: string,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<ForegroundResult> {
  return new Promise((resolve) => {
    const { file, args } = commandInvocation(command);
    let output = "";
    let outputTruncated = false;
    let timedOut = false;
    let aborted = false;
    let settled = false;
    let child: ChildProcess;
    try {
      child = spawn(file, args, {
        cwd,
        env: process.env,
        detached: process.platform !== "win32",
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (error) {
      resolve({
        code: null,
        signal: null,
        output: `[failed to start: ${describeError(error)}]`,
        timedOut: false,
        aborted: false,
        outputTruncated: false,
      });
      return;
    }
    const append = (chunk: string) => {
      if (!chunk) {
        return;
      }
      if (output.length >= MAX_FOREGROUND_OUTPUT_CHARS) {
        outputTruncated = true;
        return;
      }
      const room = MAX_FOREGROUND_OUTPUT_CHARS - output.length;
      if (chunk.length > room) {
        output += chunk.slice(0, room);
        outputTruncated = true;
        return;
      }
      output += chunk;
    };
    const stdoutDecoder = new StringDecoder("utf8");
    const stderrDecoder = new StringDecoder("utf8");
    child.stdout?.on("data", (data: Buffer | string) => {
      append(typeof data === "string" ? data : stdoutDecoder.write(data));
    });
    child.stderr?.on("data", (data: Buffer | string) => {
      append(typeof data === "string" ? data : stderrDecoder.write(data));
    });

    let hardTimer: NodeJS.Timeout | null = null;
    const finish = (code: number | null, exitSignal: NodeJS.Signals | null) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      clearTimeout(hardTimer ?? undefined);
      signal.removeEventListener("abort", onAbort);
      const flushed = stdoutDecoder.end() + stderrDecoder.end();
      if (flushed) {
        append(flushed);
      }
      if (outputTruncated) {
        output += `\n[output truncated after ${MAX_FOREGROUND_OUTPUT_CHARS} characters; use run_in_background=true for long-running output]`;
      }
      resolve({ code, signal: exitSignal, output, timedOut, aborted, outputTruncated });
    };
    const stop = () => {
      killProcessTree(child, "SIGTERM");
      if (!hardTimer) {
        hardTimer = setTimeout(() => {
          killProcessTree(child, "SIGKILL");
          finish(null, "SIGKILL");
        }, KILL_GRACE_MS);
        hardTimer.unref?.();
      }
    };
    const onAbort = () => {
      aborted = true;
      stop();
    };
    const timer = setTimeout(() => {
      timedOut = true;
      stop();
    }, timeoutMs);
    timer.unref?.();
    if (signal.aborted) {
      onAbort();
    } else {
      signal.addEventListener("abort", onAbort, { once: true });
    }
    child.on("error", (error) => {
      output += `\n[failed to start: ${error.message}]\n`;
      finish(null, null);
    });
    child.on("close", (code, exitSignal) => {
      finish(code, exitSignal);
    });
  });
}

function deniedOutcome(reason: string): ToolOutcome {
  return {
    ok: false,
    output: `Error: ${reason}`,
    meta: { denied: true },
  };
}

async function requestShellApproval(
  command: string,
  cwd: string,
  ctx: Parameters<ToolSpec["execute"]>[1],
): Promise<ToolOutcome | null> {
  if (ctx.mode !== "workspace_write") {
    return null;
  }
  const reason = approvalReasonFor(command, cwd, ctx.workspaceRoot);
  if (!reason) {
    return null;
  }
  const cleaned = command.trim();
  if (ctx.approvals.allows(cleaned, cwd)) {
    return null;
  }
  if (ctx.signal.aborted) {
    return deniedOutcome("The turn was stopped before the command was approved.");
  }
  let decision: ApprovalDecision;
  try {
    decision = await ctx.requestApproval({
      command: cleaned,
      cwd,
      risky: reason.risky,
      reason: reason.reason,
    });
  } catch (error) {
    return deniedOutcome(`The command was not approved: ${describeError(error)}`);
  }
  if (ctx.signal.aborted) {
    return deniedOutcome("The turn was stopped before the command was approved.");
  }
  if (decision === "allow_session") {
    ctx.approvals.remember(cleaned, cwd);
    return null;
  }
  if (decision === "allow_once") {
    return null;
  }
  if (decision === "deny") {
    return deniedOutcome(
      reason.risky
        ? "The user denied this command because it looks destructive or hard to undo."
        : reason.reason.includes("outside_workspace")
          ? "The user denied this command because it reaches outside the workspace folder."
          : "The user denied this command because Digbly cannot verify what it runs.",
    );
  }
  return deniedOutcome("The command was not approved.");
}

export async function runBash(args: Record<string, unknown>, ctx: Parameters<ToolSpec["execute"]>[1]): Promise<ToolOutcome> {
  try {
    const command = requireString(args, "command");
    if (command.length > MAX_COMMAND_CHARS) {
      return toolError(`'command' is ${command.length} characters; the limit is ${MAX_COMMAND_CHARS}.`);
    }
    if (!ctx.workspaceRoot) {
      return toolError("No workspace folder is open; bash needs a workspace folder for its working directory.");
    }
    if (ctx.signal.aborted) {
      return deniedOutcome("The turn was stopped before this command ran.");
    }
    const rawWorkdir = optionalString(args, "workdir") ?? optionalString(args, "working_directory");
    const cwd = await resolveWorkdir(rawWorkdir, ctx.workspaceRoot, ctx.mode);
    const background = optionalBoolean(args, "run_in_background") ?? false;
    const timeoutMs = commandTimeoutMs(args);
    const denied = await requestShellApproval(command, cwd, ctx);
    if (denied) {
      return denied;
    }
    if (ctx.signal.aborted) {
      return deniedOutcome("The turn was stopped before this command ran.");
    }
    if (background) {
      let snapshot;
      try {
        snapshot = ctx.jobs.start({ command, cwd, timeoutMs: 0 });
      } catch (error) {
        return toolError(describeError(error));
      }
      return {
        ok: true,
        output: `job id ${snapshot.id} [running]. Follow it with job_output (job_id="${snapshot.id}", wait=true) or stop it with job_kill.`,
        meta: { jobId: snapshot.id },
      };
    }
    const started = Date.now();
    const result = await runForeground(command, cwd, timeoutMs, ctx.signal);
    const trimmed = result.output.replace(/\r?\n$/, "");
    if (result.timedOut) {
      return {
        ok: false,
        output:
          `[timed out after ${Math.round(timeoutMs / 1000)}s]\n` +
          (trimmed ? `${trimmed}\n` : "") +
          "Use run_in_background=true for a command that must outlive this call.",
      };
    }
    if (result.aborted) {
      return {
        ok: false,
        output: trimmed ? `${trimmed}\n[stopped]` : "[stopped]",
        meta: { aborted: true },
      };
    }
    const elapsed = ((Date.now() - started) / 1000).toFixed(1);
    if (result.code === 0) {
      return { ok: true, output: trimmed || "(no output)", meta: { exitCode: 0, durationSeconds: Number(elapsed) } };
    }
    const exitLabel = result.code !== null ? `exit code ${result.code}` : `signal ${result.signal ?? "unknown"}`;
    return {
      ok: false,
      output: trimmed ? `${trimmed}\n[${exitLabel}]` : `[${exitLabel}]`,
      meta: { exitCode: result.code, durationSeconds: Number(elapsed) },
    };
  } catch (error) {
    if (error instanceof ToolArgumentError || error instanceof ToolPermissionError) {
      return toolError(error.message);
    }
    return toolError(describeError(error));
  }
}

function displayStatus(snapshot: { status: string; exitCode: number | null }): string {
  switch (snapshot.status) {
    case "running":
      return "running";
    case "killed":
      return "killed";
    case "exited":
      return "exited";
    default:
      return snapshot.exitCode === 0 ? "exited" : "failed";
  }
}

function statusLine(job: { id: string; status: string; exitCode: number | null }): string {
  let line = `[job ${job.id} ${displayStatus(job)}`;
  if (job.exitCode !== null) {
    line += `, exit code ${job.exitCode}`;
  }
  return `${line}]`;
}

export function runJobList(_args: Record<string, unknown>, ctx: Parameters<ToolSpec["execute"]>[1]): ToolOutcome {
  const jobs = ctx.jobs.list();
  if (jobs.length === 0) {
    return { ok: true, output: "No background jobs in this chat." };
  }
  const now = Date.now();
  const rows = jobs.map((job) => {
    const elapsed = Math.max(0, Math.round((now - job.startedAt) / 1000));
    return `${job.id}  ${displayStatus(job)}  (${elapsed}s)  ${job.command}`;
  });
  return { ok: true, output: rows.join("\n") };
}

export async function runJobOutput(args: Record<string, unknown>, ctx: Parameters<ToolSpec["execute"]>[1]): Promise<ToolOutcome> {
  try {
    const jobId = requireString(args, "job_id");
    const wait = optionalBoolean(args, "wait") ?? false;
    const cursorRaw = args.cursor;
    let cursor: number | undefined;
    if (cursorRaw !== undefined && cursorRaw !== null) {
      if (typeof cursorRaw !== "number" || !Number.isInteger(cursorRaw) || cursorRaw < 0) {
        return toolError("'cursor' must be a non-negative integer.");
      }
      cursor = cursorRaw;
    }
    const timeoutRaw = args.timeout_ms;
    let timeoutMs = DEFAULT_JOB_WAIT_MS;
    if (timeoutRaw !== undefined && timeoutRaw !== null) {
      if (typeof timeoutRaw !== "number" || !Number.isInteger(timeoutRaw) || timeoutRaw < 0) {
        return toolError("'timeout_ms' must be a non-negative integer.");
      }
      timeoutMs = Math.min(MAX_JOB_WAIT_MS, timeoutRaw);
    }
    let result;
    try {
      result = await ctx.jobs.output(jobId, { wait, timeoutMs, cursor, signal: ctx.signal });
    } catch (error) {
      return toolError(describeError(error));
    }
    const parts: string[] = [];
    const text = result.output.replace(/\r?\n$/, "");
    if (text.trim()) {
      parts.push(text);
    }
    if (!text.trim() && result.job.status !== "running") {
      parts.push("No new output.");
    }
    if (result.timedOut && result.job.status === "running") {
      parts.push(`(still running after waiting ${Math.round(timeoutMs / 1000)}s)`);
    }
    if (ctx.signal.aborted) {
      parts.push("The wait was stopped; the job may still be running.");
      return {
        ok: false,
        output: parts.join("\n"),
        meta: { jobId, nextCursor: result.nextCursor, status: result.job.status, aborted: true },
      };
    }
    parts.push(statusLine(result.job));
    return {
      ok: true,
      output: parts.join("\n"),
      meta: { jobId, nextCursor: result.nextCursor, status: result.job.status },
    };
  } catch (error) {
    if (error instanceof ToolArgumentError) {
      return toolError(error.message);
    }
    return toolError(describeError(error));
  }
}

export async function runJobKill(args: Record<string, unknown>, ctx: Parameters<ToolSpec["execute"]>[1]): Promise<ToolOutcome> {
  try {
    const jobId = requireString(args, "job_id");
    optionalString(args, "reason");
    const before = ctx.jobs.get(jobId);
    if (!before) {
      return toolError(`No background job with id "${jobId}".`);
    }
    if (before.status !== "running") {
      return { ok: false, output: `Job ${jobId} already finished.`, meta: { jobId, status: before.status } };
    }
    let snapshot;
    try {
      snapshot = await ctx.jobs.kill(jobId);
    } catch (error) {
      return toolError(describeError(error));
    }
    if (snapshot.status !== "killed") {
      return { ok: false, output: `Job ${jobId} already finished.`, meta: { jobId, status: snapshot.status } };
    }
    return { ok: true, output: `Stopped job ${jobId}.`, meta: { jobId, status: snapshot.status } };
  } catch (error) {
    if (error instanceof ToolArgumentError) {
      return toolError(error.message);
    }
    return toolError(describeError(error));
  }
}

export const SHELL_TOOLS: ToolSpec[] = [
  {
    name: "bash",
    description:
      "Run a shell command in the workspace folder. In Workspace write mode, commands that reach outside the workspace or look destructive need the user's approval first; explain why in one line. stdout and stderr are combined. Set run_in_background=true for a long command and follow it with job_output.",
    parameters: {
      type: "object",
      properties: {
        command: { type: "string", description: "The shell command to run." },
        workdir: {
          type: "string",
          description: "Working directory (relative to the workspace folder or absolute); defaults to the workspace folder.",
        },
        timeout_seconds: {
          type: "number",
          minimum: 1,
          description: `Wall-clock limit in seconds; default ${DEFAULT_COMMAND_TIMEOUT_MS / 1000}, capped at ${MAX_COMMAND_TIMEOUT_MS / 1000}. Ignored for background jobs.`,
        },
        timeout_ms: {
          type: "integer",
          minimum: MIN_COMMAND_TIMEOUT_MS,
          maximum: MAX_COMMAND_TIMEOUT_MS,
          description: "Wall-clock limit in milliseconds (alternative to timeout_seconds).",
        },
        run_in_background: { type: "boolean", description: "Start the command as a background job and return its job id immediately." },
      },
      required: ["command"],
      additionalProperties: false,
    },
    // Not a write tool: a successful `bash` call (even `ls`) must not reset the
    // repeat guard, so repeated identical commands still trip it.
    timeoutMs: 650_000,
    essential: false,
    summary: (args) => String(args.command ?? ""),
    execute: runBash,
  },
  {
    name: "job_list",
    description: "List the background commands this conversation started and their status.",
    parameters: { type: "object", properties: {}, additionalProperties: false },
    timeoutMs: 10_000,
    summary: () => "background jobs",
    execute: runJobList,
  },
  {
    name: "job_output",
    description:
      "Return new output of a background job since the previous read, plus its status. Set wait=true to block until it produces output or exits; the wait is bounded by timeout_ms (max 120000).",
    parameters: {
      type: "object",
      properties: {
        job_id: { type: "string", description: "Job id from job_list or the bash reply." },
        wait: { type: "boolean", description: "Wait for new output or exit instead of returning immediately." },
        timeout_ms: {
          type: "integer",
          minimum: 0,
          maximum: MAX_JOB_WAIT_MS,
          description: `Longest wait in ms when wait=true; default ${DEFAULT_JOB_WAIT_MS}, max ${MAX_JOB_WAIT_MS}.`,
        },
        cursor: { type: "integer", minimum: 0, description: "Optional absolute cursor from a previous job_output reply." },
      },
      required: ["job_id"],
      additionalProperties: false,
    },
    timeoutMs: 130_000,
    summary: (args) => String(args.job_id ?? ""),
    execute: runJobOutput,
  },
  {
    name: "job_kill",
    description: "Stop a background job and its process tree.",
    parameters: {
      type: "object",
      properties: {
        job_id: { type: "string", description: "Job id from job_list." },
        reason: { type: "string", description: "Optional short reason recorded with the kill." },
      },
      required: ["job_id"],
      additionalProperties: false,
    },
    timeoutMs: 20_000,
    summary: (args) => String(args.job_id ?? ""),
    execute: runJobKill,
  },
];
