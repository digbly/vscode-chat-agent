/**
 * Per-call approval for shell commands in `workspace_write` mode.
 *
 * - A command that stays inside the workspace runs without asking.
 * - A command line naming a path outside the workspace asks first.
 * - A known destructive command asks whatever the working directory is.
 * - "Allow for the whole chat session" remembers the exact command + directory
 *   in memory only, for this conversation; nothing is persisted.
 * - No answer, a denial, an abort or a missing handler fails closed.
 *
 * The outside check reads the command line; it is a gate, not a sandbox, and is
 * biased towards asking when it cannot prove the command is confined.
 */

import os from "node:os";
import path from "node:path";

export type ApprovalDecision = "allow_once" | "allow_session" | "deny";

export interface ApprovalRequest {
  command: string;
  cwd: string;
  risky: boolean;
  /** Machine-readable reason: `risky_pattern`, `outside_workspace`. */
  reason: string;
}

export const MAX_COMMAND_PREVIEW_CHARS = 2_000;

const COMMAND_START = "(?:^|[;&|]\\s*)";
const WRAPPER =
  "(?:(?:npx|pnpx|bunx|pnpm\\s+exec|yarn\\s+exec|yarn|env|time|nice|command|exec|nohup)\\s+)?";

/** Patterns for commands whose effect is hard to undo or reaches outside. */
export const RISKY_PATTERN_SOURCES: readonly string[] = [
  `${COMMAND_START}sudo\\b`,
  `${COMMAND_START}${WRAPPER}rm\\s+(-[a-zA-Z]+\\s+)*(-[a-zA-Z]*r[a-zA-Z]*|--recursive)\\b`,
  `${COMMAND_START}${WRAPPER}git\\s+(push|reset\\s+--hard)\\b`,
  `${COMMAND_START}${WRAPPER}git\\s+clean\\b[^;&|]*(?:-[a-zA-Z]*f[a-zA-Z]*|--force\\b)`,
  `${COMMAND_START}${WRAPPER}git\\s+checkout\\s+(?:[^;&|]*\\s)?(?:--\\s+\\S|\\.(?:\\s|$)|-f\\b)`,
  `${COMMAND_START}${WRAPPER}git\\s+restore\\b`,
  `${COMMAND_START}${WRAPPER}find\\b[^;&|]*(?:\\s-delete\\b|-exec\\s+rm\\b)`,
  `${COMMAND_START}${WRAPPER}xargs\\b[^;&|]*\\srm\\b`,
  `${COMMAND_START}${WRAPPER}rsync\\b[^;&|]*--delete\\b`,
  `${COMMAND_START}${WRAPPER}(shred|truncate|wipefs)\\b`,
  `${COMMAND_START}(chmod|chown)\\s+(-R\\s+)?[0-7]{3,4}\\s+/`,
  `${COMMAND_START}${WRAPPER}(curl|wget)\\b[^|]*\\|\\s*(sudo\\s+)?(ba)?sh`,
  `${COMMAND_START}(shutdown|reboot|halt)\\b`,
  `${COMMAND_START}${WRAPPER}dd\\s+if=`,
  `${COMMAND_START}${WRAPPER}mkfs\\b`,
  `${COMMAND_START}(killall\\b|pkill\\s+-9\\b)`,
  `${COMMAND_START}${WRAPPER}(npm|pnpm|yarn)\\s+(publish|unpublish)\\b`,
  `${COMMAND_START}${WRAPPER}docker\\s+(system\\s+prune|rm\\s+-f)`,
];

export const RISKY_PATTERNS: readonly RegExp[] = RISKY_PATTERN_SOURCES.map(
  (pattern) => new RegExp(pattern, "i"),
);

/** Return whether `command` matches a known destructive pattern. */
export function isRisky(command: string): boolean {
  return RISKY_PATTERNS.some((pattern) => pattern.test(command));
}

const DEVICE_PATHS = new Set(["/dev/null", "/dev/stdout", "/dev/stderr", "/dev/stdin", "/dev/tty", "nul"]);
const REDIRECT_CHARS = new Set(["<", ">", "&", "|"]);
const SEPARATORS = new Set([";", "&", "|", "(", ")"]);
const INTERPRETER_NAMES = new Set(["python", "node", "py", "sh", "bash", "zsh", "pwsh", "powershell"]);

function isWindows(): boolean {
  return process.platform === "win32";
}

/**
 * Split a command line into shell words, keeping separators (`;`, `&&`, `|`)
 * as separate words. Unterminated quotes fall back to a whitespace split, which
 * the caller treats conservatively.
 */
export function splitCommandWords(command: string): string[] {
  const windows = isWindows();
  const words: string[] = [];
  let current = "";
  let quote: '"' | "'" | null = null;
  for (let index = 0; index < command.length; index += 1) {
    const ch = command[index] ?? "";
    if (quote) {
      if (ch === "\\" && !windows && quote === '"') {
        const next = command[index + 1];
        if (next !== undefined) {
          current += next;
          index += 1;
          continue;
        }
      }
      if (ch === quote) {
        quote = null;
        continue;
      }
      current += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (current) {
        words.push(current);
        current = "";
      }
      continue;
    }
    if (SEPARATORS.has(ch)) {
      if (current) {
        words.push(current);
        current = "";
      }
      // Merge `&&` and `||` into a single separator word.
      if ((ch === "&" || ch === "|") && command[index + 1] === ch) {
        words.push(ch + ch);
        index += 1;
      } else {
        words.push(ch);
      }
      continue;
    }
    current += ch;
  }
  if (current) {
    words.push(current);
  }
  // Detect an unterminated quote: the caller falls back to a conservative split.
  if (quote) {
    return command.split(/\s+/).filter(Boolean);
  }
  return words;
}

function isSeparator(word: string): boolean {
  return word.length > 0 && [...word].every((ch) => SEPARATORS.has(ch));
}

function stripRedirections(word: string): string {
  let cleaned = word.replace(/^[0-9]+/, "");
  let index = 0;
  while (index < cleaned.length && REDIRECT_CHARS.has(cleaned[index] ?? "")) {
    index += 1;
  }
  cleaned = cleaned.slice(index);
  const gt = cleaned.lastIndexOf(">");
  if (gt !== -1) {
    return cleaned.slice(gt + 1);
  }
  const lt = cleaned.lastIndexOf("<");
  if (lt !== -1) {
    return cleaned.slice(lt + 1);
  }
  return cleaned;
}

/** Return the path `word` names, or `null` when it names no path. */
export function pathWord(word: string): string | null {
  let cleaned = word;
  if (cleaned.length >= 2 && cleaned.startsWith(cleaned[0] ?? "") && (cleaned[0] === "'" || cleaned[0] === '"') && cleaned.endsWith(cleaned[0] ?? "")) {
    cleaned = cleaned.slice(1, -1);
  }
  if (!cleaned || cleaned === "-") {
    return null;
  }
  if (/\s/.test(cleaned)) {
    return null;
  }
  cleaned = stripRedirections(cleaned);
  if (!cleaned || DEVICE_PATHS.has(cleaned.toLowerCase())) {
    return null;
  }
  if (cleaned.startsWith("-")) {
    const eq = cleaned.indexOf("=");
    if (eq === -1) {
      return null;
    }
    cleaned = cleaned.slice(eq + 1);
  }
  if (!cleaned) {
    return null;
  }
  if (cleaned === "." || cleaned === ".." || cleaned.startsWith("~") || cleaned.startsWith("$")) {
    return cleaned;
  }
  const separators = isWindows() ? ["/", "\\"] : ["/"];
  return separators.some((separator) => cleaned.includes(separator)) ? cleaned : null;
}

function isInterpreter(word: string): boolean {
  let name = word.replace(/\\/g, "/").split("/").pop()?.toLowerCase() ?? "";
  if (name.endsWith(".exe")) {
    name = name.slice(0, -4);
  }
  name = name.replace(/[\d.]+$/, "");
  return INTERPRETER_NAMES.has(name);
}

function expandPath(word: string): string | null {
  const home = os.homedir();
  let expanded = word.replace(/\$\{HOME\}/g, home).replace(/\$HOME/g, home);
  if (expanded === "~" || expanded.startsWith("~/") || expanded.startsWith("~\\")) {
    expanded = path.join(home, expanded.slice(1));
  }
  if (expanded.includes("$")) {
    return null;
  }
  return expanded;
}

function resolvedRelative(candidate: string, directory: string): string | null {
  const expanded = expandPath(candidate);
  if (expanded === null) {
    return null;
  }
  try {
    return path.resolve(path.isAbsolute(expanded) ? expanded : path.join(directory, expanded));
  } catch {
    return null;
  }
}

function isInside(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

/**
 * Return whether `command` may touch a path outside the workspace root.
 * `true` (ask) is the safe answer for anything that cannot be resolved.
 */
export function reachesOutsideProject(command: string, workdir: string, root: string): boolean {
  const project = path.resolve(root);
  const directory = path.resolve(workdir);
  if (!isInside(project, directory)) {
    return true;
  }
  let atCommand = true;
  for (const word of splitCommandWords(command)) {
    if (isSeparator(word)) {
      atCommand = true;
      continue;
    }
    if (atCommand) {
      atCommand = false;
      const rawCommand = pathWord(word) ?? word;
      if (isInterpreter(rawCommand)) {
        continue;
      }
    }
    const candidate = pathWord(word);
    if (candidate === null) {
      continue;
    }
    const resolved = resolvedRelative(candidate, directory);
    if (resolved === null) {
      return true;
    }
    if (!isInside(project, resolved)) {
      return true;
    }
  }
  return false;
}

/**
 * Whether a command needs the user's decision in workspace-write mode, and
 * why. Returns `null` when the command may run without asking.
 */
export function approvalReasonFor(
  command: string,
  workdir: string,
  root: string,
): { risky: boolean; reason: string } | null {
  const risky = isRisky(command);
  const outside = reachesOutsideProject(command, workdir, root);
  if (!risky && !outside) {
    return null;
  }
  return {
    risky,
    reason: risky && outside ? "risky_pattern, outside_workspace" : risky ? "risky_pattern" : "outside_workspace",
  };
}

/** Whether a command needs approval in workspace-write mode. */
export function needsApproval(command: string, workdir: string, root: string): boolean {
  return approvalReasonFor(command, workdir, root) !== null;
}

/** Return the command line capped for display. */
export function commandPreview(command: string): string {
  const cleaned = command.trim();
  if (cleaned.length <= MAX_COMMAND_PREVIEW_CHARS) {
    return cleaned;
  }
  return `${cleaned.slice(0, MAX_COMMAND_PREVIEW_CHARS)}… (+${cleaned.length - MAX_COMMAND_PREVIEW_CHARS} more chars)`;
}

/**
 * Session-only grants for one conversation: exact `(command, cwd)` pairs held
 * in memory. A restart or logout forgets every grant.
 */
export class ApprovalGate {
  private readonly allowed = new Set<string>();

  private key(command: string, cwd: string): string {
    return `${command.trim()}\u0000${cwd}`;
  }

  /** Whether this exact command in this directory was granted. */
  allows(command: string, cwd: string): boolean {
    const cleaned = command.trim();
    if (!cleaned || !cwd) {
      return false;
    }
    return this.allowed.has(this.key(cleaned, cwd));
  }

  has(command: string, cwd: string): boolean {
    return this.allows(command, cwd);
  }

  /** Grant one exact command and directory for the rest of the session. */
  remember(command: string, cwd: string): void {
    const cleaned = command.trim();
    if (!cleaned || !cwd) {
      return;
    }
    this.allowed.add(this.key(cleaned, cwd));
  }

  grant(command: string, cwd: string): void {
    this.remember(command, cwd);
  }

  /** Return the grants as `[command, cwd]` pairs, for tests or diagnostics. */
  granted(): Array<[string, string]> {
    return [...this.allowed]
      .map((entry) => entry.split("\u0000") as [string, string])
      .sort((a, b) => a[0].localeCompare(b[0]));
  }

  clear(): void {
    this.allowed.clear();
  }

  get size(): number {
    return this.allowed.size;
  }
}
