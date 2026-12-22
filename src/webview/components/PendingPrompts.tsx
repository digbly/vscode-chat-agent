/**
 * Pending prompt cards shown above the composer: shell-command approval and
 * assistant questions. Both cards disable their controls after a decision
 * until the host replaces or clears the prompt (the parent keys them by
 * request id, so state resets on the next prompt).
 */

import { useId, useState, type FormEvent } from "react";

import { t } from "../../i18n";
import type { ApprovalDecision, ApprovalPrompt, QuestionPrompt } from "../../shared/types";
import type { PostMessage } from "../clipboard";
import { AlertTriangleIcon, CheckIcon, HelpIcon, TerminalIcon } from "./icons";

export interface ApprovalCardProps {
  approval: ApprovalPrompt;
  locale: string;
  post: PostMessage;
}

export function ApprovalCard({ approval, locale, post }: ApprovalCardProps) {
  const titleId = useId();
  const [submitted, setSubmitted] = useState(false);

  const reasons = (approval.reason ?? "")
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
  const risky = approval.risky === true || reasons.includes("risky_pattern");
  const outside = reasons.includes("outside_workspace");
  const uninspectable = reasons.includes("uninspectable_command");

  const decide = (decision: ApprovalDecision) => {
    if (submitted) {
      return;
    }
    setSubmitted(true);
    post({ type: "approvalDecision", requestId: approval.requestId, decision });
  };

  return (
    <section className="prompt-card approval-card" aria-labelledby={titleId}>
      <h2 id={titleId} className="prompt-title">
        <AlertTriangleIcon size={15} />
        <span>{t(locale, "Approval needed")}</span>
      </h2>

      <div className="prompt-block">
        <div className="prompt-label">
          <TerminalIcon size={12} />
          <span>{t(locale, "Command")}</span>
        </div>
        <pre className="prompt-command">
          <code>{approval.command}</code>
        </pre>
      </div>

      <div className="prompt-cwd">
        <span className="prompt-label">{t(locale, "Working directory")}</span>
        <code className="prompt-cwd-value" title={approval.cwd}>
          {approval.cwd}
        </code>
      </div>

      {risky || outside || uninspectable ? (
        <div className="prompt-warnings">
          {risky ? (
            <div className="prompt-warning" role="note">
              <AlertTriangleIcon size={14} />
              <span>
                {t(
                  locale,
                  "This command matches a risky or destructive pattern. Review it carefully before running.",
                )}
              </span>
            </div>
          ) : null}
          {outside ? (
            <div className="prompt-warning" role="note">
              <AlertTriangleIcon size={14} />
              <span>{t(locale, "This command runs outside the workspace folder.")}</span>
            </div>
          ) : null}
          {uninspectable ? (
            <div className="prompt-warning" role="note">
              <AlertTriangleIcon size={14} />
              <span>
                {t(
                  locale,
                  "This command uses shell tricks or inline code that Digbly cannot inspect. Review it carefully before running.",
                )}
              </span>
            </div>
          ) : null}
        </div>
      ) : null}

      <div className="prompt-actions">
        <button
          type="button"
          className="btn btn-primary btn-small"
          onClick={() => decide("allow_once")}
          disabled={submitted}
        >
          {t(locale, "Run once")}
        </button>
        <button
          type="button"
          className="btn btn-secondary btn-small"
          onClick={() => decide("allow_session")}
          disabled={submitted}
          title={t(locale, "Allow for the whole chat session")}
        >
          {t(locale, "Allow for the whole chat session")}
        </button>
        <button
          type="button"
          className="btn btn-danger-ghost btn-small"
          onClick={() => decide("deny")}
          disabled={submitted}
        >
          {t(locale, "Deny")}
        </button>
      </div>
    </section>
  );
}

export interface QuestionCardProps {
  question: QuestionPrompt;
  locale: string;
  post: PostMessage;
}

export function QuestionCard({ question, locale, post }: QuestionCardProps) {
  const titleId = useId();
  const [selected, setSelected] = useState<string[]>([]);
  const [text, setText] = useState("");
  const [submitted, setSubmitted] = useState(false);

  // Deduplicate: the model may repeat an option, which would collide as a
  // React key and toggle two entries at once in multi-select mode.
  const options = [
    ...new Set(
      (question.options ?? []).filter(
        (option): option is string => typeof option === "string" && option.trim().length > 0,
      ),
    ),
  ];
  const multiple = question.multiple === true;
  const trimmed = text.trim();
  const canSubmit = multiple ? selected.length > 0 || trimmed.length > 0 : trimmed.length > 0;

  const answer = (value: string, skipped: boolean) => {
    if (submitted) {
      return;
    }
    setSubmitted(true);
    post({ type: "questionAnswer", requestId: question.requestId, answer: value, skipped });
  };

  const chooseOption = (option: string) => {
    if (submitted) {
      return;
    }
    if (multiple) {
      setSelected((previous) =>
        previous.includes(option)
          ? previous.filter((value) => value !== option)
          : [...previous, option],
      );
      return;
    }
    answer(option, false);
  };

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (submitted || !canSubmit) {
      return;
    }
    const parts = [...(multiple ? selected : []), trimmed].filter(Boolean);
    answer(parts.join("\n"), false);
  };

  return (
    <section className="prompt-card question-card" aria-labelledby={titleId}>
      <h2 id={titleId} className="prompt-title">
        <HelpIcon size={15} />
        <span>{t(locale, "Assistant asks")}</span>
      </h2>
      <p className="prompt-question">{question.question}</p>

      {options.length > 0 ? (
        <div className="question-options" role="group" aria-label={t(locale, "Options")}>
          {options.map((option) => {
            const pressed = multiple && selected.includes(option);
            return (
              <button
                key={option}
                type="button"
                className={
                  pressed ? "option-btn option-btn-multi is-selected" : multiple ? "option-btn option-btn-multi" : "option-btn"
                }
                aria-pressed={multiple ? pressed : undefined}
                onClick={() => chooseOption(option)}
                disabled={submitted}
              >
                <span className="option-marker" aria-hidden="true">
                  {pressed ? <CheckIcon size={11} /> : null}
                </span>
                <span className="option-text">{option}</span>
              </button>
            );
          })}
        </div>
      ) : null}

      <form className="question-form" onSubmit={handleSubmit}>
        <input
          type="text"
          className="text-input question-input"
          value={text}
          onChange={(event) => setText(event.target.value)}
          placeholder={
            options.length > 0
              ? t(locale, "Or type another answer…")
              : t(locale, "Type your answer…")
          }
          aria-label={t(locale, "Your answer")}
          disabled={submitted}
          autoComplete="off"
        />
        <button
          type="submit"
          className="btn btn-primary btn-small"
          disabled={submitted || !canSubmit}
        >
          {t(locale, "Submit")}
        </button>
        <button
          type="button"
          className="btn btn-ghost btn-small"
          onClick={() => answer("", true)}
          disabled={submitted}
          title={t(locale, "Skip this question")}
        >
          {t(locale, "Skip")}
        </button>
      </form>
    </section>
  );
}
