/**
 * In-task confirm card for the executor: it asks again when she authorized during this same investigation but no
 * time-limited grant is active.
 *
 * The assist detail that used to sit on the right of the board has been replaced by the assist session
 * (collab-assist-conversation.tsx). This card is shared by that session and the executor's task page, and its
 * styles still live in collab-assist-detail.module.css.
 */
import { useState } from "react";
import { AlertCircle } from "lucide-react";
import type { AssistGrantMinutes } from "../api/collab-client.js";
import { useTranslation } from "../i18n/use-translation.js";
import { DEFAULT_GRANT_MINUTES, GrantDurationPicker } from "./collab-assist-view.js";
import styles from "./collab-assist-detail.module.css";

/** The in-task confirm choices: deny, allow this once, or run directly for a period of time. */
export type ConfirmDecision =
  | { action: "allow"; scope: "once" }
  | { action: "allow"; scope: "timed"; minutes: AssistGrantMinutes }
  | { action: "reject" };

/**
 * She has authorized during this same investigation but no time-limited grant is active, so later requests need
 * her confirmation here. The three choices match the authorization dialog: deny / allow this once / run directly
 * for a limited time (1 hour by default). When Memmy executes, this card appears at the bottom of that task; when an
 * external agent executes, it appears here.
 */
export function ConfirmCard(props: {
  requesterName: string;
  attempt: number;
  agentName: string;
  busy: boolean;
  onDecide: (decision: ConfirmDecision) => void;
}) {
  const { t } = useTranslation();
  const [minutes, setMinutes] = useState<AssistGrantMinutes>(DEFAULT_GRANT_MINUTES);
  return (
    <div className={styles.confirm} role="group" aria-label={t("collab.assist.askTitle", { name: props.requesterName, attempt: String(props.attempt) })}>
      <div className={styles.confirmHead}>
        <AlertCircle size={15} aria-hidden="true" />
        {t("collab.assist.askTitle", { name: props.requesterName, attempt: String(props.attempt) })}
      </div>
      <div className={styles.confirmBody}>{t("collab.assist.askBody", { agent: props.agentName })}</div>
      <div className={styles.confirmDuration}>
        <span>{t("collab.assist.askTimedLabel")}</span>
        <GrantDurationPicker value={minutes} onChange={setMinutes} disabled={props.busy} label={t("collab.assist.askTimedLabel")} />
      </div>
      <div className={styles.confirmActions}>
        <button type="button" className={styles.button} disabled={props.busy} onClick={() => props.onDecide({ action: "reject" })}>
          {t("collab.assist.askDeny")}
        </button>
        <button type="button" className={styles.button} disabled={props.busy} onClick={() => props.onDecide({ action: "allow", scope: "once" })}>
          {t("collab.assist.askAllowOnce")}
        </button>
        <button type="button" className={`${styles.button} ${styles.buttonPrimary}`} disabled={props.busy} onClick={() => props.onDecide({ action: "allow", scope: "timed", minutes })}>
          {t("collab.assist.askTimed")}
        </button>
      </div>
    </div>
  );
}
