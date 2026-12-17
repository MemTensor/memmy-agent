import { useEffect, useId, useRef, useState } from "react";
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
  const [open, setOpen] = useState(false);
  const boundary = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const popoverId = useId();
  const visible = tasks.filter(task => task.state === "running" || task.state === "interrupted");
  const running = tasks.filter(task => task.state === "running").length;
  const pending = tasks.some(task => task.pendingResult);
  const summarizing = activeTurnId !== null && tasks.some(task => task.pendingResult || task.resultTurnId === activeTurnId);
  const hasActivity = visible.length > 0 || pending || summarizing;
  useEffect(() => {
    if (!hasActivity) setOpen(false);
  }, [hasActivity]);
  useEffect(() => {
    if (!open) return;
    const outside = (event: Event) => {
      if (event.target instanceof Node && !boundary.current?.contains(event.target)) setOpen(false);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      setOpen(false);
      trigger.current?.focus();
    };
    const blur = () => setOpen(false);
    document.addEventListener("pointerdown", outside);
    document.addEventListener("focusin", outside);
    document.addEventListener("keydown", escape);
    window.addEventListener("blur", blur);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("focusin", outside);
      document.removeEventListener("keydown", escape);
      window.removeEventListener("blur", blur);
    };
  }, [open]);
  if (!hasActivity) return null;
  const label = running ? t("home.subagents.running", { count: running })
    : summarizing ? t("home.subagents.summarizing")
    : pending ? t("home.subagents.returning") : t("home.subagents.title");
  const agentName = t("home.subagents.defaultAgent");
  return <div className="agent-subagent-bar" ref={boundary}>
    <button type="button" ref={trigger} className="agent-subagent-bar__trigger"
      aria-expanded={open} aria-controls={open ? popoverId : undefined} aria-haspopup="dialog"
      onClick={() => setOpen(value => !value)}>
      <span className="agent-subagent-bar__bars" aria-hidden="true"><i /><i /><i /></span>
      <span role="status" aria-live="polite">{label}</span>
    </button>
    {open && <div className="agent-subagent-bar__popover" id={popoverId} role="dialog" aria-label={t("home.subagents.title")}>
      <div className="agent-subagent-bar__heading">{t("home.subagents.title")}</div>
      <ul className="agent-subagent-bar__tasks">
        {!visible.length && <li className="agent-subagent-bar__task"><span className="agent-subagent-bar__copy">{label}</span></li>}
        {visible.map(task => <li className="agent-subagent-bar__task" key={task.taskId}>
          <span className="agent-subagent-bar__avatar" aria-hidden="true">{Array.from(agentName)[0]}</span>
          <div className="agent-subagent-bar__copy"><strong>{agentName}</strong><span>{task.label}</span></div>
          <span className="agent-subagent-bar__status">{t(`home.subagents.${task.state === "running" ? "working" : task.state}`)}</span>
          {task.state === "interrupted" && <button className="agent-subagent-bar__resume" type="button" disabled={disabled} onClick={() => onResume(task)}>
            {t("home.subagents.resume")}
          </button>}
        </li>)}
      </ul>
    </div>}
  </div>;
}
