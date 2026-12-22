/**
 * Confirmation shown before switching the permission mode to Full access.
 * The default focus is Cancel so an accidental Enter never enables it.
 */

import { t } from "../../i18n";
import { AlertTriangleIcon } from "./icons";
import { Modal } from "./Modal";

export interface FullAccessDialogProps {
  locale: string;
  onCancel: () => void;
  onConfirm: () => void;
}

export function FullAccessDialog({ locale, onCancel, onConfirm }: FullAccessDialogProps) {
  return (
    <Modal
      title={t(locale, "Enable full access?")}
      closeLabel={t(locale, "Close")}
      onClose={onCancel}
      footer={
        <>
          <button type="button" className="btn btn-secondary" onClick={onCancel} autoFocus>
            {t(locale, "Cancel")}
          </button>
          <button type="button" className="btn btn-danger" onClick={onConfirm}>
            {t(locale, "Enable full access")}
          </button>
        </>
      }
    >
      <div className="confirm-body">
        <span className="confirm-icon" aria-hidden="true">
          <AlertTriangleIcon size={22} />
        </span>
        <p>
          {t(
            locale,
            "At the Full access level, the assistant can write files to any path on this machine and run shell commands without limits. Only enable it when you trust the content that will be processed.",
          )}
        </p>
      </div>
    </Modal>
  );
}
