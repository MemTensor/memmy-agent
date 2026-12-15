/** Banner module. */
import { AlertCircle, AlertTriangle, CheckCircle2, Info, X } from "lucide-react";
import type { ReactNode } from "react";

/** Contract for banner props. */
export interface BannerProps {
  tone?: "info" | "success" | "warning" | "danger";
  children: ReactNode;
  /** Renders a close button; the owner decides what dismissing means for its state. */
  onDismiss?: () => void;
  /** Accessible name of the close button. */
  dismissLabel?: string;
}

const BANNER_ICONS = {
  info: Info,
  success: CheckCircle2,
  warning: AlertTriangle,
  danger: AlertCircle
} as const;

/** Handles banner. */
export function Banner(props: BannerProps) {
  const tone = props.tone ?? "info";
  const Icon = BANNER_ICONS[tone];

  return (
    <div className={`banner banner-${tone}`} role="alert">
      <span className="banner__icon" aria-hidden="true">
        <Icon size={14} strokeWidth={2.2} />
      </span>
      <div className="banner__body">{props.children}</div>
      {props.onDismiss ? (
        <button type="button" className="banner__dismiss" aria-label={props.dismissLabel ?? "Dismiss"} onClick={props.onDismiss}>
          <X size={13} strokeWidth={2} aria-hidden="true" />
        </button>
      ) : null}
    </div>
  );
}
