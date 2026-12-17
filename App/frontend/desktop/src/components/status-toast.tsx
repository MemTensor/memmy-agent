import { Check, CircleAlert, Info, Loader2, X } from "lucide-react";
import { useTranslation } from "../i18n/use-translation.js";
import "./status-toast.css";

export interface StatusToastProps {
  message: string;
  variant?: "loading" | "success" | "info" | "error";
  onDismiss?: () => void;
  className?: string;
}

/** Operation feedback. The caller owns its lifetime, so pending work never expires early. */
export function StatusToast({ message, variant = "info", onDismiss, className = "" }: StatusToastProps) {
  const { t } = useTranslation();
  const Icon = variant === "loading" ? Loader2 : variant === "success" ? Check : variant === "error" ? CircleAlert : Info;
  return (
    <div
      className={`status-toast-card status-toast status-toast--${variant} ${className}`.trim()}
      role={variant === "error" ? "alert" : "status"}
      aria-live={variant === "error" ? "assertive" : "polite"}
      aria-atomic="true"
    >
      <span className="status-toast__badge" aria-hidden="true">
        <Icon size={14} strokeWidth={1.8} className={variant === "loading" ? "status-toast__spinner" : undefined} />
      </span>
      <span className="status-toast__message">{message}</span>
      {onDismiss && <button type="button" className="status-toast__close" aria-label={t("common.close")} onClick={onDismiss}>
        <X size={13} aria-hidden="true" />
      </button>}
    </div>
  );
}
