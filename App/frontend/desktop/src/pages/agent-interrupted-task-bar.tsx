import { useTranslation } from "../i18n/use-translation.js";

export function AgentInterruptedTaskBar({ disabled, onResume }: {
  disabled: boolean;
  onResume: () => void;
}) {
  const { t } = useTranslation();
  return (
    <div className="flex items-center justify-between gap-3 rounded-card border border-border-stone/40 bg-background-paper px-3 py-2 text-sm" role="status">
      <span>{t("home.agent.taskInterrupted")}</span>
      <button type="button" className="shrink-0 text-action-sky disabled:opacity-50" disabled={disabled} onClick={onResume}>
        {t("home.agent.resumeInterrupted")}
      </button>
    </div>
  );
}
