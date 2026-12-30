import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowLeft,
  X,
  ChevronDown,
  CircleHelp,
  FileSpreadsheet,
  Folder,
  Globe2,
  Monitor,
  Search,
  ChartColumn
} from "lucide-react";
import type { FieldCard, FieldDirectory, FieldPanelOutput, FieldRef, FieldView } from "@memmy/local-api-contracts";
import type { MemoryRuntimeClient } from "../../api/memory-runtime-client.js";
import { useTranslation } from "../../i18n/use-translation.js";
import type { MemoryReferenceOpenRequest, OpenMemoryReference } from "./memory-reference-tags.js";
import { usePanelVisible } from "./panel-visibility.js";
import {
  Agent,
  Arrow,
  Dialog,
  disambiguate,
  Folders,
  Historical,
  IconButton,
  ProjectPicker
} from "./field-controls.js";
import { DeleteInsight, ProfileDrawer, SourceDrawer } from "./field-drawers.js";
import {
  FieldReader,
  fieldTitle,
  itemRef,
  nextAfterRemoval,
  type ReadFields,
  type SourceLink
} from "./field-reader.js";
import "./field-panel.css";

export interface WorldModelSubPageProps {
  client: MemoryRuntimeClient | null;
  readerId?: string;
  openRequest?: MemoryReferenceOpenRequest;
  onOpenMemoryReference?: OpenMemoryReference;
}
function preference(key: string, value?: string) {
  try {
    if (value !== undefined) localStorage.setItem(key, value);
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}
function Example() {
  const { t } = useTranslation();
  return (
    <section className="wm-example">
      <small>{t("memory.field.example")}</small>
      <h2>{t("memory.field.exampleIntro")}</h2>
      <strong>{t("memory.field.exampleRequest")}</strong>
      <svg viewBox="0 0 326 35" aria-hidden="true">
        <path
          d="M163 0v6q0 11-12 11H18Q2 17 2 32v3M163 0v6q0 11 12 11h133q16 0 16 15v3"
          fill="none"
          stroke="currentColor"
        />
      </svg>
      <div>
        <section>
          <h3>
            <FileSpreadsheet size={16} />
            {t("memory.field.quote")}
          </h3>
          <ul>
            <li>{t("memory.field.includeTax")}</li>
            <li>{t("memory.field.validity")}</li>
            <li>{t("memory.field.hideCosts")}</li>
          </ul>
        </section>
        <section>
          <h3>
            <ChartColumn size={16} />
            {t("memory.field.weekly")}
          </h3>
          <ul>
            <li>{t("memory.field.cutoff")}</li>
            <li>{t("memory.field.comparison")}</li>
            <li>{t("memory.field.explain")}</li>
          </ul>
        </section>
      </div>
    </section>
  );
}
type Guide = "first" | "upgrade" | "example";
type Location = { scope: string; item?: string; serial: number };
type Book = { view: FieldView; refs: FieldRef[]; directories: FieldDirectory[] };
const preferred = (refs: FieldRef[]) => refs.find((r) => r.kind === "project_constraint") ?? refs[0];
const matches = (a: FieldRef, b: FieldRef) => a.id === b.id && a.version === b.version;
function pageOf(refs: FieldRef[], id: string) {
  const kind = refs.find((v) => v.id === id)?.kind;
  const group = refs.filter((r) => r.kind === kind);
  const start = 10 * Math.max(0, Math.floor(group.findIndex((r) => r.id === id) / 10));
  return group.slice(start, start + 10);
}
function LoadError({ again }: { again: () => void }) {
  const { t } = useTranslation();
  return (
    <p className="wm-message" role="alert">
      {t("memory.field.loadFailed")}
      <button type="button" className="wm-link" onClick={again}>
        {t("memory.field.retry")}
      </button>
    </p>
  );
}

export function WorldModelSubPage({ client, openRequest, readerId = "local" }: WorldModelSubPageProps) {
  const { t } = useTranslation();
  const visible = usePanelVisible();
  const [catalog, setCatalog] = useState<FieldPanelOutput>(),
    [where, go] = useState<Location>();
  const [filter, filterBy] = useState(""),
    [help, showHelp] = useState(false),
    [picker, showPicker] = useState(false);
  const [guide, setGuide] = useState<Guide>(),
    [error, fail] = useState(false),
    [tick, refresh] = useState(0);
  const [last, setLast] = useState("");
  const menu = useRef<HTMLDivElement>(null);
  const key = "memmy.fields.v1." + readerId;
  const read = useCallback<ReadFields>(
    (input, signal) => client?.panelFields?.(input, signal) ?? Promise.reject(Error("Unavailable")),
    [client]
  );
  const projects = (catalog?.projects ?? []).filter((p) => p.kind !== "machine");
  const computer = catalog?.projects?.find((p) => p.kind === "machine");
  const machine = where?.scope === computer?.id && !!computer;
  const choices = projects.filter((p) => !filter || p.agents.includes(filter));
  const pos = choices.findIndex((p) => p.id === where?.scope);
  const open = (scope: string, item?: string) => {
    showPicker(false);
    setGuide(undefined);
    if (scope !== computer?.id) {
      preference(key + ".last", scope);
      setLast(scope);
    }
    go((previous) => ({ scope, item, serial: (previous?.serial ?? 0) + 1 }));
  };
  const retry = useCallback(() => {
    fail(false);
    refresh((n) => n + 1);
  }, []);
  const invalid = useCallback(() => {
    go(undefined);
    setCatalog(undefined);
    showPicker(false);
    setGuide(undefined);
    filterBy("");
    retry();
  }, [retry]);
  useEffect(() => {
    if (!visible || !client) return;
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function fetch() {
      try {
        const data = await read({ op: "catalog", reference: openRequest?.id }, abort.signal);
        if (abort.signal.aborted) return;
        fail(false);
        setCatalog(data);
        const list = data.projects?.filter((p) => p.kind !== "machine") ?? [];
        const current =
          list.find((p) => p.id === preference(key + ".last")) ??
          list.find((p) => !p.historical && p.intro) ??
          list.find((p) => !p.historical) ??
          list[0];
        setLast(current?.id ?? "");
        go((prev) => {
          if (prev && data.projects?.some((p) => p.id === prev.scope) && !openRequest) return prev;
          const scope = data.target?.scope ?? current?.id;
          return scope ? { scope, item: data.target?.item, serial: (prev?.serial ?? 0) + 1 } : undefined;
        });
        if (!data.ready) timer = setTimeout(() => void fetch(), 5000);
      } catch {
        if (!abort.signal.aborted) fail(true);
      }
    }
    void fetch();
    return () => {
      abort.abort();
      clearTimeout(timer);
    };
  }, [read, client, key, openRequest?.requestId, tick, visible]);
  useEffect(() => {
    if (!help) return;
    const close = (e: Event) => {
      if (!menu.current?.contains(e.target as Node)) showHelp(false);
    };
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape") showHelp(false);
    };
    document.addEventListener("pointerdown", close);
    document.addEventListener("keydown", key);
    return () => {
      document.removeEventListener("pointerdown", close);
      document.removeEventListener("keydown", key);
    };
  }, [help]);
  const overview = catalog?.upgrade ? "upgrade" : "first";
  const guideLabel = overview === "upgrade" ? t("memory.field.changes") : t("memory.field.remembered");
  const auto = !!catalog?.ready && !openRequest && !machine && !!where;
  const guideKey = key + "." + catalog?.guideKey + ".guide";
  const onReady = useCallback(() => {
    if (auto && !preference(guideKey)) {
      preference(guideKey, "seen");
      setGuide(overview);
    }
  }, [auto, guideKey, overview]);
  const notice = t("memory.field.preparing");
  return (
    <section className="memory-panel wm">
      <header className="wm-row wm-top">
        <h3>
          <Globe2 size={17} />
          {t("memory.worldModel.title")}
        </h3>
        <div>
          {computer && (
            <button
              className="wm-link"
              type="button"
              onClick={() => {
                if (!machine) open(computer.id);
                else if (last) open(last);
                else go(undefined);
              }}
            >
              {machine ? (
                <>
                  <ArrowLeft size={15} />
                  {t("memory.field.back")}
                </>
              ) : (
                <>
                  <Monitor size={15} />
                  {t("memory.field.computer")}
                </>
              )}
            </button>
          )}
          <div className="wm-help" ref={menu}>
            <button className="wm-link" type="button" aria-expanded={help} onClick={() => showHelp(!help)}>
              <CircleHelp size={15} />
              {t("memory.field.about")}
              <ChevronDown size={13} />
            </button>
            {help && (
              <div>
                <p>{t("memory.field.description")}</p>
                <button
                  type="button"
                  onClick={() => {
                    showHelp(false);
                    setGuide("example");
                  }}
                >
                  {t("memory.field.sameRequest")}
                </button>
                {auto && (
                  <button
                    type="button"
                    onClick={() => {
                      showHelp(false);
                      setGuide(overview);
                    }}
                  >
                    {guideLabel}
                  </button>
                )}
              </div>
            )}
          </div>
        </div>
      </header>
      {error ? (
        <LoadError again={retry} />
      ) : !catalog ? (
        <p className="wm-message">{t("memory.field.loading")}</p>
      ) : (
        <>
          {!catalog.ready && (
            <p className="wm-message" role="status">
              {notice}
            </p>
          )}
          {where && client ? (
            <ProjectBook
              key={where.scope + where.serial}
              client={client}
              read={read}
              visible={visible}
              where={where}
              projects={projects}
              filter={filter}
              clear={() => filterBy("")}
              prev={pos > 0 ? () => open(choices[pos - 1]!.id) : undefined}
              next={pos >= 0 && pos + 1 < choices.length ? () => open(choices[pos + 1]!.id) : undefined}
              pick={() => {
                if (!openRequest) retry();
                showPicker(true);
              }}
              open={open}
              invalid={invalid}
              guide={guide}
              dismiss={() => setGuide(undefined)}
              onReady={onReady}
            />
          ) : catalog.ready ? (
            <Example />
          ) : null}
        </>
      )}
      {picker && where && (
        <ProjectPicker
          current={where.scope}
          projects={projects}
          filter={filter}
          close={() => showPicker(false)}
          pick={(id, agent) => {
            filterBy(agent);
            showPicker(false);
            if (id !== where.scope) open(id);
          }}
        />
      )}
      {guide === "example" && (
        <Dialog title={t("memory.field.sameRequest")} close={() => setGuide(undefined)}>
          <Example />
        </Dialog>
      )}
    </section>
  );
}

function ProjectBook({
  client,
  read,
  visible,
  where,
  projects,
  prev,
  next,
  pick,
  open,
  invalid,
  filter,
  clear,
  guide,
  dismiss,
  onReady
}: {
  client: MemoryRuntimeClient;
  read: ReadFields;
  visible: boolean;
  where: Location;
  projects: FieldView[];
  prev?: () => void;
  next?: () => void;
  pick: () => void;
  open: (scope: string, item?: string) => void;
  invalid: () => void;
  filter: string;
  clear: () => void;
  guide?: Guide;
  dismiss: () => void;
  onReady: () => void;
}) {
  const { t, language } = useTranslation(),
    english = language === "en-US",
    scope = where.scope;
  const [book, setBook] = useState<Book>(),
    [id, select] = useState(""),
    [cards, setCards] = useState<FieldCard[]>([]);
  const [refresh, reload] = useState(0),
    [error, fail] = useState(false),
    [dirs, showDirs] = useState(false);
  const [link, setLink] = useState<SourceLink>(),
    [remove, setRemoval] = useState<FieldCard>(),
    [profile, setProfile] = useState("");
  const [flash, highlight] = useState(0);
  const [dirty, check] = useState(0);
  const changed = useCallback(() => check((n) => n + 1), []);
  const notify = useRef(invalid);
  notify.current = invalid;
  useEffect(() => {
    const abort = new AbortController();
    void read({ op: "open", scope }, abort.signal)
      .then((data) => {
        if (abort.signal.aborted) return;
        if (!data.current || !data.refs) return notify.current();
        const target = data.refs.find((r) => r.id === where.item);
        setBook({ view: data.current, refs: data.refs, directories: data.directories ?? [] });
        select((target ?? preferred(data.refs))?.id ?? "");
        if (target) highlight((n) => n + 1);
        fail(false);
      })
      .catch(() => {
        if (!abort.signal.aborted) fail(true);
      });
    return () => abort.abort();
  }, [read, scope, refresh, where.item]);
  const refs = book?.refs;
  const selected = refs?.find((r) => r.id === id);
  const number =
    selected && refs ? Math.floor(refs.filter((r) => r.kind === selected.kind).indexOf(selected) / 10) : 0;
  const page = useMemo(() => (refs ? pageOf(refs, id) : []), [refs, number, selected?.kind]);
  const apply = useCallback(
    (fresh: FieldPanelOutput) => {
      if (!fresh.current || !fresh.refs) return notify.current();
      const current = fresh.current;
      const versions = new Map(fresh.refs.map((ref) => [ref.id, ref.version]));
      const pinned = refs?.filter((r) => versions.get(r.id) === r.version) ?? [];
      if (!pinned.length && current.kind !== "machine") return notify.current();
      const kept = refs && pinned.length === refs.length ? refs : pinned;
      setBook((old) => {
        if (!old) return old;
        const view = {
          ...old.view,
          name: current.name,
          historical: current.historical,
          agents: current.agents,
          roots: current.roots,
          intro: current.intro ? old.view.intro : undefined,
          count: kept.length,
          conversations: kept.length === current.count ? current.conversations : old.view.conversations
        };
        return { view, refs: kept, directories: fresh.directories ?? [] };
      });
      if (refs && refs !== kept) {
        select((active) => nextAfterRemoval(refs, active, kept) ?? "");
        setCards((rows) => rows.filter((c) => kept.some((r) => matches(r, c))));
        setRemoval((card) => (card && kept.some((r) => matches(r, card)) ? card : undefined));
        setLink((old) => (old && kept.some((r) => matches(r, old.ref)) ? old : undefined));
      }
      setProfile((old) => (fresh.directories?.some((d) => d.unit === old) ? old : ""));
    },
    [refs]
  );
  useEffect(() => {
    if (!visible) {
      setLink(undefined);
      setProfile("");
      setRemoval(undefined);
      return;
    }
    if (!book?.view || !refs) return;
    const controller = new AbortController(),
      signal = controller.signal;
    let timer: ReturnType<typeof setTimeout>;
    async function load(review: boolean) {
      try {
        if (review) {
          const latest = await read({ op: "open", scope }, signal);
          if (signal.aborted) return;
          apply(latest);
        }
        const data = page.length ? await read({ op: "page", scope, refs: page }, signal) : { cards: [] };
        if (signal.aborted) return;
        const live = data.cards ?? [];
        setCards(live);
        fail(false);
        setLink((old) =>
          old &&
          live.some(
            (c) =>
              matches(c, old.ref) &&
              c.evidence.some(
                (e) => e.id === old.source.id && (old.type === "memory" || e.task === old.source.task)
              )
          )
            ? old
            : undefined
        );
        if (live.length < page.length && !review) {
          const latest = await read({ op: "open", scope }, signal);
          if (!signal.aborted) apply(latest);
        }
      } catch (e) {
        if (signal.aborted) return;
        const { code, status } = e as { code?: string; status?: number };
        if (code === "not_found" || code === "forbidden" || status === 403 || status === 404)
          return notify.current();
        if (!review) fail(true);
      }
      if (!signal.aborted) timer = setTimeout(() => void load(true), 10000);
    }
    void load(!!dirty);
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [read, page, scope, visible, dirty, apply]);
  const active = cards.find((c) => c.id === id);
  useEffect(() => {
    if (active) onReady();
  }, [active, onReady]);
  const recheck = async (ref: FieldRef, source?: SourceLink) => {
    try {
      const card = (await read({ op: "page", scope, refs: [itemRef(ref)] })).cards?.[0];
      if (
        card &&
        (!source ||
          card.evidence.some(
            (e) => e.id === source.source.id && (source.type === "memory" || e.task === source.source.task)
          ))
      )
        return true;
      changed();
    } catch {
      fail(true);
    }
    return false;
  };
  const selectedId = useRef(id);
  selectedId.current = id;
  const visit = async (source: SourceLink) => {
    if ((await recheck(source.ref, source)) && source.ref.id === selectedId.current) setLink(source);
  };
  const retry = () => {
    fail(false);
    reload((n) => n + 1);
  };
  if (error) return <LoadError again={retry} />;
  if (!book) return <p className="wm-message">{t("memory.field.loading")}</p>;
  const { view, directories } = book,
    computer = view.kind === "machine";
  const name = computer ? t("memory.field.computer") : view.name;
  return (
    <>
      <section className="wm-project">
        <header className="wm-row">
          <h2>
            {computer ? <Monitor size={17} /> : <Folder size={17} />}
            <span>{name}</span>
            <Historical project={view} />
            {!computer && <small>{disambiguate(view, projects)}</small>}
          </h2>
          {!computer && (
            <nav className="wm-tools">
              {filter && (
                <button type="button" className="wm-link" onClick={clear}>
                  <Agent id={filter} />
                  <X size={12} />
                </button>
              )}
              <IconButton label={t("memory.field.search")} onClick={pick}>
                <Search size={16} />
              </IconButton>
              <Arrow label={t("memory.field.previousProject")} disabled={!prev} onClick={() => prev?.()} />
              <Arrow next label={t("memory.field.nextProject")} disabled={!next} onClick={() => next?.()} />
            </nav>
          )}
        </header>
        {view.intro && <p>{english ? view.intro.en : view.intro.zh}</p>}
        <div className="wm-row wm-meta">
          <div>
            <span>
              {t("memory.field.stats", {
                count: view.count,
                conversations: view.conversations,
                insights: view.count === 1 ? "insight" : "insights",
                chats: view.conversations === 1 ? "conversation" : "conversations"
              })}
            </span>
            {!!view.agents.length && (
              <span>
                {t("memory.field.source")}
                {view.agents.map((a) => (
                  <Agent key={a} id={a} />
                ))}
              </span>
            )}
          </div>
          {computer
            ? directories[0]?.unit && (
                <button type="button" className="wm-link" onClick={() => setProfile(directories[0]!.unit!)}>
                  {t("memory.field.viewProfile")}
                </button>
              )
            : !!directories.length && (
                <button type="button" className="wm-link" aria-expanded={dirs} onClick={() => showDirs(!dirs)}>
                  <Folder size={15} />
                  {t("memory.field.folders")}
                  <small>{directories.length}</small>
                  <ChevronDown size={13} />
                </button>
              )}
        </div>
        {dirs && !computer && <Folders rows={directories} profile={setProfile} />}
      </section>
      {book.refs.length ? (
        <div className="wm-workspace">
          <FieldReader
            refs={book.refs}
            id={id}
            cards={cards}
            busy={!active}
            flash={flash}
            select={(nextId) => {
              highlight(0);
              select(nextId);
            }}
            remove={setRemoval}
            link={(source) => void visit(source)}
            recheck={recheck}
          />
        </div>
      ) : (
        <p className="wm-message">{t("memory.field.noDiscoveries")}</p>
      )}
      {profile && (
        <ProfileDrawer read={read} unit={profile} scope={scope} close={() => setProfile("")} changed={changed} />
      )}
      {link && visible && (
        <SourceDrawer client={client} scope={scope} link={link} read={read} close={() => setLink(undefined)} />
      )}
      {remove && (
        <DeleteInsight
          card={remove}
          last={!computer && book.refs.length === 1}
          close={() => setRemoval(undefined)}
          remove={async () => {
            const result = await read({ op: "delete", scope, ref: itemRef(remove) });
            if (!result.ok) {
              setRemoval(undefined);
              changed();
              return;
            }
            const kept = book.refs.filter((r) => r.id !== remove.id);
            setRemoval(undefined);
            if (!kept.length && !computer) return invalid();
            setCards((old) => old.filter((c) => c.id !== remove.id));
            select(nextAfterRemoval(book.refs, remove.id, kept) ?? "");
            setBook({ ...book, refs: kept, view: { ...view, count: kept.length } });
            changed();
          }}
        />
      )}
      {guide === "first" && active && (
        <Dialog close={dismiss} title={t("memory.field.firstTitle")}>
          <h3>{name}</h3>
          <p>{t("memory.field.firstBody")}</p>
          <blockquote>
            {active.values && <h3>{fieldTitle(active, english)}</h3>}
            {active.values?.[english ? 3 : 1] ?? active.raw}
          </blockquote>
          <footer>
            <button type="button" onClick={dismiss}>
              {t("memory.field.skip")}
            </button>
            <button
              type="button"
              className="wm-primary"
              onClick={async () => {
                if ((await recheck(active)) && selectedId.current === active.id) highlight((n) => n + 1);
                dismiss();
              }}
            >
              {t("memory.field.seeMore")}
            </button>
          </footer>
        </Dialog>
      )}
      {guide === "upgrade" && (
        <Dialog close={dismiss} title={t("memory.field.upgradeTitle")}>
          <h3>
            {t("memory.field.upgradeStats", {
              projects: projects.length,
              count: projects.reduce((n, p) => n + p.count, 0)
            })}
          </h3>
          <p>{t("memory.field.upgradeBody")}</p>
          <div className="wm-results">
            {projects.slice(0, 3).map((p) => (
              <button type="button" key={p.id} onClick={() => open(p.id)}>
                <Folder size={16} />
                {p.name}
                <span>{p.count}</span>
              </button>
            ))}
          </div>
          <footer>
            <button type="button" className="wm-primary" onClick={dismiss}>
              {t("memory.field.explore")}
            </button>
          </footer>
        </Dialog>
      )}
    </>
  );
}
