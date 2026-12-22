/**
 * Controls row: model picker, reasoning picker (when supported), permission
 * mode selector with its description, the context meter and the model-list
 * error banner.
 */

import { useId } from "react";

import { t } from "../../i18n";
import type { ModelInfo, PermissionMode, UiState } from "../../shared/types";
import type { PostMessage } from "../clipboard";
import {
  permissionModeDescription,
  permissionModeLabel,
  reasoningLabel,
} from "../labels";
import { ContextMeter } from "./ContextMeter";
import {
  AlertCircleIcon,
  AlertTriangleIcon,
  ChevronDownIcon,
  InfoIcon,
} from "./icons";

const PERMISSION_MODES: PermissionMode[] = ["read_only", "workspace_write", "full_access"];

function modelOptionLabel(model: ModelInfo): string {
  return model.alias && model.alias !== model.id ? `${model.alias} (${model.id})` : model.id;
}

export interface ControlsProps {
  locale: string;
  state: UiState;
  post: PostMessage;
  /** Called when the user picks Full access; the app confirms before applying. */
  onFullAccessRequest: () => void;
}

export function Controls({ locale, state, post, onFullAccessRequest }: ControlsProps) {
  const modelId = useId();
  const reasoningId = useId();
  const permissionLabelId = useId();

  const selectedModel = state.models.find((model) => model.id === state.model);
  const levels = selectedModel?.reasoningLevels ?? [];
  const showReasoning = levels.length > 0;
  const reasoningValue = levels.includes(state.reasoningLevel)
    ? state.reasoningLevel
    : levels[0] ?? "";
  const modelValue = state.model;

  const handleModelChange = (nextId: string) => {
    const nextModel = state.models.find((model) => model.id === nextId);
    const keepLevel =
      nextModel && nextModel.reasoningLevels.includes(state.reasoningLevel)
        ? state.reasoningLevel
        : undefined;
    post({
      type: "setModel",
      model: nextId,
      ...(keepLevel ? { reasoningLevel: keepLevel } : {}),
    });
  };

  const handlePermission = (mode: PermissionMode) => {
    if (mode === state.permissionMode) {
      return;
    }
    if (mode === "full_access") {
      onFullAccessRequest();
      return;
    }
    post({ type: "setPermissionMode", mode });
  };

  const fullAccess = state.permissionMode === "full_access";

  return (
    <section className="controls" aria-label={t(locale, "Chat controls")}>
      <div className="controls-fields">
        <div className="field model-field">
          <label className="field-label" htmlFor={modelId}>
            {t(locale, "Model")}
          </label>
          <span className="select-wrap">
            <select
              id={modelId}
              className="select"
              value={modelValue}
              onChange={(event) => handleModelChange(event.target.value)}
              disabled={state.models.length === 0}
              title={selectedModel ? modelOptionLabel(selectedModel) : t(locale, "Model")}
            >
              {state.models.length === 0 ? (
                <option value={state.model}>
                  {state.modelsLoading
                    ? t(locale, "Loading the model list…")
                    : t(locale, "No models yet")}
                </option>
              ) : null}
              {state.models.length > 0 && !selectedModel && state.model ? (
                <option value={state.model}>{state.model}</option>
              ) : null}
              {state.models.map((model) => (
                <option key={model.id} value={model.id}>
                  {modelOptionLabel(model)}
                </option>
              ))}
            </select>
            <ChevronDownIcon size={13} className="select-chevron" />
          </span>
        </div>

        {showReasoning ? (
          <div className="field reasoning-field">
            <label className="field-label" htmlFor={reasoningId}>
              {t(locale, "Reasoning")}
            </label>
            <span className="select-wrap">
              <select
                id={reasoningId}
                className="select"
                value={reasoningValue}
                onChange={(event) => post({ type: "setReasoning", level: event.target.value })}
                title={t(locale, "Reasoning")}
              >
                {levels.map((level) => (
                  <option key={level} value={level}>
                    {reasoningLabel(locale, level)}
                  </option>
                ))}
              </select>
              <ChevronDownIcon size={13} className="select-chevron" />
            </span>
          </div>
        ) : null}

        <div className="field permission-field">
          <span className="field-label" id={permissionLabelId}>
            {t(locale, "Permissions")}
          </span>
          <div className="segmented" role="group" aria-labelledby={permissionLabelId}>
            {PERMISSION_MODES.map((mode) => (
              <button
                key={mode}
                type="button"
                className="segmented-btn"
                data-mode={mode}
                aria-pressed={state.permissionMode === mode}
                title={permissionModeDescription(locale, mode)}
                onClick={() => handlePermission(mode)}
              >
                {permissionModeLabel(locale, mode)}
              </button>
            ))}
          </div>
        </div>
      </div>

      <div className="controls-meta">
        <div className={fullAccess ? "permission-hint is-warning" : "permission-hint"}>
          {fullAccess ? (
            <AlertTriangleIcon size={13} />
          ) : (
            <InfoIcon size={13} />
          )}
          <span>{permissionModeDescription(locale, state.permissionMode)}</span>
        </div>
        <ContextMeter context={state.context} locale={locale} />
      </div>

      {state.modelsError ? (
        <div className="models-error" role="alert">
          <AlertCircleIcon size={15} />
          <span className="models-error-text">{state.modelsError}</span>
          <button
            type="button"
            className="btn btn-secondary btn-small"
            onClick={() => post({ type: "refreshModels" })}
          >
            {t(locale, "Reload the model list")}
          </button>
        </div>
      ) : null}
    </section>
  );
}
