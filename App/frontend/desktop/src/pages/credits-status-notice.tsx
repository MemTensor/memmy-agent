import { AlertTriangle, CircleAlert } from "lucide-react";
import { useTranslation } from "../i18n/use-translation.js";
import styles from "./credits-error-previews.module.css";

export function AgentCreditsLimitNotice() {
  const { t } = useTranslation();
  return <div className={`${styles.limitLine} w-full`} role="alert" aria-label={t("credits.exhausted.agentAria")}>
    <span className={styles.limitMessage}><CircleAlert size={16} aria-hidden="true" />
      {t("credits.exhausted.agentPaused")}
    </span>
  </div>;
}

export function MemoryCreditsPausedNotice() {
  const { t } = useTranslation();
  return <section className={`agent-model-error-notice ${styles.notice}`} role="alert" aria-label={t("credits.exhausted.memoryAria")}>
    <AlertTriangle size={16} className="agent-model-error-notice__icon" aria-hidden="true" />
    <div className={styles.noticeBody}>
      <h2 className="agent-model-error-notice__title">{t("credits.exhausted.memoryPaused")}</h2>
      <p className={styles.description}>{t("credits.exhausted.memoryResume")}</p>
    </div>
  </section>;
}
