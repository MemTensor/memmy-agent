import { useId, useLayoutEffect, useRef, useState, type ComponentType, type KeyboardEvent } from "react";
import { Check, ChevronDown, ChevronUp, ChevronLeft } from "lucide-react";
import { useTranslation } from "../../i18n/use-translation.js";
import { agentSourceDisplayName } from "../agent-source-logos.js";
import { OTHER_MEMORY_SOURCE_AGENT } from "./memory-agent-filter.js";

export const methods = ["memmy", "teach-mode", "computer_history"];
export const memmyGroup = "__memmy__";
export const fromMemmy = (source: string) => methods.includes(source);
export type TabOption<T extends string> = [
  id: T,
  name: string,
  count?: number,
  disabled?: boolean,
  short?: string
];

export function SkillTabs<T extends string>({
  id,
  group,
  value,
  label,
  options,
  choose
}: {
  id: string;
  group: "detail" | "status";
  value: T;
  label: string;
  options: TabOption<T>[];
  choose: (value: T) => void;
}) {
  function move(event: KeyboardEvent<HTMLButtonElement>, index: number) {
    const { key } = event;
    if (
      !["ArrowRight", "ArrowLeft", "Home", "End"].includes(key) ||
      event.altKey ||
      event.metaKey ||
      event.ctrlKey
    )
      return;
    event.preventDefault();
    const forward = key === "ArrowRight" || key === "Home";
    let next = key === "Home" ? -1 : key === "End" ? options.length : index;
    for (let n = 0; n < options.length; n++) {
      next = (next + options.length + (forward ? 1 : -1)) % options.length;
      const option = options[next]!;
      if (option[3]) continue;
      event.currentTarget.parentElement?.querySelectorAll("button")[next]?.focus({ preventScroll: true });
      choose(option[0]);
      break;
    }
  }
  return (
    <div className={"sk-tabs sk-tabs-" + group} role="tablist" aria-label={label}>
      {options.map(([key, name, count, disabled, short], index) => (
        <button
          key={key}
          type="button"
          role="tab"
          id={id + "-" + key}
          aria-controls={id + "-panel"}
          tabIndex={value === key ? 0 : -1}
          aria-selected={value === key}
          aria-label={name + (count !== undefined ? " " + count : "")}
          disabled={disabled}
          data-tab={key}
          onClick={() => choose(key)}
          onKeyDown={(e) => move(e, index)}
        >
          <span className="sk-tab-caption">{name}</span>
          {short && (
            <span aria-hidden="true" className="sk-short-caption">
              {short}
            </span>
          )}
          {count !== undefined && (
            <span className={"sk-count" + (key === "resolving" && count ? " sk-waiting" : "")}>{count}</span>
          )}
        </button>
      ))}
    </div>
  );
}

export function SkillFilter({
  value,
  apply,
  Logo,
  sources
}: {
  value: string;
  apply: (source: string) => void;
  Logo: ComponentType<{ s: string; filter?: boolean }>;
  sources: string[];
}) {
  const { t } = useTranslation();
  const menuId = useId();
  const captions: Record<string, string> = {
    "": t("memory.skills.library.all"),
    [memmyGroup]: t("memory.skills.library.any"),
    memmy: t("memory.skills.library.automatic"),
    "teach-mode": t("memory.skills.library.teach"),
    computer_history: t("memory.skills.library.historySource"),
    [OTHER_MEMORY_SOURCE_AGENT]: t("memory.skills.library.others")
  };
  const outer = useRef<HTMLDivElement>(null),
    trigger = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false),
    [inside, setInside] = useState(false);
  const [drill, compact] = useState(false);
  const timer = useRef<number | undefined>(undefined);
  const cancel = () => window.clearTimeout(timer.current);
  const hover = (insideGroup: boolean) => {
    cancel();
    if (insideGroup) setInside(true);
    else timer.current = window.setTimeout(() => setInside(false), 320);
  };
  useLayoutEffect(() => cancel, []);
  const family = fromMemmy(value) || value === memmyGroup;
  const label = (key: string) => captions[key] ?? agentSourceDisplayName(key);
  const title = family
    ? "Memmy" + (value === memmyGroup ? "" : " · " + (value === "teach-mode" ? "Teach Mode" : label(value)))
    : label(value);
  const allIcon = (
    <span className="memory-source-filter__all-icon" aria-hidden="true">
      {["memmy", "codex", "claude_code"].map((id) => (
        <span className="memory-source-filter__all-avatar" key={id}>
          <Logo s={id} filter />
        </span>
      ))}
    </span>
  );
  const icon = (key: string) => (!key ? allIcon : <Logo s={key === memmyGroup ? "memmy" : key} filter />);
  const close = (focus = false) => {
    cancel();
    setOpen(false);
    setInside(false);
    if (focus) trigger.current?.focus({ preventScroll: true });
  };
  const select = (key: string) => {
    close(true);
    apply(key);
  };
  const focusChoice = (parent: string, first = false) =>
    requestAnimationFrame(() => {
      const menu = outer.current?.querySelector(parent);
      const current = menu?.querySelector<HTMLElement>('[aria-checked="true"],[data-selected="true"]');
      const action = menu?.querySelector<HTMLElement>("button[data-source-key]");
      (first ? action : (current ?? action))?.focus({ preventScroll: true });
    });
  useLayoutEffect(() => {
    const control = outer.current;
    if (!control) return;
    const frame = control.closest(".memory-toolbar")!;
    const measure = () => {
      const space = frame.getBoundingClientRect().width;
      compact(space > 0 && space < 434);
    };
    const resize = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(measure);
    resize?.observe(frame);
    measure();
    if (!open) return () => resize?.disconnect();
    const outside = (e: Event) => {
      if (!e.composedPath().includes(control)) close();
    };
    const escape = (e: globalThis.KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      if (inside) {
        setInside(false);
        requestAnimationFrame(() =>
          control
            .querySelector<HTMLButtonElement>('[data-source-key="__memmy__"]')
            ?.focus({ preventScroll: true })
        );
      } else close(true);
    };
    window.addEventListener("pointerdown", outside, true);
    window.addEventListener("focusin", outside, true);
    window.addEventListener("keydown", escape, true);
    return () => {
      resize?.disconnect();
      window.removeEventListener("pointerdown", outside, true);
      window.removeEventListener("focusin", outside, true);
      window.removeEventListener("keydown", escape, true);
    };
  }, [open, inside]);
  const deeper = () => {
    cancel();
    setInside(true);
    focusChoice(".sk-method-menu");
  };
  const up = () => {
    setInside(false);
    requestAnimationFrame(() =>
      outer.current
        ?.querySelector<HTMLButtonElement>('[data-source-key="__memmy__"]')
        ?.focus({ preventScroll: true })
    );
  };
  const keys = (e: KeyboardEvent<HTMLDivElement>, sub: boolean) => {
    const k = e.key;
    if (k === "ArrowRight" && sub) {
      e.preventDefault();
      up();
      return;
    }
    if (k === "ArrowLeft" && !sub && (e.target as HTMLElement).dataset.sourceKey === memmyGroup) {
      e.preventDefault();
      deeper();
      return;
    }
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(k)) return;
    e.preventDefault();
    const list = Array.from(e.currentTarget.querySelectorAll("button"));
    const i = list.indexOf(e.target as HTMLButtonElement),
      n = list.length;
    const next = k === "Home" ? 0 : k === "End" ? n - 1 : (i + (k === "ArrowDown" ? 1 : -1) + n) % n;
    if (!sub) setInside(false);
    list[next]?.focus();
  };
  const menuLabel = t("memory.skills.library.filter");
  const parents = ["", memmyGroup, ...sources.filter((s) => !fromMemmy(s)), OTHER_MEMORY_SOURCE_AGENT];
  return (
    <div
      ref={outer}
      className={"sk-filter" + (drill ? " sk-compact-filter" : "")}
      onKeyDown={(e) => {
        if (e.key === "Tab" && open) close();
      }}
    >
      <button
        type="button"
        className="sk-filter-trigger"
        aria-controls={open ? menuId : undefined}
        ref={trigger}
        aria-label={menuLabel + " · " + title}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => {
          if (open) {
            close();
            return;
          }
          setOpen(true);
          setInside(false);
        }}
        onKeyDown={(e) => {
          if (["ArrowDown", "ArrowUp", "Enter", " "].includes(e.key)) {
            e.preventDefault();
            setOpen(true);
            setInside(false);
            focusChoice(".sk-origin-menu");
          }
        }}
      >
        {icon(value)}
        <span className="sk-source-title">
          {fromMemmy(value) && drill ? <>{value === "teach-mode" ? "Teach Mode" : label(value)}</> : title}
        </span>
        {open ? <ChevronUp size={15} /> : <ChevronDown size={15} />}
      </button>
      {open && (
        <div className="sk-flyout" id={menuId}>
          {!(inside && drill) && (
            <div
              className="sk-menu sk-origin-menu"
              role="menu"
              aria-label={menuLabel}
              onKeyDown={(e) => keys(e, false)}
            >
              {parents.map((key) => {
                const group = key === memmyGroup;
                const chosen = group ? family : key === value;
                const display = group ? "Memmy" : label(key);
                return (
                  <button
                    type="button"
                    key={key}
                    role={group ? "menuitem" : "menuitemradio"}
                    aria-haspopup={group ? "menu" : undefined}
                    aria-expanded={group ? inside : undefined}
                    aria-checked={group ? undefined : chosen}
                    data-selected={chosen}
                    data-source-key={key}
                    onPointerEnter={(e) => {
                      if (!drill && e.pointerType === "mouse") hover(group);
                    }}
                    onClick={() => (group ? deeper() : select(key))}
                  >
                    {icon(key)}
                    <span>{display}</span>
                    <span className="sk-menu-end">
                      {chosen && <Check size={14} />} {group && <ChevronLeft size={14} />}
                    </span>
                  </button>
                );
              })}
            </div>
          )}
          {inside && (
            <div
              className="sk-menu sk-method-menu"
              onPointerEnter={cancel}
              role="menu"
              aria-label={t("memory.skills.library.method")}
              onKeyDown={(e) => keys(e, true)}
            >
              {drill && (
                <button type="button" role="menuitem" className="sk-menu-back" onClick={up}>
                  <ChevronLeft size={15} />
                  Memmy
                </button>
              )}
              {[memmyGroup, ...methods].map((key) => (
                <button
                  type="button"
                  key={key}
                  role="menuitemradio"
                  aria-checked={key === value}
                  data-source-key={key}
                  onClick={() => select(key)}
                >
                  <span>{label(key)}</span>
                  {value === key && <Check className="sk-menu-end" size={14} />}
                </button>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
