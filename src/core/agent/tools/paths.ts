/**
 * Path resolution and workspace confinement for file tools.
 *
 * Relative paths resolve against the workspace folder. `read` may read any
 * path in every mode; `write`/`edit` are limited to the workspace folder in
 * `workspace_write` and unrestricted in `full_access`. The write check resolves
 * symlinks on the nearest existing ancestor so a link inside the workspace
 * cannot be used to escape it.
 */

import { lstat, readlink, realpath } from "node:fs/promises";
import path from "node:path";

import type { PermissionMode } from "../../../shared/types";

export class ToolPermissionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ToolPermissionError";
  }
}

export class ToolArgumentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ToolArgumentError";
  }
}

export function requireString(
  args: Record<string, unknown>,
  key: string,
  options: { allowEmpty?: boolean } = {},
): string {
  const value = args[key];
  if (typeof value !== "string") {
    throw new ToolArgumentError(`'${key}' must be a string.`);
  }
  if (!options.allowEmpty && !value.trim()) {
    throw new ToolArgumentError(`'${key}' must not be empty.`);
  }
  if (value.includes("\u0000")) {
    throw new ToolArgumentError(`'${key}' must not contain NUL characters.`);
  }
  return value;
}

export function optionalString(args: Record<string, unknown>, key: string): string | undefined {
  const value = args[key];
  if (value === undefined || value === null) {
    return undefined;
  }
  if (typeof value !== "string") {
    throw new ToolArgumentError(`'${key}' must be a string.`);
  }
  if (value.includes("\u0000")) {
    throw new ToolArgumentError(`'${key}' must not contain NUL characters.`);
  }
  return value;
}

export function optionalBoolean(args: Record<string, unknown>, key: string): boolean | undefined {
  const value = args[key];
  if (value === undefined || value === null) {
    return undefined;
  }
  if (typeof value !== "boolean") {
    throw new ToolArgumentError(`'${key}' must be a boolean.`);
  }
  return value;
}

export function optionalPositiveInt(args: Record<string, unknown>, key: string): number | undefined {
  const value = args[key];
  if (value === undefined || value === null) {
    return undefined;
  }
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
    throw new ToolArgumentError(`'${key}' must be a positive integer.`);
  }
  return value;
}

/** True when `candidate` is the same path as `root` or inside it. */
export function isInside(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

/**
 * Resolve a tool path against the workspace root. Throws when no root is open
 * and the path is relative.
 */
export function resolveUserPath(raw: string, workspaceRoot: string): string {
  if (raw.includes("\u0000")) {
    throw new ToolArgumentError("The path must not contain NUL characters.");
  }
  const expanded = raw.startsWith("~")
    ? path.join(process.env.HOME ?? process.env.USERPROFILE ?? "~", raw.slice(1))
    : raw;
  if (path.isAbsolute(expanded)) {
    return path.normalize(expanded);
  }
  if (!workspaceRoot) {
    throw new ToolPermissionError("No workspace folder is open; relative paths cannot be resolved.");
  }
  return path.resolve(workspaceRoot, expanded);
}

/**
 * Resolve the real path of `target`, tolerating a target that does not exist
 * yet and following symlinks (including dangling ones) on the final path.
 *
 * `realpath` alone fails on a dangling symlink and would make the linker look
 * like an ordinary name inside the workspace; resolving the link target
 * explicitly keeps a write through a dangling symlink from escaping the
 * workspace. A symlink loop stops at the depth cap and returns the unresolved
 * path, which the caller treats as outside when it does not match the root.
 */
export async function realPathThroughExistingAncestor(target: string, depth = 0): Promise<string> {
  if (depth > 20) {
    return target;
  }
  let probe = target;
  const suffix: string[] = [];
  for (;;) {
    try {
      const info = await lstat(probe);
      if (info.isSymbolicLink()) {
        const link = await readlink(probe);
        const resolved = path.resolve(path.dirname(probe), link);
        const combined = suffix.length > 0 ? path.join(resolved, ...[...suffix].reverse()) : resolved;
        return realPathThroughExistingAncestor(combined, depth + 1);
      }
      const real = await realpath(probe);
      return suffix.length > 0 ? path.join(real, ...suffix.reverse()) : real;
    } catch {
      const parent = path.dirname(probe);
      if (parent === probe) {
        return target;
      }
      suffix.push(path.basename(probe));
      probe = parent;
    }
  }
}

/**
 * Resolve and authorize a path for reading or writing.
 *
 * - `read`: any absolute/resolved path is allowed in every mode.
 * - `write`: `workspace_write` confines the real target to the real workspace
 *   root; `full_access` allows any path.
 */
export async function resolveAuthorizedPath(
  rawPath: string,
  workspaceRoot: string,
  mode: PermissionMode,
  purpose: "read" | "write",
): Promise<{ absolute: string; display: string; insideWorkspace: boolean }> {
  const absolute = resolveUserPath(rawPath, workspaceRoot);
  const root = workspaceRoot ? path.resolve(workspaceRoot) : "";
  if (!root) {
    return { absolute, display: absolute, insideWorkspace: false };
  }
  const realRoot = await realPathThroughExistingAncestor(root);
  const realTarget = await realPathThroughExistingAncestor(absolute);
  const inside = isInside(root, absolute) && isInside(realRoot, realTarget);
  if (purpose === "write" && mode !== "full_access" && !inside) {
    throw new ToolPermissionError(
      `The path "${rawPath}" is outside the workspace folder. Workspace write mode only allows writing inside it; switch to Full access to write elsewhere.`,
    );
  }
  const display = inside ? path.relative(root, absolute).split(path.sep).join("/") : absolute;
  return { absolute, display, insideWorkspace: inside };
}

/** Format a path for output: workspace-relative when inside it, absolute otherwise. */
export function displayPath(absolute: string, workspaceRoot: string): string {
  if (!workspaceRoot) {
    return absolute;
  }
  const root = path.resolve(workspaceRoot);
  const candidate = path.resolve(absolute);
  if (!isInside(root, candidate)) {
    return candidate;
  }
  return path.relative(root, candidate).split(path.sep).join("/") || ".";
}
