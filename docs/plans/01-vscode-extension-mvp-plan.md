# VS Code extension MVP — Digbly chat code agent

Date: 2026-12-22
Status: implemented (MVP)

## Goal

Build a VS Code extension (`digbly-vscode`) that gives users a chat code agent in the editor,
comparable to Claude Code / Copilot Chat, backed by the Digbly API gateway
(`~/projects/project-builder`). The extension runs the agent loop and tools locally in the VS Code
extension host, like `~/projects/digbly-desktop`, and talks to the gateway only for model
completions. The UI is a React webview available in the Activity Bar sidebar and as an editor tab,
localized in the same 21 languages as the desktop client.

Confirmed scope (MVP core):

- Local agent loop in the extension host; tools operate on the opened workspace folder.
- Auth: Digbly OAuth2 authorization code + PKCE (loopback redirect), tokens in VS Code
  `SecretStorage`; backend seeds a `digbly-vscode` loopback OAuth client.
- Streaming chat UI: Markdown answers, reasoning rows, tool rows, notices, approval/question cards,
  context meter, model/reasoning picker, permission-mode picker, conversation history.
- Tools: `read`, `read_image`, `write`, `edit`, `glob`, `grep`, `bash`, `job_list`, `job_output`,
  `job_kill`, `todo_write`, `ask_user_question`, `present`, `web_fetch`.
- Permission modes: Read-only / Workspace write / Full access, with session-scoped command
  approvals for `bash` in Workspace write.
- Context budget: request fitting, tool-output bounding and spill-to-file, `/compact` summary
  checkpoint, repeat/tool-loop guards, transient retry, context-overflow retry.
- `@file` mention attachments, `/compact`, conversation persistence (local files under
  `globalStorageUri`), 21-language UI.

Deferred: skills, read_document, subagents/workflow/team, MCP proxy, goals/schedules, worktree,
CodeGraph, integrated runtime, remote-control tunnel, credits UI, server project sync.

## Architecture

```
VS Code
├─ extension host (Node, TypeScript)                         ── src/extension.ts, src/core/**, src/host/**
│  ├─ DigblyController (chatController.ts) — source of truth for UI state and turns
│  ├─ AuthService (SecretStorage + OAuth PKCE loopback)      ── src/core/auth.ts, oauth.ts, config.ts
│  ├─ DigblyClient — OpenAI-compatible gateway + /v1/auth|models
│  ├─ ConversationStore — per-conversation JSON, atomic writes
│  ├─ agent loop + registry + tools (local, no `vscode` imports in testable core)
│  └─ WebviewSession — CSP'd webview HTML, postMessage bridge (sidebar view + editor panel)
└─ webview (browser, React + markdown-it)                    ── src/webview/**
   └─ Transcript, composer, approval/question cards, pickers, settings
```

Extension host modules under `src/core/**` must not import `vscode`, so they are unit-testable in
Node. The host layer adapts VS Code APIs (`SecretStorage`, `openExternal`, workspace paths,
`Webview`, config) and owns `vscode` imports.

### Server contract (project-builder)

- Gateway: `POST /v1/chat/completions` (`stream: true`, `tools`, `reasoning_effort`), OpenAI-compatible
  SSE: `data: {...}` chunks ending with `data: [DONE]`. `reasoning_content`/`reasoning` deltas are
  shown as thinking; `tool_calls` deltas are merged by index.
- Models: `GET /v1/models` → `{ data: [{ id, alias, context_window, max_tokens, reasoning_levels,
  vision }] }`. Model `context_window` sizes the context policy; `reasoning_levels` drives the
  reasoning picker.
- Auth: OAuth2 PKCE loopback (same shape as the desktop client): bind `127.0.0.1:<ephemeral>`,
  redirect path `/callback`, open `/v1/oauth/authorize?...` in the browser, validate `state`, code
  exchange `POST /v1/oauth/token` (form-encoded `grant_type=authorization_code`, `code`,
  `code_verifier`, `client_id`, `redirect_uri`), refresh via `POST /v1/auth/refresh` or OAuth token
  grant, logout `POST /v1/auth/logout`; profile `GET /v1/auth/me`.
- The extension sends no `X-Project-Id` (local folder is the workspace), so the server does not
  prepend the server project prompt or memory; the extension builds its own system prompt.
  `X-Client-Type: desktop` is sent to stay on the common/desktop prompt path if a project header is
  ever added. `X-Conversation-Id` is sent with the local conversation id.
- Backend change: new Alembic migration seeds OAuth client `digbly-vscode` (name "Digbly VS Code",
  type `loopback`, redirect path `/callback`, active) so browser sign-in works without admin
  setup. Admin-created clients remain possible.

### Agent loop

Port of the desktop `pb_agent_core` design (TypeScript):

- `runAgent(options)` is an async generator of `AgentEvent`s. Each step: fit messages to the model
  window, advertise mode-filtered tools, stream one completion, then execute tool calls.
- Tool-call batches: consecutive `concurrencySafe` calls run in parallel; all others run alone.
  Every tool call gets a `tool_start`/`tool_end` event; the assistant message stores the raw tool
  calls and each result is appended as a `tool` message in call order.
- `TurnEnd` reasons: `complete`, `stopped` (user abort), `error`, `truncated` (length/max_tokens),
  `looped` (repeated text block), `repeat` (identical tool call 10× in a row), `overflow`.
- Stop (`AbortSignal`) is checked between chunks and before each tool; an aborted tool returns an
  error outcome and the turn ends `stopped` with a valid message history (no dangling tool calls).
- Transient errors (408/425/429/5xx/network) retry with backoff `10/30/60/120/300` seconds only before
  any visible delta; after a partial stream, fail the turn (never duplicate an answer).
- Context overflow (HTTP 400 context-length error) triggers one aggressive refit/retry, then ends
  `overflow`.
- Repeat guards: identical tool call (name + normalized args) 10 times in a row stops the turn
  (a different call or a successful write resets the count); repeated text block (1–8 lines, ≥24
  chars, 3× in a row) stops the turn; advisory reminders before the hard stop.
- Context policy: default window 256k tokens, threshold 80%, retain 16%, headroom 64k, output cap
  from model metadata or default 16k; chars-per-token heuristic 3. Fit groups assistant+tool
  results: stub old large tool results, keep the newest 6 groups verbatim, drop the oldest groups
  with an explicit note, pin leading system and compaction checkpoint messages.
- `/compact`: summarize the oldest turns with a model call into one checkpoint (reject a summary
  that is not shorter), keep recent turns; persist the compacted model history, keep the visual
  transcript and add a notice.
- Tool output: `read` pages (2,000 lines / 50 KB); other results above 24k chars keep 16k head +
  6k tail and spill the full text under `<globalStorage>/tool-output/`; ANSI stripped; errors and
  `read` results not compressed.

### Tools and permission modes

| Tool | Read-only | Workspace write | Full access | Notes |
| --- | --- | --- | --- | --- |
| `read` | yes | yes | yes | any path; line-numbered, paged; binary rejected |
| `read_image` | yes | yes | yes | PNG/JPEG/GIF/WebP ≤5 MB, ≤4 images / 12 MB per turn, image attached to next user message |
| `glob`, `grep` | yes | yes | yes | skip `node_modules`, `.git`, caches; bounded results |
| `web_fetch` | yes | yes | yes | blocks loopback/private/link-local/reserved hosts unless allowed; revalidates redirects |
| `todo_write` | yes | yes | yes | no workspace needed |
| `ask_user_question` | yes | yes | yes | pauses turn; skip allowed |
| `present` | yes | yes | yes | ≤4 existing files; webview shows Open buttons |
| `write`, `edit` | hidden | inside workspace only | any path | successful write resets repeat guard |
| `bash`, `job_*` | hidden | workspace cwd; session approval when command reaches outside workspace or matches a risky pattern | unrestricted | background jobs, process-group kill, 120s default / 630s cap; `job_output` wait ≤120s |

Permission modes are enforced twice: hidden from advertised schemas and refused at dispatch.
File tools require a workspace folder; web/ask/todo work without one. Mobile approvals are
session-only (memory) and fail closed on deny, close, abort or missing handler.

### Webview protocol

`src/shared/types.ts` defines UI state/transcript/model metadata; `src/shared/protocol.ts` defines
typed `HostMessage`/`WebviewMessage` unions. Flow:

1. Webview posts `ready`; extension replies with full `state`.
2. Webview sends `send`/`stop`/`compact`/pick updates/approval decisions/question answers.
3. Extension streams `textDelta`/`reasoningDelta`/`toolStart`/`toolProgress`/`toolEnd`/`notice`/
   `pendingPrompt`/`todos`/`context` events; `turnEnded` is followed by a full `state` resync.
4. Extension broadcasts `state` on auth, models, workspace, conversation and settings changes;
   a newly opened sidebar/panel always receives the current state.
5. `openFile` opens a workspace-relative file at `WorkspaceRoot`; `openUrl` only allows
   `http(s)`/`mailto`; links in Markdown are intercepted and routed the same way.

Security: webview CSP (`default-src 'none'; style-src ${webview.cspSource} 'unsafe-inline'; img-src
${webview.cspSource} data: https:; script-src 'nonce-...'`), Markdown rendered with `html: false`
and safe link validation, tool output and transcripts treated as untrusted text. Tokens never
enter the webview or settings; only stored in `SecretStorage`. API base URL: fixed at build time from
`DIGBLY_API_BASE_URL` (tokens stored per URL); HTTPS required for
non-loopback hosts; loopback HTTP allowed for development; userinfo/query/fragment rejected.

### Persistence

- Settings in VS Code configuration (`digbly.*`), UI language in `digbly.language` (`auto` resolves
  from `vscode.env.language`, fallback English).
- Tokens in `SecretStorage` under `digbly.auth.tokens`; refresh token rotated on every refresh,
  profile cached in memory.
- Conversations in `<globalStorageUri>/conversations/<uuid>.json`, atomic write via temp+rename,
  corrupt files skipped; one conversation = model messages (OpenAI wire shape + stored reasoning)
  plus UI transcript items and per-conversation model/reasoning/mode. Titles derive from the first
  user message.
- Tool-output spill files in `<globalStorageUri>/tool-output/` (bounded, old files pruned).

## Error cases / edge cases

Auth:

- Loopback port busy → bind fails with clear error; no browser opened.
- Timeout (default 5 min), browser closed/denied (`error=access_denied`), invalid/missing `state`,
  missing `code`, token exchange failure, server error → user-visible error, no partial sign-in.
- Refresh failure/401 after one refresh attempt → tokens cleared, state signed-out, notice shown;
  in-flight turn fails cleanly.
- `digbly-vscode` client missing/inactive on an older backend → explain that the backend must run
  the migration / admin can register the client; API key fallback is not in MVP.
- Sign-out during a turn stops the turn and clears conversation state? (Sign-out keeps local
  conversations; stops turn.)

Gateway/loop:

- No model available / model list fails → chat disabled with reload action; never send empty model.
- SSE closed without `[DONE]`/finish reason → error (broken stream, no false success); malformed
  `data:` frames ignored; `[DONE]` only terminates.
- Tool call with invalid JSON arguments → error tool result to the model, turn continues.
- Unknown/hidden tool call → error tool result, turn continues.
- Abort during stream, during approval, during bash, during web fetch, during question → closes
  cleanly, kills child processes, resolves pending prompts as deny/skip, persists valid history.
- HTTP 401 → one refresh + retry; 402 credits → readable notice; 400 context overflow → one
  aggressive retry; other 4xx non-retryable; 5xx/429 transient retry only pre-output.
- LLM returns no text and no tool calls → assistant message with empty text, turn completes with
  a notice; empty user message rejected by composer.
- Parallel read tools one fails → each gets its own result; others continue.
- Background jobs: registry max 8 concurrent/20 retained; output ring buffer; exit code reported;
  `job_output(wait)` timeout returns current output; kill on stop/close/dispose; process-group kill
  with fallback.
- Path safety: `..`/symlink escaping workspace for write/edit in workspace_write rejected;
  read allows any path; binary read detected; file > read limit reports size; write/edit failure
  messages surfaced to model.
- `web_fetch`: non-http(s) scheme rejected; redirects to private hosts revalidated; >5 redirects
  rejected; size/time cap; timeout/abort; non-2xx status reported with body snippet.
- `present`: missing paths ignored/reported; >4 rejected; only paths inside/readable reported.
- `ask_user_question`: skip/timeout returns "skipped"; options bounded to 6; multiple allowed.
- Approval: session grant exact `(command, cwd)`; a different cwd/command asks again; full access
  never asks; read-only shell hidden; denied command returns model-readable error; audit not in MVP.

UI/host:

- No workspace folder: chat still works with web/ask/todo; file/shell tools hidden and refused;
  state shows "No folder open".
- Webview disposed/reopened mid-turn: state/pending prompt restored; stream continues (controller
  owns the turn, not the view).
- Multiple views (sidebar + editor) receive the same events; state resync on ready.
- Very long transcript/tool output rendering bounded (tool output collapsed; rendered text
  truncated? keep full but scrollable; large single messages render lazily? acceptable).
- Conversation file corrupt/missing → skip; delete current conversation → new empty conversation.
- Workspace folder change while busy → stop turn, switch conversation list to the new workspace.
- Config change: OAuth client id change/sign-out clears models/auth; language change updates UI live;
  model default change applies to new conversations.
- User sends while busy → queued (shown as queued count), sent after turn ends; stop clears queue?
  (keeps queue? — MVP: stop leaves queue; user can send again).
- i18n: unknown locale falls back to English; missing key falls back to English source; all 21
  locale files complete for used keys.
- Windows/macOS/Linux: shell selection (`cmd.exe` on Windows, `/bin/bash` or `/bin/sh` elsewhere),
  path separator handling, kill semantics (taskkill on Windows / process group kill POSIX).

## Testing

Vitest unit tests only for focused modules (no full-system retest):

- `sse.test.ts`: chunk splitting, delta parsing, `[DONE]`, malformed frames, stream close.
- `loop.test.ts`: text turn; tool call round-trip; tool error; abort; transient retry only before
  output; repeated tool guard; repeated text guard; parallel concurrency-safe batch; empty answer.
- `contextBudget.test.ts`: stub old tool results, drop oldest groups with note, pinned checkpoint,
  aggressive mode, usage percentage.
- `compaction.test.ts`: summarize older turns, rejection when not shorter.
- `toolOutput.test.ts`: head/tail truncation and spill path, ANSI strip.
- `tools.test.ts` (temp workspace): read paging/binary/path; write/edit confinement; glob/grep
  skips ignored dirs; bash approval/risk/session grant/full access/abort/timeout; jobs background
  output/kill/list; todo; ask skip; present; web_fetch private/redirect rules; read_image budget.
- `client.test.ts`: auth header/refresh, model parsing, SSE stream mapping, error mapping.
- `oauth.test.ts`: PKCE challenge, state mismatch, callback parsing, authorize URL.
- `conversations.test.ts`: save/load/list filter/delete/corrupt tolerance/title.
- `markdown.test.ts`: HTML escaped, javascript: link rejected, code fence preserved.
- `extension.ts`/controller/host: typecheck + build + manual F5 checklist (documented in README);
  no DOM/electron integration harness in MVP.

Acceptance: `pnpm typecheck`, `pnpm test`, `pnpm build`, `pnpm package` (VSIX) succeed; backend
targeted OAuth client migration test passes; README documents F5 run and OAuth/API setup.

## Work split (Agent Teams)

- `backend-oauth`: seed `digbly-vscode` OAuth client migration + test + docs in project-builder.
- `agent-core`: loop/events/context budget/compaction/repeat guard/tool output/prompts/registry +
  tests (`src/core/agent/*` excluding `tools/`, `jobs.ts`, `approval.ts`).
- `tools`: `tools/*` (read, read_image, write, edit, glob, grep, bash/jobs, todo, ask, present,
  web_fetch), `jobs.ts`, `approval.ts`, `imageBudget.ts` + tests.
- `auth-client`: config/oauth/auth/client/sse/errors + tests.
- `webview-ui`: React chat UI + styles + markdown renderer + tests for markdown.
- `i18n`: extract strings, build 21 locale files reusing desktop catalogs.
- Lead: scaffold/contracts, conversations store, controller, host webview wiring, extension,
  docs, i18n glue, integration, verification.


## Implementation outcome (2026-12-22)

All MVP items above are implemented and verified:

- `pnpm typecheck` passes (strict TypeScript, `src/core/**` has no `vscode` imports).
- `pnpm test` passes: 16 Vitest files / 188 focused tests (config + error mapping, SSE parser,
  OAuth PKCE/loopback flows, auth refresh/sign-out, API client SSE + 401 refresh, conversations,
  context budget/fitting, compaction, tool-output spilling, repeat guards, prompts, built-in tools,
  approvals, jobs, image budget, web-fetch policy, Markdown safety, webview state reducer).
- `pnpm build` bundles `dist/extension.js`, `dist/webview.js` and `dist/webview.css`; `pnpm package`
  produces `digbly-vscode-0.1.0.vsix`.
- `node scripts/extract-i18n.mjs --check` is green: 151 UI keys translated in all 21 languages
  (reusing the Digbly desktop catalogs where the source string matched, translating the rest).
- Backend: `project-builder` migration `0077_seed_vscode_oauth_client` (chained on
  `0073_seed_next_app_template`) idempotently seeds the `digbly-vscode` loopback OAuth client;
  focused migration + OAuth tests pass (`test_migrations.py`, `test_oauth.py`), README and
  `deploy/env/api.env.example` updated.

Deviations / decisions made during implementation:

- **Read paging** uses 2,000 lines or 50 KB per call (the plan's bound) and accepts both
  `offset`/`limit` and `start_line`/`end_line` aliases; lines are clipped at 500 chars.
- **Compaction** rejects a summary that is not at least 50% smaller than the span it replaces
  (`MIN_SHRINK_RATIO = 0.5`), matching the desktop client's guard; the checkpoint is stored as a
  user message starting with `COMPACTION_HEADING` and is pinned by the fitter.
- **Search caps**: `glob` returns at most 200 paths; `grep` returns at most 100 matches; both skip
  dependency/build/cache folders and binary files.
- **Jobs** read incrementally with an optional absolute `cursor`; when the cursor is omitted the
  registry advances a per-job default cursor (incremental like the desktop client). `job_output`
  `wait` is bounded to 120 s and is cancelled by Stop.
- **Tool output**: `read`, `read_image`, `ask_user_question` keep their own output format; other
  results are truncated at 24,000 chars (16,000 head + 6,000 tail + exact omission count) and
  spilled to `<globalStorage>/tool-output/`; ANSI escapes are stripped. The desktop's full RTK
  log filters were intentionally not ported (MVP scope).
- **Permissions** are enforced twice: hidden from the advertised schemas and refused at dispatch.
  `bash` approval triggers on risky patterns, paths outside the workspace, or constructs the
  checker cannot inspect (`uninspectable_command`: inline interpreter code, `eval`, command
  substitution, heredocs, unbalanced quotes, `cmd`/PowerShell wrappers, `awk system()`), and the
  checker also handles newline/`&&` command separators, git global flags, wrapper commands
  (`env`/`timeout`/`xargs`/`nohup`/`nice`), quoted paths with spaces, `NAME=value` assignments,
  attached short-option paths, `~user`/`%VAR%` paths and Windows destructive commands. Session
  grants are exact `(command, cwd)` pairs held in memory per conversation. The gate is documented
  as a warning gate biased to asking, not a sandbox.
- **Webview error turns**: the host appends localized notices for `stopped`, `truncated`, `looped`,
  `repeat`, `overflow`, `error` and empty answers before `turnEnded`; the webview renders those
  notice rows and only falls back to `turnEnded.error` if no notice arrived.
- **Repository metadata**: `package.json` and the `pnpm package` base-URL flags point at
  `digbly/vscode-chat-agent`, the target GitHub repository for the extension.

Not implemented (deferred as planned): skills, `read_document`, subagents/workflow/team tasks, MCP
proxy, goals/schedules, worktrees, CodeGraph/`project_graph`, integrated runtime, server project or
workspace sync, remote-control tunnel, credits/billing UI, audit log file, image attachments in the
composer.

Verification commands:

```bash
cd ~/projects/digbly-vscode-ext
pnpm check                                   # typecheck + 188 tests + build
node scripts/extract-i18n.mjs --check        # 151 keys, 21 locales complete
pnpm package                                 # digbly-vscode-0.1.0.vsix

cd ~/projects/project-builder/apps/api
.venv/bin/python -m pytest tests/test_migrations.py::test_vscode_oauth_client_migration_seeds_and_downgrades \
  tests/test_migrations.py::test_vscode_oauth_client_migration_keeps_an_existing_row \
  tests/test_oauth.py::test_vscode_client_authorizes_and_exchanges_a_code -q
```


## Automatic compaction (DSH-style, 2026-12-22)

Modeled on the DSH compaction policy (`dsh-compaction-basic`, verified against the installed
`@deepseek-ai/dsh` 0.3.0-rc.4 docs):

- **Setting**: `digbly.autoCompact` (boolean, default `true`; also a checkbox in the in-chat
  Settings dialog). Off = manual `/compact` only and the previous aggressive-refit overflow path.
- **Pressure trigger** (`pressure`, before every model request in `runAgent`): estimate
  `messages + tool schemas`; when it exceeds the resolved policy budget
  `min(window × 0.8, window − output − headroom)` (same formula as DSH; our existing
  `ContextPolicy.budgetTokens`), run compaction.
- **Prune first, then summarize** (matching DSH's `compaction-tool-result-pruner` →
  `compaction-basic` order): `pruneToolResults` rewrites tool results above 8,192 characters to
  4,096 head + omission marker + 1,024 tail; if that brings the request under budget, no model
  call is made. Otherwise `compactMessages` summarizes the oldest span into a checkpoint while
  keeping the newest user turns within `retainTokens` (16% of `window − output`) verbatim, with
  the span capped to the budget. At most one extra summarization attempt runs while pressure
  remains (`AUTO_COMPACT_RETRIES = 1`), matching DSH's `compactionRetries: 1`.
- **Overflow recovery** (`overflow`): a provider `context_length_exceeded` rejection before any
  visible output runs prune + summarize with a minimal tail (`keepRecentGroups: 2`, DSH's maximal
  balanced head reduction), then retries the request once (`MAX_OVERFLOW_RETRIES = 1`, like DSH's
  `maxOverflowRetries: 1`). If no safe reduction exists the previous aggressive refit is used.
- **Reporting**: the loop emits a `compacted` event (`trigger`, `compactedTurns`, `savedTokens`,
  `prunedToolResults`, `prunedChars`); the controller adds a localized info notice (3 new
  message keys covering compact-only, prune-only and combined outcomes).
- **Persistence/safety**: compaction operates on the loop's cloned conversation and the compacted
  history flows through `turn_end.messages` (checkpoint survives reload); tool results are pruned
  in the persisted model history while transcript items and spill files keep the full output;
  failed summarization/empty span is non-fatal; Stop aborts the summarization call. System prompt,
  tool schemas and a single indivisible message cannot be compacted, matching DSH's documented
  limits.
- **Differences from DSH** (documented in README Limitations): summarization uses the current
  model route (no `summarizationProvider/Model` override), no per-model `modelPolicies` override
  in the UI, no pre-step model-switch capacity check, and no durable log-recorded
  `compaction/start|summary|end` transaction (a single extension-host process owns the
  conversation; the checkpoint itself is persisted in the history).
- **Tests** (`loop.test.ts`, `compaction.test.ts`, `contextBudget.test.ts`): compaction under
  pressure before the request with summary call first (no tools); prune-only relief skipping the
  summary call; overflow → summarize → retry; fallback to aggressive refit without compactable
  history; no-op when disabled; summarizer failure continuing the turn; token-retention tail
  selection; tool-result pruning idempotence.

## Code review and hardening (2026-12-22)

A five-axis review (correctness, readability, architecture, security, performance) was run on the
MVP with three independent reviewers (`review-core`, `review-host`, `review-ui`) plus a lead pass;
all Critical and Required findings were fixed and covered by focused regression tests. Summary:

- **Controller lifecycle**: Stop while an approval/question card is pending no longer deadlocks
  (pending promises are settled deny/skip on abort/cancel/timeout and on loop end); sign-in can be
  cancelled and late completions cannot persist tokens; deleting the active conversation mid-turn
  cannot resurrect the file; queued prompts during compaction or a conversation switch drain when
  idle; conversation selection no longer races with Send; conversation saves are serialized and
  the in-memory list is updated from the save snapshot instead of re-parsing every transcript;
  revoked sessions update the UI; transient outages keep tokens; rotated refresh tokens from
  another window are adopted; context usage is measured on the fitted request.
- **Auth/OAuth**: loopback callback validates `state` before writing any page, validated
  `access_denied`/missing-code redirects show a neutral error page; token exchange has a 30 s
  timeout, aborts on cancel, and uses OAuth `error_description`; sign-out clears local tokens first
  and revokes with a 5 s cap.
- **Agent core**: approval gate is fail-closed on unparseable shell syntax and unknown paths; only
  `write`/`edit` reset the repeat guard; `/compact` caps the summarized span to the request budget;
  `read` uses a bounded handle read and caps explicit `end_line`; `edit` retries CRLF-normalized
  text; `grep` supports brace/path `include` globs and evaluates regexes in a worker with a 2 s
  batch deadline and cancellation; tool execution refuses to start after Stop and background jobs
  do not start for aborted calls; `web_fetch` pins each hop to the validated DNS address (closing
  DNS rebinding), maps IPv4-mapped IPv6 forms, and reports stop/timeout clearly; context fitter
  keeps one merged removal note; conversation parser validates messages and repairs tool-call
  pairing; spill files older than 7 days are pruned; shell resolution is shared by foreground,
  background and the prompt; job-kill wake listeners are removed.
- **Webview**: `@file` mention popup stays open while a query is in flight, caches replies by query
  and cannot be overwritten by a stale reply; local transcript IDs are retained when a snapshot
  appends items (thinking toggle/scroll state survives the next message); transcript rows are
  memoized; permission segments wrap in narrow sidebars and long locales; `document.documentElement.lang`
  follows the UI locale; approval card warns about `uninspectable_command`; question options are
  deduplicated; `/compact` with attachment chips sends normally; Markdown images are restricted to
  inline `data:image` (remote images render as alt text, `data:` never becomes a clickable link)
  and CSP no longer allows remote `https:` images; mention textarea exposes combobox/listbox ARIA.
- **Docs/deps**: repository metadata and packaging base URLs point at
  `digbly/vscode-chat-agent`; backend migration renamed to `0077_seed_vscode_oauth_client` on top
  of the current chain (`0076_mcp_catalog_icons`) after rebasing onto `origin/master`; README and
  env docs updated; CI token permissions restricted to `contents: read`.

Deferred / follow-ups (not blocking the MVP): split the ~1.9k-line `ChatController` into
`TurnRunner` + `PendingPromptBroker` with injectable VS Code/clock seams and add controller-level
tests; split `Composer.tsx`/`Transcript.tsx`/`PendingPrompts.tsx` into smaller components; extract
duplicated helpers (`describeError`, `groupMessages`, `cloneMessage` vs `cloneMessages`, `isInside`)
into shared modules; manual F5 QA for pointer/keyboard/clipboard/scroll interactions in real VS
Code; add `@media (forced-colors: active)` coverage beyond the added focus/selected rules; review
video/`ask_user_question` output bounds (both are bounded by their own limits rather than the
24k window); consider a full tokenizer-based shell parser or OS sandbox for stronger command
containment.
