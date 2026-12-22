/**
 * Extension-host controller for the Digbly chat workspace.
 *
 * Owns auth/session state, the model catalog, the active conversation, the
 * streaming agent turn and the approval/question bridge. Webviews (sidebar and
 * editor panel) are only views over the state broadcast from here.
 */

import { randomUUID } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import * as vscode from "vscode";

import { normalizeLocale, SUPPORTED_LANGUAGES, t } from "../i18n";
import type { HostMessage, WebviewMessage, ApprovalDecision } from "../shared/protocol";
import { PERMISSION_MODES } from "../shared/types";
import type {
  AuthState,
  ContextUsage,
  ConversationMeta,
  ModelInfo,
  NoticeLevel,
  NoticeTranscriptItem,
  PendingPrompt,
  PermissionMode,
  TodoItem,
  TranscriptItem,
  TurnEndReason,
  UiConversation,
  UiSettings,
  UiState,
  UserInfo,
  UserTranscriptItem,
} from "../shared/types";
import { AuthService, type TokenStorage } from "../core/auth";
import { DigblyClient } from "../core/client";
import { DEFAULT_API_BASE_URL, normalizeApiBaseUrl } from "../core/config";
import { CompactionError, compactMessages } from "../core/agent/compaction";
import {
  fitMessages,
  measureContext,
  resolveContextPolicy,
} from "../core/agent/contextBudget";
import { EMPTY_ANSWER_NOTICE, runAgent } from "../core/agent/loop";
import { buildSystemPrompt } from "../core/agent/prompts";
import { createToolRuntime, visibleToolSchemas } from "../core/agent/toolRuntime";
import { resolveShell } from "../core/agent/shell";
import { isInside as isPathInside, realPathThroughExistingAncestor } from "../core/agent/tools/paths";
import { ApprovalGate } from "../core/agent/approval";
import { ImageBudget } from "../core/agent/imageBudget";
import { JobRegistry } from "../core/agent/jobs";
import { BUILTIN_TOOLS } from "../core/agent/tools";
import type {
  AgentEvent,
  AskUserAnswer,
  AskUserQuestion,
  ChatGateway,
  ModelMessage,
  RunAgentOptions,
  ToolContext,
} from "../core/agent/types";
import {
  ConversationStore,
  createConversation,
  deriveTitle,
  toMeta,
  type StoredConversation,
} from "../core/conversations";
import type { WebviewBridge } from "./webviewBridge";

const SECRET_KEY = "digbly.auth.tokens";
const APPROVAL_TIMEOUT_MS = 10 * 60 * 1000;
const QUESTION_TIMEOUT_MS = 10 * 60 * 1000;
const MAX_ATTACHMENTS = 5;
const MAX_ATTACHMENT_BYTES = 50_000;
const MAX_TOTAL_ATTACHMENT_BYTES = 150_000;
const MAX_QUERY_FILES = 200;
const MAX_QUERY_RESULTS = 50;
const IGNORED_DIRS =
  "{**/node_modules/**,**/.git/**,**/dist/**,**/build/**,**/.next/**,**/coverage/**,**/.cache/**,**/vendor/**,**/__pycache__/**,**/.venv/**,**/target/**}";

const REASONING_ORDER = ["low", "medium", "high"];

interface RawSettings {
  settings: UiSettings;
  warning?: string;
}

function parsePermissionMode(value: unknown): PermissionMode {
  return PERMISSION_MODES.includes(value as PermissionMode)
    ? (value as PermissionMode)
    : "workspace_write";
}

/** Last matching item, scanning from the end (transcript tails are hot). */
function findLast<T, U extends T>(
  items: readonly T[],
  predicate: (item: T) => item is U,
): U | undefined;
function findLast<T>(items: readonly T[], predicate: (item: T) => boolean): T | undefined;
function findLast<T>(items: readonly T[], predicate: (item: T) => boolean): T | undefined {
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index];
    if (item !== undefined && predicate(item)) {
      return item;
    }
  }
  return undefined;
}

export class ChatController implements vscode.Disposable {
  readonly version: string;
  private readonly storageRoot: string;
  private readonly store: ConversationStore;
  private readonly secrets: TokenStorage;
  private readonly bridges = new Set<WebviewBridge>();
  private readonly subscriptions: vscode.Disposable[] = [];

  private settings: UiSettings;
  private locale: string;
  private auth: AuthService;
  private client: DigblyClient;

  private authState: AuthState = { signedIn: false };
  private user: UserInfo | undefined;
  private models: ModelInfo[] = [];
  private modelsLoading = false;
  private modelsError: string | undefined;
  private modelRequestId = 0;
  private model = "";
  private reasoningLevel = "";
  private permissionMode: PermissionMode = "workspace_write";

  private conversation: StoredConversation | null = null;
  private conversationList: ConversationMeta[] = [];
  private todos: TodoItem[] = [];
  private contextUsage: ContextUsage = { usedTokens: 0, windowTokens: 0, percent: 0 };

  private busy = false;
  private queue: { text: string; attachments: string[] }[] = [];
  private abortController: AbortController | null = null;
  private compactionController: AbortController | null = null;
  private signInController: AbortController | null = null;
  private authGeneration = 0;
  /** True while a conversation switch/delete is loading from disk. */
  private transitioning = false;
  /** Conversations deleted mid-turn: a stale unwind must not re-save them. */
  private readonly deletedConversationIds = new Set<string>();
  private saveChain: Promise<void> = Promise.resolve();
  private turnToken = 0;
  private readonly jobs = new JobRegistry();
  private readonly approvalGates = new Map<string, ApprovalGate>();

  private pendingPrompt: PendingPrompt | null = null;
  private pendingResolve: ((value: ApprovalDecision | AskUserAnswer) => void) | null = null;
  private pendingKind: "approval" | "question" | null = null;
  private pendingRequestId: string | null = null;
  private pendingTimer: NodeJS.Timeout | null = null;
  private pendingAbortCleanup: (() => void) | null = null;

  private disposed = false;

  constructor(private readonly extensionContext: vscode.ExtensionContext) {
    this.version = String(extensionContext.extension.packageJSON?.version ?? "0.1.0");
    this.storageRoot = extensionContext.globalStorageUri.fsPath;
    this.store = new ConversationStore(path.join(this.storageRoot, "conversations"));
    this.secrets = {
      read: () => Promise.resolve(this.extensionContext.secrets.get(SECRET_KEY)),
      write: (value: string) => Promise.resolve(this.extensionContext.secrets.store(SECRET_KEY, value)),
      clear: () => Promise.resolve(this.extensionContext.secrets.delete(SECRET_KEY)),
    };
    const raw = this.readSettings();
    this.settings = raw.settings;
    this.locale = this.resolveLocale(raw.settings.language);
    this.permissionMode = raw.settings.defaultPermissionMode;
    const services = this.createServices(this.settings);
    this.auth = services.auth;
    this.client = services.client;
    this.subscriptions.push(
      vscode.workspace.onDidChangeConfiguration((event) => {
        if (event.affectsConfiguration("digbly")) {
          void this.onConfigurationChanged();
        }
      }),
      vscode.workspace.onDidChangeWorkspaceFolders(() => {
        void this.onWorkspaceChanged();
      }),
    );
  }

  // -------------------------------------------------------------------------
  // Lifecycle
  // -------------------------------------------------------------------------

  async initialize(): Promise<void> {
    try {
      await this.store.ensureDirectory();
    } catch {
      // History still works in memory if the storage folder cannot be created.
    }
    this.conversationList = await this.listConversations().catch(() => []);
    this.ensureConversation();
    void this.initializeSession();
  }

  private async initializeSession(): Promise<void> {
    try {
      const tokens = await this.auth.init();
      if (tokens) {
        try {
          const user = await this.auth.getUser();
          this.user = user;
          this.authState = { signedIn: true, user };
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          this.user = undefined;
          // A transient outage keeps the stored tokens: the session is still
          // valid and the model list can be reloaded once the server answers.
          this.authState = this.auth.isSignedIn()
            ? { signedIn: true, error: message }
            : { signedIn: false, error: message };
        }
      }
    } catch (error) {
      this.authState = {
        signedIn: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
    if (this.authState.signedIn) {
      await this.refreshModels();
    }
    this.broadcastState();
  }

  /** Called by the auth service once a revoked session has been cleared. */
  private handleSessionLost(): void {
    if (this.disposed) {
      return;
    }
    this.cancelSignIn();
    if (this.busy || this.pendingPrompt) {
      this.abortCurrentTurn();
    }
    this.user = undefined;
    this.authState = {
      signedIn: false,
      error: t(this.locale, "Your Digbly session has expired. Sign in again."),
    };
    this.models = [];
    this.modelsError = undefined;
    this.modelsLoading = false;
    this.model = "";
    this.reasoningLevel = "";
    this.toast(t(this.locale, "Your Digbly session has expired. Sign in again."), "warning");
    this.broadcastState();
  }

  /** Abort an in-progress browser sign-in and ignore its late completion. */
  private cancelSignIn(): void {
    this.authGeneration += 1;
    const controller = this.signInController;
    this.signInController = null;
    controller?.abort();
  }

  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.cancelSignIn();
    this.turnToken += 1;
    this.abortController?.abort();
    this.cancelPending();
    void Promise.resolve(this.jobs.killAll()).catch(() => undefined);
    void Promise.resolve(this.jobs.dispose()).catch(() => undefined);
    for (const subscription of this.subscriptions.splice(0)) {
      subscription.dispose();
    }
    for (const bridge of [...this.bridges]) {
      bridge.dispose();
    }
    this.bridges.clear();
  }

  // -------------------------------------------------------------------------
  // Views
  // -------------------------------------------------------------------------

  attachBridge(bridge: WebviewBridge): void {
    this.bridges.add(bridge);
  }

  detachBridge(bridge: WebviewBridge): void {
    this.bridges.delete(bridge);
  }

  onViewReady(_bridge: WebviewBridge): void {
    this.broadcast({ type: "state", state: this.buildState() });
  }

  private broadcast(message: HostMessage): void {
    for (const bridge of this.bridges) {
      bridge.post(message);
    }
  }

  private broadcastState(): void {
    this.broadcast({ type: "state", state: this.buildState() });
  }

  private toast(text: string, level: NoticeLevel = "info"): void {
    this.broadcast({ type: "toast", text, level });
  }

  notifyError(text: string): void {
    this.toast(text, "error");
  }

  // -------------------------------------------------------------------------
  // Settings and services
  // -------------------------------------------------------------------------

  private get config(): vscode.WorkspaceConfiguration {
    return vscode.workspace.getConfiguration("digbly");
  }

  private readSettings(previous?: UiSettings): RawSettings {
    const config = this.config;
    const rawBase = config.get<string>("apiBaseUrl", DEFAULT_API_BASE_URL);
    let apiBaseUrl = previous?.apiBaseUrl ?? DEFAULT_API_BASE_URL;
    let warning: string | undefined;
    try {
      apiBaseUrl = normalizeApiBaseUrl(rawBase);
    } catch (error) {
      warning = error instanceof Error ? error.message : String(error);
    }
    const rawClientId = String(config.get<string>("oauthClientId", "digbly-vscode") || "").trim();
    return {
      warning,
      settings: {
        apiBaseUrl,
        oauthClientId: rawClientId || previous?.oauthClientId || "digbly-vscode",
        allowPrivateWebFetch: config.get<boolean>("allowPrivateWebFetch", false) === true,
        autoCompact: config.get<boolean>("autoCompact", true) !== false,
        defaultModel: String(config.get<string>("defaultModel", "") || "").trim(),
        defaultReasoningLevel: String(config.get<string>("defaultReasoningLevel", "") || "").trim(),
        defaultPermissionMode: parsePermissionMode(config.get("defaultPermissionMode", "workspace_write")),
        language: String(config.get<string>("language", "auto") || "auto"),
      },
    };
  }

  private resolveLocale(language: string): string {
    if (!language || language === "auto") {
      return normalizeLocale(vscode.env.language);
    }
    return normalizeLocale(language);
  }

  private createServices(settings: UiSettings): { auth: AuthService; client: DigblyClient } {
    const auth = new AuthService({
      apiBaseUrl: settings.apiBaseUrl,
      clientId: settings.oauthClientId,
      storage: this.secrets,
      openExternal: this.openExternal,
      onSessionLost: () => this.handleSessionLost(),
    });
    const client = new DigblyClient({ apiBaseUrl: settings.apiBaseUrl, auth, clientType: "desktop" });
    return { auth, client };
  }

  private readonly openExternal = async (url: string): Promise<void> => {
    const ok = await vscode.env.openExternal(vscode.Uri.parse(url));
    if (!ok) {
      throw new Error(t(this.locale, "Could not open the browser. Copy the link and open it manually."));
    }
  };

  private async onConfigurationChanged(): Promise<void> {
    if (this.disposed) {
      return;
    }
    const previous = this.settings;
    // An invalid URL in settings keeps the previous endpoint (warning shown)
    // instead of silently reconfiguring the client and signing the user out.
    const raw = this.readSettings(previous);
    const next = raw.settings;
    this.settings = next;
    this.locale = this.resolveLocale(next.language);
    if (raw.warning) {
      this.toast(raw.warning, "warning");
    }
    const endpointChanged =
      previous.apiBaseUrl !== next.apiBaseUrl || previous.oauthClientId !== next.oauthClientId;
    if (endpointChanged) {
      await this.reconfigureServices(next);
      return;
    }
    if (next.defaultPermissionMode !== previous.defaultPermissionMode) {
      this.permissionMode = next.defaultPermissionMode;
    }
    this.broadcastState();
  }

  private async reconfigureServices(settings: UiSettings): Promise<void> {
    this.cancelSignIn();
    this.abortCurrentTurn();
    try {
      await this.auth.signOut();
    } catch {
      // Best effort: tokens are cleared by signOut even when the server is unreachable.
    }
    const services = this.createServices(settings);
    this.auth = services.auth;
    this.client = services.client;
    this.user = undefined;
    this.authState = { signedIn: false };
    this.models = [];
    this.modelsError = undefined;
    this.modelsLoading = false;
    this.model = "";
    this.reasoningLevel = "";
    this.todos = [];
    this.broadcastState();
  }

  private async onWorkspaceChanged(): Promise<void> {
    if (this.disposed) {
      return;
    }
    this.abortCurrentTurn();
    this.conversationList = await this.listConversations().catch(() => []);
    this.conversation = null;
    this.ensureConversation();
    this.todos = [];
    this.refreshContext();
    this.broadcastState();
  }

  // -------------------------------------------------------------------------
  // Workspace and conversation helpers
  // -------------------------------------------------------------------------

  private workspaceFolder(): vscode.WorkspaceFolder | null {
    return vscode.workspace.workspaceFolders?.[0] ?? null;
  }

  private workspaceRoot(): string | null {
    return this.workspaceFolder()?.uri.fsPath ?? null;
  }

  private workspaceInfo(): UiState["workspace"] {
    const folder = this.workspaceFolder();
    return folder ? { name: folder.name, root: folder.uri.fsPath } : null;
  }

  private async listConversations(): Promise<ConversationMeta[]> {
    return this.store.list(this.workspaceRoot());
  }

  private ensureConversation(): void {
    if (this.conversation) {
      return;
    }
    const latest = this.conversationList[0];
    if (latest) {
      void this.store.load(latest.id).then((loaded) => {
        if (loaded && !this.conversation) {
          this.conversation = loaded;
          this.applyConversationSelection(loaded);
          this.todos = [];
          this.refreshContext();
          this.broadcastState();
        }
      });
      return;
    }
    this.conversation = createConversation(this.workspaceRoot() ?? undefined);
    this.applyConversationSelection(this.conversation);
  }

  private applyConversationSelection(conversation: StoredConversation): void {
    this.permissionMode = conversation.permissionMode ?? this.settings.defaultPermissionMode;
    const model = this.models.find((item) => item.id === conversation.model);
    if (model) {
      this.model = model.id;
      const levels = model.reasoningLevels;
      this.reasoningLevel =
        conversation.reasoningLevel && levels.includes(conversation.reasoningLevel)
          ? conversation.reasoningLevel
          : this.resolveReasoning(model, this.settings.defaultReasoningLevel);
    } else if (!this.model) {
      this.chooseDefaultModel();
    } else {
      const selected = this.models.find((item) => item.id === this.model);
      if (selected) {
        this.reasoningLevel = this.resolveReasoning(selected, this.settings.defaultReasoningLevel);
      }
    }
  }

  private applyConversationDefaults(conversation: StoredConversation): void {
    conversation.permissionMode = this.permissionMode;
    if (this.model) {
      conversation.model = this.model;
      conversation.reasoningLevel = this.reasoningLevel || undefined;
    }
  }

  private resolveReasoning(model: ModelInfo | undefined, preferred: string | undefined): string {
    const levels = model?.reasoningLevels ?? [];
    if (preferred && levels.includes(preferred)) {
      return preferred;
    }
    for (const level of REASONING_ORDER) {
      if (levels.includes(level)) {
        return level;
      }
    }
    return levels[0] ?? "";
  }

  private chooseDefaultModel(): void {
    const current = this.models.find((item) => item.id === this.model);
    if (current) {
      this.reasoningLevel = this.resolveReasoning(current, this.reasoningLevel || this.settings.defaultReasoningLevel);
      return;
    }
    const preferred =
      this.models.find((item) => item.id === this.settings.defaultModel) ??
      this.models.find((item) => item.id === this.conversation?.model) ??
      this.models[0];
    this.model = preferred?.id ?? "";
    this.reasoningLevel = this.resolveReasoning(
      preferred,
      this.settings.defaultReasoningLevel || this.conversation?.reasoningLevel,
    );
  }

  /**
   * Persist one conversation snapshot through a single write chain so an older
   * save can never overwrite a newer one (or resurrect a deleted conversation).
   */
  private persistConversation(conversation: StoredConversation): Promise<void> {
    conversation.updatedAt = Date.now();
    if (!conversation.messages.length && !conversation.items.length) {
      return Promise.resolve();
    }
    const snapshot = JSON.parse(JSON.stringify(conversation)) as StoredConversation;
    const run = async (): Promise<void> => {
      if (this.deletedConversationIds.has(snapshot.id)) {
        return;
      }
      try {
        await this.store.save(snapshot);
        // Update the in-memory list from the snapshot rather than re-reading
        // and parsing every transcript on disk after each save.
        const meta = toMeta(snapshot);
        this.conversationList = [meta, ...this.conversationList.filter((item) => item.id !== meta.id)].sort(
          (a, b) => b.updatedAt - a.updatedAt || b.createdAt - a.createdAt,
        );
      } catch (error) {
        this.toast(
          t(this.locale, "Could not save the chat history on this machine.") +
            (error instanceof Error ? ` ${error.message}` : ""),
          "error",
        );
      }
    };
    const next = this.saveChain.then(run, run);
    this.saveChain = next.catch(() => undefined);
    return next;
  }

  private conversationToUi(conversation: StoredConversation): UiConversation {
    return {
      ...toMeta(conversation),
      items: conversation.items,
      model: conversation.model,
      reasoningLevel: conversation.reasoningLevel,
      permissionMode: conversation.permissionMode,
    };
  }

  private refreshContext(): void {
    const model = this.models.find((item) => item.id === this.model);
    const policy = resolveContextPolicy({
      windowTokens: model?.contextWindow,
      outputTokens: model?.maxTokens,
    });
    const root = this.workspaceRoot();
    const mode = this.permissionMode;
    const system = buildSystemPrompt({ workspaceRoot: root ?? "", mode });
    const messages: ModelMessage[] = [
      { role: "system", content: system },
      ...(this.conversation?.messages ?? []),
    ];
    const schemas = visibleToolSchemas(BUILTIN_TOOLS, {
      mode,
      workspaceRoot: root ?? "",
      vision: model?.vision ?? true,
    });
    // Price the fitted request the agent will actually send, not the raw
    // history (which can exceed the budget before fitting).
    this.contextUsage = measureContext(fitMessages(messages, policy), schemas, policy);
  }

  private buildState(): UiState {
    const conversation = this.conversation;
    return {
      locale: this.locale,
      workspace: this.workspaceInfo(),
      auth: { ...this.authState, user: this.user ?? this.authState.user },
      models: this.models,
      modelsLoading: this.modelsLoading,
      modelsError: this.modelsError,
      model: this.model,
      reasoningLevel: this.reasoningLevel,
      permissionMode: this.permissionMode,
      conversation: conversation ? this.conversationToUi(conversation) : null,
      conversations: this.conversationList,
      busy: this.busy,
      queuedCount: this.queue.length,
      context: this.contextUsage,
      settings: { ...this.settings },
      todos: this.todos,
      pendingPrompt: this.pendingPrompt,
      version: this.version,
      canCompact: this.canCompact(),
    };
  }

  private canCompact(): boolean {
    const conversation = this.conversation;
    if (!conversation || this.busy) {
      return false;
    }
    return conversation.messages.filter((message) => message.role !== "system").length >= 2;
  }

  // -------------------------------------------------------------------------
  // Auth and models
  // -------------------------------------------------------------------------

  private async refreshModels(): Promise<void> {
    if (!this.authState.signedIn) {
      return;
    }
    const requestId = ++this.modelRequestId;
    this.modelsLoading = true;
    this.modelsError = undefined;
    this.broadcastState();
    try {
      const models = await this.client.listModels();
      if (requestId !== this.modelRequestId) {
        return;
      }
      this.models = models;
      this.chooseDefaultModel();
      this.refreshContext();
      if (this.conversation) {
        if (this.model) {
          this.conversation.model = this.model;
          this.conversation.reasoningLevel = this.reasoningLevel || undefined;
        }
      }
    } catch (error) {
      if (requestId !== this.modelRequestId) {
        return;
      }
      this.models = [];
      this.model = "";
      this.reasoningLevel = "";
      const message = error instanceof Error ? error.message : String(error);
      this.modelsError = message;
      if (!this.auth.isSignedIn()) {
        // Refresh failed because the session was revoked: reflect it in the UI
        // instead of showing a signed-in shell with an empty model list.
        this.user = undefined;
        this.authState = { signedIn: false, error: message };
      }
    } finally {
      if (requestId === this.modelRequestId) {
        this.modelsLoading = false;
        this.broadcastState();
      }
    }
  }

  private async signIn(): Promise<void> {
    if (this.authState.busy || this.authState.signedIn) {
      return;
    }
    this.cancelSignIn();
    const controller = new AbortController();
    const generation = this.authGeneration;
    this.signInController = controller;
    this.authState = { signedIn: false, busy: true };
    this.broadcastState();
    try {
      const user = await this.auth.signIn({ signal: controller.signal });
      if (generation !== this.authGeneration || controller.signal.aborted || this.disposed) {
        return;
      }
      this.user = user;
      this.authState = { signedIn: true, user };
      this.modelsError = undefined;
      this.broadcastState();
      await this.refreshModels();
    } catch (error) {
      if (generation !== this.authGeneration || controller.signal.aborted || this.disposed) {
        return;
      }
      const message = error instanceof Error ? error.message : String(error);
      this.user = undefined;
      if (this.auth.isSignedIn()) {
        // Tokens were persisted but the profile call failed transiently; keep
        // the session so a model refresh can recover without another sign-in.
        this.authState = { signedIn: true, error: message };
        this.broadcastState();
        await this.refreshModels();
      } else {
        this.authState = { signedIn: false, error: message };
        this.broadcastState();
      }
    } finally {
      if (this.signInController === controller) {
        this.signInController = null;
      }
    }
  }

  private async signOut(): Promise<void> {
    this.cancelSignIn();
    if (this.busy || this.pendingPrompt) {
      this.abortCurrentTurn();
    }
    this.transitioning = false;
    this.queue = [];
    try {
      await this.auth.signOut();
    } catch {
      // Clearing local state is what matters; the server logout is best effort.
    }
    this.user = undefined;
    this.authState = { signedIn: false };
    this.models = [];
    this.modelsError = undefined;
    this.modelsLoading = false;
    this.model = "";
    this.reasoningLevel = "";
    this.broadcastState();
  }

  // -------------------------------------------------------------------------
  // Webview messages
  // -------------------------------------------------------------------------

  async onWebviewMessage(message: WebviewMessage): Promise<void> {
    switch (message.type) {
      case "signIn":
        await this.signIn();
        return;
      case "signOut":
        await this.signOut();
        return;
      case "send":
        this.handleSend(message.text, message.attachments);
        return;
      case "stop":
        this.stopTurn();
        return;
      case "newConversation":
        await this.newConversation();
        return;
      case "selectConversation":
        await this.selectConversation(message.id);
        return;
      case "deleteConversation":
        await this.deleteConversation(message.id);
        return;
      case "renameConversation":
        await this.renameConversation(message.id, message.title);
        return;
      case "compact":
        await this.compact();
        return;
      case "approvalDecision":
        this.resolveApproval(message.requestId, message.decision);
        return;
      case "questionAnswer":
        this.resolveQuestion(message.requestId, message.answer, message.skipped);
        return;
      case "setModel":
        await this.setModel(message.model, message.reasoningLevel);
        return;
      case "setReasoning":
        await this.setReasoning(message.level);
        return;
      case "setPermissionMode":
        await this.setPermissionMode(message.mode);
        return;
      case "updateSetting":
        await this.updateSetting(message.key, message.value);
        return;
      case "refreshModels":
        await this.refreshModels();
        return;
      case "openFile":
        await this.openFile(message.path, message.line);
        return;
      case "openUrl":
        await this.openUrl(message.url);
        return;
      case "queryFiles":
        await this.queryFiles(message.query);
        return;
      case "copyText":
        await vscode.env.clipboard.writeText(message.text).then(
          () => undefined,
          () => undefined,
        );
        return;
      default:
        return;
    }
  }

  // -------------------------------------------------------------------------
  // Conversation actions
  // -------------------------------------------------------------------------

  private handleSend(text: string, attachments: string[]): void {
    const trimmed = typeof text === "string" ? text.trim() : "";
    const files = Array.isArray(attachments)
      ? attachments.filter((item): item is string => typeof item === "string" && item.length > 0).slice(0, MAX_ATTACHMENTS)
      : [];
    if (!trimmed && files.length === 0) {
      return;
    }
    if (!this.authState.signedIn) {
      this.toast(t(this.locale, "Sign in to Digbly to start a chat."), "warning");
      return;
    }
    if (!this.model || this.models.length === 0) {
      this.toast(
        t(this.locale, "No models are available. Ask an administrator to configure a provider for the gateway."),
        "warning",
      );
      return;
    }
    if (this.busy || this.transitioning) {
      this.queue.push({ text: trimmed, attachments: files });
      this.broadcastState();
      return;
    }
    void this.runTurn({ text: trimmed, attachments: files });
  }

  private async newConversation(): Promise<void> {
    if (this.busy || this.pendingPrompt) {
      this.abortCurrentTurn();
    }
    this.conversation = createConversation(this.workspaceRoot() ?? undefined);
    this.applyConversationSelection(this.conversation);
    this.applyConversationDefaults(this.conversation);
    this.todos = [];
    this.pendingPrompt = null;
    this.refreshContext();
    this.broadcastState();
  }

  private async selectConversation(id: string): Promise<void> {
    if (this.conversation?.id === id) {
      return;
    }
    // Serialize the disk load: prompts sent while it runs are queued for the
    // newly selected conversation instead of starting on the old one.
    this.transitioning = true;
    if (this.busy || this.pendingPrompt) {
      // Drop follow-ups queued for the old conversation; prompts typed while
      // the new one loads are queued freshly and run once it is active.
      this.abortCurrentTurn();
    }
    try {
      const loaded = await this.store.load(id);
      if (!loaded) {
        this.toast(t(this.locale, "That conversation could not be found."), "warning");
        this.conversationList = await this.listConversations().catch(() => []);
        return;
      }
      if (this.disposed) {
        return;
      }
      this.conversation = loaded;
      this.applyConversationSelection(loaded);
      this.todos = [];
      this.pendingPrompt = null;
      this.refreshContext();
    } finally {
      this.transitioning = false;
      this.broadcastState();
      this.pumpQueue();
    }
  }

  private async deleteConversation(id: string): Promise<void> {
    this.deletedConversationIds.add(id);
    this.transitioning = true;
    if (this.conversation?.id === id && (this.busy || this.pendingPrompt)) {
      this.abortCurrentTurn();
    }
    try {
      // Let already-queued saves finish first; their run() skips ids in the
      // deleted set, so the file is removed once and never re-created.
      await this.saveChain;
      await this.store.delete(id).catch(() => undefined);
      this.conversationList = await this.listConversations().catch(() => []);
      if (this.conversation?.id === id) {
        const remaining = this.conversationList.filter((item) => item.id !== id);
        this.conversationList = remaining;
        const latest = remaining[0];
        this.conversation = latest ? await this.store.load(latest.id) : null;
        if (!this.conversation) {
          this.conversation = createConversation(this.workspaceRoot() ?? undefined);
        }
        this.applyConversationSelection(this.conversation);
        this.todos = [];
        this.pendingPrompt = null;
        this.refreshContext();
      }
    } finally {
      this.transitioning = false;
      this.broadcastState();
      this.pumpQueue();
    }
  }

  private async renameConversation(id: string, title: string): Promise<void> {
    const cleaned = title.replace(/\s+/g, " ").trim().slice(0, 80);
    if (!cleaned) {
      return;
    }
    const target = this.conversation?.id === id ? this.conversation : await this.store.load(id);
    if (!target) {
      return;
    }
    target.title = cleaned;
    target.updatedAt = Date.now();
    await this.store.save(target).catch(() => undefined);
    this.conversationList = await this.listConversations().catch(() => []);
    this.broadcastState();
  }

  private async setModel(model: string, reasoningLevel?: string): Promise<void> {
    const selected = this.models.find((item) => item.id === model);
    if (!selected) {
      return;
    }
    this.model = selected.id;
    this.reasoningLevel = this.resolveReasoning(
      selected,
      reasoningLevel ?? this.settings.defaultReasoningLevel ?? this.reasoningLevel,
    );
    if (this.conversation) {
      this.conversation.model = this.model;
      this.conversation.reasoningLevel = this.reasoningLevel || undefined;
      await this.persistConversation(this.conversation);
    }
    await this.config.update("defaultModel", this.model, vscode.ConfigurationTarget.Global);
    this.refreshContext();
    this.broadcastState();
  }

  private async setReasoning(level: string): Promise<void> {
    const selected = this.models.find((item) => item.id === this.model);
    if (!selected || !selected.reasoningLevels.includes(level)) {
      return;
    }
    this.reasoningLevel = level;
    if (this.conversation) {
      this.conversation.reasoningLevel = level;
      await this.persistConversation(this.conversation);
    }
    await this.config.update("defaultReasoningLevel", level, vscode.ConfigurationTarget.Global);
    this.refreshContext();
    this.broadcastState();
  }

  private async setPermissionMode(mode: PermissionMode): Promise<void> {
    if (!PERMISSION_MODES.includes(mode)) {
      return;
    }
    this.permissionMode = mode;
    if (this.conversation) {
      this.conversation.permissionMode = mode;
      await this.persistConversation(this.conversation);
    }
    await this.config.update("defaultPermissionMode", mode, vscode.ConfigurationTarget.Global);
    this.refreshContext();
    this.broadcastState();
  }

  private async updateSetting(
    key: "language" | "apiBaseUrl" | "allowPrivateWebFetch" | "autoCompact",
    value: string | boolean,
  ): Promise<void> {
    if (key === "language") {
      const next = typeof value === "string" ? value : "auto";
      const valid = next === "auto" || (SUPPORTED_LANGUAGES as readonly string[]).includes(next);
      if (!valid) {
        return;
      }
      this.locale = this.resolveLocale(next);
      this.settings = { ...this.settings, language: next };
      await this.config.update("language", next, vscode.ConfigurationTarget.Global);
      this.broadcastState();
      return;
    }
    if (key === "allowPrivateWebFetch") {
      const next = value === true;
      this.settings = { ...this.settings, allowPrivateWebFetch: next };
      await this.config.update("allowPrivateWebFetch", next, vscode.ConfigurationTarget.Global);
      this.broadcastState();
      return;
    }
    if (key === "autoCompact") {
      const next = value === true;
      this.settings = { ...this.settings, autoCompact: next };
      await this.config.update("autoCompact", next, vscode.ConfigurationTarget.Global);
      this.broadcastState();
      return;
    }
    if (key === "apiBaseUrl") {
      if (typeof value !== "string") {
        return;
      }
      let normalized: string;
      try {
        normalized = normalizeApiBaseUrl(value);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        this.toast(message, "error");
        return;
      }
      if (normalized === this.settings.apiBaseUrl) {
        return;
      }
      this.settings = { ...this.settings, apiBaseUrl: normalized };
      await this.config.update("apiBaseUrl", normalized, vscode.ConfigurationTarget.Global);
      // The configuration-change listener reconfigures services; calling it
      // directly as well keeps the UI responsive if the listener is delayed.
      await this.reconfigureServices(this.settings);
    }
  }

  // -------------------------------------------------------------------------
  // File/URL helpers
  // -------------------------------------------------------------------------

  /**
   * Resolve a workspace-relative/absolute path and require its real path (with
   * symlinks followed) to stay inside the workspace, so a link inside the folder
   * cannot open or attach a file elsewhere. `null` when outside or unusable.
   */
  private async resolveWorkspacePath(raw: string): Promise<string | null> {
    const root = this.workspaceRoot();
    if (!root) {
      return null;
    }
    const absolute = path.isAbsolute(raw) ? path.normalize(raw) : path.resolve(root, raw);
    if (!isPathInside(path.resolve(root), absolute)) {
      return null;
    }
    try {
      const realRoot = await realPathThroughExistingAncestor(root);
      const realTarget = await realPathThroughExistingAncestor(absolute);
      if (!isPathInside(realRoot, realTarget)) {
        return null;
      }
    } catch {
      return null;
    }
    return absolute;
  }

  private async openFile(rawPath: string, line?: number): Promise<void> {
    const absolute = await this.resolveWorkspacePath(rawPath);
    if (!absolute) {
      this.notifyError(t(this.locale, "The file is outside the workspace folder."));
      return;
    }
    try {
      const document = await vscode.workspace.openTextDocument(vscode.Uri.file(absolute));
      const editor = await vscode.window.showTextDocument(document, { preview: false });
      if (typeof line === "number" && line > 0) {
        const position = new vscode.Position(Math.min(line - 1, Math.max(0, document.lineCount - 1)), 0);
        editor.selection = new vscode.Selection(position, position);
        editor.revealRange(
          new vscode.Range(position, position),
          vscode.TextEditorRevealType.InCenterIfOutsideViewport,
        );
      }
    } catch (error) {
      this.notifyError(
        t(this.locale, "Could not open the file.") +
          (error instanceof Error ? ` ${error.message}` : ""),
      );
    }
  }

  private async openUrl(raw: string): Promise<void> {
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      return;
    }
    if (url.protocol !== "http:" && url.protocol !== "https:" && url.protocol !== "mailto:") {
      return;
    }
    await vscode.env.openExternal(vscode.Uri.parse(url.toString())).then(
      () => undefined,
      () => undefined,
    );
  }

  private async listWorkspaceFiles(): Promise<string[]> {
    const root = this.workspaceRoot();
    if (!root) {
      return [];
    }
    const uris = await vscode.workspace.findFiles("**/*", IGNORED_DIRS, MAX_QUERY_FILES);
    return uris
      .map((uri) => path.relative(root, uri.fsPath).split(path.sep).join("/"))
      .filter((item) => item.length > 0)
      .sort((a, b) => a.localeCompare(b));
  }

  private async queryFiles(query: string): Promise<void> {
    const needle = query.trim().toLowerCase();
    let files: string[];
    try {
      const all = await this.listWorkspaceFiles();
      if (!needle) {
        files = all.slice(0, MAX_QUERY_RESULTS);
      } else {
        const terms = needle.split(/\s+/).filter(Boolean);
        files = all
          .filter((file) => {
            const lower = file.toLowerCase();
            return terms.every((term) => lower.includes(term));
          })
          .sort((a, b) => {
            const aBase = a.split("/").pop() ?? a;
            const bBase = b.split("/").pop() ?? b;
            const aStarts = aBase.toLowerCase().startsWith(needle) ? 0 : 1;
            const bStarts = bBase.toLowerCase().startsWith(needle) ? 0 : 1;
            return aStarts - bStarts || a.length - b.length || a.localeCompare(b);
          })
          .slice(0, MAX_QUERY_RESULTS);
      }
    } catch {
      files = [];
    }
    this.broadcast({ type: "fileMatches", query, files });
  }

  // -------------------------------------------------------------------------
  // Turn execution
  // -------------------------------------------------------------------------

  /**
   * Stop the visible turn. The token is kept so the loop's unwind path still
   * localizes the "Stopped" notice, persists the partial history and broadcasts
   * `turnEnded`; pending approvals/questions fail closed immediately.
   */
  private stopTurn(): void {
    if (!this.busy && !this.pendingPrompt) {
      return;
    }
    this.queue = [];
    this.compactionController?.abort();
    // Abort first: the abort listener settles any pending approval/question so
    // the loop awaiting it can unwind. Settling afterwards would orphan it.
    this.abortController?.abort();
    this.cancelPending();
    void Promise.resolve(this.jobs.killAll()).catch(() => undefined);
    this.broadcastState();
  }

  /**
   * Abort the running turn and invalidate its UI side effects (conversation
   * switch, workspace change, sign-out, dispose, session loss). The old loop
   * still finishes persisting its partial history for the conversation it
   * belonged to (unless that conversation was deleted).
   */
  private abortCurrentTurn(options: { keepQueue?: boolean } = {}): void {
    this.turnToken += 1;
    this.compactionController?.abort();
    this.compactionController = null;
    // Clear busy/queue before aborting so the pending-prompt settle broadcast
    // and the loop unwind see the idle state.
    this.busy = false;
    if (!options.keepQueue) {
      this.queue = [];
    }
    const controller = this.abortController;
    this.abortController = null;
    controller?.abort();
    this.cancelPending();
    void Promise.resolve(this.jobs.killAll()).catch(() => undefined);
  }

  /** Start the next queued prompt when the controller is idle. */
  private pumpQueue(): void {
    if (this.transitioning || this.busy || this.pendingPrompt || this.disposed) {
      return;
    }
    if (!this.authState.signedIn || !this.model) {
      return;
    }
    const next = this.queue.shift();
    if (next) {
      void this.runTurn(next);
    }
  }

  /**
   * Resolve the active approval/question promise with `value` and clear the
   * prompt. Clearing alone is never enough: the loop is awaiting this promise.
   */
  private settlePending(value: ApprovalDecision | AskUserAnswer, emit: boolean): void {
    const resolve = this.pendingResolve;
    const kind = this.pendingKind;
    if (this.pendingTimer) {
      clearTimeout(this.pendingTimer);
      this.pendingTimer = null;
    }
    if (this.pendingAbortCleanup) {
      this.pendingAbortCleanup();
      this.pendingAbortCleanup = null;
    }
    this.pendingResolve = null;
    this.pendingKind = null;
    this.pendingRequestId = null;
    this.pendingPrompt = null;
    if (emit) {
      this.broadcast({ type: "pendingPrompt", prompt: null });
    }
    if (resolve) {
      resolve(kind === "approval" ? (value as ApprovalDecision) : (value as AskUserAnswer));
    }
  }

  /** Fail-closed cancel: pending approval becomes deny, question becomes skip. */
  private cancelPending(): void {
    if (!this.pendingKind && !this.pendingResolve && !this.pendingPrompt) {
      return;
    }
    const value: ApprovalDecision | AskUserAnswer =
      this.pendingKind === "approval" ? "deny" : { answer: "", skipped: true };
    this.settlePending(value, true);
  }

  private emitPrompt(prompt: PendingPrompt): void {
    this.pendingPrompt = prompt;
    this.broadcast({ type: "pendingPrompt", prompt });
    this.broadcastState();
  }

  private armPending(
    kind: "approval" | "question",
    prompt: PendingPrompt,
    signal: AbortSignal,
    timeoutMs: number,
  ): Promise<ApprovalDecision | AskUserAnswer> {
    return new Promise<ApprovalDecision | AskUserAnswer>((resolve) => {
      if (signal.aborted || this.pendingPrompt) {
        resolve(kind === "approval" ? "deny" : { answer: "", skipped: true });
        return;
      }
      this.pendingKind = kind;
      this.pendingRequestId =
        prompt.kind === "approval" ? prompt.approval.requestId : prompt.question.requestId;
      this.pendingResolve = resolve;
      this.pendingTimer = setTimeout(() => {
        this.settlePending(
          kind === "approval" ? "deny" : { answer: "", skipped: true },
          true,
        );
      }, timeoutMs);
      const onAbort = () => {
        this.settlePending(kind === "approval" ? "deny" : { answer: "", skipped: true }, true);
      };
      signal.addEventListener("abort", onAbort, { once: true });
      this.pendingAbortCleanup = () => signal.removeEventListener("abort", onAbort);
      this.emitPrompt(prompt);
    });
  }

  private resolveApproval(requestId: string, decision: ApprovalDecision): void {
    if (this.pendingKind !== "approval" || this.pendingRequestId !== requestId || !this.pendingResolve) {
      return;
    }
    if (decision !== "allow_once" && decision !== "allow_session" && decision !== "deny") {
      return;
    }
    this.settlePending(decision, true);
  }

  private resolveQuestion(requestId: string, answer: string, skipped: boolean): void {
    if (this.pendingKind !== "question" || this.pendingRequestId !== requestId || !this.pendingResolve) {
      return;
    }
    this.settlePending({ answer: typeof answer === "string" ? answer : "", skipped: skipped === true }, true);
  }

  private requestApproval = async (
    request: { command: string; cwd: string; risky: boolean; reason: string },
    signal: AbortSignal,
  ): Promise<ApprovalDecision> => {
    if (signal.aborted || this.pendingPrompt) {
      return "deny";
    }
    const prompt: PendingPrompt = {
      kind: "approval",
      approval: {
        requestId: randomUUID(),
        command: request.command,
        cwd: request.cwd,
        risky: request.risky,
        reason: request.reason,
      },
    };
    return (await this.armPending("approval", prompt, signal, APPROVAL_TIMEOUT_MS)) as ApprovalDecision;
  };

  private askUser = async (question: AskUserQuestion, signal: AbortSignal): Promise<AskUserAnswer> => {
    if (signal.aborted || this.pendingPrompt) {
      return { answer: "", skipped: true };
    }
    const prompt: PendingPrompt = {
      kind: "question",
      question: {
        requestId: randomUUID(),
        question: question.question,
        options: question.options?.slice(0, 6),
        multiple: question.multiple === true,
      },
    };
    return (await this.armPending("question", prompt, signal, QUESTION_TIMEOUT_MS)) as AskUserAnswer;
  };

  private getApprovalGate(conversationId: string): ApprovalGate {
    let gate = this.approvalGates.get(conversationId);
    if (!gate) {
      gate = new ApprovalGate();
      this.approvalGates.set(conversationId, gate);
    }
    return gate;
  }

  private async buildUserContent(text: string, attachments: string[]): Promise<string> {
    if (attachments.length === 0) {
      return text;
    }
    const blocks: string[] = [];
    let total = 0;
    for (const raw of attachments.slice(0, MAX_ATTACHMENTS)) {
      const absolute = await this.resolveWorkspacePath(raw);
      if (!absolute) {
        blocks.push(`Attached file ${raw}: outside the workspace folder, skipped.`);
        continue;
      }
      try {
        const info = await stat(absolute);
        if (!info.isFile()) {
          blocks.push(`Attached path ${raw} is not a file, skipped.`);
          continue;
        }
        if (info.size > MAX_ATTACHMENT_BYTES) {
          blocks.push(
            `Attached file ${raw} is ${info.size} bytes, over the ${MAX_ATTACHMENT_BYTES} byte limit, skipped.`,
          );
          continue;
        }
        if (total + info.size > MAX_TOTAL_ATTACHMENT_BYTES) {
          blocks.push(`Attached file ${raw} skipped: total attachment size limit reached.`);
          continue;
        }
        const buffer = await readFile(absolute);
        if (buffer.includes(0)) {
          blocks.push(`Attached file ${raw} is binary and was not included.`);
          continue;
        }
        total += buffer.length;
        blocks.push(`<file path="${raw}">\n${buffer.toString("utf8")}\n</file>`);
      } catch {
        blocks.push(`Attached file ${raw} could not be read.`);
      }
    }
    if (blocks.length === 0) {
      return text;
    }
    return `${text}\n\nAttached files:\n\n${blocks.join("\n\n")}`;
  }

  private addNotice(
    conversation: StoredConversation,
    text: string,
    level: NoticeLevel,
    emit: boolean,
  ): void {
    const item: NoticeTranscriptItem = {
      kind: "notice",
      id: randomUUID(),
      ts: Date.now(),
      text,
      level,
    };
    conversation.items.push(item as TranscriptItem);
    if (emit) {
      this.broadcast({ type: "notice", text, level });
    }
  }

  private applyEvent(
    conversation: StoredConversation,
    event: AgentEvent,
    emit: boolean,
    turnCtx: ToolContext,
  ): void {
    switch (event.type) {
      case "text": {
        let streaming = findLast(
          conversation.items,
          (item): item is Extract<TranscriptItem, { kind: "assistant" }> =>
            item.kind === "assistant" && item.streaming === true,
        );
        if (!streaming) {
          streaming = {
            kind: "assistant",
            id: randomUUID(),
            ts: Date.now(),
            text: "",
            streaming: true,
          };
          conversation.items.push(streaming);
        }
        streaming.text += event.text;
        if (emit) {
          this.broadcast({ type: "textDelta", text: event.text });
        }
        return;
      }
      case "thinking": {
        let streaming = findLast(
          conversation.items,
          (item): item is Extract<TranscriptItem, { kind: "assistant" }> =>
            item.kind === "assistant" && item.streaming === true,
        );
        if (!streaming) {
          streaming = {
            kind: "assistant",
            id: randomUUID(),
            ts: Date.now(),
            text: "",
            streaming: true,
          };
          conversation.items.push(streaming);
        }
        streaming.reasoning = (streaming.reasoning ?? "") + event.text;
        if (emit) {
          this.broadcast({ type: "reasoningDelta", text: event.text });
        }
        return;
      }
      case "tool_start": {
        for (const item of conversation.items) {
          if (item.kind === "assistant" && item.streaming) {
            item.streaming = false;
          }
        }
        conversation.items.push({
          kind: "tool",
          id: event.callId,
          ts: Date.now(),
          callId: event.callId,
          name: event.name,
          args: event.arguments,
          summary: event.summary,
          status: "running",
        });
        if (emit) {
          this.broadcast({
            type: "toolStart",
            callId: event.callId,
            name: event.name,
            args: event.arguments,
            summary: event.summary,
          });
        }
        return;
      }
      case "tool_progress": {
        const item = findLast(
          conversation.items,
          (entry): entry is Extract<TranscriptItem, { kind: "tool" }> =>
            entry.kind === "tool" && entry.callId === event.callId,
        );
        if (item) {
          item.meta = { ...(item.meta ?? {}), progress: event.text };
        }
        if (emit) {
          this.broadcast({ type: "toolProgress", callId: event.callId, text: event.text });
        }
        return;
      }
      case "tool_end": {
        const item = findLast(
          conversation.items,
          (entry): entry is Extract<TranscriptItem, { kind: "tool" }> =>
            entry.kind === "tool" && entry.callId === event.callId,
        );
        if (item) {
          item.status = event.denied ? "denied" : event.ok ? "done" : "error";
          item.output = event.output;
          if (event.meta) {
            item.meta = event.meta;
          }
        }
        if (emit) {
          this.broadcast({
            type: "toolEnd",
            callId: event.callId,
            name: event.name,
            ok: event.ok,
            output: event.output,
            meta: event.meta,
            denied: event.denied,
          });
        }
        if (event.name === "todo_write" && event.ok) {
          this.todos = turnCtx.todos.map((todo) => ({ ...todo }));
          this.broadcast({ type: "todos", todos: this.todos });
        }
        return;
      }
      case "context": {
        this.contextUsage = event.usage;
        if (emit) {
          this.broadcast({ type: "context", context: event.usage });
        }
        return;
      }
      case "retrying": {
        this.addNotice(
          conversation,
          t(
            this.locale,
            "The model call failed temporarily: {{reason}}. Retrying attempt {{attempt}}/{{total}} in {{delay}} seconds…",
            {
              reason: event.reason,
              attempt: event.attempt,
              total: event.total,
              delay: event.delaySeconds,
            },
          ),
          "warning",
          emit,
        );
        return;
      }
      case "compacted": {
        let text: string;
        if (event.compactedTurns > 0 && event.prunedToolResults > 0) {
          text = t(
            this.locale,
            "Auto-compacted {{count}} earlier turns and trimmed {{pruned}} large tool results, saving about {{tokens}} context tokens.",
            { count: event.compactedTurns, pruned: event.prunedToolResults, tokens: event.savedTokens },
          );
        } else if (event.compactedTurns > 0) {
          text = t(
            this.locale,
            "Auto-compacted {{count}} earlier turns, saving about {{tokens}} context tokens.",
            { count: event.compactedTurns, tokens: event.savedTokens },
          );
        } else {
          text = t(this.locale, "Trimmed {{pruned}} large tool results to free context space.", {
            pruned: event.prunedToolResults,
          });
        }
        this.addNotice(conversation, text, "info", emit);
        return;
      }
      case "repeat_reminder": {
        this.addNotice(
          conversation,
          t(
            this.locale,
            "The assistant is repeating the same command ({{tool}}) {{count}} times in a row. It was reminded to review the result before calling it again.",
            { tool: event.tool, count: event.count },
          ),
          "warning",
          emit,
        );
        return;
      }
      case "notice": {
        const text =
          event.text === EMPTY_ANSWER_NOTICE
            ? t(this.locale, "The model returned an empty answer. Send the request again or rephrase it.")
            : event.text;
        this.addNotice(conversation, text, event.level, emit);
        return;
      }
      case "usage":
      case "turn_end":
        return;
      default:
        return;
    }
  }

  private static stripInjectedSystem(messages: ModelMessage[], systemContent: string): ModelMessage[] {
    if (messages.length > 0 && messages[0]?.role === "system" && messages[0]?.content === systemContent) {
      return messages.slice(1);
    }
    return messages;
  }

  private async runTurn(input: { text: string; attachments: string[] }): Promise<void> {
    if (this.disposed || this.busy || this.transitioning) {
      if (this.busy || this.transitioning) {
        this.queue.push(input);
        this.broadcastState();
      }
      return;
    }
    if (!this.authState.signedIn || !this.model) {
      return;
    }
    const modelInfo = this.models.find((item) => item.id === this.model);
    if (!modelInfo) {
      this.notifyError(t(this.locale, "No model is selected. Reload the model list and try again."));
      return;
    }
    const root = this.workspaceRoot();
    if (!this.conversation) {
      this.conversation = createConversation(root ?? undefined);
      this.applyConversationSelection(this.conversation);
    }
    const conversation = this.conversation;
    const mode = conversation.permissionMode ?? this.permissionMode;
    this.permissionMode = mode;
    const token = ++this.turnToken;
    const abortController = new AbortController();
    this.abortController = abortController;
    const signal = abortController.signal;
    this.busy = true;
    this.todos = [];

    const userItem: UserTranscriptItem = {
      kind: "user",
      id: randomUUID(),
      ts: Date.now(),
      text: input.text,
      ...(input.attachments.length ? { attachments: input.attachments } : {}),
    };
    conversation.items.push(userItem);
    const content = await this.buildUserContent(input.text, input.attachments);
    conversation.messages.push({ role: "user", content });
    if (!conversation.title || conversation.title === "New conversation") {
      conversation.title = deriveTitle(input.text || input.attachments.join(", "));
    }
    conversation.model = this.model;
    conversation.reasoningLevel = this.reasoningLevel || undefined;
    conversation.permissionMode = mode;
    await this.persistConversation(conversation);

    this.broadcastState();
    this.broadcast({ type: "turnStarted" });

    const systemPrompt = buildSystemPrompt({ workspaceRoot: root ?? "", mode, shell: resolveShell() });
    const systemMessage: ModelMessage = { role: "system", content: systemPrompt };
    const requestMessages: ModelMessage[] = [systemMessage, ...conversation.messages];
    const jobs = this.jobs;
    const approvalGate = this.getApprovalGate(conversation.id);
    const imageBudget = new ImageBudget();
    const turnCtx: ToolContext = {
      workspaceRoot: root ?? "",
      mode,
      signal,
      jobs,
      approvals: approvalGate,
      imageBudget,
      todos: this.todos,
      vision: modelInfo.vision,
      allowPrivateFetch: this.settings.allowPrivateWebFetch,
      storageDir: this.storageRoot,
      requestApproval: (request) => this.requestApproval(request, signal),
      askUser: (question) => this.askUser(question, signal),
      progress: () => undefined,
    };
    const runtime = createToolRuntime({ specs: BUILTIN_TOOLS, ctx: turnCtx });
    const gateway: ChatGateway = {
      streamChat: (request) => this.client.streamChat({ ...request, conversationId: conversation.id }),
    };

    let turnEndReason: TurnEndReason = "error";
    let turnDetail: string | undefined;
    let finalMessages: ModelMessage[] = requestMessages;

    try {
      const options: RunAgentOptions = {
        gateway,
        model: modelInfo.id,
        messages: requestMessages,
        runtime,
        signal,
        reasoningLevel: this.reasoningLevel || undefined,
        context: {
          windowTokens: modelInfo.contextWindow,
          outputTokens: modelInfo.maxTokens,
        },
        autoCompact: this.settings.autoCompact,
      };
      for await (const event of runAgent(options)) {
        if (event.type === "turn_end") {
          turnEndReason = event.reason;
          turnDetail = event.detail;
          finalMessages = event.messages;
          continue;
        }
        this.applyEvent(conversation, event, token === this.turnToken, turnCtx);
      }
    } catch (error) {
      turnEndReason = "error";
      turnDetail = error instanceof Error ? error.message : String(error);
    }

    const stale = token !== this.turnToken;
    for (const item of conversation.items) {
      if (item.kind === "assistant" && item.streaming) {
        item.streaming = false;
      }
    }
    conversation.messages = ChatController.stripInjectedSystem(finalMessages, systemPrompt);
    conversation.updatedAt = Date.now();

    if (!stale) {
      this.addLocalizedTurnNotice(conversation, turnEndReason, turnDetail, true);
      await this.persistConversation(conversation);
      const endSchemas = visibleToolSchemas(BUILTIN_TOOLS, {
        mode,
        workspaceRoot: root ?? "",
        vision: modelInfo.vision,
      });
      const endPolicy = resolveContextPolicy({
        windowTokens: modelInfo.contextWindow,
        outputTokens: modelInfo.maxTokens,
      });
      const endMessages: ModelMessage[] = [systemMessage, ...conversation.messages];
      this.contextUsage = measureContext(fitMessages(endMessages, endPolicy), endSchemas, endPolicy);
      this.cancelPending();
      this.busy = false;
      this.abortController = null;
      this.broadcast({ type: "turnEnded", reason: turnEndReason, error: turnDetail });
      this.broadcastState();
      this.pumpQueue();
    } else if (!this.deletedConversationIds.has(conversation.id)) {
      // The turn was stopped or replaced; keep the persisted partial history
      // without touching the current UI state. A conversation deleted mid-turn
      // stays deleted.
      await this.persistConversation(conversation);
    }
  }

  private addLocalizedTurnNotice(
    conversation: StoredConversation,
    reason: TurnEndReason,
    detail: string | undefined,
    emit: boolean,
  ): void {
    switch (reason) {
      case "complete":
        return;
      case "stopped":
        this.addNotice(conversation, t(this.locale, "Stopped"), "info", emit);
        return;
      case "truncated":
        this.addNotice(
          conversation,
          t(
            this.locale,
            "Reached the output token limit. The reply was cut off; the part already received is kept in the conversation. Send “continue” to have the assistant keep writing.",
          ),
          "warning",
          emit,
        );
        return;
      case "looped":
        this.addNotice(
          conversation,
          t(
            this.locale,
            "Stopped because the assistant repeated the same content too many times. The part already received is kept; send a more specific request or ask it to continue from where it left off.",
          ),
          "warning",
          emit,
        );
        return;
      case "repeat":
        this.addNotice(
          conversation,
          t(
            this.locale,
            "Stopped because the assistant repeated the same action ({{tool}}) too many times without making progress. Send a more specific request or point to the exact part that needs fixing.",
            { tool: detail ?? "tool" },
          ),
          "warning",
          emit,
        );
        return;
      case "overflow":
        this.addNotice(
          conversation,
          t(
            this.locale,
            "The conversation has exceeded the model's context limit. Start a new conversation or remove some content and try again.",
          ),
          "error",
          emit,
        );
        return;
      case "error":
        this.addNotice(
          conversation,
          detail || t(this.locale, "The request failed."),
          "error",
          emit,
        );
        return;
      default:
        return;
    }
  }

  // -------------------------------------------------------------------------
  // Compaction
  // -------------------------------------------------------------------------

  private async compact(): Promise<void> {
    if (this.busy) {
      this.addNotice(
        this.ensureConversationForNotice(),
        t(this.locale, "Cannot compact while the assistant is responding."),
        "warning",
        true,
      );
      this.broadcastState();
      return;
    }
    if (!this.authState.signedIn || !this.model) {
      return;
    }
    if (!this.conversation) {
      return;
    }
    const conversation = this.conversation;
    if (conversation.messages.filter((message) => message.role !== "system").length < 2) {
      this.addNotice(
        conversation,
        t(this.locale, "There is not enough history to compact yet."),
        "info",
        true,
      );
      this.broadcastState();
      return;
    }
    const controller = new AbortController();
    this.compactionController = controller;
    const gateway: ChatGateway = {
      streamChat: (request) => this.client.streamChat({ ...request, conversationId: conversation.id }),
    };
    this.busy = true;
    this.broadcastState();
    try {
      const modelInfo = this.models.find((item) => item.id === this.model);
      const policy = resolveContextPolicy({
        windowTokens: modelInfo?.contextWindow,
        outputTokens: modelInfo?.maxTokens,
      });
      const result = await compactMessages({
        gateway,
        model: this.model,
        messages: conversation.messages,
        signal: controller.signal,
        reasoningLevel: this.reasoningLevel || undefined,
        budgetTokens: policy.budgetTokens,
      });
      if (this.conversation !== conversation) {
        return;
      }
      conversation.messages = result.messages;
      conversation.updatedAt = Date.now();
      this.addNotice(
        conversation,
        t(
          this.locale,
          "Compacted {{count}} earlier turns, saving about {{tokens}} context tokens.",
          { count: result.compactedTurns, tokens: result.savedTokens },
        ),
        "info",
        true,
      );
      await this.persistConversation(conversation);
      this.refreshContext();
    } catch (error) {
      if (this.conversation !== conversation) {
        return;
      }
      let message: string;
      if (error instanceof CompactionError) {
        switch (error.code) {
          case "not_enough_history":
            message = t(this.locale, "There is not enough history to compact yet.");
            break;
          case "span_too_large":
            message = t(
              this.locale,
              "Could not compact: the older history is too large to summarize in one request. Start a new conversation, or compact again after the summary has been saved.",
            );
            break;
          case "summary_too_large":
            message = t(this.locale, "Could not compact: the summary is not shorter than the history it replaces.");
            break;
          case "cancelled":
            message = t(this.locale, "Compaction was cancelled.");
            break;
          case "empty_summary":
            message = t(this.locale, "Could not compact the conversation: {{reason}}", {
              reason: error.message,
            });
            break;
          default:
            message = t(this.locale, "Could not compact the conversation: {{reason}}", {
              reason: error.message,
            });
        }
      } else {
        message = t(this.locale, "Could not compact the conversation: {{reason}}", {
          reason: error instanceof Error ? error.message : String(error),
        });
      }
      this.addNotice(conversation, message, "error", true);
    } finally {
      if (this.compactionController === controller) {
        this.compactionController = null;
      }
      if (this.conversation === conversation) {
        this.busy = false;
        this.broadcastState();
      }
      this.pumpQueue();
    }
  }

  private ensureConversationForNotice(): StoredConversation {
    if (!this.conversation) {
      this.conversation = createConversation(this.workspaceRoot() ?? undefined);
    }
    return this.conversation;
  }
}
