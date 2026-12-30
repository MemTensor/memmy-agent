import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { ChevronLeft, ChevronRight, Folder, X } from "lucide-react";
import type { FieldDirectory, FieldView } from "@memmy/local-api-contracts";
import { agentSourceDisplayName, agentSourceLogoUrl } from "../agent-source-logos.js";
import { useTranslation } from "../../i18n/use-translation.js";
import { Tooltip } from "../../components/tooltip.js";
import { isWindowsDesktopPlatform } from "../../utils/window-fullscreen.js";

export function Agent({ id, iconOnly }: { id: string; iconOnly?: boolean }) {
  const name = id === "memmy-agent" ? "memmy" : id;
  const icon = agentSourceLogoUrl(name);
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
export function IconButton({
  label,
  children,
  onClick,
  disabled,
  expanded,
  tone = ""
}: {
  label: string;
  children: ReactNode;
  onClick: () => void;
  disabled?: boolean;
  expanded?: boolean;
  tone?: string;
}) {
  return (
    <Tooltip content={label} shouldShow={(button) => !button.matches(":disabled")}>
      <button
        type="button"
        className={"wm-icon " + tone}
        aria-label={label}
        onClick={onClick}
        disabled={disabled}
        aria-expanded={expanded}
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
      <span>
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

export function Layer({ children, close }: { children: ReactNode; close: () => void }) {
  const root = useRef<HTMLDivElement>(null);
  const back = useRef(close);
  back.current = close;
  useLayoutEffect(() => {
    const target = document.activeElement as HTMLElement | null;
    const node = root.current!;
    const stops = () =>
      Array.from(
        node.querySelectorAll<HTMLElement>('input,button:not(:disabled):not([tabindex="-1"]),[tabindex="0"]')
      ).filter((e) => !e.closest("[hidden]"));
    (node.querySelector<HTMLElement>("[data-first]") ?? stops()[0] ?? node).focus({ preventScroll: true });
    const key = (event: KeyboardEvent) => {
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
      target?.focus({ preventScroll: true });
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
  const { t } = useTranslation();
  return (
    <Layer close={close}>
      <section className="wm-dialog" role="dialog" aria-label={title} aria-modal="true">
        <header className="wm-row">
          <h3>{title}</h3>
          <IconButton label={t("memory.field.close")} onClick={close}>
            <X size={16} />
          </IconButton>
        </header>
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
export function Folders({ rows, profile }: { rows: FieldDirectory[]; profile: (unit: string) => void }) {
  const { t } = useTranslation();
  const [icon, setIcon] = useState<string | null>(null),
    [failed, setFailed] = useState("");
  const windows = isWindowsDesktopPlatform();
  useEffect(() => {
    const file = windows ? "C:\\Windows\\explorer.exe" : "/System/Library/CoreServices/Finder.app";
    void window.memmy
      ?.getSystemFileIcon?.(file)
      .then(setIcon)
      .catch(() => {});
  }, [windows]);
  const tip = windows ? t("memory.field.openExplorer") : t("memory.field.openFinder");
  return (
    <div className="wm-folders">
      {rows.map((row) => (
        <div key={row.path}>
          <div>
            <strong>{row.path.split(/[\\/]/).at(-1)}</strong>
            <small>{row.path}</small>
            {(!row.accessible || failed === row.path) && <small>{t("memory.field.unavailable")}</small>}
          </div>
          <Tooltip content={tip}>
            <button
              disabled={!row.accessible}
              type="button"
              onClick={async () => {
                const ok = await window.memmy?.openFieldDirectory?.(row.path).catch(() => false);
                setFailed(ok ? "" : row.path);
              }}
            >
              {icon ? <img src={icon} alt="" /> : <Folder size={15} />}
              {t("memory.field.open")}
            </button>
          </Tooltip>
          {row.unit && (
            <button type="button" onClick={() => profile(row.unit!)}>
              {row.hasProfile ? t("memory.field.viewProfile") : t("memory.field.profile")}
            </button>
          )}
        </div>
      ))}
    </div>
  );
}
