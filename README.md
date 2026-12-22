# Digbly for VS Code

A coding-agent chat for VS Code, backed by the Digbly API gateway
([`project-builder`](https://github.com/juzaweb/project-builder)). It runs the agent loop and every
tool locally in the extension host against the folder you have open — like the
[Digbly Desktop](https://github.com/juzaweb/digbly-desktop) client — and uses the Digbly gateway
only for model completions.

- Chat in the Activity Bar sidebar or in an editor tab.
- Streaming Markdown answers, collapsible reasoning ("Thinking"), tool rows with full output and
  copy/open actions, notices, approval and question cards, context meter.
- Local tools: `read`, `read_image`, `write`, `edit`, `glob`, `grep`, `bash` (+ background
  `job_list`/`job_output`/`job_kill`), `todo_write`, `ask_user_question`, `present`, `web_fetch`.
- Three permission modes: **Read-only**, **Workspace write** (default) and **Full access**.
  Workspace-write shell commands that touch paths outside the workspace, match a risky pattern, or
  use shell constructs the checker cannot inspect (inline interpreter code, command substitution,
  heredocs, `cmd`/PowerShell wrappers, unknown `~user`/`%VAR%` paths) ask for approval; grants are
  remembered for the chat session only. The gate is biased to asking; it is not a sandbox.
- Digbly sign-in through the browser (OAuth2 authorization code + PKCE, loopback redirect);
  tokens are stored only in VS Code `SecretStorage`.
- Conversation history saved under the extension's global storage, `/compact` summary checkpoint,
  **automatic compaction** when a request would cross the context budget (DSH-style: trim
  oversized tool results first, then summarize older turns; also recovers once from a
  provider context-overflow error), context budget with tool-output spilling to files, `@file`
  mentions, 21-language UI.

See [`docs/plans/01-vscode-extension-mvp-plan.md`](docs/plans/01-vscode-extension-mvp-plan.md)
for the full design, edge cases and test plan.

## Requirements

- VS Code 1.96 or newer.
- Node.js 20.12+ and [pnpm](https://pnpm.io/) for development (`pnpm install`).
- A running Digbly API (`project-builder`), reachable at the API base URL set at build time. The default
  is `https://api.digbly.com/v1`.
- The backend migration that seeds the `digbly-vscode` OAuth client
  (`0077_seed_vscode_oauth_client` in `project-builder`). Run `make migrate` / `alembic upgrade
  head` there, or ask an administrator to register a loopback OAuth client with id
  `digbly-vscode` and redirect path `/callback` in the admin OAuth clients screen.
- At least one AI provider and model configured in the Digbly admin AI settings so
  `GET /v1/models` returns models.

## Build and run

```bash
pnpm install
pnpm build          # bundles dist/extension.js and dist/webview.js + webview.css
```

Open this folder in VS Code and press **F5** ("Run Extension"), or run the built extension from a
VS Code Extension Development Host. Then open the **Digbly** icon in the Activity Bar (or run
**Digbly: Open Chat** from the Command Palette; **Digbly: Open Chat in Editor** opens an editor
tab). The extension is not published to the Marketplace yet; `pnpm package` produces a `.vsix` you
can install with `code --install-extension digbly-vscode-0.1.0.vsix` or "Install from VSIX…".
`pnpm package` passes `--baseContentUrl`/`--baseImagesUrl` for the
`digbly/vscode-chat-agent` GitHub repository so README links resolve; `package.json` carries the
matching `repository`, `homepage` and `bugs` metadata.

### API endpoint

The endpoint is fixed at build time from `DIGBLY_API_BASE_URL`. Unset or empty means
`https://api.digbly.com/v1`. Development builds (`pnpm build`, `pnpm watch`) also read a `.env`
file in the repository root (the shell wins); `pnpm package` ignores it.

```bash
# .env, for a local backend
DIGBLY_API_BASE_URL=http://127.0.0.1:8000/v1

# package for another server
DIGBLY_API_BASE_URL=https://api.example.com/v1 pnpm package
```

HTTPS is required for non-loopback hosts; plain HTTP is accepted only for `127.0.0.1`,
`localhost` or `[::1]`. URLs with userinfo, query strings or fragments fail the build. Sessions
are stored per endpoint.

### Settings

| Setting | Default | Meaning |
| --- | --- | --- |
| `digbly.oauthClientId` | `digbly-vscode` | OAuth client id used for browser sign-in. |
| `digbly.defaultModel` | empty | Model id from `/v1/models`; empty picks the first available model. |
| `digbly.defaultReasoningLevel` | empty | Reasoning level for new conversations when the model supports levels. |
| `digbly.defaultPermissionMode` | `workspace_write` | `read_only`, `workspace_write` or `full_access`. |
| `digbly.language` | `auto` | UI language; `auto` follows the VS Code display language and falls back to English. |
| `digbly.allowPrivateWebFetch` | `false` | Allow `web_fetch` to reach loopback/private/link-local hosts. Only enable when you trust the content the agent processes. |
| `digbly.autoCompact` | `true` | Automatically compact old history when a request would cross the context budget (trim oversized tool results, then summarize older turns); also retries once after a context-overflow error. |

Changing `digbly.oauthClientId` signs the current session out; sign in again
with the new client. Conversations and model selections are per workspace folder.

## Sign in

1. Click **Sign in with browser** in the chat view (or run **Digbly: Sign in**).
2. The extension starts a temporary loopback listener on `127.0.0.1:<port>/callback`, opens the
   Digbly sign-in page in your browser with a PKCE challenge and `state`.
3. After you sign in, the browser redirects back; the extension validates `state`, exchanges the
   code for an access + refresh token, and stores them in VS Code `SecretStorage`.
4. The access token is refreshed automatically on expiry or on a `401`; a revoked refresh token
   signs you out with a notice.

The extension sends `X-Client-Type: desktop` and no `X-Project-Id` to `/v1/chat/completions`: the
open folder is the workspace, so the gateway does not prepend the server-side project prompt. The
extension builds its own system prompt (role, workspace root, OS/shell/path hints, permission mode,
safety rules). Signing in also works against a remote HTTPS deployment of the API.

## Using the chat

- **Transcript**: user rows, assistant Markdown (code blocks with Copy, links open externally),
  collapsible **Thinking** for model reasoning, tool rows (click to expand arguments/output; denied
  and failed calls are marked), notices, and **Open** buttons for files delivered with `present`.
- **Composer**: `Enter` sends, `Shift+Enter` adds a newline. While a turn runs the send button
  becomes **Stop**; messages sent meanwhile are queued and run in order after the turn ends.
  `@` opens a workspace file picker (up to 5 attachments per message; attached files are read into
  the user message, capped at 50 KB each / 150 KB total; binary files are skipped with a note).
- **`/compact`** (typed in the composer or the header button) summarizes older turns with one model
  call and replaces them with a checkpoint; the visual transcript is kept and a notice reports how
  many turns/tokens were saved. Compaction errors and "not enough history" are shown inline.
- **Automatic compaction** (`digbly.autoCompact`, on by default): before each model request the
  loop estimates the request against the same pressure budget as the desktop client
  (`min(window × 0.8, window − output − headroom)` with `headroom = min(65,536, (window − output) / 4)`).
  When the budget is crossed it first prunes tool results above 8,192 characters to 4,096 + 1,024
  characters with an omission marker (no model call; if that relieves the pressure, nothing is
  summarized), then summarizes the oldest span into a checkpoint while keeping the newest user
  turns that fit within ~16% of `window − output` verbatim (at most one retry while pressure
  remains). A provider `context_length_exceeded` error triggers one automatic
  prune/summarize + retry instead of only the aggressive refit. Notices report what was done
  (turns compacted, tool results trimmed, tokens saved); the full tool output stays in the
  transcript and spill file, while the model history keeps the pruned version.
- **Model picker**: shows `/v1/models` entries (`alias (id)`); reasoning picker appears when the
  selected model declares `reasoning_levels`. Selecting a model/reasoning level saves it as the
  default for new conversations and updates the current conversation.
- **Permission mode picker**: Read-only / Workspace write / Full access. Full access allows writes
  to any path and never asks for shell approval; the UI warns before it is selected.
- **Context meter**: estimated tokens used for the next request (messages + tool schemas) against
  the model's `context_window`; refreshing/compacting updates it.
- **History**: the conversation picker lists conversations for the current folder (newest first);
  rename inline, delete (with confirmation), or start a new conversation.
- **Settings dialog**: language, allow-private-fetch, auto-compact,
  sign out, version. Workspace-level VS Code settings still apply.

### Conversations and storage

All local state lives under the extension's `globalStorageUri`:

- `conversations/<uuid>.json` — model messages (OpenAI wire shape + stored reasoning) and the UI
  transcript items, title, model/mode selection and workspace folder. Writes are atomic
  (temp file + rename); corrupt files are skipped on load and never crash the chat.
- `tool-output/` — full output of tool results that exceeded the 24,000-character wire bound
  (the model receives 16,000 characters of head + 6,000 of tail plus the spill path). Spill files
  older than 7 days are pruned in the background. `read`, `read_image` and `ask_user_question` keep
  their own bounds (a `read` page is at most 2,000 lines / 50 KB) and are not passed through the
  24,000-character window.

Tokens live only in `SecretStorage`; they never enter the webview, settings or conversation files.
The webview itself only receives transcript/state and never talks to the API directly.

## Agent loop

The loop is a TypeScript port of the desktop client's `pb_agent_core`:

- Each step fits the conversation into the model's context window, advertises the tools allowed by
  the permission mode, streams one completion, and executes tool calls.
- Consecutive read-only concurrency-safe tools (`read`, `read_image`, `glob`, `grep`, `web_fetch`)
  overlap; everything else runs in order. `write`/`edit` are confined to the workspace in
  Workspace write mode and may write anywhere in Full access; `read` may read any path in all modes.
- Robustness guards: retries with backoff (`10/30/60/120/300 s`) only before any visible output;
  no retry after a partial stream; an incomplete SSE stream is an error; a tool call with invalid
  JSON or a hidden tool returns an error result to the model; stopping the turn aborts the stream
  and settles any pending approval/question (deny/skip) so the loop never deadlocks, kills
  foreground/background shell processes and still persists a valid message history. A turn stopped
  while an approval card is open or a tool is mid-flight never runs the tool afterwards.
- Loop guards: 10 identical tool calls in a row stops the turn (`repeat`); three repeated text
  blocks (1–8 lines, at least 24 characters) stop it (`looped`, keeping the streamed partial answer
  in history); only a successful `write`/`edit` resets the repeat counter (`bash` does not); a
  context-length error triggers one aggressive refit retry and then `overflow`;
  `length`/`max_tokens` finishes become `truncated`.
- Context fitting: recent 6 assistant/tool groups stay verbatim; older large tool results are
  stubbed (4,096 head + 1,024 tail); oldest groups are dropped with one merged removal note;
  leading system messages and the compaction checkpoint are pinned. Tool output above 24,000
  characters is truncated with a spill file, and ANSI escapes are stripped.
- `/compact` caps the summarized span to the request budget (oldest groups first, at a group
  boundary) so it also works when the history already exceeds the window; the rest stays verbatim
  for a later compaction. A summary that is not at least 50% shorter than its span is rejected.
- Auto-compaction (DSH-style, `autoCompact: true`): at each step before the request, when the
  measured request (messages + tools) exceeds the pressure budget, `pruneToolResults` rewrites
  over-budget tool results in the history; if still over, `compactMessages` summarizes the oldest
  span (token-retained tail ≈ `retainTokens`, span capped to the budget) and retries at most once
  while pressure remains. On a provider context-overflow error it runs the same prune +
  summarize with a minimal tail (newest user turn(s), `keepRecentGroups: 2`) and retries the
  request once; when no compactable history exists it falls back to the aggressive refit. Summary
  calls use the current model, consume one model request, and carry no tools; failures are
  non-fatal (the turn continues through the fitter/aggressive path).

## Tools

| Tool | Read-only | Workspace write | Full access | Notes |
| --- | --- | --- | --- | --- |
| `read` | yes | yes | yes | Any path; line-numbered pages up to 2,000 lines / 50 KB per call (an explicit `end_line` is also capped at 2,000 lines); reads only the first 2 MB from disk; binary files rejected. |
| `read_image` | yes | yes | yes | PNG/JPEG/GIF/WebP by signature, ≤5 MB, ≤4 images / 12 MB per turn; attached to the next user message. Hidden for text-only models. |
| `glob` | yes | yes | yes | `fast-glob` file listing; skips `node_modules`, `.git`, `dist`, build/cache folders; capped results. |
| `grep` | yes | yes | yes | Regex search across workspace files; `include` supports brace/path globs (`*.{ts,tsx}`, `src/**/*.ts`); capped matches; skips binary/oversized files and ignored folders. Regex runs in a short-lived worker thread with a 2 s batch deadline so catastrophic backtracking cannot block the extension host; Stop cancels the scan. |
| `web_fetch` | yes | yes | yes | `http(s)` only; blocks loopback/private/link-local/reserved hosts (including IPv4-mapped IPv6 forms) unless `digbly.allowPrivateWebFetch`; DNS is resolved once per hop and the connection is pinned to that address (closing DNS rebinding) with redirects revalidated; 20 s timeout; HTML converted to text. |
| `todo_write` | yes | yes | yes | Updates the agent's todo list; works without a workspace folder. |
| `ask_user_question` | yes | yes | yes | Pauses the turn and shows the question card; skip/timeout returns "skipped". |
| `present` | yes | yes | yes | 1–4 existing workspace files; the transcript renders **Open** buttons. |
| `write` | – | inside workspace | any path | Creates parent folders; symlink (including dangling symlink)/`..` escapes are rejected in Workspace write. |
| `edit` | – | inside workspace | any path | Exact string replacement; must match once unless `replace_all`; a CRLF file is retried with its line endings when the old text was copied from `read` output. |
| `bash` | – | workspace cwd, approval when needed | unrestricted | Shell command; default 120 s, max 630 s timeout; optional `workdir` and `run_in_background`; combined stdout/stderr with exit code. |
| `job_list` / `job_output` / `job_kill` | – | yes | yes | Background commands (max 8 running, 20 retained); `job_output` supports `wait`/`timeout_ms` ≤120 s and incremental cursors; process-group kill with a 2 s grace period. |

Workspace-write `bash` approval triggers when the command reaches outside the workspace (including
quoted paths with spaces, attached short-option paths like `-o/tmp/out`, `NAME=/tmp/x` assignments,
`~user` and `%VAR%` paths), matches a destructive pattern (for example `sudo`, `rm -rf`,
`git reset --hard`/`git push` even after git global flags or wrappers such as `env`/`timeout`/
`xargs`/`nohup`, newline- or `&&`-separated commands, `curl | sh`, `chmod -R`, `dd`, `mkfs`,
`docker prune`, Windows `del /s`/`rd /s`/`Remove-Item`), or uses a construct the checker cannot
inspect (`bash -c`, `python -c`, `node -e`, `eval`, `$(...)`, backticks, heredocs, unbalanced
quotes, `cmd /c`/PowerShell, `awk system()`), with a warning on the card. The card offers **Run
once**, **Allow for the whole chat session** (exact command + working directory, in memory only)
and **Deny**. Denied, closed, aborted or timed-out approvals fail closed. `bash` without a
workspace folder, and all command tools in Read-only mode, are hidden from the model and refused at
dispatch. This is a warning gate, not a sandbox: extremely obfuscated shell, environment variable
indirection or scripting languages not listed above cannot be proven confined, so review the
command text on the card.

`read_image` results are delivered in a follow-up user message as `image_url` parts because tool
messages are text-only on the wire; this follows the desktop/web agent design. Images count toward
the per-turn budget and are stored in the conversation history.

## Webview protocol

`src/shared/types.ts` and `src/shared/protocol.ts` define the typed `UiState`, transcript items and
`HostMessage` / `WebviewMessage` unions. The extension host is the source of truth:

1. Webview posts `ready`; the host replies with `state`.
2. Webview posts `send`, `stop`, `compact`, picker/setting changes, approval decisions and
   question answers.
3. Host streams `turnStarted`, `textDelta`, `reasoningDelta`, `toolStart`, `toolProgress`,
   `toolEnd`, `notice`, `pendingPrompt`, `todos`, `context`, and finally `turnEnded` followed by a
   full `state` snapshot. Full `state` is also broadcast on queue/settings/conversation changes.
4. The sidebar and editor panel can be open at once; both receive the same events. Closing a view
   does not stop a turn; reopening it restores state and any pending prompt.
5. Lifecycle: sign-in can be cancelled by Sign out / endpoint change / window close (the loopback
   wait and token exchange abort, and a late completion cannot persist tokens); sign-out clears
   local tokens first and revokes server-side with a 5 s cap; a revoked refresh token (only when
   storage still holds that token) signs the UI out instead of showing an empty signed-in shell;
   a transient profile/network failure keeps the tokens; refresh-token rotation is adopted from
   shared `SecretStorage` so multiple VS Code windows do not sign each other out; deleting the
   active conversation mid-turn never resurrects its file; queued prompts typed during compaction
   or a conversation switch run when the controller is idle again.

Security: the webview HTML is CSP-locked (`default-src 'none'`, nonce-only scripts, webview
resource + `data:` images only, no network connections), Markdown is rendered with `html: false`
and link hrefs are limited to `http(s)`/`mailto`; inline `data:image/...` Markdown images render,
remote Markdown images show as alt text (no beacons / IP leak), and `data:` URLs never become
clickable links. Tool output is rendered as text. Opening files and `@file` attachments resolve
real paths and are confined to the workspace folder (symlinks included); opening URLs is limited
to `http(s)`/`mailto`. The document language tracks the UI locale for screen readers, and the
`@file` mention popup exposes a combobox/listbox ARIA contract.

## Localization

UI copy lives in `src/i18n/locales/*.json`, keyed by the English source string, with the same 21
languages and language names as the Digbly web and desktop clients. Every literal `t(locale,
"English string", params)` call is extracted by:

```bash
pnpm i18n:extract     # refreshes en.json and reports keys missing from other locales
```

Known keys are reused from the desktop catalogs; new keys are translated in every locale. Missing
keys and unknown locales fall back to English.

## Development

```bash
pnpm install
pnpm typecheck      # tsc --noEmit
pnpm test           # vitest run (unit tests only, no VS Code needed)
pnpm build          # bundles extension + webview
pnpm watch          # rebuild on change
pnpm check          # typecheck + test + build
pnpm package        # build + @vscode/vsce package --no-dependencies → digbly-vscode-0.1.0.vsix
```

Layout:

```
src/
  extension.ts            activation, commands, view/panel registration
  host/                   VS Code layer: controller (state + turns), webview bridge, views
  core/                   Node-only, unit-tested: auth/OAuth, API client, SSE, conversations
  core/agent/             agent loop, context budget, compaction, prompts, tool runtime
  core/agent/tools/       built-in tool implementations, approval gate, jobs, image budget
  shared/                 types + webview protocol shared with the browser bundle
  webview/                React chat UI, Markdown renderer, styles
  i18n/                   languages + 21 locale catalogs
media/                    Activity Bar icon and brand image
scripts/                  i18n extraction helper
docs/plans/               design and decisions
test/                     (optional) integration-style unit tests
```

`src/core/**` must not import `vscode`; that is what keeps the loop, tools, client and auth unit
testable in plain Node. Tests use temporary directories and local loopback HTTP servers only; no
external network is required.

### Manual QA checklist (Extension Development Host)

1. `pnpm check` passes; press F5 with a workspace folder open.
2. Sign in through the browser; the model picker fills from `/v1/models`; reload works.
3. Send a prompt → streamed Markdown/reasoning; Stop mid-stream keeps partial content and persists.
4. Ask the agent to read/edit a file → tool rows expand/collapse; `write` outside the workspace is
   rejected in Workspace write and allowed in Full access.
5. Ask it to run a shell command that touches outside the workspace or looks destructive → approval
   card; test Run once / Allow for the session / Deny; Stop while waiting fails closed.
6. Ask it to run a long command in the background → `job_output` waits and reports exit status;
   killing the job works; Stop kills running jobs.
7. `@file` mention attaches a file (over-limit and binary files are skipped with a note).
8. `/compact` on a longer conversation adds the checkpoint notice; history reloads after window
   reload; corrupt conversation file is skipped. With auto-compact on (default), a long
   conversation or a large tool result triggers an automatic "Auto-compacted ..."/"Trimmed ..."
   notice before the next request; turning it off in Settings stops that while `/compact` still
   works.
9. Switch language in Settings (for example Tiếng Việt, 日本語) → UI retranslates live; light/dark
   themes both remain readable; narrow sidebar and wide editor panel layouts hold up.
10. Build with an invalid `DIGBLY_API_BASE_URL` → the build fails with a readable error.
11. Open the sidebar and editor panel together; confirm both stream and can answer prompts.
12. Toggle read-only mode → write/shell tools disappear; full access requires the warning.

## Limitations (MVP)

- No skills, document readers, subagents/workflow, MCP proxy, goals/schedules, worktrees, CodeGraph,
  project runtime/terminal tabs, or server-side project/workspace sync yet.
- No image attachments in the composer (the agent can still open workspace images with
  `read_image`); attachments are text files.
- No token/credit usage UI beyond the context meter; no audit log written to disk.
- The conversation transcript is kept in full visually after `/compact` / auto-compaction; only the
  model history is compacted. Auto-pruned tool results keep their full text in the transcript and
  spill file, while the persisted model history stores the head/tail stub.
- Auto-compaction summarizes with the same model route as the current request (no separate
  summarization model and no model-switch capacity pre-check like DSH); it cannot shrink the
  system prompt, tool schemas or one indivisible oversized message, where it falls back to the
  fitter/overflow notice.
- Windows/macOS/Linux shell handling follows the desktop design (`cmd.exe` on Windows, `/bin/bash`
  or `/bin/sh` elsewhere); shell sandboxing is not part of the MVP.
