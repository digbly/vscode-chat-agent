/**
 * Conversation history drawer: select, inline rename, delete confirmation and
 * a new-conversation action. Conversations render in the order the host sends
 * them (newest first).
 */

import { useState, type FormEvent, type KeyboardEvent } from "react";

import { t } from "../../i18n";
import type { ConversationMeta } from "../../shared/types";
import { formatTimestamp } from "../format";
import { Modal } from "./Modal";
import {
  CloseIcon,
  FileIcon,
  PencilIcon,
  PlusIcon,
  TrashIcon,
} from "./icons";

export interface HistoryDrawerProps {
  locale: string;
  conversations: ConversationMeta[];
  currentId: string | undefined;
  onClose: () => void;
  onSelect: (id: string) => void;
  onRename: (id: string, title: string) => void;
  onDelete: (id: string) => void;
  onNewConversation: () => void;
}

export function HistoryDrawer({
  locale,
  conversations,
  currentId,
  onClose,
  onSelect,
  onRename,
  onDelete,
  onNewConversation,
}: HistoryDrawerProps) {
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState("");
  const [deletingId, setDeletingId] = useState<string | null>(null);

  const startRename = (conversation: ConversationMeta) => {
    setDeletingId(null);
    setRenamingId(conversation.id);
    setRenameDraft(conversation.title);
  };

  const cancelRename = () => {
    setRenamingId(null);
    setRenameDraft("");
  };

  const commitRename = (event: FormEvent<HTMLFormElement>, conversation: ConversationMeta) => {
    event.preventDefault();
    const title = renameDraft.replace(/\s+/g, " ").trim().slice(0, 80);
    if (title && title !== conversation.title) {
      onRename(conversation.id, title);
    }
    cancelRename();
  };

  const handleRenameKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      cancelRename();
    }
  };

  // Escape / backdrop / the close button first back out of an in-progress
  // rename or delete confirmation instead of closing the drawer.
  const handleClose = () => {
    if (renamingId !== null) {
      cancelRename();
      return;
    }
    if (deletingId !== null) {
      setDeletingId(null);
      return;
    }
    onClose();
  };

  return (
    <Modal
      title={t(locale, "Conversation history")}
      closeLabel={t(locale, "Close")}
      onClose={handleClose}
      variant="drawer"
      className="history-drawer"
    >
      <div className="history-body">
        <button type="button" className="history-new" onClick={onNewConversation}>
          <PlusIcon size={14} />
          <span>{t(locale, "New conversation")}</span>
        </button>

        {conversations.length === 0 ? (
          <div className="history-empty">
            <span className="history-empty-icon" aria-hidden="true">
              <FileIcon size={20} />
            </span>
            <p>{t(locale, "No conversations yet")}</p>
          </div>
        ) : (
          <ul className="history-list">
            {conversations.map((conversation) => {
              const isCurrent = conversation.id === currentId;
              const title = conversation.title.trim() || t(locale, "Untitled conversation");

              if (renamingId === conversation.id) {
                return (
                  <li key={conversation.id} className="history-item is-renaming">
                    <form
                      className="history-rename"
                      onSubmit={(event) => commitRename(event, conversation)}
                      onBlur={(event) => {
                        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
                          cancelRename();
                        }
                      }}
                    >
                      <input
                        type="text"
                        className="text-input history-rename-input"
                        value={renameDraft}
                        onChange={(event) => setRenameDraft(event.target.value)}
                        onKeyDown={handleRenameKeyDown}
                        aria-label={t(locale, "Conversation title")}
                        maxLength={80}
                        autoFocus
                        spellCheck={false}
                      />
                      <button
                        type="submit"
                        className="btn btn-primary btn-small"
                        disabled={renameDraft.trim().length === 0}
                      >
                        {t(locale, "Save")}
                      </button>
                      <button
                        type="button"
                        className="icon-btn"
                        onClick={cancelRename}
                        aria-label={t(locale, "Cancel")}
                        title={t(locale, "Cancel")}
                      >
                        <CloseIcon size={13} />
                      </button>
                    </form>
                  </li>
                );
              }

              if (deletingId === conversation.id) {
                return (
                  <li key={conversation.id} className="history-item is-confirming">
                    <div
                      className="history-confirm"
                      role="group"
                      aria-label={t(locale, "Delete conversation?")}
                    >
                      <span className="history-confirm-text">
                        {t(locale, "Delete conversation?")}
                      </span>
                      <div className="history-confirm-actions">
                        <button
                          type="button"
                          className="btn btn-danger btn-small"
                          onClick={() => {
                            onDelete(conversation.id);
                            setDeletingId(null);
                          }}
                        >
                          {t(locale, "Delete")}
                        </button>
                        <button
                          type="button"
                          className="btn btn-secondary btn-small"
                          onClick={() => setDeletingId(null)}
                          autoFocus
                        >
                          {t(locale, "Cancel")}
                        </button>
                      </div>
                    </div>
                  </li>
                );
              }

              return (
                <li
                  key={conversation.id}
                  className={isCurrent ? "history-item is-current" : "history-item"}
                >
                  <div className="history-row">
                    <button
                      type="button"
                      className="history-select"
                      onClick={() => onSelect(conversation.id)}
                      aria-current={isCurrent ? "true" : undefined}
                      title={title}
                    >
                      <span className="history-title">{title}</span>
                      <span className="history-meta">
                        {formatTimestamp(conversation.updatedAt, locale)}
                      </span>
                    </button>
                    <div className="history-actions">
                      <button
                        type="button"
                        className="icon-btn icon-btn-small"
                        onClick={() => startRename(conversation)}
                        aria-label={t(locale, "Rename conversation")}
                        title={t(locale, "Rename conversation")}
                      >
                        <PencilIcon size={13} />
                      </button>
                      <button
                        type="button"
                        className="icon-btn icon-btn-small"
                        onClick={() => {
                          setRenamingId(null);
                          setDeletingId(conversation.id);
                        }}
                        aria-label={t(locale, "Delete conversation")}
                        title={t(locale, "Delete conversation")}
                      >
                        <TrashIcon size={13} />
                      </button>
                    </div>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </Modal>
  );
}
