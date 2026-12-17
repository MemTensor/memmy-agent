import { CalendarClock, Clock3, Pause, Pencil, Play, Plus, RefreshCw, Trash2 } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { ScheduledTask, ScheduledTaskMutation } from "@memmy/local-api-contracts";
import { MemmyAgentRequestError } from "../../api/memmy-agent-client.js";
import { useApiClients } from "../../app/providers.js";
import { Button } from "../../components/button.js";
import { ConfirmDialog } from "../../components/confirm-dialog.js";
import type { MessageKey } from "../../i18n/messages.js";
import { useTranslation } from "../../i18n/use-translation.js";
import { AppFrame } from "../app-frame.js";
import { ScheduledTaskEditor } from "./editor.js";
import { describeSchedule, scheduleTime } from "./schedule.js";
import "./scheduled-tasks.css";

type Dialog = { kind: "editor"; task: ScheduledTask | null } | { kind: "delete"; task: ScheduledTask };

function mutationError(error: unknown, input: ScheduledTaskMutation): MessageKey {
  if (error instanceof MemmyAgentRequestError) {
    if (error.code === "task_changed" || error.code === "task_not_found") return "schedule.stale";
    if (error.code === "invalid_schedule") return input.action === "setEnabled" ? "schedule.expired" : "schedule.invalid";
  }
  return "schedule.error";
}

export function ScheduledTasksPage() {
  const i18n = useTranslation();
  const { t, language } = i18n;
  const agent = useApiClients().clients?.memmyAgent;
  const [jobs, setJobs] = useState<ScheduledTask[] | null>(null);
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<MessageKey | null>(null);
  const pending = useRef<AbortController | null>(null);

  const refresh = useCallback(async () => {
    if (!agent) return;
    pending.current?.abort();
    const controller = new AbortController();
    pending.current = controller;
    try {
      const snapshot = await agent.listScheduledTasks(controller.signal);
      if (!controller.signal.aborted) {
        setJobs(snapshot);
        setError(null);
      }
    } catch {
      if (!controller.signal.aborted) setError("schedule.loadError");
    }
  }, [agent]);

  useEffect(() => {
    void refresh();
    return () => pending.current?.abort();
  }, [refresh]);

  useEffect(() => {
    if (saving || dialog) return;
    const timer = window.setInterval(() => {
      if (!document.hidden) void refresh();
    }, 30000);
    window.addEventListener("focus", refresh);
    return () => {
      pending.current?.abort();
      window.clearInterval(timer);
      window.removeEventListener("focus", refresh);
    };
  }, [refresh, saving, dialog]);

  function open(next: Dialog | null) {
    if (saving) return;
    setError(null);
    setDialog(next);
  }

  async function mutate(input: ScheduledTaskMutation) {
    if (!agent || saving) return;
    pending.current?.abort();
    setSaving(true);
    setError(null);
    try {
      setJobs(await agent.mutateScheduledTask(input));
      setDialog(null);
    } catch (reason) {
      setError(mutationError(reason, input));
    } finally {
      setSaving(false);
    }
  }

  const title = t("home.skillMenu.cronTitle");
  const errorText = error && t(error);
  return <AppFrame title={title} topBarInset>
    <section className="scheduled-tasks">
      <div className="scheduled-tasks__body">
        <header className="scheduled-tasks__header">
          <h1>{title}</h1>
          <Button variant="ghost" aria-label={t("common.refresh")} title={t("common.refresh")}
            disabled={!agent || saving} onClick={() => void refresh()}><RefreshCw size={16} /></Button>
          <Button variant="primary" disabled={!jobs || saving} onClick={() => open({ kind: "editor", task: null })}>
            <Plus size={16} />{t("schedule.create")}
          </Button>
        </header>
        {errorText && !dialog && <p role="alert" className="scheduled-error">{errorText}</p>}
        {!jobs && !error && <p role="status">{t("common.loading")}</p>}
        {jobs?.length === 0 && <div className="scheduled-tasks__empty">
          <CalendarClock size={36} strokeWidth={1.5} />
          <strong>{t("schedule.empty")}</strong>
          <span>{t("schedule.hint")}</span>
        </div>}
        {jobs?.map(task => {
          const toggle = task.enabled ? t("schedule.pause") : t("schedule.resume");
          const ToggleIcon = task.enabled ? Pause : Play;
          return <article key={task.id} className="scheduled-row" aria-label={task.name}>
            <div className="scheduled-row__content">
              <div className="scheduled-row__title">
                <h2 title={task.name}>{task.name}</h2>
                <span className={task.enabled ? "scheduled-status is-enabled" : "scheduled-status"}>
                  {task.enabled ? t("schedule.active") : t("schedule.paused")}
                </span>
                {task.system && <span>{t("schedule.system")}</span>}
              </div>
              <p className="scheduled-row__message" title={task.message}>{task.message}</p>
              <div className="scheduled-row__details">
                <span><Clock3 size={14} />{describeSchedule(task.schedule, i18n)}</span>
                {task.enabled && <span>{t("schedule.next")} {task.nextRunAtMs
                  ? scheduleTime(task.nextRunAtMs, language) : "—"}</span>}
                {task.lastRunAtMs && <span className={task.lastStatus === "error" ? "scheduled-error" : undefined}>
                  {t("schedule.last")} {scheduleTime(task.lastRunAtMs, language)}
                  {task.lastStatus && " · " + t(task.lastStatus === "error" ? "schedule.failed" : `schedule.${task.lastStatus}`)}
                </span>}
                {!task.system && task.channel && <span>{task.channel === "websocket" ? t("schedule.desktop") : task.channel}</span>}
              </div>
            </div>
            {!task.system && <div className="scheduled-row__actions">
              <Button variant="ghost" size="sm" disabled={saving} onClick={() => open({ kind: "editor", task })}>
                <Pencil size={14} />{t("schedule.edit")}
              </Button>
              <Button variant="ghost" size="sm" disabled={saving} onClick={() => void mutate({
                action: "setEnabled", id: task.id, updatedAtMs: task.updatedAtMs, enabled: !task.enabled,
              })}><ToggleIcon size={14} />{toggle}</Button>
              <Button variant="ghost" size="sm" disabled={saving} aria-label={t("common.delete")} title={t("common.delete")}
                onClick={() => open({ kind: "delete", task })}><Trash2 size={15} /></Button>
            </div>}
          </article>;
        })}
      </div>
    </section>
    {dialog && createPortal(dialog.kind === "editor"
      ? <ScheduledTaskEditor task={dialog.task} saving={saving} error={errorText}
          onSave={mutate} onClose={() => open(null)} />
      : <ConfirmDialog open title={t("schedule.delete")}
          message={t("schedule.confirm", { name: dialog.task.name })} error={errorText}
          cancelLabel={t("schedule.cancel")} closeLabel={t("common.close")} confirmLabel={t("common.delete")}
          confirmVariant="danger" confirmDisabled={saving} onCancel={() => open(null)}
          onConfirm={() => void mutate({ action: "delete", id: dialog.task.id, updatedAtMs: dialog.task.updatedAtMs })} />,
      document.body)}
  </AppFrame>;
}
