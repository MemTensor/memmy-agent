import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { ChevronLeft, ChevronRight, FileText, Folder } from "lucide-react";
import type { FieldDirectory, FieldView } from "@memmy/local-api-contracts";
import { agentSourceDisplayName, agentSourceSquareLogoUrl } from "../agent-source-logos.js";
import { useTranslation } from "../../i18n/use-translation.js";
import { Tooltip } from "../../components/tooltip.js";
import type { ReadFields } from "./field-reader.js";
import { isWindowsDesktopPlatform } from "../../utils/window-fullscreen.js";

export function Agent({ id, iconOnly }: { id: string; iconOnly?: boolean }) {
  const name = id === "memmy-agent" ? "memmy" : id;
  const icon = agentSourceSquareLogoUrl(name);
  if (iconOnly && icon) {
    const label = agentSourceDisplayName(name);
    return (
      <Tooltip content={label}>
        <span className="wm-agent">
          <img src={icon} alt={label} />
        </span>
      </Tooltip>
    );
  }
  return (
    <span className="wm-agent">
      {icon && <img alt="" src={icon} />} {agentSourceDisplayName(name)}
    </span>
  );
}
// A dialog restoring focus should not cover the control with a hover tooltip.
export function restoreFieldFocus(target: HTMLElement | null | undefined) {
  if (!target) return;
  target.dataset.restoringFocus = "";
  target.focus({ preventScroll: true });
  delete target.dataset.restoringFocus;
}

export function IconButton({
  label,
  children,
  onClick,
  disabled,
  expanded,
  controls,
  tone = ""
}: {
  label: string;
  children: ReactNode;
  onClick: () => void;
  disabled?: boolean;
  expanded?: boolean;
  controls?: string;
  tone?: string;
}) {
  return (
    <Tooltip content={label} shouldShow={(button) => !button.matches(":disabled, [data-restoring-focus]")}>
      <button
        type="button"
        className={"wm-icon " + tone}
        aria-label={label}
        onClick={onClick}
        disabled={disabled}
        aria-expanded={expanded}
        aria-controls={controls}
      >
        {children}
      </button>
    </Tooltip>
  );
}
export function Arrow({
  next = false,
  label,
  disabled,
  onClick
}: {
  next?: boolean;
  label: string;
  disabled: boolean;
  onClick: () => void;
}) {
  const Icon = next ? ChevronRight : ChevronLeft;
  return (
    <IconButton label={label} disabled={disabled} onClick={onClick}>
      <Icon size={17} />
    </IconButton>
  );
}
export function Pages({
  total,
  size,
  page,
  select
}: {
  total: number;
  size: number;
  page: number;
  select: (p: number) => void;
}) {
  const { t } = useTranslation(),
    pages = Math.ceil(total / size);
  if (pages <= 1) return null;
  return (
    <footer className="wm-pages">
      <span>{t("memory.field.total", { total })}</span>
      <Arrow label={t("memory.field.previousPage")} disabled={!page} onClick={() => select(page - 1)} />
      <span aria-live="polite" aria-atomic="true">
        {page + 1} / {pages}
      </span>
      <Arrow
        next
        label={t("memory.field.nextPage")}
        disabled={page >= pages - 1}
        onClick={() => select(page + 1)}
      />
    </footer>
  );
}

export function Layer({
  children,
  close,
  paused
}: {
  children: ReactNode;
  close: () => void;
  paused?: boolean;
}) {
  const root = useRef<HTMLDivElement>(null);
  const inactive = useRef(paused);
  inactive.current = paused;
  const back = useRef(close);
  back.current = close;
  useLayoutEffect(() => {
    const target = document.activeElement as HTMLElement | null;
    const node = root.current!;
    const stops = () =>
      Array.from(
        node.querySelectorAll<HTMLElement>('input,button:not(:disabled):not([tabindex="-1"]),[tabindex="0"]')
      ).filter((e) => !e.closest("[hidden], [inert]"));
    restoreFieldFocus(node.querySelector<HTMLElement>("[data-first]") ?? stops()[0] ?? node);
    const key = (event: KeyboardEvent) => {
      if (inactive.current || event.isComposing) return;
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        back.current();
      }
      if (event.key !== "Tab") return;
      const list = stops(),
        index = list.indexOf(document.activeElement as HTMLElement);
      if (index === -1 || (event.shiftKey && index === 0) || (!event.shiftKey && index === list.length - 1)) {
        event.preventDefault();
        (event.shiftKey ? list.at(-1) : list[0])?.focus();
      }
    };
    document.addEventListener("keydown", key, true);
    return () => {
      document.removeEventListener("keydown", key, true);
      restoreFieldFocus(target);
    };
  }, []);
  return (
    <div
      className="wm-layer"
      ref={root}
      tabIndex={-1}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) close();
      }}
    >
      {children}
    </div>
  );
}
export function Dialog({
  title,
  children,
  close
}: {
  title: string;
  children: ReactNode;
  close: () => void;
}) {
  return (
    <Layer close={close}>
      <section className="wm-dialog wm-confirm" role="alertdialog" aria-label={title} aria-modal="true">
        <h2>{title}</h2>
        {children}
      </section>
    </Layer>
  );
}

export function Historical({ project }: { project: FieldView }) {
  const { t } = useTranslation();
  return project.historical ? <small className="wm-badge">{t("memory.field.historical")}</small> : null;
}
export function disambiguate(project: FieldView, projects: FieldView[]) {
  const others = projects.filter((p) => p.name === project.name && p.id !== project.id);
  if (!others.length) return "";
  const path = project.roots.find((root) => others.every((p) => !p.roots.includes(root)));
  if (!path) return project.agents.map(agentSourceDisplayName).join(", ");
  const parts = path.split(/[\\/]/);
  for (let length = 1; length < parts.length; length++) {
    const tail = parts.slice(-length).join("/");
    if (others.every((p) => p.roots.every((r) => r.split(/[\\/]/).slice(-length).join("/") !== tail)))
      return tail;
  }
  return path;
}
export function folderName(path: string) {
  return path.split(/[\\/]/).filter(Boolean).at(-1) || path;
}

export type ProfileTarget = { unit: string; path: string };
export type ProfileActions = {
  read: ReadFields;
  scope: string;
  profile: (target: ProfileTarget) => void;
  changed: () => void;
};

export function ProfileAction({ row, actions }: { row: FieldDirectory; actions: ProfileActions }) {
  const { t } = useTranslation();
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);
  const [submitted, setSubmitted] = useState<FieldDirectory>();
  // A successful enqueue is not a completed generation. Keep the action locked
  // until we receive a new directory snapshot, including very short jobs.
  useEffect(() => {
    if (!submitted || submitted === row || row.generating) return;
    setSubmitted(undefined);
    setFailed(!row.hasProfile);
  }, [row, submitted]);
  const unit = row.unit;
  const device = !row.path;
  const busy = pending || !!submitted || row.generating;
  const available = unit && row.accessible && row.canGenerate && row.revision !== undefined;
  const generate = async () => {
    if (!unit || !available || row.revision === undefined || busy) return;
    setPending(true);
    setFailed(false);
    try {
      const result = await actions.read({
        op: "refresh",
        scope: actions.scope,
        unit,
        path: row.path,
        revision: row.revision
      });
      if (result.ok) setSubmitted(row);
      else setFailed(true);
    } catch {
      setFailed(true);
    } finally {
      setPending(false);
      actions.changed();
    }
  };
  if (unit && row.hasProfile)
    return (
      <button type="button" className="wm-view" aria-haspopup="dialog" onClick={() => actions.profile({ unit, path: row.path })}>
        {device && <FileText size={16} />}
        {t("memory.field.viewProfile")}
      </button>
    );
  if (!available && !busy) return <span className="wm-empty-profile">{t("memory.field.noProfile")}</span>;
  return (
    <div className="wm-generate" aria-live="polite">
      <button type="button" className="wm-view" disabled={!!busy} onClick={() => void generate()}>
        {busy ? t("memory.field.generating") : t("memory.field.generate")}
      </button>
      {failed && <small role="alert">{t("memory.field.generateFailed")}</small>}
    </div>
  );
}

export function Folders({ rows, actions }: { rows: FieldDirectory[]; actions: ProfileActions }) {
  const { t } = useTranslation();
  const [failed, setFailed] = useState("");
  const tip = isWindowsDesktopPlatform() ? t("memory.field.openExplorer") : t("memory.field.openFinder");
  return (
    <div className="wm-folders">
      {rows.map((row) => (
        <div key={row.path} className="wm-folder-row">
          <div className="wm-folder-info">
            <Folder size={16} />
            <div>
              <strong>{folderName(row.path)}</strong>
              <small>{row.path}</small>
              {!row.accessible && <small className="wm-warning">{t("memory.field.unavailable")}</small>}
              {failed === row.path && row.accessible && (
                <small role="alert">{t("memory.field.openFailed")}</small>
              )}
            </div>
          </div>
          <div className="wm-folder-actions" role="group" aria-label={row.path}>
            <Tooltip content={tip}>
              <button
                disabled={!row.accessible}
                type="button"
                onClick={async () => {
                  const ok = await window.memmy?.openFieldDirectory?.(row.path).catch(() => false);
                  setFailed(ok ? "" : row.path);
                }}
              >
                {t("memory.field.open")}
              </button>
            </Tooltip>
            <ProfileAction key={row.unit} row={row} actions={actions} />
          </div>
        </div>
      ))}
    </div>
  );
}
