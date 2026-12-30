import { useLayoutEffect, useRef, useState } from "react";
import { Check, LayoutGrid, Search, X } from "lucide-react";
import type { FieldView } from "@memmy/local-api-contracts";
import { Tooltip } from "../../components/tooltip.js";
import { useTranslation } from "../../i18n/use-translation.js";
import { agentSourceDisplayName } from "../agent-source-logos.js";
import { Agent, disambiguate, Historical, IconButton, Layer, Pages } from "./field-controls.js";

const pageSize = 8;
const normalize = (text: string) => text.toLowerCase().replaceAll("\\", "/");

function search(projects: FieldView[], agent: string, query: string) {
  return projects
    .flatMap((project) => {
      if (agent && !project.agents.includes(agent)) return [];
      const name = normalize(project.name);
      const path = query ? project.roots.find((root) => normalize(root).includes(query)) : undefined;
      const rank = name === query ? 0 : name.startsWith(query) ? 1 : name.includes(query) ? 2 : path ? 3 : 4;
      if (rank === 4 && !project.agents.some((a) => agentSourceDisplayName(a).toLowerCase().includes(query)))
        return [];
      return [{ project, path, rank }];
    })
    .sort((a, b) => a.rank - b.rank);
}

function highlight(value: string, query: string) {
  const index = normalize(value).indexOf(query);
  if (!query || index < 0) return value;
  const end = index + query.length;
  return (
    <>
      {value.slice(0, index)}
      <mark>{value.slice(index, end)}</mark>
      {value.slice(end)}
    </>
  );
}

export function ProjectPicker({
  projects,
  filter,
  current,
  pick,
  close
}: {
  projects: FieldView[];
  filter: string;
  current: string;
  pick: (id: string, filter: string) => void;
  close: () => void;
}) {
  const { t } = useTranslation();
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const [name, setName] = useState("");
  const [agent, setAgent] = useState(filter);
  const agents = [...new Set(projects.flatMap((p) => p.agents))].sort();
  const query = normalize(name.trim());
  const matches = search(projects, agent, query);
  const [requested, setPage] = useState(() =>
    Math.floor(matches.findIndex((m) => m.project.id === current) / pageSize)
  );
  const page = Math.max(0, Math.min(requested, Math.ceil(matches.length / pageSize) - 1));
  const results = matches.slice(page * pageSize, (page + 1) * pageSize);
  useLayoutEffect(() => {
    if (list.current) list.current.scrollTop = 0;
  }, [query, agent, page]);
  const reset = (index = 0) => {
    setPage(index);
    input.current?.focus();
  };
  const label = t("memory.field.searchHint");
  return (
    <Layer close={close}>
      <section
        className="wm-picker"
        role="dialog"
        aria-modal="true"
        aria-label={t("memory.field.switchProject")}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing || !results.length) return;
          const node = event.target as HTMLElement;
          if (node !== input.current && !node.matches(".wm-result")) return;
          if (event.key === "Enter" && node === input.current) {
            event.preventDefault();
            pick(results[0]!.project.id, agent);
          }
          if (event.key === "ArrowDown" || event.key === "ArrowUp") {
            event.preventDefault();
            const rows = Array.from(list.current!.querySelectorAll<HTMLButtonElement>(".wm-result"));
            const stops = [input.current!, ...rows];
            const i = stops.findIndex((s) => s === node);
            const next = stops[(i + (event.key === "ArrowDown" ? 1 : -1) + stops.length) % stops.length]!;
            next.focus({ preventScroll: true });
            next.scrollIntoView?.({ block: "nearest" });
          }
        }}
      >
        <div className="wm-search">
          <Search size={18} />
          <input
            data-first
            ref={input}
            autoComplete="off"
            placeholder={label}
            aria-label={label}
            value={name}
            onChange={(event) => {
              setName(event.target.value);
              setPage(0);
            }}
          />
          {name && (
            <IconButton
              label={t("memory.field.clearSearch")}
              tone="wm-clear"
              onClick={() => {
                setName("");
                reset();
              }}
            >
              <X size={14} />
            </IconButton>
          )}
          <IconButton label={t("memory.field.close")} onClick={close}>
            <X size={16} />
          </IconButton>
        </div>
        <div className="wm-picker-body">
          <nav className="wm-agents" aria-label={t("memory.field.engines")}>
            <h3>{t("memory.field.engines")}</h3>
            {["", ...agents].map((a) => (
              <button
                key={a}
                type="button"
                aria-pressed={a === agent}
                onClick={() => {
                  setAgent(a);
                  reset();
                }}
              >
                {a ? (
                  <Agent id={a} />
                ) : (
                  <>
                    <LayoutGrid size={16} />
                    {t("memory.field.allAgents")}
                  </>
                )}
              </button>
            ))}
          </nav>
          <div className="wm-matches">
            <div className="wm-results" ref={list}>
              {results.map(({ project: p, path }) => {
                const subtitle = path || disambiguate(p, projects);
                const sources = [...new Set(p.agents)].sort(
                  (a, b) => Number(b === agent) - Number(a === agent)
                );
                return (
                  <div key={p.id} className="wm-result-line">
                    <button
                      type="button"
                      className="wm-result"
                      aria-pressed={p.id === current}
                      onClick={() => pick(p.id, agent)}
                    >
                      <span className="wm-result-name">
                        {highlight(p.name, query)} <Historical project={p} />
                        {subtitle && <small>{highlight(subtitle, query)}</small>}
                      </span>
                      <span className="wm-logos">
                        {sources.slice(0, 3).map((a) => (
                          <Agent key={a} id={a} iconOnly />
                        ))}
                      </span>
                      <span className="wm-selected">{p.id === current && <Check size={14} />}</span>
                    </button>
                    {sources.length > 3 && (
                      <Tooltip
                        openOnClick
                        content={sources.map((a) => (
                          <div key={a}>{agentSourceDisplayName(a)}</div>
                        ))}
                      >
                        <button type="button" className="wm-more" aria-label={t("memory.field.allSources")}>
                          +{sources.length - 3}
                        </button>
                      </Tooltip>
                    )}
                  </div>
                );
              })}
              {!matches.length && <p>{t("memory.field.noMatch")}</p>}
            </div>
            <Pages size={pageSize} page={page} total={matches.length} select={reset} />
          </div>
        </div>
      </section>
    </Layer>
  );
}
