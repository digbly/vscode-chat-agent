/**
 * Small copy button with a transient "Copied" state, used for answers and
 * tool output. Code-block copy buttons live in the rendered Markdown HTML and
 * are handled by delegation in the Markdown component.
 */

import { useEffect, useRef, useState } from "react";

import { copyText, type PostMessage } from "../clipboard";
import { CheckIcon, CopyIcon } from "./icons";

const COPIED_RESET_MS = 1600;

export interface CopyButtonProps {
  text: string;
  label: string;
  copiedLabel: string;
  post: PostMessage;
  className?: string;
  /** Tooltip text when it should differ from the visible label. */
  title?: string;
}

export function CopyButton({ text, label, copiedLabel, post, className, title }: CopyButtonProps) {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<number | null>(null);

  useEffect(
    () => () => {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
      }
    },
    [],
  );

  const handleClick = () => {
    void copyText(text, post).then((ok) => {
      if (!ok) {
        return;
      }
      setCopied(true);
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
      }
      timerRef.current = window.setTimeout(() => setCopied(false), COPIED_RESET_MS);
    });
  };

  return (
    <button
      type="button"
      className={className ? `copy-btn ${className}` : "copy-btn"}
      onClick={handleClick}
      title={title ?? label}
    >
      {copied ? <CheckIcon size={13} /> : <CopyIcon size={13} />}
      <span aria-live="polite">{copied ? copiedLabel : label}</span>
    </button>
  );
}
