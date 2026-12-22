/**
 * Runtime around the built-in tool table.
 *
 * Filters the advertised schemas by permission mode, workspace availability and
 * model capabilities; parses arguments; links per-call abort signals to the turn
 * signal and the tool's cooperative timeout; finalizes (bounds/spills) output.
 * A tool that throws never crashes the turn: the exception becomes an error
 * `ToolOutcome` the model can read.
 */

import type {
  AgentRuntime,
  ToolContext,
  ToolOutcome,
  ToolSpec,
  ToolSchema,
} from "./types";
import { finalizeToolOutput, resolveSpillDir } from "./toolOutput";

export interface ToolRuntimeOptions {
  specs: ToolSpec[];
  ctx: ToolContext;
}

function errorOutcome(message: string): ToolOutcome {
  return { ok: false, output: `Error: ${message}` };
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function parseArguments(raw: string): { ok: true; value: Record<string, unknown> } | { ok: false; message: string } {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) {
    return { ok: true, value: {} };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch (error) {
    return { ok: false, message: `The tool arguments are not valid JSON: ${describeError(error)}` };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, message: "The tool arguments must be a JSON object." };
  }
  return { ok: true, value: parsed as Record<string, unknown> };
}

function summarize(spec: ToolSpec | undefined, name: string, rawArguments: string): string {
  if (!spec) {
    return name;
  }
  try {
    const parsed = parseArguments(rawArguments);
    if (parsed.ok && spec.summary) {
      const value = spec.summary(parsed.value);
      return String(value ?? "").replace(/\s+/g, " ").trim().slice(0, 240) || name;
    }
  } catch {
    // Fall through to a generic summary.
  }
  const raw = (rawArguments ?? "").replace(/\s+/g, " ").trim();
  return raw ? `${name} ${raw.slice(0, 160)}` : name;
}

/** Minimal capability shape needed to decide which tools are advertised. */
export interface ToolAvailability {
  mode: ToolContext["mode"];
  workspaceRoot: string;
  vision: boolean;
}

/**
 * Tool schemas a turn would advertise, without building a full runtime. Used by
 * the context meter to price the tool definitions on the next request.
 */
function specAvailable(spec: ToolSpec, availability: ToolAvailability, probe: ToolContext): boolean {
  if (availability.mode === "read_only" && !spec.readOnly) {
    return false;
  }
  if (spec.needsWorkspace !== false && !availability.workspaceRoot) {
    return false;
  }
  if (spec.available) {
    try {
      return spec.available(probe);
    } catch {
      return false;
    }
  }
  return true;
}

export function visibleToolSchemas(specs: readonly ToolSpec[], availability: ToolAvailability): ToolSchema[] {
  const probe = {
    mode: availability.mode,
    workspaceRoot: availability.workspaceRoot,
    vision: availability.vision,
  } as unknown as ToolContext;
  return specs
    .filter((spec) => specAvailable(spec, availability, probe))
    .map((spec) => ({
      type: "function" as const,
      function: { name: spec.name, description: spec.description, parameters: spec.parameters },
    }));
}

/** Build one runtime for a turn. */
export function createToolRuntime(options: ToolRuntimeOptions): AgentRuntime {
  const { ctx } = options;
  const specs = new Map<string, ToolSpec>();
  for (const spec of options.specs) {
    specs.set(spec.name, spec);
  }

  const availability: ToolAvailability = {
    mode: ctx.mode,
    workspaceRoot: ctx.workspaceRoot,
    vision: ctx.vision,
  };
  const isVisible = (spec: ToolSpec): boolean => specAvailable(spec, availability, ctx);

  const visibleSpecs = (): ToolSpec[] => options.specs.filter(isVisible);

  return {
    schemas(): ToolSchema[] {
      return visibleSpecs().map((spec) => ({
        type: "function" as const,
        function: {
          name: spec.name,
          description: spec.description,
          parameters: spec.parameters,
        },
      }));
    },

    summarize(name: string, rawArguments: string): string {
      return summarize(specs.get(name), name, rawArguments);
    },

    isConcurrencySafe(name: string): boolean {
      const spec = specs.get(name);
      return spec ? spec.concurrencySafe === true && spec.readOnly === true : false;
    },

    isWriteTool(name: string): boolean {
      return specs.get(name)?.write === true;
    },

    toolTimeoutMs(name: string): number {
      return specs.get(name)?.timeoutMs ?? 120_000;
    },

    async execute(
      name: string,
      rawArguments: string,
      hooks: { callId: string; progress: (text: string) => void },
    ): Promise<ToolOutcome> {
      const spec = specs.get(name);
      if (!spec) {
        return errorOutcome(`Unknown tool "${name}".`);
      }
      if (!isVisible(spec)) {
        const reason =
          ctx.mode === "read_only" && !spec.readOnly
            ? `Tool "${name}" is not available in Read-only mode.`
            : spec.needsWorkspace !== false && !ctx.workspaceRoot
              ? `Tool "${name}" needs an open workspace folder.`
              : `Tool "${name}" is not available in this context.`;
        return errorOutcome(reason);
      }
      const parsed = parseArguments(rawArguments);
      if (!parsed.ok) {
        return errorOutcome(parsed.message);
      }

      // Per-call abort signal: follows the turn signal and the tool's own
      // cooperative timeout.
      const callController = new AbortController();
      let timedOut = false;
      const onTurnAbort = () => callController.abort();
      if (ctx.signal.aborted) {
        callController.abort();
      } else {
        ctx.signal.addEventListener("abort", onTurnAbort, { once: true });
      }
      const timeoutMs = spec.timeoutMs;
      let timeoutTimer: NodeJS.Timeout | undefined;
      let rejectAbort: ((reason: unknown) => void) | undefined;
      const abortPromise = new Promise<never>((_, reject) => {
        rejectAbort = reject;
      });
      // The early-abort path returns before `Promise.race` attaches, so mark
      // the rejection handled up front; the race still observes it.
      void abortPromise.catch(() => undefined);
      const onCallAbort = () => {
        rejectAbort?.(new Error("aborted"));
      };
      if (callController.signal.aborted) {
        onCallAbort();
      } else {
        callController.signal.addEventListener("abort", onCallAbort, { once: true });
      }
      if (typeof timeoutMs === "number" && timeoutMs > 0) {
        timeoutTimer = setTimeout(() => {
          timedOut = true;
          callController.abort();
        }, timeoutMs);
        timeoutTimer.unref?.();
      }
      const callCtx: ToolContext = {
        ...ctx,
        signal: callController.signal,
        progress: (text: string) => {
          try {
            hooks.progress(text);
          } catch {
            // Progress reporting must never fail the tool.
          }
        },
      };
      let outcome: ToolOutcome;
      if (callController.signal.aborted) {
        if (timeoutTimer) {
          clearTimeout(timeoutTimer);
        }
        ctx.signal.removeEventListener("abort", onTurnAbort);
        callController.signal.removeEventListener("abort", onCallAbort);
        return errorOutcome(
          timedOut ? `Tool "${name}" timed out after ${timeoutMs} ms.` : "The tool call was stopped.",
        );
      }
      try {
        const work = Promise.resolve().then(() => {
          // Check again right before the tool starts: an abort that landed
          // between scheduling and this microtask must not run side effects.
          if (callCtx.signal.aborted) {
            return errorOutcome("The tool call was stopped.");
          }
          return spec.execute(parsed.value, callCtx);
        });
        // Prevent an unhandled rejection if the race below settles first.
        work.catch(() => undefined);
        outcome = await Promise.race([work, abortPromise]);
      } catch (error) {
        if (timedOut) {
          outcome = errorOutcome(`Tool "${name}" timed out after ${timeoutMs} ms.`);
        } else if (ctx.signal.aborted) {
          outcome = errorOutcome("The tool call was stopped.");
        } else {
          outcome = errorOutcome(describeError(error));
        }
      } finally {
        if (timeoutTimer) {
          clearTimeout(timeoutTimer);
        }
        ctx.signal.removeEventListener("abort", onTurnAbort);
        callController.signal.removeEventListener("abort", onCallAbort);
      }

      try {
        const finalized = await finalizeToolOutput(name, outcome, {
          spillDir: resolveSpillDir(ctx.storageDir),
        });
        const result: ToolOutcome = {
          ok: finalized.ok,
          output: finalized.output,
        };
        if (finalized.meta !== undefined) {
          result.meta = finalized.meta;
        }
        if (finalized.images && finalized.images.length > 0) {
          result.images = finalized.images;
        }
        return result;
      } catch {
        return outcome;
      }
    },
  };
}

