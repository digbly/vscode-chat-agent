/**
 * Single source of truth for the shell used by `bash` foreground commands and
 * background jobs, and for the shell advertised in the system prompt.
 */

export interface ShellInvocation {
  file: string;
  args: string[];
}

/** Resolve the shell for the current platform (cmd.exe on Windows). */
export function resolveShell(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (platform === "win32") {
    return "cmd.exe";
  }
  const candidate = (env.SHELL ?? "").trim();
  return /(?:^|\/)(?:ba|da|z|k)?sh$/.test(candidate) ? candidate : "/bin/bash";
}

/** Build the argv that runs `command` through the resolved shell. */
export function commandInvocation(command: string, platform: NodeJS.Platform = process.platform): ShellInvocation {
  if (platform === "win32") {
    return { file: "cmd.exe", args: ["/d", "/s", "/c", command] };
  }
  return { file: resolveShell(platform), args: ["-lc", command] };
}
