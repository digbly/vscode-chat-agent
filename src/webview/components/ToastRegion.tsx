/**
 * Transient toast notifications coming from the host (`toast` messages).
 * Each toast auto-dismisses; errors are announced assertively.
 */

import { useEffect } from "react";

import { t } from "../../i18n";
import type { NoticeLevel } from "../../shared/types";
import { AlertCircleIcon, AlertTriangleIcon, CloseIcon, InfoIcon } from "./icons";

export interface ToastItem {
  id: number;
  text: string;
  level: NoticeLevel;
}

interface ToastProps {
  toast: ToastItem;
  locale: string;
  onDismiss: (id: number) => void;
}

const TOAST_TIMEOUT_MS = 5000;

function Toast({ toast, locale, onDismiss }: ToastProps) {
  useEffect(() => {
    const timer = window.setTimeout(() => onDismiss(toast.id), TOAST_TIMEOUT_MS);
    return () => window.clearTimeout(timer);
  }, [toast.id, onDismiss]);

  return (
    <div
      className={`toast toast-${toast.level}`}
      role={toast.level === "error" ? "alert" : "status"}
    >
      <span className="toast-icon" aria-hidden="true">
        {toast.level === "error" ? (
          <AlertCircleIcon size={15} />
        ) : toast.level === "warning" ? (
          <AlertTriangleIcon size={15} />
        ) : (
          <InfoIcon size={15} />
        )}
      </span>
      <span className="toast-text">{toast.text}</span>
      <button
        type="button"
        className="toast-close"
        onClick={() => onDismiss(toast.id)}
        aria-label={t(locale, "Close")}
        title={t(locale, "Close")}
      >
        <CloseIcon size={13} />
      </button>
    </div>
  );
}

export interface ToastRegionProps {
  toasts: ToastItem[];
  locale: string;
  onDismiss: (id: number) => void;
}

export function ToastRegion({ toasts, locale, onDismiss }: ToastRegionProps) {
  if (toasts.length === 0) {
    return null;
  }
  return (
    <div className="toast-region">
      {toasts.map((toast) => (
        <Toast key={toast.id} toast={toast} locale={locale} onDismiss={onDismiss} />
      ))}
    </div>
  );
}
