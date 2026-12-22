/**
 * Composer: auto-growing textarea, attachment chips, `@file` mention picker
 * with keyboard navigation, Enter-to-send / Shift+Enter newline, `/compact`
 * interception and the Send / Stop button. The parent controls the busy and
 * pending-prompt flags; while a prompt is pending, sending is disabled (the
 * Stop button stays available to abort the turn).
 */

import {
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
  type ChangeEvent,
  type KeyboardEvent,
  type ReactNode,
  type Ref,
} from "react";

import { t } from "../../i18n";
import type { PendingPrompt } from "../../shared/types";
import type { PostMessage } from "../clipboard";
import { splitPath } from "../format";
import {
  AlertTriangleIcon,
  CloseIcon,
  FileIcon,
  QueueIcon,
  SendIcon,
  StopIcon,
} from "./icons";

const MAX_ATTACHMENTS = 5;
const MENTION_DEBOUNCE_MS = 60;
const ATTACHMENT_HINT_MS = 3500;

export interface ComposerHandle {
  /** Replace the composer text with a suggestion and focus the caret at the end. */
  fill(text: string): void;
}

export interface ComposerProps {
  ref?: Ref<ComposerHandle>;
  locale: string;
  post: PostMessage;
  busy: boolean;
  queuedCount: number;
  pendingPrompt: PendingPrompt | null;
  /** `@file` match lists keyed by the query that produced them. */
  fileCache: Record<string, string[]>;
  /** Pickers shown in the bottom row of the input box, left of Send. */
  controls: ReactNode;
}

interface MentionState {
  /** Index of the `@` in the draft. */
  start: number;
  /** Caret position right after the mention text. */
  end: number;
  query: string;
}

/** Find an `@query` mention that ends at the caret and starts at a word boundary. */
function findMention(value: string, caret: number): MentionState | null {
  const bound = Math.max(0, Math.min(caret, value.length));
  const before = value.slice(0, bound);
  const match = /(?:^|[\s(\[{"'])(@([^\s@]*))$/.exec(before);
  if (!match) {
    return null;
  }
  const token = match[1] ?? "";
  return {
    start: before.length - token.length,
    end: before.length,
    query: match[2] ?? "",
  };
}

/** Remove the `@path` token (and the space after it) from the draft. */
function stripMentionToken(text: string, path: string): string {
  const escaped = path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const without = text.replace(new RegExp(`@${escaped}(?:\\s+|$)`, "g"), "");
  return without.replace(/\s+$/, "");
}

export function Composer({
  ref,
  locale,
  post,
  busy,
  queuedCount,
  pendingPrompt,
  fileCache,
  controls,
}: ComposerProps) {
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const pendingCaretRef = useRef<number | null>(null);
  const limitTimerRef = useRef<number | null>(null);

  const [draft, setDraft] = useState("");
  const [attachments, setAttachments] = useState<string[]>([]);
  const [mention, setMention] = useState<MentionState | null>(null);
  const [dismissed, setDismissed] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);
  const [focused, setFocused] = useState(false);
  const [limitHint, setLimitHint] = useState(false);
  const [lastFiles, setLastFiles] = useState<string[]>([]);

  const cached = mention ? fileCache[mention.query] : undefined;
  const hasCurrentResults = cached !== undefined;
  const matches = cached ?? lastFiles;
  // The popup stays open while a mention is active; keyboard navigation and
  // the list survive each keystroke while the debounced query is in flight.
  const popupOpen = mention !== null && !dismissed && focused;
  const safeActiveIndex = matches.length > 0 ? Math.min(Math.max(activeIndex, 0), matches.length - 1) : 0;
  const promptPending = pendingPrompt !== null;

  const updateMention = (value: string, caret: number) => {
    const next = findMention(value, caret);
    setMention((previous) => {
      if (
        previous &&
        next &&
        previous.start === next.start &&
        previous.end === next.end &&
        previous.query === next.query
      ) {
        return previous;
      }
      return next;
    });
  };

  const handleCaret = () => {
    const element = textareaRef.current;
    if (!element) {
      return;
    }
    updateMention(element.value, element.selectionStart ?? element.value.length);
  };

  // Debounced workspace file query for the active mention.
  useEffect(() => {
    if (!mention || dismissed) {
      return;
    }
    const query = mention.query;
    const timer = window.setTimeout(() => {
      post({ type: "queryFiles", query });
    }, MENTION_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [mention, dismissed, post]);

  // Reset the highlighted option when the query changes.
  const queryKey = mention?.query ?? "";
  useEffect(() => {
    setActiveIndex(0);
  }, [queryKey]);

  // Remember the most recent resolved list so the popup shows it (instead of
  // closing) while the next query's reply is still in flight.
  useEffect(() => {
    if (cached !== undefined) {
      setLastFiles(cached);
    }
  }, [cached]);

  // Keep the active option visible inside the popup.
  useLayoutEffect(() => {
    if (!popupOpen) {
      return;
    }
    const list = listRef.current;
    if (!list) {
      return;
    }
    const active = list.querySelector<HTMLElement>('[data-active="true"]');
    if (!active) {
      return;
    }
    const top = active.offsetTop;
    const bottom = top + active.offsetHeight;
    if (top < list.scrollTop) {
      list.scrollTop = top;
    } else if (bottom > list.scrollTop + list.clientHeight) {
      list.scrollTop = bottom - list.clientHeight;
    }
  }, [activeIndex, popupOpen, matches.length]);

  // Auto-grow the textarea up to a bounded height.
  useLayoutEffect(() => {
    const element = textareaRef.current;
    if (!element) {
      return;
    }
    const maxHeight = Math.min(200, Math.max(120, Math.floor(window.innerHeight * 0.32)));
    element.style.height = "auto";
    const height = Math.min(Math.max(element.scrollHeight, 30), maxHeight);
    element.style.height = `${height}px`;
    element.style.overflowY = element.scrollHeight > maxHeight ? "auto" : "hidden";
  }, [draft]);

  // Restore an explicit caret position after programmatic draft edits.
  useLayoutEffect(() => {
    const caret = pendingCaretRef.current;
    if (caret === null) {
      return;
    }
    pendingCaretRef.current = null;
    const element = textareaRef.current;
    if (!element) {
      return;
    }
    element.focus();
    const position = Math.min(Math.max(0, caret), element.value.length);
    element.setSelectionRange(position, position);
  }, [draft]);

  useEffect(
    () => () => {
      if (limitTimerRef.current !== null) {
        window.clearTimeout(limitTimerRef.current);
      }
    },
    [],
  );

  // Focus the composer when the chat opens, unless the user must answer a prompt.
  useEffect(() => {
    if (pendingPrompt === null) {
      textareaRef.current?.focus();
    }
    // Mount-only: never steal focus while the user is interacting later.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const showLimitHint = () => {
    setLimitHint(true);
    if (limitTimerRef.current !== null) {
      window.clearTimeout(limitTimerRef.current);
    }
    limitTimerRef.current = window.setTimeout(() => setLimitHint(false), ATTACHMENT_HINT_MS);
  };

  const selectFile = (path: string) => {
    if (!mention) {
      return;
    }
    if (!attachments.includes(path) && attachments.length >= MAX_ATTACHMENTS) {
      showLimitHint();
      return;
    }
    const inserted = `@${path} `;
    const next = draft.slice(0, mention.start) + inserted + draft.slice(mention.end);
    const caret = mention.start + inserted.length;
    setDraft(next);
    setAttachments((previous) =>
      previous.includes(path) || previous.length >= MAX_ATTACHMENTS ? previous : [...previous, path],
    );
    setMention(null);
    setDismissed(false);
    setActiveIndex(0);
    setLimitHint(false);
    pendingCaretRef.current = caret;
    window.requestAnimationFrame(() => textareaRef.current?.focus());
  };

  const removeAttachment = (path: string) => {
    const next = stripMentionToken(draft, path);
    setAttachments((previous) => previous.filter((item) => item !== path));
    setDraft(next);
    setMention(null);
    setDismissed(false);
    setLimitHint(false);
    pendingCaretRef.current = next.length;
    window.requestAnimationFrame(() => textareaRef.current?.focus());
  };

  const resetComposer = () => {
    setDraft("");
    setAttachments([]);
    setMention(null);
    setDismissed(false);
    setActiveIndex(0);
    setLimitHint(false);
    pendingCaretRef.current = 0;
    window.requestAnimationFrame(() => textareaRef.current?.focus());
  };

  const submit = () => {
    if (promptPending) {
      return;
    }
    const trimmed = draft.trim();
    if (!trimmed && attachments.length === 0) {
      return;
    }
    if (trimmed === "/compact" && attachments.length === 0) {
      post({ type: "compact" });
      resetComposer();
      return;
    }
    post({ type: "send", text: trimmed, attachments: [...attachments] });
    resetComposer();
  };

  const moveActive = (delta: number) => {
    if (matches.length === 0) {
      return;
    }
    setActiveIndex((index) => {
      const current = Math.min(Math.max(index, 0), matches.length - 1);
      return (current + delta + matches.length) % matches.length;
    });
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) {
      return;
    }
    if (popupOpen) {
      if (event.key === "ArrowDown") {
        event.preventDefault();
        moveActive(1);
        return;
      }
      if (event.key === "ArrowUp") {
        event.preventDefault();
        moveActive(-1);
        return;
      }
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        setDismissed(true);
        return;
      }
      if (event.key === "Enter" && !event.shiftKey) {
        event.preventDefault();
        if (matches.length > 0) {
          const path = matches[safeActiveIndex];
          if (path) {
            selectFile(path);
          }
        } else {
          setDismissed(true);
        }
        return;
      }
    } else if (mention && !dismissed && event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      setDismissed(true);
      return;
    }
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      submit();
    }
  };

  const handleChange = (event: ChangeEvent<HTMLTextAreaElement>) => {
    const value = event.target.value;
    setDraft(value);
    setLimitHint(false);
    // Typing always re-opens a mention popup that was dismissed with Escape.
    setDismissed(false);
    updateMention(value, event.target.selectionStart ?? value.length);
  };

  useImperativeHandle(
    ref,
    () => ({
      fill(text: string) {
        setDraft(text);
        setMention(null);
        setDismissed(false);
        setActiveIndex(0);
        setLimitHint(false);
        pendingCaretRef.current = text.length;
        window.requestAnimationFrame(() => {
          const element = textareaRef.current;
          if (!element) {
            return;
          }
          element.focus();
          if (element.value === text) {
            element.setSelectionRange(text.length, text.length);
          }
        });
      },
    }),
    [],
  );

  const buttonLabel = busy ? t(locale, "Stop") : t(locale, "Send");
  const placeholder = promptPending
    ? t(locale, "Respond to the prompt above to continue…")
    : busy
      ? t(locale, "Type a follow-up to queue it…")
      : t(locale, "Ask about your code, @mention a file, or type /compact");
  const canSend = !promptPending && (draft.trim().length > 0 || attachments.length > 0);

  return (
    <div className="composer-wrap">
      {popupOpen ? (
        <div
          className="mention-popup"
          id="digbly-mention-listbox"
          ref={listRef}
          role="listbox"
          aria-label={t(locale, "Files")}
        >
          {matches.length === 0 ? (
            <div className="mention-empty">
              {hasCurrentResults ? t(locale, "No files match") : t(locale, "Loading…")}
            </div>
          ) : (
            matches.map((file, index) => {
              const { dir, base } = splitPath(file);
              const active = index === safeActiveIndex;
              return (
                <div
                  key={file}
                  id={`digbly-mention-option-${index}`}
                  role="option"
                  aria-selected={active}
                  data-active={active ? "true" : undefined}
                  className={active ? "mention-item is-active" : "mention-item"}
                  onMouseDown={(event) => event.preventDefault()}
                  onMouseEnter={() => setActiveIndex(index)}
                  onClick={() => selectFile(file)}
                >
                  <FileIcon size={13} className="mention-file-icon" />
                  <span className="mention-path">
                    {dir ? <span className="mention-dir">{dir}/</span> : null}
                    <span className="mention-base">{base}</span>
                  </span>
                </div>
              );
            })
          )}
        </div>
      ) : null}

      {queuedCount > 0 ? (
        <div className="queued-indicator" role="status">
          <QueueIcon size={13} />
          <span>{t(locale, "{{count}} queued", { count: queuedCount })}</span>
        </div>
      ) : null}

      {limitHint ? (
        <div className="composer-hint" role="status">
          <AlertTriangleIcon size={13} />
          <span>
            {t(locale, "Only up to {{count}} files per message.", { count: MAX_ATTACHMENTS })}
          </span>
        </div>
      ) : null}

      <div className="composer">
        {attachments.length > 0 ? (
          <div className="chips">
            {attachments.map((path) => (
              <span className="chip" key={path}>
                <FileIcon size={12} />
                <span className="chip-text" title={path}>
                  @{path}
                </span>
                <button
                  type="button"
                  className="chip-remove"
                  onClick={() => removeAttachment(path)}
                  aria-label={t(locale, "Remove file {{name}}", { name: path })}
                  title={t(locale, "Remove file {{name}}", { name: path })}
                >
                  <CloseIcon size={11} />
                </button>
              </span>
            ))}
          </div>
        ) : null}

        <div className="composer-row">
          <textarea
            ref={textareaRef}
            className="composer-input"
            rows={1}
            value={draft}
            placeholder={placeholder}
            aria-label={t(locale, "Message")}
            role="combobox"
            aria-autocomplete="list"
            aria-expanded={popupOpen}
            aria-controls={popupOpen ? "digbly-mention-listbox" : undefined}
            aria-activedescendant={
              popupOpen && matches.length > 0 ? `digbly-mention-option-${safeActiveIndex}` : undefined
            }
            onChange={handleChange}
            onKeyDown={handleKeyDown}
            onSelect={handleCaret}
            onClick={handleCaret}
            onFocus={() => {
              setFocused(true);
              setDismissed(false);
              handleCaret();
            }}
            onBlur={() => setFocused(false)}
            spellCheck={false}
          />
        </div>

        <div className="composer-toolbar">
          {controls}
          <button
            type="button"
            className={busy ? "send-btn is-stop" : "send-btn"}
            onClick={busy ? () => post({ type: "stop" }) : submit}
            disabled={!busy && !canSend}
            title={buttonLabel}
            aria-label={buttonLabel}
          >
            {busy ? <StopIcon size={14} /> : <SendIcon size={15} />}
          </button>
        </div>
      </div>
    </div>
  );
}
