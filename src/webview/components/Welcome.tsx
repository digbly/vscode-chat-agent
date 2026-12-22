/**
 * Signed-out welcome screen: brand mark, short pitch, sign-in button with
 * busy/error states, API endpoint preview and the settings gear.
 */

import { t } from "../../i18n";
import type { UiState } from "../../shared/types";
import type { PostMessage } from "../clipboard";
import { BrandMark } from "./BrandMark";
import { AlertCircleIcon, GearIcon, Spinner } from "./icons";

export interface WelcomeProps {
  locale: string;
  state: UiState;
  post: PostMessage;
  onOpenSettings: () => void;
}

export function Welcome({ locale, state, post, onOpenSettings }: WelcomeProps) {
  const busy = state.auth.busy === true;
  const error = state.auth.error;

  return (
    <div className="welcome">
      <div className="welcome-bar">
        <button
          type="button"
          className="icon-btn"
          onClick={onOpenSettings}
          aria-label={t(locale, "Settings")}
          title={t(locale, "Settings")}
        >
          <GearIcon size={17} />
        </button>
      </div>

      <div className="welcome-content">
        <div className="welcome-brand">
          <BrandMark size={54} />
        </div>
        <h1 className="welcome-title">Digbly</h1>
        <p className="welcome-tagline">
          {t(locale, "Your AI coding agent, right inside VS Code.")}
        </p>
        <p className="welcome-description">
          {t(
            locale,
            "Chat with an assistant that reads, edits and runs code in your open workspace — and asks before anything risky.",
          )}
        </p>

        {error ? (
          <div className="welcome-error" role="alert">
            <AlertCircleIcon size={15} />
            <span>{error}</span>
          </div>
        ) : null}

        <button
          type="button"
          className="btn btn-primary welcome-signin"
          onClick={() => post({ type: "signIn" })}
          disabled={busy}
          aria-busy={busy}
          autoFocus
        >
          {busy ? <Spinner size={14} /> : null}
          <span>
            {busy
              ? t(locale, "Waiting for confirmation in your browser…")
              : t(locale, "Sign in with browser")}
          </span>
        </button>
        <p className="welcome-hint">
          {t(locale, "Complete sign-in in your browser; this window will update automatically.")}
        </p>

        <div className="welcome-endpoint">
          <span className="welcome-endpoint-label">{t(locale, "API endpoint")}</span>
          <code className="welcome-endpoint-value" title={state.settings.apiBaseUrl}>
            {state.settings.apiBaseUrl}
          </code>
        </div>
      </div>

      <div className="welcome-footer">
        {t(locale, "Current version: {{version}}", { version: state.version })}
      </div>
    </div>
  );
}
