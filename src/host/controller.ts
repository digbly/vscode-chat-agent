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
import { resolveContextPolicy, measureContext } from "../core/agent/contextBudget";
import { EMPTY_ANSWER_NOTICE, runAgent } from "../core/agent/loop";
import { buildSystemPrompt } from "../core/agent/prompts";
import { createToolRuntime, visibleToolSchemas } from "../core/agent/toolRuntime";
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

const PERMISSION_MODES: PermissionMode[] = ["read_only", "workspace_write", "full_access"];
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

export class ChatController implements vscode.Disposable {
  readonly version: string;
  private readonly extensionUri: vscode.Uri;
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
    this.extensionUri = extensionContext.extensionUri;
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
          this.user = undefined;
          this.authState = {
            signedIn: false,
            error: error instanceof Error ? error.message : String(error),
          };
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

  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.turnToken += 1;
    this.abortController?.abort();
    this.resetPending();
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

  private readSettings(): RawSettings {
    const config = this.config;
    const rawBase = config.get<string>("apiBaseUrl", DEFAULT_API_BASE_URL);
    let apiBaseUrl = DEFAULT_API_BASE_URL;
    let warning: string | undefined;
    try {
      apiBaseUrl = normalizeApiBaseUrl(rawBase);
    } catch (error) {
      warning = error instanceof Error ? error.message : String(error);
    }
    return {
      warning,
      settings: {
        apiBaseUrl,
        oauthClientId: String(config.get<string>("oauthClientId", "digbly-vscode") || "digbly-vscode").trim(),
        allowPrivateWebFetch: config.get<boolean>("allowPrivateWebFetch", false) === true,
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
    const raw = this.readSettings();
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

  private async persistConversation(conversation: StoredConversation): Promise<void> {
    conversation.updatedAt = Date.now();
    if (!conversation.messages.length && !conversation.items.length) {
      return;
    }
    try {
      await this.store.save(conversation);
      this.conversationList = await this.listConversations();
    } catch (error) {
      this.toast(
        t(this.locale, "Could not save the chat history on this machine.") +
          (error instanceof Error ? ` ${error.message}` : ""),
        "error",
      );
    }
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
    this.contextUsage = measureContext(messages, schemas, policy);
  }

  private buildState(): UiState {
    const model = this.models.find((item) => item.id === this.model);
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
      this.modelsError = error instanceof Error ? error.message : String(error);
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
    this.authState = { signedIn: false, busy: true };
    this.broadcastState();
    try {
      const user = await this.auth.signIn();
      this.user = user;
      this.authState = { signedIn: true, user };
      this.modelsError = undefined;
      this.broadcastState();
      await this.refreshModels();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.user = undefined;
      this.authState = { signedIn: false, error: message };
      this.broadcastState();
    }
  }

  private async signOut(): Promise<void> {
    if (this.busy || this.pendingPrompt) {
      this.abortCurrentTurn();
    }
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
      case "ready":
        return;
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
    if (this.busy) {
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
    if (this.busy || this.pendingPrompt) {
      this.abortCurrentTurn();
    }
    const loaded = await this.store.load(id);
    if (!loaded) {
      this.toast(t(this.locale, "That conversation could not be found."), "warning");
      this.conversationList = await this.listConversations().catch(() => []);
      this.broadcastState();
      return;
    }
    this.conversation = loaded;
    this.applyConversationSelection(loaded);
    this.todos = [];
    this.pendingPrompt = null;
    this.refreshContext();
    this.broadcastState();
  }

  private async deleteConversation(id: string): Promise<void> {
    if (this.conversation?.id === id && (this.busy || this.pendingPrompt)) {
      this.abortCurrentTurn();
    }
    await this.store.delete(id).catch(() => undefined);
    this.conversationList = await this.listConversations().catch(() => []);
    if (this.conversation?.id === id) {
      const latest = this.conversationList[0];
      this.conversation = latest ? await this.store.load(latest.id) : null;
      if (!this.conversation) {
        this.conversation = createConversation(this.workspaceRoot() ?? undefined);
      }
      this.applyConversationSelection(this.conversation);
      this.todos = [];
      this.refreshContext();
    }
    this.broadcastState();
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
    key: "language" | "apiBaseUrl" | "allowPrivateWebFetch",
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

  private resolveWorkspacePath(raw: string): string | null {
    const root = this.workspaceRoot();
    if (!root) {
      return null;
    }
    const absolute = path.isAbsolute(raw) ? path.normalize(raw) : path.resolve(root, raw);
    const relative = path.relative(root, absolute);
    if (relative.startsWith("..") || path.isAbsolute(relative)) {
      return null;
    }
    return absolute;
  }

  private async openFile(rawPath: string, line?: number): Promise<void> {
    const absolute = this.resolveWorkspacePath(rawPath);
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
    this.resetPending();
    this.compactionController?.abort();
    if (this.abortController) {
      this.abortController.abort();
    }
    void Promise.resolve(this.jobs.killAll()).catch(() => undefined);
    this.broadcastState();
  }

  /**
   * Abort the running turn and invalidate its UI side effects (conversation
   * switch, workspace change, sign-out, dispose). The old loop still finishes
   * persisting its partial history for the conversation it belonged to.
   */
  private abortCurrentTurn(): void {
    this.turnToken += 1;
    this.compactionController?.abort();
    this.compactionController = null;
    if (this.abortController) {
      this.abortController.abort();
      this.abortController = null;
    }
    this.busy = false;
    this.queue = [];
    this.resetPending();
    void Promise.resolve(this.jobs.killAll()).catch(() => undefined);
  }

  private resetPending(): void {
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
  }

  private completePending(): void {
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
  }

  private emitPrompt(prompt: PendingPrompt | null): void {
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
      this.pendingResolve = (value) => {
        this.completePending();
        this.emitPrompt(null);
        resolve(value);
      };
      this.pendingTimer = setTimeout(() => {
        if (this.pendingResolve) {
          this.pendingResolve(kind === "approval" ? "deny" : { answer: "", skipped: true });
        }
      }, timeoutMs);
      const onAbort = () => {
        if (this.pendingResolve) {
          this.pendingResolve(kind === "approval" ? "deny" : { answer: "", skipped: true });
        }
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
    this.pendingResolve(decision);
  }

  private resolveQuestion(requestId: string, answer: string, skipped: boolean): void {
    if (this.pendingKind !== "question" || this.pendingRequestId !== requestId || !this.pendingResolve) {
      return;
    }
    this.pendingResolve({ answer: typeof answer === "string" ? answer : "", skipped: skipped === true });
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
    const root = this.workspaceRoot();
    const blocks: string[] = [];
    let total = 0;
    for (const raw of attachments.slice(0, MAX_ATTACHMENTS)) {
      const absolute = this.resolveWorkspacePath(raw);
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
        let streaming = [...conversation.items]
          .reverse()
          .find((item) => item.kind === "assistant" && item.streaming);
        if (!streaming || streaming.kind !== "assistant") {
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
        let streaming = [...conversation.items]
          .reverse()
          .find((item) => item.kind === "assistant" && item.streaming);
        if (!streaming || streaming.kind !== "assistant") {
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
        const item = [...conversation.items]
          .reverse()
          .find((entry) => entry.kind === "tool" && entry.callId === event.callId);
        if (item && item.kind === "tool") {
          item.meta = { ...(item.meta ?? {}), progress: event.text };
        }
        if (emit) {
          this.broadcast({ type: "toolProgress", callId: event.callId, text: event.text });
        }
        return;
      }
      case "tool_end": {
        const item = [...conversation.items]
          .reverse()
          .find((entry) => entry.kind === "tool" && entry.callId === event.callId);
        if (item && item.kind === "tool") {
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
    if (this.disposed || this.busy) {
      if (this.busy) {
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

    const systemPrompt = buildSystemPrompt({ workspaceRoot: root ?? "", mode });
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
      this.contextUsage = measureContext(
        [systemMessage, ...conversation.messages],
        endSchemas,
        resolveContextPolicy({ windowTokens: modelInfo.contextWindow, outputTokens: modelInfo.maxTokens }),
      );
      this.completePending();
      this.busy = false;
      this.abortController = null;
      this.broadcast({ type: "turnEnded", reason: turnEndReason, error: turnDetail });
      this.broadcastState();
      const next = this.queue.shift();
      if (next) {
        this.broadcastState();
        void this.runTurn(next);
      }
    } else {
      // The turn was stopped or replaced; keep the persisted partial history
      // without touching the current UI state.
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
      const result = await compactMessages({
        gateway,
        model: this.model,
        messages: conversation.messages,
        signal: controller.signal,
        reasoningLevel: this.reasoningLevel || undefined,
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
    }
  }

  private ensureConversationForNotice(): StoredConversation {
    if (!this.conversation) {
      this.conversation = createConversation(this.workspaceRoot() ?? undefined);
    }
    return this.conversation;
  }
}
