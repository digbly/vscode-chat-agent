/**
 * Collapsible tool-call row: localized label + raw tool name + one-line
 * summary + status indicator, with arguments and output in the expanded body.
 * `present` results surface Open buttons without expanding the row.
 */

import { useEffect, useId, useState , memo } from "react";

import { t } from "../../i18n";
import type { ToolTranscriptItem, ToolStatus } from "../../shared/types";
import type { PostMessage } from "../clipboard";
import { toolLabel, toolStatusLabel } from "../labels";
import { presentedFiles, toolProgressText } from "../state";
import { CopyButton } from "./CopyButton";
import {
  AlertCircleIcon,
  BanIcon,
  CheckIcon,
  ChevronRightIcon,
  FileIcon,
  Spinner,
} from "./icons";

function prettyArgs(args: string): string {
  if (!args) {
    return "";
  }
  try {
    return JSON.stringify(JSON.parse(args), null, 2);
  } catch {
    return args;
  }
}

function StatusIcon({ status }: { status: ToolStatus }) {
  switch (status) {
    case "running":
      return <Spinner size={14} />;
    case "done":
      return <CheckIcon size={14} />;
    case "error":
      return <AlertCircleIcon size={14} />;
    case "denied":
      return <BanIcon size={14} />;
  }
}

export interface ToolRowProps {
  item: ToolTranscriptItem;
  locale: string;
  post: PostMessage;
}

function ToolRowBase({ item, locale, post }: ToolRowProps) {
  const bodyId = useId();
  const [open, setOpen] = useState(false);
  const [touched, setTouched] = useState(false);

  // Surface failures immediately; successes stay compact until clicked.
  useEffect(() => {
    if (!touched && (item.status === "error" || item.status === "denied")) {
      setOpen(true);
    }
  }, [item.status, touched]);

  const toggle = () => {
    setTouched(true);
    setOpen((value) => !value);
  };

  const label = toolLabel(locale, item.name);
  const statusText = toolStatusLabel(locale, item.status);
  const files = presentedFiles(item.meta);
  const progress = item.status === "running" ? toolProgressText(item.meta) : undefined;
  const args = prettyArgs(item.args ?? "");
  const output = item.output ?? "";
  const showBadge = item.status === "error" || item.status === "denied";

  return (
    <div className="tool-row" data-status={item.status} data-tool={item.name}>
      <button
        type="button"
        className="tool-head"
        onClick={toggle}
        aria-expanded={open}
        aria-controls={bodyId}
      >
        <span className={`tool-status is-${item.status}`} aria-hidden="true">
          <StatusIcon status={item.status} />
        </span>
        <span className="sr-only">{statusText}</span>
        <span className="tool-label">{label}</span>
        <code className="tool-name" title={item.name}>
          {item.name}
        </code>
        {item.summary ? (
          <span className="tool-summary" title={item.summary}>
            {item.summary}
          </span>
        ) : (
          <span className="tool-summary" />
        )}
        {showBadge ? (
          <span className={`tool-badge is-${item.status}`} aria-hidden="true">
            {statusText}
          </span>
        ) : null}
        <ChevronRightIcon
          size={13}
          className={open ? "tool-chevron is-open" : "tool-chevron"}
        />
      </button>

      {progress ? (
        <div className="tool-progress" role="status">
          {progress}
        </div>
      ) : null}

      {files.length > 0 ? (
        <div className="present-files">
          {files.map((file, index) => (
            <div className="present-file" key={`${file.path}-${index}`}>
              <FileIcon size={13} className="present-icon" />
              <span className="present-info">
                <span className="present-path" title={file.path}>
                  {file.path}
                </span>
                {file.description ? (
                  <span className="present-desc" title={file.description}>
                    {file.description}
                  </span>
                ) : null}
              </span>
              <button
                type="button"
                className="btn btn-secondary btn-small"
                onClick={() => post({ type: "openFile", path: file.path })}
                aria-label={t(locale, "Open {{path}}", { path: file.path })}
              >
                {t(locale, "Open")}
              </button>
            </div>
          ))}
        </div>
      ) : null}

      <div id={bodyId} className="tool-body" hidden={!open}>
        {args ? (
          <section className="tool-section">
            <div className="tool-section-head">
              <span className="tool-section-label">{t(locale, "Arguments")}</span>
            </div>
            <pre className="tool-pre tool-args">{args}</pre>
          </section>
        ) : null}
        {output ? (
          <section className="tool-section">
            <div className="tool-section-head">
              <span className="tool-section-label">{t(locale, "Output")}</span>
              <CopyButton
                text={output}
                label={t(locale, "Copy output")}
                copiedLabel={t(locale, "Copied")}
                post={post}
                className="copy-btn-small"
              />
            </div>
            <pre className="tool-pre tool-output">{output}</pre>
          </section>
        ) : item.status === "running" ? (
          <div className="tool-empty">{t(locale, "Waiting for output…")}</div>
        ) : (
          <div className="tool-empty">{t(locale, "No output.")}</div>
        )}
      </div>
    </div>
  );
}

/** Rows are keyed by call id and stable across streaming deltas. */
export const ToolRow = memo(ToolRowBase);
