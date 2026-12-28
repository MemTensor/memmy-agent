import { useLayoutEffect, useRef, useState } from "react";
import { ArrowLeft, X } from "lucide-react";
import { z } from "zod";
import { PanelTaskItemSchema } from "@memmy/local-api-contracts";
import { useTranslation } from "../../i18n/use-translation.js";
import { MemoryMetric, TaskChatLog, taskFromPanelItem, taskStatusLabel } from "./tasks-sub-page.js";
import { type SkillReader, useSkillRead } from "./skill-sections.js";
import { MemoryStateBox } from "./memory-state-box.js";

const page = z.object({ task: PanelTaskItemSchema, nextOffset: z.number().int().positive().optional() });

export function SkillConversation({
  id,
  reader,
  back,
  formatTime
}: {
  id: string;
  reader: SkillReader;
  back: () => void;
  formatTime: (value: string) => string;
}) {
  const { t } = useTranslation();
  const [data, setData] = useState<z.infer<typeof page>>();
  const focus = useRef<HTMLButtonElement>(null);
  const request = useSkillRead(reader);
  function fetchPage() {
    const offset = data?.nextOffset ?? 0;
    void request.read("conversation:" + encodeURIComponent(id) + ":" + offset, (item) => {
      const result = page.parse(item.metadata.conversation);
      if (item.metadata.taskId !== id || result.task.id !== id || result.task.episode.id !== id)
        throw new Error("Stale task");
      if (data) {
        const turns = new Map(data.task.turns.map((turn) => [turn.rawTurnId, turn]));
        for (const turn of result.task.turns) turns.set(turn.rawTurnId, turn);
        result.task.turns = [...turns.values()];
      }
      setData(result);
    });
  }
  useLayoutEffect(() => {
    focus.current?.focus({ preventScroll: true });
  }, []);
  useLayoutEffect(() => {
    if (!reader.blocked && !data) fetchPage();
  }, [reader.blocked, id]);
  const task = data && taskFromPanelItem(data.task, t);
  return (
    <aside
      className="memory-drawer sk-detail sk-full-task"
      role="dialog"
      aria-modal="true"
      aria-labelledby="sk-current-task"
    >
      <header className="memory-drawer__header">
        <div className="sk-name">
          <button type="button" className="sk-return" ref={focus} onClick={back}>
            <ArrowLeft size={15} aria-hidden />
            {t("memory.skills.library.backToSkill")}
          </button>
          <h4 className="memory-drawer__title" id="sk-current-task" dir="auto">
            {data?.task.episode.title || task?.title || t("memory.skills.library.taskDetails")}
          </h4>
        </div>
        <button
          type="button"
          className="memory-drawer__close"
          aria-label={t("memory.skills.library.closeTask")}
          onClick={back}
        >
          <X size={16} />
        </button>
      </header>
      <div className="memory-drawer__body">
        {task && (
          <>
            <section className="memory-detail-card memory-detail-card--meta">
              <h5 className="memory-detail-card__label">{t("memory.skills.library.taskDetails")}</h5>
              <div className="memory-detail-metrics">
                <MemoryMetric label={t("memory.tasks.status")} value={taskStatusLabel(task.status, t)} />
                <MemoryMetric label={t("memory.tasks.startedAt")} value={formatTime(task.startedAt)} />
                <MemoryMetric
                  label={t("memory.tasks.endedAt")}
                  value={task.endedAt ? formatTime(task.endedAt) : "-"}
                />
              </div>
              {data?.task.episode.summary && (
                <p className="sk-task-note" dir="auto">
                  {data.task.episode.summary}
                </p>
              )}
            </section>
            <section className="memory-detail-card">
              <h5 className="memory-detail-card__label">{t("memory.tasks.conversation")}</h5>
              {task.chat.length ? (
                <TaskChatLog messages={task.chat} />
              ) : (
                <MemoryStateBox message={t("memory.tasks.noConversation")} />
              )}
              {data?.nextOffset !== undefined && request.status === "idle" && (
                <button className="sk-load-next" type="button" disabled={reader.blocked} onClick={fetchPage}>
                  {t("memory.tasks.loadContent")}
                </button>
              )}
            </section>
          </>
        )}
        {request.feedback(fetchPage)}
      </div>
    </aside>
  );
}
