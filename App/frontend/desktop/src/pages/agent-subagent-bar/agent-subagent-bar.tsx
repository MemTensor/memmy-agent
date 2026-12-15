import type { AgentSubagentTask } from "../../api/memmy-agent-client.js";
import { useTranslation } from "../../i18n/use-translation.js";
import "./agent-subagent-bar.css";

export function AgentSubagentBar({ tasks, activeTurnId, disabled, onResume }: {
  tasks: AgentSubagentTask[];
  activeTurnId: string | null;
  disabled: boolean;
  onResume: (task: AgentSubagentTask) => void;
}) {
  const { t } = useTranslation();
  const visible = tasks.filter(task => task.state === "running" || task.state === "interrupted");
  const running = tasks.filter(task => task.state === "running").length;
  const pending = tasks.some(task => task.pendingResult);
  const summarizing = activeTurnId !== null && tasks.some(task => task.pendingResult || task.resultTurnId === activeTurnId);
  if (!visible.length && !pending && !summarizing) return null;
  const label = running ? t("home.subagents.running", { count: running })
    : summarizing ? t("home.subagents.summarizing")
    : pending ? t("home.subagents.returning") : t("home.subagents.title");
  return <details className="agent-subagent-bar" open={running > 0 || visible.some(task => task.state === "interrupted")}>
    <summary><span role="status" aria-live="polite">{label}</span></summary>
    <ul>
      {!visible.length && <li>{label}</li>}
      {visible.map(task => <li key={task.taskId}>
        <span className="agent-subagent-bar__label" title={task.label}>{task.label}</span>
        <span className={`agent-subagent-bar__status agent-subagent-bar__status--${task.state}`}>{t(`home.subagents.${task.state === "running" ? "working" : task.state}`)}</span>
        {task.state === "interrupted" && <button type="button" disabled={disabled} onClick={() => onResume(task)}>
          {t("home.subagents.resume")}
        </button>}
      </li>)}
    </ul>
  </details>;
}
