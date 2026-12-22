/**
 * Collapsible model reasoning block. While the model is thinking and no answer
 * text exists yet, it opens automatically; once answer text starts streaming
 * (or the turn ends) it collapses unless the user toggled it.
 */

import { useEffect, useId, useState } from "react";

import { t } from "../../i18n";
import { ChevronRightIcon } from "./icons";

export interface ThinkingBlockProps {
  reasoning: string;
  streaming: boolean;
  hasAnswerText: boolean;
  locale: string;
}

export function ThinkingBlock({ reasoning, streaming, hasAnswerText, locale }: ThinkingBlockProps) {
  const bodyId = useId();
  const [open, setOpen] = useState<boolean>(streaming && !hasAnswerText);
  const [touched, setTouched] = useState(false);

  useEffect(() => {
    if (!touched) {
      setOpen(streaming && !hasAnswerText);
    }
  }, [streaming, hasAnswerText, touched]);

  const toggle = () => {
    setTouched(true);
    setOpen((value) => !value);
  };

  const active = streaming && !hasAnswerText;

  return (
    <div className={active ? "thinking is-active" : "thinking"}>
      <button
        type="button"
        className="thinking-toggle"
        onClick={toggle}
        aria-expanded={open}
        aria-controls={bodyId}
      >
        <ChevronRightIcon size={13} className={open ? "thinking-chevron is-open" : "thinking-chevron"} />
        <span className="thinking-label">{t(locale, "Thinking")}</span>
        {active ? (
          <span className="thinking-dots" aria-hidden="true">
            <span />
            <span />
            <span />
          </span>
        ) : null}
      </button>
      <div id={bodyId} className="thinking-body" hidden={!open}>
        {reasoning}
      </div>
    </div>
  );
}
