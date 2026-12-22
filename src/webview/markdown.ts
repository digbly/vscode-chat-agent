/**
 * Markdown rendering for assistant answers.
 *
 * Raw HTML stays disabled, link targets are limited to http(s)/mailto and
 * fenced code blocks render a header with a copy button. The copy button is
 * wired through event delegation in the Markdown component, so this module
 * stays DOM-free and unit-testable in plain Node.
 */

import MarkdownIt from "markdown-it";

export interface RenderMarkdownOptions {
  /** Visible label on the fenced-code copy button. */
  copyLabel?: string;
  /** Label shown briefly after copying. */
  copiedLabel?: string;
  /** Fallback label for fenced blocks without a language tag. */
  codeLabel?: string;
}

interface RenderEnvironment {
  copyLabel: string;
  copiedLabel: string;
  codeLabel: string;
}

const DEFAULT_LABELS: RenderEnvironment = {
  copyLabel: "Copy",
  copiedLabel: "Copied",
  codeLabel: "Code",
};

/** Only these schemes may become clickable links; everything else stays text. */
const SAFE_LINK_SCHEME = /^(?:https?:\/\/|mailto:)/;
const SAFE_LANGUAGE_CLASS = /^[A-Za-z0-9_+#.-]+$/;

/**
 * Return true when `url` is safe to render as an href. Browsers ignore ASCII
 * control characters and whitespace inside a scheme, so strip them before
 * checking instead of trusting the raw string.
 */
export function isSafeLink(url: string): boolean {
  const compact = url.replace(/[\u0000-\u0020\u007F]+/g, "").toLowerCase();
  return SAFE_LINK_SCHEME.test(compact);
}

const COPY_ICON =
  '<svg class="md-copy-icon" viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><rect x="5.5" y="5.5" width="8" height="8" rx="1.6"/><path d="M10.5 5V3.2a1.2 1.2 0 0 0-1.2-1.2H3.2A1.2 1.2 0 0 0 2 3.2v6.1a1.2 1.2 0 0 0 1.2 1.2H5"/></svg>';

function createMarkdown(): MarkdownIt {
  const md = new MarkdownIt({ html: false, linkify: true, breaks: false });
  // `validateLink` is an instance method on markdown-it, not a constructor
  // option; overriding it here also covers autolinks, linkify and images.
  md.validateLink = isSafeLink;
  const escape = md.utils.escapeHtml;

  md.renderer.rules.fence = (tokens, idx, _options, env) => {
    const token = tokens[idx];
    if (!token) {
      return "";
    }
    const labels: RenderEnvironment = {
      ...DEFAULT_LABELS,
      ...((env as Partial<RenderEnvironment> | undefined) ?? {}),
    };
    const info = (token.info ?? "").trim();
    const language = info.split(/\s+/g, 1)[0] ?? "";
    const languageLabel = language || labels.codeLabel;
    const languageClass =
      language && SAFE_LANGUAGE_CLASS.test(language) ? ` class="language-${escape(language)}"` : "";
    return (
      `<div class="md-code-block">` +
      `<div class="md-code-head">` +
      `<span class="md-code-lang">${escape(languageLabel)}</span>` +
      `<button type="button" class="md-copy-btn" data-code-copy="true" ` +
      `data-copy-label="${escape(labels.copyLabel)}" data-copied-label="${escape(labels.copiedLabel)}" ` +
      `aria-label="${escape(labels.copyLabel)}">${COPY_ICON}` +
      `<span class="md-copy-label">${escape(labels.copyLabel)}</span></button>` +
      `</div>` +
      `<pre class="md-code-pre"><code${languageClass}>${escape(token.content)}</code></pre>` +
      `</div>`
    );
  };

  return md;
}

let renderer: MarkdownIt | null = null;

/** Render an assistant Markdown string to sanitized HTML. */
export function renderMarkdown(source: string, options: RenderMarkdownOptions = {}): string {
  if (!renderer) {
    renderer = createMarkdown();
  }
  const env: RenderEnvironment = {
    copyLabel: options.copyLabel ?? DEFAULT_LABELS.copyLabel,
    copiedLabel: options.copiedLabel ?? DEFAULT_LABELS.copiedLabel,
    codeLabel: options.codeLabel ?? DEFAULT_LABELS.codeLabel,
  };
  return renderer.render(source, env);
}
