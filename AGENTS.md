# Digbly VS Code Extension

- All code, docstrings, docs and git commit messages are written in English. Chat with the user is
  in Vietnamese.
- Keep chat/UI copy in `src/i18n/locales/*.json`; UI strings call `t(locale, "English source string",
  params)` and all 21 locale files get a translation (unknown keys fall back to the English key).
- `src/core/**` must not import `vscode`, so unit tests run in plain Node. `src/host/**`,
  `src/extension.ts` and `src/webview/**` may use VS Code or browser APIs.
- The shared contracts live in `src/shared/types.ts`, `src/shared/protocol.ts` and
  `src/core/agent/types.ts`. Change them deliberately and update every consumer.
- Reference implementation: `~/projects/digbly-desktop` (local agent loop, tools, approvals,
  context budget, i18n catalogs) and `~/projects/project-builder` (gateway, OAuth, master prompts).
- When writing new tests, only test the specific parts; do not retest the whole system.
- Before adding a tool, update the plan (`docs/plans/01-vscode-extension-mvp-plan.md`), the
  permission table, and the tool list in the README.
- Never store credentials in settings or logs; tokens live only in VS Code `SecretStorage`.
