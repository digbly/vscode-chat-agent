/**
 * Signed-in top bar: history toggle, workspace name, new chat, compact,
 * settings, account chip and sign-out.
 */

import { t } from "../../i18n";
import type { UserInfo } from "../../shared/types";
import { displayNameFor, initialsFor } from "../format";
import {
  CompactIcon,
  FolderIcon,
  GearIcon,
  HistoryIcon,
  PlusIcon,
  SignOutIcon,
} from "./icons";

export interface TopBarProps {
  locale: string;
  workspace: { name: string; root: string } | null;
  user?: UserInfo;
  canCompact: boolean;
  onHistory: () => void;
  onNewConversation: () => void;
  onCompact: () => void;
  onSettings: () => void;
  onSignOut: () => void;
}

export function TopBar({
  locale,
  workspace,
  user,
  canCompact,
  onHistory,
  onNewConversation,
  onCompact,
  onSettings,
  onSignOut,
}: TopBarProps) {
  const folderLabel = workspace?.name ?? t(locale, "No folder open");
  const folderTitle = workspace?.root ?? t(locale, "No folder open");
  const name = displayNameFor(user);
  const accountTitle = user
    ? [user.fullName?.trim(), user.email].filter(Boolean).join(" · ")
    : "";

  return (
    <header className="topbar">
      <div className="topbar-left">
        <button
          type="button"
          className="icon-btn"
          onClick={onHistory}
          aria-label={t(locale, "Conversation history")}
          title={t(locale, "Conversation history")}
          aria-haspopup="dialog"
        >
          <HistoryIcon size={16} />
        </button>
        <div className="workspace-chip" title={folderTitle}>
          <FolderIcon size={14} />
          <span className="workspace-name">{folderLabel}</span>
        </div>
      </div>
      <div className="topbar-actions">
        <button
          type="button"
          className="icon-btn"
          onClick={onNewConversation}
          aria-label={t(locale, "New conversation")}
          title={t(locale, "New conversation")}
        >
          <PlusIcon size={16} />
        </button>
        <button
          type="button"
          className="icon-btn"
          onClick={onCompact}
          disabled={!canCompact}
          aria-label={t(locale, "Compact conversation")}
          title={t(locale, "Compact conversation")}
        >
          <CompactIcon size={16} />
        </button>
        <button
          type="button"
          className="icon-btn"
          onClick={onSettings}
          aria-label={t(locale, "Settings")}
          title={t(locale, "Settings")}
        >
          <GearIcon size={16} />
        </button>
        {user ? (
          <span className="account-chip" title={accountTitle}>
            <span className="avatar" aria-hidden="true">
              {initialsFor(user)}
            </span>
            <span className="account-name">{name}</span>
          </span>
        ) : null}
        <button
          type="button"
          className="icon-btn"
          onClick={onSignOut}
          aria-label={t(locale, "Sign out")}
          title={t(locale, "Sign out")}
        >
          <SignOutIcon size={16} />
        </button>
      </div>
    </header>
  );
}
