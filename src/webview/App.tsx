/**
 * Root chat UI. Owns the host-driven state reducer, transient view state
 * (toasts, file matches, open dialogs) and wires every message to the host.
 */

import { useCallback, useEffect, useReducer, useRef, useState } from "react";

import { normalizeLocale, t } from "../i18n";
import type { HostMessage, WebviewMessage } from "../shared/protocol";
import type { NoticeLevel, UiState } from "../shared/types";
import { BrandMark } from "./components/BrandMark";
import { Composer, type ComposerHandle } from "./components/Composer";
import { ContextMeter } from "./components/ContextMeter";
import { Controls, ModelsError } from "./components/Controls";
import { FullAccessDialog } from "./components/FullAccessDialog";
import { HistoryDrawer } from "./components/HistoryDrawer";
import { ApprovalCard, QuestionCard } from "./components/PendingPrompts";
import { SettingsModal } from "./components/SettingsModal";
import { ToastRegion, type ToastItem } from "./components/ToastRegion";
import { TodosPanel } from "./components/TodosPanel";
import { TopBar } from "./components/TopBar";
import { Transcript } from "./components/Transcript";
import { Welcome } from "./components/Welcome";
import { chatReducer } from "./state";

export interface AppProps {
  post: (message: WebviewMessage) => void;
  /**
   * Subscribe to host messages. The entry point buffers messages that arrive
   * before React mounts and replays them here.
   */
  listen: (handler: (message: HostMessage) => void) => () => void;
}

export function App({ post, listen }: AppProps) {
  const [state, dispatch] = useReducer(chatReducer, null as UiState | null);
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  // `@file` match cache keyed by query: an older reply cannot overwrite a newer
  // query, and the popup keeps showing the previous list while a query is in
  // flight instead of closing on every keystroke.
  const [fileCache, setFileCache] = useState<Record<string, string[]>>({});
  const [historyOpen, setHistoryOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [fullAccessOpen, setFullAccessOpen] = useState(false);
  const toastIdRef = useRef(0);
  const composerRef = useRef<ComposerHandle>(null);

  const dismissToast = useCallback((id: number) => {
    setToasts((previous) => previous.filter((toast) => toast.id !== id));
  }, []);

  const addToast = useCallback((text: string, level: NoticeLevel) => {
    toastIdRef.current += 1;
    const id = toastIdRef.current;
    setToasts((previous) => [...previous.slice(-3), { id, text, level }]);
  }, []);

  useEffect(() => {
    return listen((message) => {
      switch (message.type) {
        case "fileMatches":
          setFileCache((previous) => ({
            ...(Object.keys(previous).length >= 96 ? {} : previous),
            [message.query]: message.files,
          }));
          return;
        case "toast":
          addToast(message.text, message.level);
          return;
        default:
          dispatch(message);
      }
    });
  }, [listen, addToast]);

  const signedIn = state?.auth.signedIn === true;
  const locale = state?.locale ?? "en";

  // Keep the document language in sync with the UI locale for screen readers.
  useEffect(() => {
    const normalized = normalizeLocale(locale);
    document.documentElement.lang = normalized === "zh" ? "zh-Hant" : normalized;
  }, [locale]);

  // Signing out (from any view or a configuration change) closes the drawers
  // that only make sense for a signed-in session.
  useEffect(() => {
    if (!signedIn) {
      setHistoryOpen(false);
      setFullAccessOpen(false);
    }
  }, [signedIn]);

  const handleSignOut = () => {
    setSettingsOpen(false);
    post({ type: "signOut" });
  };

  const handleNewConversation = () => {
    setHistoryOpen(false);
    post({ type: "newConversation" });
  };

  const handleSelectConversation = (id: string) => {
    setHistoryOpen(false);
    post({ type: "selectConversation", id });
  };

  const handleRenameConversation = (id: string, title: string) => {
    post({ type: "renameConversation", id, title });
  };

  const handleDeleteConversation = (id: string) => {
    post({ type: "deleteConversation", id });
  };

  const handleCompact = () => {
    post({ type: "compact" });
  };

  const handleSuggestion = useCallback((text: string) => {
    composerRef.current?.fill(text);
  }, []);

  const handleConfirmFullAccess = () => {
    setFullAccessOpen(false);
    post({ type: "setPermissionMode", mode: "full_access" });
  };

  if (!state) {
    return (
      <div className="app">
        <div className="splash" role="status">
          <BrandMark size={46} />
          <span className="sr-only">{t(locale, "Loading…")}</span>
          <span className="splash-bar" aria-hidden="true" />
        </div>
      </div>
    );
  }

  const conversation = state.conversation;
  const items = conversation?.items ?? [];
  const canCompact = state.canCompact && !state.busy && state.pendingPrompt === null;

  return (
    <div className="app">
      {signedIn ? (
        <div className="shell">
          <TopBar
            locale={locale}
            workspace={state.workspace}
            user={state.auth.user}
            canCompact={canCompact}
            onHistory={() => setHistoryOpen(true)}
            onNewConversation={handleNewConversation}
            onCompact={handleCompact}
            onSettings={() => setSettingsOpen(true)}
            onSignOut={handleSignOut}
          />
          <Transcript
            items={items}
            conversationId={conversation?.id ?? "none"}
            locale={locale}
            post={post}
            onSuggestion={handleSuggestion}
          />
          <div className="dock">
            {state.todos.length > 0 || state.pendingPrompt ? (
              <div className="dock-extras">
                {state.todos.length > 0 ? (
                  <TodosPanel todos={state.todos} locale={locale} />
                ) : null}
                {state.pendingPrompt?.kind === "approval" ? (
                  <ApprovalCard
                    key={state.pendingPrompt.approval.requestId}
                    approval={state.pendingPrompt.approval}
                    locale={locale}
                    post={post}
                  />
                ) : null}
                {state.pendingPrompt?.kind === "question" ? (
                  <QuestionCard
                    key={state.pendingPrompt.question.requestId}
                    question={state.pendingPrompt.question}
                    locale={locale}
                    post={post}
                  />
                ) : null}
              </div>
            ) : null}
            <ModelsError locale={locale} state={state} post={post} />
            <Composer
              ref={composerRef}
              locale={locale}
              post={post}
              busy={state.busy}
              queuedCount={state.queuedCount}
              pendingPrompt={state.pendingPrompt}
              fileCache={fileCache}
              controls={
                <Controls
                  locale={locale}
                  state={state}
                  post={post}
                  onFullAccessRequest={() => setFullAccessOpen(true)}
                />
              }
            />
            <div className="dock-meta">
              <ContextMeter context={state.context} locale={locale} />
            </div>
          </div>
        </div>
      ) : (
        <Welcome
          locale={locale}
          state={state}
          post={post}
          onOpenSettings={() => setSettingsOpen(true)}
        />
      )}

      {historyOpen && signedIn ? (
        <HistoryDrawer
          locale={locale}
          conversations={state.conversations}
          currentId={conversation?.id}
          onClose={() => setHistoryOpen(false)}
          onSelect={handleSelectConversation}
          onRename={handleRenameConversation}
          onDelete={handleDeleteConversation}
          onNewConversation={handleNewConversation}
        />
      ) : null}

      {fullAccessOpen && signedIn ? (
        <FullAccessDialog
          locale={locale}
          onCancel={() => setFullAccessOpen(false)}
          onConfirm={handleConfirmFullAccess}
        />
      ) : null}

      {settingsOpen ? (
        <SettingsModal
          locale={locale}
          settings={state.settings}
          version={state.version}
          signedIn={signedIn}
          post={post}
          onClose={() => setSettingsOpen(false)}
          onSignOut={handleSignOut}
        />
      ) : null}

      <ToastRegion toasts={toasts} locale={locale} onDismiss={dismissToast} />
    </div>
  );
}
