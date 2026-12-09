import { useTranslation } from "../i18n/use-translation.js";
import { isCreditsPreviewMode } from "../app/credits-preview-mode.js";
import { useAppState } from "../state/app-state.js";
import { CreditsSettingsShell } from "./credits-in-app.js";
import { CreditInfo } from "./credits-info.js";
import { CreditsRedeemForm } from "./credits-redeem-form.js";
import styles from "./settings-token-usage.module.css";

export function CreditsRedeemPage() {
  const { state } = useAppState();
  const live = !isCreditsPreviewMode() && state.bootstrap?.app.userMode === "account";
  const { t } = useTranslation();
  return <CreditsSettingsShell><div className={`${styles.detailContent} ${styles.commercePage}`}>
    <header className={styles.commerceHeader}><h1>{t("credits.redeem.title")}</h1><CreditInfo label={t("credits.info.redeemLabel")} content={t("credits.redeem.lead")} /></header>
    <CreditsRedeemForm available={!live} />
  </div></CreditsSettingsShell>;
}
