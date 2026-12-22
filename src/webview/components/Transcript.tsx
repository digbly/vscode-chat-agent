/**
 * Scrollable transcript: user rows, streaming assistant rows with reasoning and
 * Markdown, collapsible tool rows, notices, the empty-state suggestions and a
 * "jump to latest" button when the user scrolled up.
 *
 * Auto-scroll follows new content only while the view is near the bottom (or
 * when the user just sent a message / switched conversations).
 */

import { memo, useLayoutEffect, useRef, useState } from "react";

import { t } from "../../i18n";
import type {
  AssistantTranscriptItem,
  NoticeTranscriptItem,
  TranscriptItem,
  UserTranscriptItem,
} from "../../shared/types";
import type { PostMessage } from "../clipboard";
import { BrandMark } from "./BrandMark";
import { CopyButton } from "./CopyButton";
import {
  AlertCircleIcon,
  AlertTriangleIcon,
  ArrowDownIcon,
  BookIcon,
  BugIcon,
  ChevronRightIcon,
  FileIcon,
  InfoIcon,
  WandIcon,
} from "./icons";
import { Markdown } from "./Markdown";
import { ThinkingBlock } from "./ThinkingBlock";
import { ToolRow } from "./ToolRow";

const NEAR_BOTTOM_PX = 80;

function UserRowBase({ item }: { item: UserTranscriptItem }) {
  const attachments = item.attachments ?? [];
  return (
    <div className="msg user">
      <div className="user-bubble">
        {item.text ? <div className="user-text">{item.text}</div> : null}
        {attachments.length > 0 ? (
          <div className="user-attachments">
            {attachments.map((path) => (
              <span className="chip user-chip" key={path} title={path}>
                <FileIcon size={12} />
                <span className="chip-text">@{path}</span>
              </span>
            ))}
          </div>
        ) : null}
      </div>
    </div>
  );
}

function AssistantRowBase({
  item,
  locale,
  post,
}: {
  item: AssistantTranscriptItem;
  locale: string;
  post: PostMessage;
}) {
  const streaming = item.streaming === true;
  const hasReasoning = typeof item.reasoning === "string" && item.reasoning.length > 0;
  const text = item.text;

  return (
    <div className="msg assistant">
      <div className="msg-avatar">
        <BrandMark size={22} />
      </div>
      <div className="assistant-content">
        {hasReasoning ? (
          <ThinkingBlock
            reasoning={item.reasoning ?? ""}
            streaming={streaming}
            hasAnswerText={text.length > 0}
            locale={locale}
          />
        ) : null}
        {text ? <Markdown text={text} locale={locale} post={post} /> : null}
        {streaming && !text && !hasReasoning ? (
          <div
            className="typing"
            role="status"
            aria-label={t(locale, "Assistant is thinking")}
          >
            <span className="typing-dots" aria-hidden="true">
              <span />
              <span />
              <span />
            </span>
          </div>
        ) : null}
        {streaming && text ? <span className="stream-caret" aria-hidden="true" /> : null}
        {!streaming && text ? (
          <div className="assistant-actions">
            <CopyButton
              text={text}
              label={t(locale, "Copy answer")}
              copiedLabel={t(locale, "Copied")}
              post={post}
              className="copy-btn-ghost"
            />
          </div>
        ) : null}
      </div>
    </div>
  );
}

function NoticeRowBase({ item }: { item: NoticeTranscriptItem }) {
  const Icon =
    item.level === "error"
      ? AlertCircleIcon
      : item.level === "warning"
        ? AlertTriangleIcon
        : InfoIcon;
  return (
    <div
      className={`notice notice-${item.level}`}
      role={item.level === "error" ? "alert" : "status"}
    >
      <span className="notice-icon" aria-hidden="true">
        <Icon size={15} />
      </span>
      <span className="notice-text">{item.text}</span>
    </div>
  );
}

function EmptyStateBase({
  locale,
  onSuggestion,
}: {
  locale: string;
  onSuggestion: (text: string) => void;
}) {
  const suggestions = [
    {
      label: t(locale, "Explain this codebase"),
      icon: <BookIcon size={15} />,
    },
    {
      label: t(locale, "Find and fix a bug"),
      icon: <BugIcon size={15} />,
    },
    {
      label: t(locale, "Add a feature"),
      icon: <WandIcon size={15} />,
    },
  ];

  return (
    <div className="empty-state">
      <div className="empty-brand">
        <BrandMark size={38} />
      </div>
      <h2 className="empty-title">{t(locale, "What can I help you with?")}</h2>
      <p className="empty-subtitle">
        {t(locale, "Pick a starting point, or ask anything about the workspace.")}
      </p>
      <div className="suggestions">
        {suggestions.map((suggestion) => (
          <button
            key={suggestion.label}
            type="button"
            className="suggestion-btn"
            onClick={() => onSuggestion(suggestion.label)}
          >
            <span className="suggestion-icon" aria-hidden="true">
              {suggestion.icon}
            </span>
            <span className="suggestion-label">{suggestion.label}</span>
            <ChevronRightIcon size={13} className="suggestion-chevron" />
          </button>
        ))}
      </div>
    </div>
  );
}

export interface TranscriptProps {
  items: TranscriptItem[];
  conversationId: string;
  locale: string;
  post: PostMessage;
  onSuggestion: (text: string) => void;
}

// Old transcript rows are referentially stable across a streaming delta, so
// memoized rows skip re-rendering the whole history on every token.
const UserRow = memo(UserRowBase);
const AssistantRow = memo(AssistantRowBase);
const NoticeRow = memo(NoticeRowBase);
const EmptyState = memo(EmptyStateBase);

export function Transcript({
  items,
  conversationId,
  locale,
  post,
  onSuggestion,
}: TranscriptProps) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const stickRef = useRef(true);
  const previousConversationRef = useRef(conversationId);
  const previousLastIdRef = useRef<string | null>(items[items.length - 1]?.id ?? null);
  const [atBottom, setAtBottom] = useState(true);

  const scrollToBottom = () => {
    const element = scrollRef.current;
    if (element) {
      element.scrollTop = element.scrollHeight;
    }
  };

  useLayoutEffect(() => {
    const conversationChanged = previousConversationRef.current !== conversationId;
    previousConversationRef.current = conversationId;
    const lastItem = items[items.length - 1];
    const lastId = lastItem?.id ?? null;
    const previousLastId = previousLastIdRef.current;
    previousLastIdRef.current = lastId;
    const userJustSent =
      !conversationChanged && lastItem?.kind === "user" && lastId !== previousLastId;

    if (conversationChanged || userJustSent) {
      stickRef.current = true;
      setAtBottom(true);
    }
    if (stickRef.current) {
      scrollToBottom();
    }
  }, [conversationId, items]);

  const handleScroll = () => {
    const element = scrollRef.current;
    if (!element) {
      return;
    }
    const distance = element.scrollHeight - element.scrollTop - element.clientHeight;
    const near = distance <= NEAR_BOTTOM_PX;
    stickRef.current = near;
    setAtBottom((previous) => (previous === near ? previous : near));
  };

  const jumpToBottom = () => {
    stickRef.current = true;
    setAtBottom(true);
    const element = scrollRef.current;
    if (!element) {
      return;
    }
    element.scrollTo({ top: element.scrollHeight, behavior: "smooth" });
  };

  return (
    <div className="transcript-wrap">
      <div
        className="transcript"
        ref={scrollRef}
        onScroll={handleScroll}
        role="region"
        aria-label={t(locale, "Conversation transcript")}
        tabIndex={0}
      >
        <div className="transcript-inner">
          {items.length === 0 ? (
            <EmptyState locale={locale} onSuggestion={onSuggestion} />
          ) : (
            items.map((item) => {
              switch (item.kind) {
                case "user":
                  return <UserRow key={item.id} item={item} />;
                case "assistant":
                  return (
                    <AssistantRow key={item.id} item={item} locale={locale} post={post} />
                  );
                case "tool":
                  return <ToolRow key={item.id} item={item} locale={locale} post={post} />;
                case "notice":
                  return <NoticeRow key={item.id} item={item} />;
                default:
                  return null;
              }
            })
          )}
        </div>
      </div>
      {!atBottom && items.length > 0 ? (
        <button
          type="button"
          className="jump-btn"
          onClick={jumpToBottom}
          aria-label={t(locale, "Scroll to bottom")}
          title={t(locale, "Scroll to bottom")}
        >
          <ArrowDownIcon size={15} />
        </button>
      ) : null}
    </div>
  );
}
