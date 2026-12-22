/**
 * Per-call approval for shell commands in `workspace_write` mode.
 *
 * - A command that stays inside the workspace runs without asking.
 * - A command line naming a path outside the workspace asks first.
 * - A known destructive command asks whatever the working directory is.
 * - Commands the checker cannot parse (inline interpreter code, command
 *   substitution, heredocs, unquoted cmd/PowerShell payloads, unknown `~user`
 *   or `%VAR%` paths) ask instead of being assumed safe.
 * - "Allow for the whole chat session" remembers the exact command + directory
 *   in memory only, for this conversation; nothing is persisted.
 * - No answer, a denial, an abort or a missing handler fails closed.
 *
 * The check reads the command line; it is a gate, not a sandbox. It is biased
 * towards asking whenever it cannot prove the command is confined.
 */

import os from "node:os";
import path from "node:path";

import type { ApprovalDecision, ApprovalRequest } from "./types";

export type { ApprovalDecision, ApprovalRequest };

const COMMAND_START = "(?:^|[;&|]\\s*)";
const ENV_ARGS = "(?:\\s+[A-Za-z_][A-Za-z0-9_]*=\\S+)*";
const WRAPPER =
  `(?:(?:npx|pnpx|bunx|pnpm\\s+exec|yarn\\s+exec|yarn|env${ENV_ARGS}|time(?:\\s+-\\S+)*|nice(?:\\s+[^;&|\\s]+)*|command|exec|nohup|setsid|timeout(?:\\s+[^;&|\\s]+)+|xargs(?:\\s+[^;&|\\s]+)*)\\s+)?`;
const GIT_PREFIX =
  "git\\s+(?:(?:-C\\s+\\S+|--?[A-Za-z][A-Za-z0-9-]*(?:=\\S+)?)\\s+)*";

/** Patterns for commands whose effect is hard to undo or reaches outside. */
export const RISKY_PATTERN_SOURCES: readonly string[] = [
  `${COMMAND_START}sudo\\b`,
  `${COMMAND_START}${WRAPPER}rm\\s+(-[a-zA-Z]+\\s+)*(-[a-zA-Z]*r[a-zA-Z]*|--recursive)\\b`,
  `${COMMAND_START}${WRAPPER}${GIT_PREFIX}(push|reset\\s+--hard)\\b`,
  `${COMMAND_START}${WRAPPER}${GIT_PREFIX}clean\\b[^;&|]*(?:-[a-zA-Z]*f[a-zA-Z]*|--force\\b)`,
  `${COMMAND_START}${WRAPPER}${GIT_PREFIX}checkout\\s+(?:[^;&|]*\\s)?(?:--\\s+\\S|\\.(?:\\s|$)|-f\\b)`,
  `${COMMAND_START}${WRAPPER}${GIT_PREFIX}restore\\b`,
  `${COMMAND_START}${WRAPPER}find\\b[^;&|]*(?:\\s-delete\\b|-exec\\s+rm\\b)`,
  `${COMMAND_START}${WRAPPER}xargs\\b[^;&|]*\\srm\\b`,
  `${COMMAND_START}${WRAPPER}rsync\\b[^;&|]*--delete\\b`,
  `${COMMAND_START}${WRAPPER}(shred|truncate|wipefs)\\b`,
  `${COMMAND_START}(chmod|chown)\\s+(-R\\s+)?[0-7]{3,4}\\s+/`,
  `${COMMAND_START}${WRAPPER}(curl|wget)\\b[^|]*\\|\\s*(sudo\\s+)?(ba|da|z|k)?sh`,
  `${COMMAND_START}(shutdown|reboot|halt)\\b`,
  `${COMMAND_START}${WRAPPER}dd\\s+if=`,
  `${COMMAND_START}${WRAPPER}mkfs\\b`,
  `${COMMAND_START}(killall\\b|pkill\\s+-9\\b)`,
  `${COMMAND_START}${WRAPPER}(npm|pnpm|yarn)\\s+(publish|unpublish)\\b`,
  `${COMMAND_START}${WRAPPER}docker\\s+(system\\s+prune|rm\\s+-f)`,
  // Windows destructive commands (cmd.exe and PowerShell).
  `${COMMAND_START}(del\\s+/[a-z]*[sq]|rd\\s+/s|rmdir\\s+/s|format\\s+[a-z]:|diskpart|reg\\s+delete|taskkill\\s+/f\\b)`,
  `${COMMAND_START}(Remove-Item|Remove-ItemProperty|Clear-Content|Format-Volume|Stop-Computer)\\b`,
];

/**
 * Commands the checker cannot inspect or prove confined: inline interpreter
 * payloads, evaluated strings, shell substitutions, heredocs, unbalanced
 * quotes and cmd/PowerShell wrappers. These ask with reason
 * `uninspectable_command`.
 */
export const UNINSPECTABLE_PATTERN_SOURCES: readonly string[] = [
  // `bash -c '...'`, `sh -c`, `zsh -lc`, `dash -c`, `ksh -c`.
  `${COMMAND_START}${WRAPPER}(?:ba|da|z|k)?sh\\s+(?:-[A-Za-z]*c\\b|--command\\b)`,
  // `python -c`, `node -e`, `perl -e`, `ruby -e`, `php -r`, `deno eval`, ...
  `${COMMAND_START}(?:python[\\d.]*|py|node(?:js)?|deno|bun|perl|ruby|php|lua|osascript)\\b[^;&|]*(?:\\s+-[A-Za-z]*(?:c|e|r)\\b|\\s+eval\\b|\\s+--eval\\b)`,
  // `eval "..."`.
  `${COMMAND_START}${WRAPPER}eval\\b`,
  // PowerShell/cmd wrappers (payload syntax is not analysed).
  `${COMMAND_START}(?:cmd(?:\\.exe)?\\s+/[ck]\\b|powershell(?:\\.exe)?\\b|pwsh\\b)`,
  // awk programs can call `system()` / pipe commands.
  `${COMMAND_START}awk\\b[^;&|]*\\bsystem\\s*\\(`,
];

export const RISKY_PATTERNS: readonly RegExp[] = RISKY_PATTERN_SOURCES.map(
  (pattern) => new RegExp(pattern, "i"),
);
export const UNINSPECTABLE_PATTERNS: readonly RegExp[] = UNINSPECTABLE_PATTERN_SOURCES.map(
  (pattern) => new RegExp(pattern, "i"),
);

/**
 * Normalize separators so risky patterns anchored at a command start also see
 * newline-separated commands, subshells, command substitutions and backticks.
 */
export function normalizeCommand(command: string): string {
  return command
    .replace(/\r\n?/g, "\n")
    .replace(/\n/g, "; ")
    .replace(/`/g, "; ")
    .replace(/\$\(/g, "; ")
    .replace(/[()]/g, "; ");
}

/** Return whether `command` matches a known destructive pattern. */
export function isRisky(command: string): boolean {
  const normalized = normalizeCommand(command);
  return RISKY_PATTERNS.some((pattern) => pattern.test(normalized));
}

/** True when `command` contains a construct the approval checker cannot parse. */
export function isUninspectable(command: string): boolean {
  if (hasUnbalancedQuotes(command)) {
    return true;
  }
  const normalized = normalizeCommand(command);
  if (command.includes("`") || command.includes("$(")) {
    return true;
  }
  if (/<<</.test(command) || /<<-?\s*['"]?[A-Za-z_]/.test(command)) {
    return true;
  }
  return UNINSPECTABLE_PATTERNS.some((pattern) => pattern.test(normalized));
}

function hasUnbalancedQuotes(command: string): boolean {
  const windows = isWindows();
  let quote: '"' | "'" | null = null;
  for (let index = 0; index < command.length; index += 1) {
    const ch = command[index] ?? "";
    if (quote) {
      if (ch === "\\" && !windows && quote === '"') {
        index += 1;
        continue;
      }
      if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    }
  }
  return quote !== null;
}

const DEVICE_PATHS = new Set(["/dev/null", "/dev/stdout", "/dev/stderr", "/dev/stdin", "/dev/tty", "nul"]);
const REDIRECT_CHARS = new Set(["<", ">", "&", "|"]);
const SEPARATORS = new Set([";", "&", "|", "(", ")"]);
const INTERPRETER_NAMES = new Set([
  "python",
  "node",
  "nodejs",
  "py",
  "sh",
  "bash",
  "zsh",
  "dash",
  "ksh",
  "pwsh",
  "powershell",
  "perl",
  "ruby",
  "php",
]);

function isWindows(): boolean {
  return process.platform === "win32";
}

/**
 * Split a command line into shell words, keeping separators (`;`, `&&`, `|`,
 * `(`, `)`) as separate words and treating newlines as word boundaries.
 * Unterminated quotes fall back to a whitespace split; `isUninspectable`
 * separately rejects unbalanced quotes.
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

/**
 * Return the path candidate `word` names, or `null` when it names no path.
 * Quoted paths containing spaces, `NAME=value` assignments, attached short
 * option values (`-o/tmp/out`, `-C/tmp`) and unknown `~user`/`%VAR%` paths are
 * all surfaced so the outside check can resolve or reject them.
 */
export function pathWord(word: string): string | null {
  let cleaned = word;
  if (
    cleaned.length >= 2 &&
    (cleaned[0] === "'" || cleaned[0] === '"') &&
    cleaned.endsWith(cleaned[0] ?? "")
  ) {
    cleaned = cleaned.slice(1, -1);
  }
  if (!cleaned || cleaned === "-") {
    return null;
  }
  cleaned = stripRedirections(cleaned);
  if (!cleaned || DEVICE_PATHS.has(cleaned.toLowerCase())) {
    return null;
  }
  // `NAME=value` environment assignment: inspect the value.
  const assignment = /^[A-Za-z_][A-Za-z0-9_]*=(.*)$/.exec(cleaned);
  if (assignment) {
    cleaned = assignment[1] ?? "";
    if (!cleaned) {
      return null;
    }
  }
  if (cleaned.startsWith("-")) {
    const eq = cleaned.indexOf("=");
    if (eq !== -1) {
      cleaned = cleaned.slice(eq + 1);
    } else {
      // Attached value on a short option: `-o/tmp/out`, `-C/tmp`, `-f/etc/x`.
      const separatorIndex = cleaned.search(/[\\/]/);
      if (separatorIndex === -1) {
        return null;
      }
      cleaned = cleaned.slice(separatorIndex);
    }
  }
  if (!cleaned) {
    return null;
  }
  const pathish =
    cleaned === "." ||
    cleaned === ".." ||
    cleaned.startsWith("~") ||
    cleaned.startsWith("$") ||
    /%[^%]+%/.test(cleaned) ||
    /^[A-Za-z]:[\\/]/.test(cleaned) ||
    (isWindows() ? /[\\/]/.test(cleaned) : cleaned.includes("/"));
  if (pathish) {
    return cleaned;
  }
  // Quoted paths with spaces and no separator on POSIX are still checked when
  // they start with a separator; anything else with spaces is ordinary text.
  if (/\s/.test(cleaned)) {
    return null;
  }
  return null;
}

function isInterpreter(word: string): boolean {
  let name = word.replace(/\\/g, "/").split("/").pop()?.toLowerCase() ?? "";
  if (name.endsWith(".exe")) {
    name = name.slice(0, -4);
  }
  name = name.replace(/[\d.]+$/, "");
  return INTERPRETER_NAMES.has(name);
}

/**
 * Expand a path candidate; `null` means the value cannot be resolved (unknown
 * `~user`, unresolved `$VAR` or `%VAR%`) and the caller must ask.
 */
function expandPath(word: string): string | null {
  const home = os.homedir();
  let expanded = word.replace(/\$\{HOME\}/g, home).replace(/\$HOME/g, home);
  if (/^\$[A-Za-z_{]/.test(expanded)) {
    // Unresolved variable expansion: cannot prove where it points.
    return null;
  }
  if (/^%[^%]+%/.test(expanded) || expanded.includes("%")) {
    return null;
  }
  if (expanded === "~" || expanded.startsWith("~/") || expanded.startsWith("~\\")) {
    expanded = path.join(home, expanded.slice(1));
  } else if (expanded.startsWith("~")) {
    // `~user/...`: another user's home directory.
    return null;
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
  const uninspectable = isUninspectable(command);
  if (!risky && !outside && !uninspectable) {
    return null;
  }
  const reasons: string[] = [];
  if (risky) {
    reasons.push("risky_pattern");
  }
  if (outside) {
    reasons.push("outside_workspace");
  }
  if (uninspectable) {
    reasons.push("uninspectable_command");
  }
  return { risky, reason: reasons.join(", ") };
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

  /** Grant one exact command and directory for the rest of the session. */
  remember(command: string, cwd: string): void {
    const cleaned = command.trim();
    if (!cleaned || !cwd) {
      return;
    }
    this.allowed.add(this.key(cleaned, cwd));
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
