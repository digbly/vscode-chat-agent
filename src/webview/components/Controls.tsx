/**
 * Composer toolbar pickers (permission mode, model, reasoning level when
 * supported) and the model-list error banner.
 */

import { t } from "../../i18n";
import {
  PERMISSION_MODES,
  type ModelInfo,
  type PermissionMode,
  type UiState,
} from "../../shared/types";
import type { PostMessage } from "../clipboard";
import {
  permissionModeDescription,
  permissionModeLabel,
  reasoningLabel,
} from "../labels";
import {
  AlertCircleIcon,
  AlertTriangleIcon,
  ChevronDownIcon,
  ShieldIcon,
} from "./icons";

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
    <div className="composer-controls" role="group" aria-label={t(locale, "Chat controls")}>
      <span
        className={fullAccess ? "picker permission-picker is-warning" : "picker permission-picker"}
      >
        {fullAccess ? <AlertTriangleIcon size={13} /> : <ShieldIcon size={13} />}
        <select
          className="picker-select"
          value={state.permissionMode}
          onChange={(event) => handlePermission(event.target.value as PermissionMode)}
          aria-label={t(locale, "Permissions")}
          title={permissionModeDescription(locale, state.permissionMode)}
        >
          {PERMISSION_MODES.map((mode) => (
            <option key={mode} value={mode}>
              {permissionModeLabel(locale, mode)}
            </option>
          ))}
        </select>
        <ChevronDownIcon size={12} className="picker-chevron" />
      </span>

      <span className="model-pickers">
        <span className="picker model-picker">
          <select
            className="picker-select"
            value={modelValue}
            onChange={(event) => handleModelChange(event.target.value)}
            disabled={state.models.length === 0}
            aria-label={t(locale, "Model")}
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
          <ChevronDownIcon size={12} className="picker-chevron" />
        </span>

        {showReasoning ? (
          <span className="picker reasoning-picker">
            <select
              className="picker-select"
              value={reasoningValue}
              onChange={(event) => post({ type: "setReasoning", level: event.target.value })}
              aria-label={t(locale, "Reasoning")}
              title={t(locale, "Reasoning")}
            >
              {levels.map((level) => (
                <option key={level} value={level}>
                  {reasoningLabel(locale, level)}
                </option>
              ))}
            </select>
            <ChevronDownIcon size={12} className="picker-chevron" />
          </span>
        ) : null}
      </span>
    </div>
  );
}

export function ModelsError({ locale, state, post }: Omit<ControlsProps, "onFullAccessRequest">) {
  if (!state.modelsError) {
    return null;
  }
  return (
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
  );
}
