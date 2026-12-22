/**
 * Renders sanitized Markdown and handles the two delegated interactions in
 * rendered content: fenced-code copy buttons and external links.
 */

import { useMemo, type MouseEvent } from "react";

import { copyText, type PostMessage } from "../clipboard";
import { t } from "../../i18n";
import { renderMarkdown } from "../markdown";

const COPIED_RESET_MS = 1600;

function markCopied(button: HTMLButtonElement): void {
  const label = button.querySelector<HTMLElement>(".md-copy-label");
  if (!label) {
    return;
  }
  const original = button.dataset.copyLabel ?? label.textContent ?? "";
  const copied = button.dataset.copiedLabel ?? original;
  label.textContent = copied;
  button.dataset.copied = "true";
  window.setTimeout(() => {
    if (button.isConnected) {
      label.textContent = original;
      delete button.dataset.copied;
    }
  }, COPIED_RESET_MS);
}

export interface MarkdownProps {
  text: string;
  locale: string;
  post: PostMessage;
  className?: string;
}

export function Markdown({ text, locale, post, className }: MarkdownProps) {
  const html = useMemo(
    () =>
      renderMarkdown(text, {
        copyLabel: t(locale, "Copy"),
        copiedLabel: t(locale, "Copied"),
        codeLabel: t(locale, "Code"),
      }),
    [text, locale],
  );

  const handleClick = (event: MouseEvent<HTMLDivElement>) => {
    const target = event.target instanceof Element ? event.target : null;
    if (!target) {
      return;
    }
    const copyButton = target.closest<HTMLButtonElement>("button[data-code-copy]");
    if (copyButton) {
      event.preventDefault();
      const block = copyButton.closest(".md-code-block");
      const code = block?.querySelector("pre code")?.textContent ?? "";
      void copyText(code, post).then((copied) => {
        if (copied) {
          markCopied(copyButton);
        }
      });
      return;
    }
    const anchor = target.closest<HTMLAnchorElement>("a[href]");
    if (anchor) {
      event.preventDefault();
      const href = anchor.getAttribute("href");
      if (href) {
        post({ type: "openUrl", url: href });
      }
    }
  };

  return (
    <div
      className={className ? `md-body ${className}` : "md-body"}
      onClick={handleClick}
      // The HTML comes from renderMarkdown: raw HTML is disabled and link
      // schemes are validated before rendering.
      dangerouslySetInnerHTML={{ __html: html }}
    />
  );
}
