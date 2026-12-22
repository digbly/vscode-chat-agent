/**
 * Settings dialog: language (applies immediately), private web-fetch permission (applies immediately),
 * sign-out and version.
 */

import { useId } from "react";

import { localeOptions, t } from "../../i18n";
import type { UiSettings } from "../../shared/types";
import type { PostMessage } from "../clipboard";
import { Modal } from "./Modal";
import { ChevronDownIcon } from "./icons";

export interface SettingsModalProps {
  locale: string;
  settings: UiSettings;
  version: string;
  signedIn: boolean;
  post: PostMessage;
  onClose: () => void;
  onSignOut: () => void;
}

export function SettingsModal({
  locale,
  settings,
  version,
  signedIn,
  post,
  onClose,
  onSignOut,
}: SettingsModalProps) {
  const languageId = useId();
  const privateId = useId();
  const autoCompactId = useId();
  return (
    <Modal
      title={t(locale, "Settings")}
      closeLabel={t(locale, "Close")}
      onClose={onClose}
      footer={
        <button type="button" className="btn btn-secondary" onClick={onClose}>
          {t(locale, "Close")}
        </button>
      }
    >
      <div className="settings-form">
        <div className="settings-section">
          <label className="settings-label" htmlFor={languageId}>
            {t(locale, "Language")}
          </label>
          <span className="select-wrap">
            <select
              id={languageId}
              className="select"
              value={settings.language}
              onChange={(event) =>
                post({ type: "updateSetting", key: "language", value: event.target.value })
              }
            >
              {localeOptions().map((option) => (
                <option key={option.code} value={option.code}>
                  {option.code === "auto" ? t(locale, "Auto") : option.name}
                </option>
              ))}
            </select>
            <ChevronDownIcon size={13} className="select-chevron" />
          </span>
        </div>

        <div className="settings-section">
          <label className="checkbox-row" htmlFor={privateId}>
            <input
              id={privateId}
              type="checkbox"
              className="checkbox-input"
              checked={settings.allowPrivateWebFetch}
              onChange={(event) =>
                post({
                  type: "updateSetting",
                  key: "allowPrivateWebFetch",
                  value: event.target.checked,
                })
              }
            />
            <span className="checkbox-text">
              <span className="checkbox-label">
                {t(locale, "Allow web_fetch to reach private and localhost addresses")}
              </span>
              <span className="checkbox-hint">
                {t(locale, "Only enable this when you trust the content the agent processes.")}
              </span>
            </span>
          </label>
        </div>

        <div className="settings-section">
          <label className="checkbox-row" htmlFor={autoCompactId}>
            <input
              id={autoCompactId}
              type="checkbox"
              className="checkbox-input"
              checked={settings.autoCompact}
              onChange={(event) =>
                post({
                  type: "updateSetting",
                  key: "autoCompact",
                  value: event.target.checked,
                })
              }
            />
            <span className="checkbox-text">
              <span className="checkbox-label">
                {t(locale, "Compact old history automatically")}
              </span>
              <span className="checkbox-hint">
                {t(
                  locale,
                  "Before a request fills the context window, older turns are summarized and oversized tool results are trimmed.",
                )}
              </span>
            </span>
          </label>
        </div>

        {signedIn ? (
          <div className="settings-section settings-account">
            <button type="button" className="btn btn-secondary" onClick={onSignOut}>
              {t(locale, "Sign out")}
            </button>
            <p className="settings-hint">
              {t(locale, "Signing out removes the saved session from this machine and stops the current turn.")}
            </p>
          </div>
        ) : null}

        <p className="settings-version">
          {t(locale, "Current version: {{version}}", { version })}
        </p>
      </div>
    </Modal>
  );
}
