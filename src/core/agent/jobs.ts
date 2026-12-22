/**
 * Background command registry for `bash(run_in_background)` and the
 * `job_list`/`job_output`/`job_kill` tools.
 *
 * One registry lives per conversation. Output is kept in a bounded ring buffer
 * (the latest `maxRetainedChars` characters) so a chatty command cannot grow
 * memory without bound; `output()` supports incremental reads via a cursor and
 * an optional wait until new output arrives or the process exits.
 */

import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { StringDecoder } from "node:string_decoder";
import { commandInvocation } from "./shell";

export const MAX_JOBS_RUNNING = 8;
export const MAX_JOBS_RETAINED = 20;
export const MAX_OUTPUT_CHARS = 200_000;
export const KILL_GRACE_MS = 2_000;
export const MAX_OUTPUT_WAIT_MS = 120_000;

export type JobStatus = "running" | "exited" | "killed" | "failed";

export interface JobSnapshot {
  id: string;
  command: string;
  cwd: string;
  status: JobStatus;
  exitCode: number | null;
  signal: string | null;
  startedAt: number;
  endedAt?: number;
  /** Total characters the process wrote (including characters dropped by the ring buffer). */
  totalChars: number;
  /** Oldest character offset still retained. */
  baseOffset: number;
  truncated: boolean;
}

export interface JobOutputOptions {
  wait?: boolean;
  timeoutMs?: number;
  /** Absolute character offset to read from; omitted reads since the previous job_output call. */
  cursor?: number;
  /** Cancels a wait early (turn stop). */
  signal?: AbortSignal;
}

export interface JobOutputResult {
  job: JobSnapshot;
  /** Output from `cursor` (or the oldest retained character) up to now. */
  output: string;
  /** Cursor to pass on the next call to receive only newer output. */
  nextCursor: number;
  /** True when the wait timed out while the job is still running. */
  timedOut: boolean;
}

export interface JobStartOptions {
  command: string;
  cwd: string;
  /** Command timeout for background jobs; 0 disables the limit. */
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
}

export class JobRegistryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "JobRegistryError";
  }
}

interface InternalJob {
  snapshot: JobSnapshot;
  child: ChildProcess | null;
  output: string;
  baseOffset: number;
  timeoutTimer: NodeJS.Timeout | null;
  killTimer: NodeJS.Timeout | null;
  waiters: Set<() => void>;
  finalised: boolean;
  /** Cursor advanced by reads that do not pass an explicit cursor. */
  defaultCursor: number;
}

export class JobRegistry {
  private readonly jobs = new Map<string, InternalJob>();
  private disposed = false;
  private readonly onChange = new Set<() => void>();

  constructor(
    private readonly options: {
      maxRunning?: number;
      maxRetained?: number;
      maxOutputChars?: number;
      killGraceMs?: number;
    } = {},
  ) {}

  private get maxRunning(): number {
    return this.options.maxRunning ?? MAX_JOBS_RUNNING;
  }

  private get maxRetained(): number {
    return this.options.maxRetained ?? MAX_JOBS_RETAINED;
  }

  private get maxOutputChars(): number {
    return this.options.maxOutputChars ?? MAX_OUTPUT_CHARS;
  }

  private get killGraceMs(): number {
    return this.options.killGraceMs ?? KILL_GRACE_MS;
  }

  private snapshot(job: InternalJob): JobSnapshot {
    return { ...job.snapshot };
  }

  private notify(job: InternalJob): void {
    for (const waiter of [...job.waiters]) {
      waiter();
    }
    for (const listener of [...this.onChange]) {
      try {
        listener();
      } catch {
        // Listener failures must not break the job.
      }
    }
  }

  private append(job: InternalJob, chunk: string): void {
    if (!chunk) {
      return;
    }
    job.output += chunk;
    job.snapshot.totalChars += chunk.length;
    if (job.output.length > this.maxOutputChars) {
      const excess = job.output.length - this.maxOutputChars;
      job.output = job.output.slice(excess);
      job.baseOffset += excess;
      job.snapshot.baseOffset = job.baseOffset;
      job.snapshot.truncated = true;
    }
    this.notify(job);
  }

  private finalise(job: InternalJob, status: JobStatus, exitCode: number | null, signal: string | null): void {
    if (job.finalised) {
      return;
    }
    job.finalised = true;
    job.snapshot.status = status;
    job.snapshot.exitCode = exitCode;
    job.snapshot.signal = signal;
    job.snapshot.endedAt = Date.now();
    if (job.timeoutTimer) {
      clearTimeout(job.timeoutTimer);
      job.timeoutTimer = null;
    }
    if (job.killTimer) {
      clearTimeout(job.killTimer);
      job.killTimer = null;
    }
    job.child = null;
    this.evictOldJobs();
    this.notify(job);
  }

  private evictOldJobs(): void {
    if (this.jobs.size <= this.maxRetained) {
      return;
    }
    const finished = [...this.jobs.values()]
      .filter((job) => job.snapshot.status !== "running")
      .sort((a, b) => (a.snapshot.endedAt ?? 0) - (b.snapshot.endedAt ?? 0));
    while (this.jobs.size > this.maxRetained && finished.length > 0) {
      const oldest = finished.shift();
      if (oldest) {
        this.jobs.delete(oldest.snapshot.id);
      }
    }
    // If every job is still running, keep them; concurrency limits bound this.
  }

  private runningCount(): number {
    let count = 0;
    for (const job of this.jobs.values()) {
      if (job.snapshot.status === "running") {
        count += 1;
      }
    }
    return count;
  }

  /** Start a background command; returns its snapshot immediately. */
  start(options: JobStartOptions): JobSnapshot {
    if (this.disposed) {
      throw new JobRegistryError("The job registry has been disposed.");
    }
    const command = options.command ?? "";
    if (!command.trim()) {
      throw new JobRegistryError("The command must not be empty.");
    }
    if (this.runningCount() >= this.maxRunning) {
      throw new JobRegistryError(
        `Too many background jobs are already running (${this.maxRunning}). Wait for one to finish or kill one first.`,
      );
    }
    const id = `job-${randomUUID().slice(0, 8)}`;
    const { file, args } = commandInvocation(command);
    const startedAt = Date.now();
    let child: ChildProcess;
    try {
      child = spawn(file, args, {
        cwd: options.cwd,
        env: options.env ?? process.env,
        detached: process.platform !== "win32",
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (error) {
      throw new JobRegistryError(
        `Could not start the command: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    const job: InternalJob = {
      snapshot: {
        id,
        command,
        cwd: options.cwd,
        status: "running",
        exitCode: null,
        signal: null,
        startedAt,
        totalChars: 0,
        baseOffset: 0,
        truncated: false,
      },
      child,
      output: "",
      baseOffset: 0,
      timeoutTimer: null,
      killTimer: null,
      waiters: new Set(),
      finalised: false,
      defaultCursor: 0,
    };
    this.jobs.set(id, job);

    // Decode each pipe with its own incremental decoder so a multi-byte UTF-8
    // character split across chunks is not corrupted.
    const stdoutDecoder = new StringDecoder("utf8");
    const stderrDecoder = new StringDecoder("utf8");
    const onStdout = (data: Buffer | string) => {
      this.append(job, typeof data === "string" ? data : stdoutDecoder.write(data));
    };
    const onStderr = (data: Buffer | string) => {
      this.append(job, typeof data === "string" ? data : stderrDecoder.write(data));
    };
    child.stdout?.on("data", onStdout);
    child.stderr?.on("data", onStderr);
    child.on("error", (error) => {
      this.append(job, `\n[process error] ${error.message}\n`);
      this.finalise(job, "failed", null, null);
    });
    child.on("close", (code, signal) => {
      this.append(job, stdoutDecoder.end());
      this.append(job, stderrDecoder.end());
      if (job.snapshot.status === "killed") {
        this.finalise(job, "killed", code, signal ?? null);
      } else {
        this.finalise(job, code === 0 ? "exited" : "failed", code, signal ?? null);
      }
    });
    const timeoutMs = options.timeoutMs ?? 0;
    if (timeoutMs > 0) {
      job.timeoutTimer = setTimeout(() => {
        this.append(job, `\n[timed out after ${timeoutMs} ms]\n`);
        void this.killInternal(job, "timeout");
      }, timeoutMs);
      job.timeoutTimer.unref?.();
    }
    this.evictOldJobs();
    return this.snapshot(job);
  }

  list(): JobSnapshot[] {
    return [...this.jobs.values()].map((job) => this.snapshot(job));
  }

  get(id: string): JobSnapshot | undefined {
    const job = this.jobs.get(id);
    return job ? this.snapshot(job) : undefined;
  }

  private readOutput(job: InternalJob, cursor?: number): { output: string; nextCursor: number } {
    let from = cursor === undefined ? job.baseOffset : Math.max(job.baseOffset, Math.floor(cursor));
    if (!Number.isFinite(from) || from < job.baseOffset) {
      from = job.baseOffset;
    }
    if (from > job.snapshot.totalChars) {
      from = job.snapshot.totalChars;
    }
    const index = from - job.baseOffset;
    return { output: job.output.slice(index), nextCursor: job.snapshot.totalChars };
  }

  private waitForChange(job: InternalJob, timeoutMs: number, signal?: AbortSignal): Promise<boolean> {
    return new Promise((resolve) => {
      let settled = false;
      const finish = (changed: boolean) => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timer);
        job.waiters.delete(onChange);
        signal?.removeEventListener("abort", onAbort);
        resolve(changed);
      };
      const onChange = () => finish(true);
      const onAbort = () => finish(true);
      const timer = setTimeout(() => finish(false), Math.max(0, timeoutMs));
      timer.unref?.();
      job.waiters.add(onChange);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  /**
   * Read output for one job. With `wait`, waits until output newer than `cursor`
   * exists or the job finishes, capped at `MAX_OUTPUT_WAIT_MS`.
   */
  async output(id: string, options: JobOutputOptions = {}): Promise<JobOutputResult> {
    const job = this.jobs.get(id);
    if (!job) {
      throw new JobRegistryError(`No background job with id "${id}".`);
    }
    const cursor = options.cursor;
    const from =
      cursor === undefined
        ? Math.max(job.baseOffset, job.defaultCursor)
        : Math.max(job.baseOffset, Math.floor(cursor));
    const waitRequested = options.wait === true;
    const timeoutMs = Math.min(MAX_OUTPUT_WAIT_MS, Math.max(0, Math.floor(options.timeoutMs ?? 30_000)));
    const deadline = Date.now() + timeoutMs;
    let timedOut = false;
    while (
      waitRequested &&
      job.snapshot.status === "running" &&
      job.snapshot.totalChars <= from &&
      !options.signal?.aborted
    ) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        timedOut = true;
        break;
      }
      const changed = await this.waitForChange(job, remaining, options.signal);
      if (!changed && job.snapshot.status === "running" && !options.signal?.aborted) {
        timedOut = true;
        break;
      }
      if (options.signal?.aborted) {
        break;
      }
    }
    const { output, nextCursor } = this.readOutput(job, from);
    if (cursor === undefined) {
      job.defaultCursor = nextCursor;
    }
    return { job: this.snapshot(job), output, nextCursor, timedOut };
  }

  private async killInternal(job: InternalJob, reason: "requested" | "timeout" = "requested"): Promise<JobSnapshot> {
    if (job.snapshot.status !== "running" || !job.child) {
      return this.snapshot(job);
    }
    job.snapshot.status = "killed";
    if (reason === "requested") {
      this.append(job, "\n[stopping the job]\n");
    }
    const child = job.child;
    const pid = child.pid;
    const sendTerm = () => {
      if (!pid) {
        return;
      }
      try {
        if (process.platform === "win32") {
          spawn("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
        } else {
          try {
            process.kill(-pid, "SIGTERM");
          } catch {
            child.kill("SIGTERM");
          }
        }
      } catch {
        child.kill();
      }
    };
    sendTerm();
    const grace = this.killGraceMs;
    const exitPromise = new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => resolve(false), grace);
      timer.unref?.();
      job.killTimer = timer;
      const wake = () => {
        if (job.finalised) {
          clearTimeout(timer);
          job.waiters.delete(wake);
          resolve(true);
        }
      };
      job.waiters.add(wake);
      child.once("close", () => {
        clearTimeout(timer);
        job.waiters.delete(wake);
        resolve(true);
      });
    });
    void exitPromise.then((exited) => {
      if (!exited && pid) {
        try {
          if (process.platform === "win32") {
            spawn("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
          } else {
            try {
              process.kill(-pid, "SIGKILL");
            } catch {
              child.kill("SIGKILL");
            }
          }
        } catch {
          child.kill("SIGKILL");
        }
      }
    });
    // Wait briefly for the close event so callers get a settled snapshot.
    const settled = await Promise.race([
      new Promise<boolean>((resolve) => {
        const check = () => {
          if (job.finalised) {
            resolve(true);
          } else {
            setTimeout(check, 25).unref?.();
          }
        };
        check();
      }),
      new Promise<boolean>((resolve) => setTimeout(() => resolve(false), grace + 500)),
    ]);
    if (!settled && job.snapshot.status === "killed" && !job.finalised) {
      this.finalise(job, "killed", null, "SIGKILL");
    }
    return this.snapshot(job);
  }

  /** Stop one running job; returns its settled snapshot. */
  async kill(id: string): Promise<JobSnapshot> {
    const job = this.jobs.get(id);
    if (!job) {
      throw new JobRegistryError(`No background job with id "${id}".`);
    }
    if (job.snapshot.status !== "running") {
      return this.snapshot(job);
    }
    return this.killInternal(job, "requested");
  }

  /** Stop every running job (used by Stop, conversation close and dispose). */
  async killAll(): Promise<void> {
    const running = [...this.jobs.values()].filter((job) => job.snapshot.status === "running");
    await Promise.all(running.map((job) => this.killInternal(job, "requested").catch(() => undefined)));
  }

  /** Release timers and processes; the registry can no longer start jobs. */
  async dispose(): Promise<void> {
    if (this.disposed) {
      return;
    }
    await this.killAll().catch(() => undefined);
    this.disposed = true;
    for (const job of this.jobs.values()) {
      if (job.timeoutTimer) {
        clearTimeout(job.timeoutTimer);
      }
      if (job.killTimer) {
        clearTimeout(job.killTimer);
      }
      job.waiters.clear();
    }
    this.jobs.clear();
  }

  /** Register a change listener (for tests or status views); returns an unsubscribe. */
  subscribe(listener: () => void): () => void {
    this.onChange.add(listener);
    return () => this.onChange.delete(listener);
  }
}
