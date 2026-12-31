import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { FieldCard, GetMemoryOutput, PanelTaskItem } from "@memmy/local-api-contracts";
import { X } from "lucide-react";
import { useTranslation } from "../../i18n/use-translation.js";
import { readMemoryPanelDetail, type MemoryRuntimeClient } from "../../api/memory-runtime-client.js";
import { MemoryDetailPanel } from "./memories-sub-page.js";
import { TaskDetailDrawer, taskFromPanelItem } from "./tasks-sub-page.js";
import { Dialog, Layer, IconButton } from "./field-controls.js";
import type { ReadFields, SourceLink } from "./field-reader.js";

export function SourceDrawer({
  client,
  read,
  scope,
  link,
  close
}: {
  client: MemoryRuntimeClient;
  read: ReadFields;
  scope: string;
  link: SourceLink;
  close: () => void;
}) {
  const { t } = useTranslation();
  const [task, setTask] = useState<PanelTaskItem>(),
    [detail, setDetail] = useState<GetMemoryOutput>();
  const [next, setNext] = useState<number>(),
    [busy, setBusy] = useState(true),
    [failed, setFailed] = useState(false);
  const [offset, setOffset] = useState(0);
  const positioned = useRef(false);
  const holder = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const controller = new AbortController(),
      { signal } = controller;
    setBusy(true);
    async function fetch() {
      if (link.type === "memory") {
        const data = await readMemoryPanelDetail(client, link.source.id, signal);
        if (!signal.aborted) setDetail(data);
        return;
      }
      const data = await read({ op: "task", scope, ref: link.ref, memory: link.source.id, offset }, signal);
      const chunk = data.task;
      if (signal.aborted) return;
      if (!chunk || chunk.id !== link.source.task) throw Error("Task unavailable");
      setTask((prev) => ({
        ...chunk,
        turns: offset && prev ? [...prev.turns, ...chunk.turns] : chunk.turns
      }));
      setNext(data.nextOffset);
      if (
        !positioned.current &&
        link.source.turn &&
        !chunk.turns.some((t) => t.rawTurnId === link.source.turn) &&
        data.nextOffset &&
        data.nextOffset > offset
      )
        setOffset(data.nextOffset);
    }
    void fetch()
      .catch(() => {
        if (!signal.aborted) setFailed(true);
      })
      .finally(() => {
        if (!signal.aborted) setBusy(false);
      });
    return () => controller.abort();
  }, [client, read, scope, link, offset]);
  useLayoutEffect(() => {
    if (!task && !detail) return;
    const root = holder.current;
    if (!positioned.current) {
      const close = root?.querySelector<HTMLElement>(".memory-drawer__close");
      // The shared close button mounts a tooltip on focus. Let React finish
      // mounting the drawer before it renders the tooltip.
      if (close)
        queueMicrotask(() => {
          if (close.isConnected) close.focus({ preventScroll: true });
        });
    }
    if (!task || positioned.current) return;
    const target = Array.from(root?.querySelectorAll<HTMLElement>("[data-message-id]") ?? []).find((el) =>
      el.dataset.messageId?.startsWith(link.source.turn + ":")
    );
    if (target) {
      target.scrollIntoView?.({ block: "center" });
      positioned.current = true;
    }
  }, [task, detail, link]);
  const waiting = failed ? t("memory.field.sourceUnavailable") : t("memory.field.loading");
  return (
    <Layer close={close}>
      <div className="wm-detail" ref={holder}>
        {failed || (!task && !detail) ? (
          <aside className="memory-drawer" role="dialog" aria-modal="true" aria-label={waiting}>
            <header className="memory-drawer__header">
              {waiting}
              <IconButton label={t("memory.field.close")} onClick={close}>
                <X size={16} />
              </IconButton>
            </header>
          </aside>
        ) : detail ? (
          <MemoryDetailPanel
            onClose={close}
            detail={{ status: "ready", data: detail }}
            retryFeedback={null}
          />
        ) : task ? (
          <TaskDetailDrawer
            task={taskFromPanelItem(task, t)}
            onClose={close}
            continuation={
              next !== undefined && (
                <button type="button" className="wm-link" disabled={busy} onClick={() => setOffset(next)}>
                  {t("memory.field.moreTurns")}
                </button>
              )
            }
          />
        ) : null}
      </div>
    </Layer>
  );
}

export function DeleteInsight({
  card,
  last,
  remove,
  close
}: {
  card: FieldCard;
  last?: string;
  remove: () => Promise<void>;
  close: () => void;
}) {
  const { t } = useTranslation();
  const [busy, setBusy] = useState(false),
    [failed, setFailed] = useState(false);
  return (
    <Dialog
      title={t("memory.field.deleteTitle")}
      close={() => {
        if (!busy) close();
      }}
    >
      <blockquote>{card.raw}</blockquote>
      <p>{t("memory.field.keepEvidence")}</p>
      {last && <p className="wm-warning">{t("memory.field.lastInsight", { name: last })}</p>}
      {failed && <p role="alert">{t("memory.field.deleteFailed")}</p>}
      <footer>
        <button type="button" data-first disabled={busy} onClick={close}>
          {t("memory.field.cancel")}
        </button>
        <button
          type="button"
          className="wm-danger"
          disabled={busy}
          onClick={() => {
            setBusy(true);
            void remove().catch(() => {
              setBusy(false);
              setFailed(true);
            });
          }}
        >
          {t("memory.field.delete")}
        </button>
      </footer>
    </Dialog>
  );
}
