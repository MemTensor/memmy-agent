import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import {
  CircleAlert,
  CircleCheck,
  FileText,
  Folder,
  LayoutGrid,
  List,
  Monitor,
  RefreshCw,
  Trash2,
  X
} from "lucide-react";
import type { FieldDirectory, FieldProfile } from "@memmy/local-api-contracts";
import { useTranslation } from "../../i18n/use-translation.js";
import { Dialog, folderName, IconButton, Layer, restoreFieldFocus, type ProfileTarget } from "./field-controls.js";
import type { ReadFields } from "./field-reader.js";
import { MemoryMarkdown } from "./memory-markdown.js";
import "./field-profile.css";

function ProfileText({ text, device }: { text: string; device: boolean }) {
  if (device) {
    const fields = text
      .split(/\r?\n/)
      .filter((s) => s.trim())
      .map((s) => /^\s*[-*]\s+(.+?[：:])\s*(.+)$/.exec(s));
    if (fields.length && fields.every((pair) => pair !== null))
      return (
        <dl className="wm-profile-facts">
          {fields.flatMap((pair, i) => [
            <dt key={"k" + i}>{pair![1]}</dt>,
            <dd key={"v" + i}>{pair![2]}</dd>
          ])}
        </dl>
      );
  }
  return <MemoryMarkdown text={text} literalHtml />;
}

type ClearRequest = { profile: FieldProfile; name: string; clear: () => Promise<void> };

function ClearProfile({ profile, name, cancel, clear }: ClearRequest & { cancel: () => void }) {
  const { t } = useTranslation();
  const [busy, setBusy] = useState(false);
  const device = !profile.path;
  const shared = !device && profile.shared.length > 1;
  return (
    <Dialog
      title={t("memory.field.clearTitle")}
      close={() => {
        if (!busy) cancel();
      }}
    >
      <div className="wm-directory-name">
        {device ? <Monitor size={17} /> : <Folder size={17} />}
        {name}
      </div>
      {shared && (
        <section className="wm-shared">
          <strong>{t("memory.field.affected", { count: profile.shared.length })}</strong>
          <div>
            {profile.shared.map((title, i) => (
              <span key={i}>{title}</span>
            ))}
          </div>
        </section>
      )}
      <p>
        {device ? t("memory.field.clearDevice") : shared ? null : t("memory.field.clearFolder")}
        {t("memory.field.clearImpact")}
      </p>
      <footer>
        <button type="button" data-first disabled={busy} onClick={cancel}>
          {t("memory.field.cancel")}
        </button>
        <button
          type="button"
          className="wm-danger"
          disabled={busy}
          onClick={() => {
            setBusy(true);
            void clear();
          }}
        >
          {t("memory.field.confirmClear")}
        </button>
      </footer>
    </Dialog>
  );
}

type ProfileProps = {
  read: ReadFields;
  scope: string;
  target: ProfileTarget;
  select: (target: ProfileTarget) => void;
  directories: FieldDirectory[];
  close: () => void;
  changed: () => void;
};

export function ProfileDrawer(props: ProfileProps) {
  const { directories, target: active, select, close } = props;
  const [confirm, setConfirm] = useState<ClearRequest>();
  const [outline, showOutline] = useState(false);
  const sheet = useRef<HTMLElement>(null);
  const switched = useRef(false);
  useLayoutEffect(() => {
    if (switched.current)
      sheet.current
        ?.querySelector<HTMLElement>('.wm-profile-tabs [aria-pressed="true"]')
        ?.focus({ preventScroll: true });
  }, [active]);
  const row = directories.find((d) => d.unit === active.unit && d.path === active.path);
  const dismiss = () => {
    if (outline) {
      showOutline(false);
      restoreFieldFocus(sheet.current?.querySelector<HTMLElement>(".wm-outline-toggle"));
    } else close();
  };
  useEffect(() => {
    if (!row) close();
  }, [row, close]);
  if (!row) return null;
  return (
    <Layer close={dismiss} paused={!!confirm}>
      <aside
        className="memory-drawer wm-profile"
        ref={sheet}
        inert={!!confirm}
        role="dialog"
        aria-modal="true"
        aria-labelledby="wm-profile-title"
        tabIndex={-1}
        data-first
      >
        <ProfileContent
          {...props}
          key={JSON.stringify([active.unit, active.path])}
          row={row}
          confirm={confirm}
          setConfirm={setConfirm}
          outline={outline}
          showOutline={showOutline}
          select={(next) => {
            showOutline(false);
            switched.current = true;
            select(next);
          }}
        />
      </aside>
      {confirm && <ClearProfile {...confirm} cancel={() => setConfirm(undefined)} />}
    </Layer>
  );
}

function ProfileContent({
  target: { unit, path },
  read,
  scope,
  directories,
  row,
  select,
  close,
  changed,
  confirm,
  setConfirm,
  outline,
  showOutline
}: ProfileProps & {
  row: FieldDirectory;
  outline: boolean;
  showOutline: (open: boolean) => void;
  confirm?: ClearRequest;
  setConfirm: (request?: ClearRequest) => void;
}) {
  const { t } = useTranslation();
  const [profile, setProfile] = useState<FieldProfile>();
  const [busy, setBusy] = useState(false);
  const [cleared, setCleared] = useState(false);
  const [error, setError] = useState<"read" | "refresh" | "clear">();
  const [updated, setUpdated] = useState(false);
  const [tick, reload] = useState(0);
  const pending = useRef<number | undefined>(undefined);
  const pane = useRef<HTMLDivElement>(null);
  const header = useRef<HTMLElement>(null);
  const nav = useRef<HTMLElement>(null);
  const menuId = useId();
  const [headings, setHeadings] = useState<string[]>([]);
  const [current, mark] = useState(0);
  const destination = useRef<{ index: number; top: number } | undefined>(undefined);
  const device = !row.path;
  const name = device ? t("memory.field.computer") : folderName(row.path);
  // Worktrees share profile data, but regeneration scans a specific checkout.
  const choices = directories.filter((d) => d.unit && (d.hasProfile || d.path === path));
  const processing = ["queued", "sent", "received"].includes(profile?.state ?? "");
  const text = profile?.text?.trim() ? profile.text : undefined;
  const offline = !row.accessible || profile?.accessible === false;
  const waiting = busy || processing || pending.current !== undefined;
  const uncertain = profile?.state === "unknown";
  const refresh = () => reload((n) => n + 1);

  // Stop reads during a mutation/confirmation. The version the user saw is the
  // version sent to the service, even if a background refresh finishes meanwhile.
  useEffect(() => {
    if (busy || confirm) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    void read({ op: "profile", scope, unit, path }, controller.signal)
      .then(({ profile: fresh }) => {
        if (controller.signal.aborted) return;
        if (!fresh || fresh.unit !== unit || fresh.path !== path) throw Error("Profile unavailable");
        setProfile(fresh);
        setError((previous) => (previous === "read" ? undefined : previous));
        if (fresh.text?.trim()) setCleared(false);
        const running = ["queued", "sent", "received"].includes(fresh.state ?? "");
        if (pending.current !== undefined && !running) {
          const success = fresh.revision > pending.current && !!fresh.text?.trim();
          pending.current = undefined;
          setUpdated(success);
          setError(success ? undefined : "refresh");
          changed();
        }
        timer = setTimeout(refresh, running ? 2000 : 10000);
      })
      .catch(() => {
        if (controller.signal.aborted) return;
        setProfile(undefined);
        setError("read");
        setUpdated(false);
        pending.current = undefined;
      });
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [read, scope, unit, path, busy, confirm, tick, changed]);

  async function mutate(op: "clear" | "refresh") {
    if (!profile || busy) return;
    setBusy(true);
    setError(undefined);
    setUpdated(false);
    try {
      const { ok } = await read({ op, scope, unit, path, revision: profile.revision });
      if (!ok) setError(op);
      else if (op === "clear") {
        pending.current = undefined;
        setProfile(undefined);
        setCleared(true);
        changed();
      } else pending.current = profile.revision;
    } catch {
      setError(op);
    } finally {
      setConfirm();
      setBusy(false);
      refresh();
    }
  }

  const previousConfirm = useRef(false);
  useLayoutEffect(() => {
    if (previousConfirm.current && !confirm) {
      const sheet = header.current?.parentElement;
      restoreFieldFocus(
        sheet?.querySelector<HTMLElement>(cleared ? ".wm-profile-close" : ".wm-clear-profile")
      );
    }
    previousConfirm.current = !!confirm;
  }, [confirm, cleared]);
  const sections = () =>
    Array.from(pane.current?.querySelectorAll<HTMLElement>(".memory-markdown__heading") ?? []);
  const focusToggle = () =>
    header.current?.querySelector<HTMLElement>(".wm-outline-toggle")?.focus({ preventScroll: true });
  useLayoutEffect(() => {
    setHeadings(sections().map((el) => el.textContent ?? ""));
    mark(0);
    destination.current = undefined;
    showOutline(false);
  }, [text, showOutline]);
  useEffect(() => {
    if (!outline) return;
    nav.current?.querySelector<HTMLElement>("[aria-current]")?.focus();
    const outside = (e: Event) => {
      const node = e.target as Node;
      if (!nav.current?.contains(node) && !header.current?.contains(node)) showOutline(false);
    };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("focusin", outside);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("focusin", outside);
    };
  }, [outline, showOutline]);
  const toggle = () => {
    const root = pane.current!;
    const top = root.getBoundingClientRect().top + 22;
    const index = sections().filter((h) => h.getBoundingClientRect().top <= top).length - 1;
    mark(destination.current?.top === root.scrollTop ? destination.current.index : Math.max(0, index));
    showOutline(!outline);
  };
  const jump = (index: number) => {
    const root = pane.current!,
      heading = sections()[index];
    showOutline(false);
    focusToggle();
    if (!heading) return;
    root.scrollTop = index
      ? root.scrollTop + heading.getBoundingClientRect().top - root.getBoundingClientRect().top - 18
      : 0;
    destination.current = { index, top: root.scrollTop };
    root.querySelector(".wm-landed")?.classList.remove("wm-landed");
    void heading.offsetWidth;
    heading.classList.add("wm-landed");
  };

  const message = uncertain
    ? t("memory.field.uncertain")
    : error === "clear"
      ? t("memory.field.clearFailed")
      : error === "refresh"
        ? t(text ? "memory.field.profileFailed" : "memory.field.generateFailed")
        : offline
          ? t("memory.field.offlineProfile")
          : updated
            ? t("memory.field.updated")
            : "";
  return (
    <>
      <header className="wm-profile-bar" ref={header}>
        <h2 id="wm-profile-title">
          <FileText size={18} />
          {t("memory.field.profile")}
        </h2>
        {headings.length >= 4 && (
          <IconButton
            tone="wm-outline-toggle"
            expanded={outline}
            controls={menuId}
            label={t("memory.field.outline")}
            onClick={toggle}
          >
            <List size={17} />
          </IconButton>
        )}
        <IconButton tone="wm-profile-close" label={t("memory.field.closeProfile")} onClick={close}>
          <X size={18} />
        </IconButton>
      </header>
      {outline && (
        <nav
          id={menuId}
          className="wm-outline"
          aria-label={t("memory.field.outline")}
          ref={nav}
          onKeyDown={(e) => {
            const buttons = Array.from(nav.current!.querySelectorAll("button"));
            const i = buttons.indexOf(e.target as HTMLButtonElement);
            const next =
              e.key === "Home"
                ? 0
                : e.key === "End"
                  ? buttons.length - 1
                  : e.key === "ArrowDown"
                    ? (i + 1) % buttons.length
                    : e.key === "ArrowUp"
                      ? (i + buttons.length - 1) % buttons.length
                      : -1;
            if (next >= 0) {
              e.preventDefault();
              buttons[next]?.focus();
            }
          }}
        >
          {headings.map((label, i) => (
            <button
              key={i}
              type="button"
              aria-current={i === current ? "location" : undefined}
              onClick={() => jump(i)}
            >
              {label}
            </button>
          ))}
        </nav>
      )}
      {choices.length > 1 && (
        <div className="wm-profile-tabs" role="group" aria-label={t("memory.field.folders")}>
          {choices.map((d) => (
            <button
              key={d.path}
              type="button"
              aria-pressed={d.path === path}
              disabled={busy}
              onClick={() => select({ unit: d.unit!, path: d.path })}
            >
              <Folder size={14} />
              {folderName(d.path)}
            </button>
          ))}
        </div>
      )}
      <div
        className="wm-profile-scroll"
        ref={pane}
        onScroll={(e) => e.currentTarget.classList.toggle("wm-scrolled", e.currentTarget.scrollTop > 0)}
      >
        <div className="wm-profile-identity">
          <h2>
            {device ? <Monitor size={18} /> : <Folder size={18} />}
            {name}
          </h2>
          {text &&
            (device ? (
              <span>{t("memory.field.deviceProfile")}</span>
            ) : (
              profile &&
              profile.shared.length > 1 && (
                <span>
                  <LayoutGrid size={14} />
                  {t("memory.field.shared", { count: profile.shared.length })}
                </span>
              )
            ))}
        </div>
        {!device && <div className="wm-profile-path">{row.path}</div>}
        {text ? (
          <div
            className="wm-profile-body"
            onAnimationEnd={(e) => (e.target as HTMLElement).classList.remove("wm-landed")}
          >
            <ProfileText device={device} text={text} />
          </div>
        ) : (
          <div className="wm-profile-blank" role="status">
            <FileText size={28} />
            {error === "read" ? (
              <>
                <h3>{t("memory.field.profileUnavailable")}</h3>
                <button type="button" className="wm-link" onClick={refresh}>
                  {t("memory.field.retry")}
                </button>
              </>
            ) : cleared ? (
              <>
                <h3>{t("memory.field.cleared")}</h3>
                <p>{t("memory.field.clearedHint")}</p>
              </>
            ) : (
              <h3>{t(profile ? "memory.field.noProfile" : "memory.field.loading")}</h3>
            )}
          </div>
        )}
      </div>
      {profile && (
        <footer className="wm-profile-footer">
          {message && (
            <p role="status" className={error ? "wm-warning" : ""}>
              {offline || error || uncertain ? <CircleAlert size={15} /> : <CircleCheck size={15} />}
              {message}
            </p>
          )}
          <div>
            {text && (
              <button
                type="button"
                className="wm-clear-profile"
                disabled={busy}
                aria-haspopup="dialog"
                onClick={() => setConfirm({ profile, name, clear: () => mutate("clear") })}
              >
                <Trash2 size={15} />
                {t("memory.field.clearProfile")}
              </button>
            )}
            <button
              type="button"
              className={"wm-regenerate" + (!text ? " wm-primary" : "")}
              disabled={waiting || uncertain || offline || row.canGenerate === false}
              onClick={() => void mutate("refresh")}
            >
              <RefreshCw size={15} />
              {t(waiting ? "memory.field.regenerating" : "memory.field.regenerate")}
            </button>
          </div>
        </footer>
      )}
    </>
  );
}
