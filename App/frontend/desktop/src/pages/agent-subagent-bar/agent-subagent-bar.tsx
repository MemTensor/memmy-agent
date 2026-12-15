import type { AgentSubagentTask } from "../../api/memmy-agent-client.js";
import { useTranslation } from "../../i18n/use-translation.js";
import "./agent-subagent-bar.css";

export function AgentSubagentBar({ tasks, disabled, onResume }: {
  tasks: AgentSubagentTask[];
  disabled: boolean;
  onResume: (task: AgentSubagentTask) => void;
}) {
  const { t } = useTranslation();
  if (!tasks.length) return null;
  const latestTurn = tasks.at(-1)?.parentTurnId;
  const visible = tasks.filter(task => task.state === "running" || task.state === "interrupted" || task.parentTurnId === latestTurn);
  const running = tasks.filter(task => task.state === "running").length;
  return <details className="agent-subagent-bar" open={running > 0 || visible.some(task => task.state === "interrupted")}>
    <summary>{running ? t("home.subagents.running", { count: running }) : t("home.subagents.title")}</summary>
    <ul>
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
