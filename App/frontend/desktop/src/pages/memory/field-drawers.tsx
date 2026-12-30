import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { FieldCard, FieldProfile, GetMemoryOutput, PanelTaskItem } from "@memmy/local-api-contracts";
import { RefreshCw, Trash2, X } from "lucide-react";
import { useTranslation } from "../../i18n/use-translation.js";
import { readMemoryPanelDetail, type MemoryRuntimeClient } from "../../api/memory-runtime-client.js";
import { MemoryDetailPanel } from "./memories-sub-page.js";
import { TaskDetailDrawer, taskFromPanelItem } from "./tasks-sub-page.js";
import { MemoryMarkdown } from "./memory-markdown.js";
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
      setTask((prev) => ({ ...chunk, turns: offset && prev ? [...prev.turns, ...chunk.turns] : chunk.turns }));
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
    if (!positioned.current)
      root?.querySelector<HTMLElement>(".memory-drawer__close")?.focus({ preventScroll: true });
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
          <MemoryDetailPanel onClose={close} detail={{ status: "ready", data: detail }} retryFeedback={null} />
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
  last: boolean;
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
      {last && <p>{t("memory.field.lastInsight")}</p>}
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

export function ProfileDrawer({
  read,
  scope,
  unit,
  close,
  changed
}: {
  read: ReadFields;
  scope: string;
  unit: string;
  close: () => void;
  changed: () => void;
}) {
  const { t } = useTranslation();
  const [profile, setProfile] = useState<FieldProfile>(),
    [confirm, setConfirm] = useState(false),
    [busy, setBusy] = useState(false);
  const [feedback, notify] = useState<"error" | "cleared" | "updated">();
  const pending = useRef<number | undefined>(undefined);
  const [tick, reload] = useState(0);
  const cancel = useRef<HTMLButtonElement>(null);
  const loading = profile?.state === "queued" || profile?.state === "sent" || profile?.state === "received";
  useEffect(() => {
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    void read({ op: "profile", scope, unit }, abort.signal)
      .then((data) => {
        if (abort.signal.aborted) return;
        const row = data.profile;
        if (!row) throw Error("Profile unavailable");
        setProfile(row);
        const processing = ["queued", "sent", "received"].includes(row.state ?? "");
        if (pending.current !== undefined && !processing) {
          notify(row.revision > pending.current && row.text ? "updated" : "error");
          pending.current = undefined;
          changed();
        }
        timer = setTimeout(() => reload((t) => t + 1), processing ? 2000 : 10000);
      })
      .catch(() => {
        if (!abort.signal.aborted) {
          setProfile(undefined);
          notify("error");
        }
      });
    return () => {
      abort.abort();
      clearTimeout(timer);
    };
  }, [read, scope, unit, tick, changed]);
  useLayoutEffect(() => {
    if (confirm) cancel.current?.focus();
  }, [confirm]);
  async function mutate(op: "clear" | "refresh") {
    if (!profile || busy) return;
    setBusy(true);
    notify(undefined);
    try {
      const response = await read({ op, scope, unit, revision: profile.revision });
      if (!response.ok) notify("error");
      else if (op === "clear") {
        notify("cleared");
        setProfile({ ...profile, text: undefined, state: undefined });
        pending.current = undefined;
        changed();
      } else pending.current = profile.revision;
    } catch {
      notify("error");
    } finally {
      setBusy(false);
      setConfirm(false);
      reload((t) => t + 1);
    }
  }
  const title = t("memory.field.profile");
  const back = () => (confirm ? setConfirm(false) : close());
  return (
    <Layer close={back}>
      <aside className="memory-drawer wm-profile" role="dialog" aria-modal="true" aria-label={title}>
        <header className="memory-drawer__header">
          <div>
            <h3>{title}</h3>
            <small>{profile?.path ?? ""}</small>
          </div>
          <IconButton label={t("memory.field.close")} onClick={back}>
            <X size={16} />
          </IconButton>
        </header>
        {profile && (
          <section className="wm-profile-bar">
            {confirm ? (
              <>
                <p>{t("memory.field.clearImpact")}</p>
                {!!profile.shared.length && (
                  <p>
                    {t("memory.field.affected")}
                    {profile.shared.join(t("memory.field.separator"))}
                  </p>
                )}
                <button type="button" ref={cancel} onClick={() => setConfirm(false)} disabled={busy}>
                  {t("memory.field.cancel")}
                </button>
                <button type="button" className="wm-danger" disabled={busy} onClick={() => void mutate("clear")}>
                  {t("memory.field.confirmClear")}
                </button>
              </>
            ) : (
              <>
                <button
                  type="button"
                  disabled={busy || loading || profile.state === "unknown" || !profile.accessible}
                  onClick={() => void mutate("refresh")}
                >
                  <RefreshCw size={14} />
                  {loading ? t("memory.field.regenerating") : t("memory.field.regenerate")}
                </button>
                {profile.text && (
                  <button type="button" disabled={busy} onClick={() => setConfirm(true)}>
                    <Trash2 size={14} />
                    {t("memory.field.clearProfile")}
                  </button>
                )}
              </>
            )}
          </section>
        )}
        <div className="memory-drawer__body">
          {(feedback || profile?.state === "unknown") && (
            <p role="status">
              {profile?.state === "unknown"
                ? t("memory.field.uncertain")
                : feedback === "cleared"
                  ? t("memory.field.cleared")
                  : feedback === "updated"
                    ? t("memory.field.updated")
                    : t("memory.field.profileFailed")}
            </p>
          )}
          {profile?.text ? (
            <MemoryMarkdown text={profile.text} />
          ) : profile ? (
            <p>{t("memory.field.noProfile")}</p>
          ) : null}
        </div>
      </aside>
    </Layer>
  );
}
