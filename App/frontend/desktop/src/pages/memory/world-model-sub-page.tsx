import { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ArrowLeft, X, ChevronDown, CircleHelp, Clock3, Folder, Monitor, Search } from "lucide-react";
import type {
  FieldCard,
  FieldDirectory,
  FieldPanelOutput,
  FieldRef,
  FieldView
} from "@memmy/local-api-contracts";
import type { MemoryRuntimeClient } from "../../api/memory-runtime-client.js";
import { useTranslation } from "../../i18n/use-translation.js";
import type { MemoryReferenceOpenRequest, OpenMemoryReference } from "./memory-reference-tags.js";
import { PanelVisibilityContext, usePanelVisible } from "./panel-visibility.js";
import { Globe2 } from "./memory-prototype-icons.js";
import {
  Agent,
  Arrow,
  disambiguate,
  Folders,
  Historical,
  IconButton,
  ProfileAction,
  type ProfileTarget
} from "./field-controls.js";
import { ProjectPicker } from "./field-project-picker.js";
import { Example, FirstGuide, GuideMenu, UpgradeGuide, type Guide } from "./field-guides.js";
import { ProfileDrawer } from "./field-profile.js";
import { DeleteInsight, SourceDrawer } from "./field-drawers.js";
import {
  FieldReader,
  fieldPageSize,
  useReaderLayout,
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
type Location = { scope: string; item?: string; serial: number };
type Book = { view: FieldView; refs: FieldRef[]; directories: FieldDirectory[] };
const preferred = (refs: FieldRef[]) => refs.find((r) => r.kind === "project_constraint") ?? refs[0];
const matches = (a: FieldRef, b: FieldRef) => a.id === b.id && a.version === b.version;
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

export function WorldModelSubPage(props: WorldModelSubPageProps) {
  // Memory keeps visited tabs mounted. Only leaving the tab ends a reading
  // session; minimizing the window should suspend polling without resetting it.
  return useContext(PanelVisibilityContext) ? <FieldPanel {...props} /> : null;
}

function FieldPanel({ client, openRequest, readerId = "local" }: WorldModelSubPageProps) {
  const { t, language } = useTranslation();
  const catalogLanguage = useRef<"zh" | "en">("zh");
  catalogLanguage.current = language === "en-US" ? "en" : "zh";
  const visible = usePanelVisible();
  const layout = useReaderLayout();
  const deviceLayout = useReaderLayout();
  const [visitingDevice, visitDevice] = useState(false);
  const panel = useRef<HTMLElement>(null);
  const savedScroll = useRef<number | undefined>(undefined);
  const previousDevice = useRef(false);
  const displayed = useRef("");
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
  const directDevice = !!computer && where?.scope === computer.id;
  const machine = !!computer && (directDevice || visitingDevice);
  const previous = projects.find((p) => p.id === (directDevice ? last : where?.scope));
  const scroller = () => panel.current?.closest(".app-frame-page-content");
  useLayoutEffect(() => {
    if (machine === previousDevice.current) return;
    previousDevice.current = machine;
    const viewport = scroller();
    if (viewport) viewport.scrollTop = machine ? 0 : (savedScroll.current ?? 0);
    if (!machine) {
      savedScroll.current = undefined;
      panel.current?.querySelector<HTMLButtonElement>(".wm-device-link")?.focus({ preventScroll: true });
    }
  }, [machine]);
  useEffect(() => {
    visitDevice(false);
  }, [openRequest?.requestId]);
  const choices = projects.filter((p) => !filter || p.agents.includes(filter));
  const pos = choices.findIndex((p) => p.id === where?.scope);
  const canStep = pos >= 0 && choices.length > 1;
  const open = (scope: string, item?: string) => {
    showPicker(false);
    visitDevice(false);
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
    visitDevice(false);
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
          list.find((p) => !p.historical && p.intro?.[catalogLanguage.current]) ??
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
  const available = !!catalog?.ready && !machine && !!where && !!projects.length;
  const guideKey = key + "." + catalog?.guideKey + ".guide";
  const onReady = useCallback(() => {
    if (!available || !visible || openRequest || help || picker || guide === "example") return;
    // Only consume the automatic tour once the matching dialog has mounted.
    // A background catalog refresh must not replace a user-initiated guide.
    if (guide === overview) {
      if (displayed.current !== guideKey) {
        displayed.current = guideKey;
        preference(guideKey, "seen");
      }
    } else if (!guide && displayed.current !== guideKey && !preference(guideKey)) {
      setGuide(overview);
    }
  }, [available, visible, openRequest, help, picker, guide, overview, guideKey]);
  const pick = () => {
    if (!openRequest) retry();
    setGuide(undefined);
    showPicker(true);
  };
  const preparing = !!catalog && !catalog.ready;
  const closeHelp = () => {
    showHelp(false);
    menu.current?.querySelector("button")?.focus({ preventScroll: true });
  };
  const backToProject = () => {
    visitDevice(false);
    if (directDevice) {
      if (previous) open(previous.id);
      else go(undefined);
    }
  };
  const renderBook = (location: Location, device: boolean) =>
    client && (
      <ProjectBook
        key={location.scope + ":" + location.serial}
        device={device}
        layout={device ? deviceLayout : layout}
        preparing={preparing}
        client={client}
        read={read}
        visible={visible && device === machine}
        where={location}
        projects={projects}
        filter={filter}
        clear={() => filterBy("")}
        prev={canStep ? () => open(choices.at(pos - 1)!.id) : undefined}
        next={canStep ? () => open(choices[(pos + 1) % choices.length]!.id) : undefined}
        pick={pick}
        open={open}
        invalid={invalid}
        guide={device === machine ? guide : undefined}
        dismiss={() => setGuide(undefined)}
        onReady={onReady}
        back={backToProject}
        previous={previous?.name}
      />
    );
  return (
    <section ref={panel} className="memory-panel wm">
      <header className="wm-row wm-top">
        <h3>
          <Globe2 size={18} />
          {t("memory.worldModel.title")}
        </h3>
        <div>
          {computer && !machine && (
            <button
              className="wm-link wm-device-link"
              type="button"
              onClick={() => {
                savedScroll.current = scroller()?.scrollTop;
                visitDevice(true);
              }}
            >
              <Monitor size={16} />
              {t("memory.field.computer")}
            </button>
          )}
          <div className="wm-help" ref={menu}>
            <button className="wm-link" type="button" aria-expanded={help} onClick={() => showHelp(!help)}>
              <CircleHelp size={15} />
              {t("memory.field.about")}
              <ChevronDown size={13} />
            </button>
            {help && (
              <GuideMenu
                available={available}
                close={closeHelp}
                choose={(kind) => {
                  closeHelp();
                  setGuide(kind);
                }}
              />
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
          <div className="wm-progress" aria-hidden={!preparing} role="status">
            <div>
              <p>
                <Clock3 size={16} />
                {where ? t("memory.field.preparingReadable") : t("memory.field.preparing")}
              </p>
            </div>
          </div>
          {where && !directDevice && (
            <div className="wm-location" hidden={machine}>
              {renderBook(where, false)}
            </div>
          )}
          {machine && computer ? (
            renderBook(directDevice ? where! : { scope: computer.id, serial: 0 }, true)
          ) : where ? null : catalog.ready ? (
            <Example />
          ) : (
            <div className="wm-placeholder" aria-hidden="true">
              <div />
              <div />
            </div>
          )}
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
            open(id);
          }}
        />
      )}
      {guide === "example" && <Example close={() => setGuide(undefined)} />}
    </section>
  );
}

function ProjectBook({
  device,
  layout,
  preparing,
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
  back,
  previous,
  onReady
}: {
  device: boolean;
  layout: ReturnType<typeof useReaderLayout>;
  preparing: boolean;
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
  back: () => void;
  previous?: string;
  onReady: () => void;
}) {
  const { t, language } = useTranslation(),
    english = language === "en-US",
    scope = where.scope;
  const [book, setBook] = useState<Book>(),
    [id, select] = useState(""),
    [cards, setCards] = useState<FieldCard[]>([]);
  const [refresh, reload] = useState(0),
    [error, fail] = useState(false);
  const { dirs, showDirs } = layout;
  const [link, setLink] = useState<SourceLink>(),
    [remove, setRemoval] = useState<FieldCard>(),
    [profile, setProfile] = useState<ProfileTarget>();
  const [flash, highlight] = useState(0);
  const [dirty, check] = useState(0);
  const changed = useCallback(() => check((n) => n + 1), []);
  const suspended = useRef(false);
  const generating = book?.directories.some((d) => !d.hasProfile && d.generating);
  const deviceBack = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    if (book?.view.kind === "machine") deviceBack.current?.focus({ preventScroll: true });
  }, [book?.view.kind]);
  const notify = useRef(invalid);
  notify.current = invalid;
  // Sort once when opening a project. Switching languages keeps the same page and selection.
  const openLanguage = useRef<"zh" | "en">("zh");
  openLanguage.current = english ? "en" : "zh";
  useEffect(() => {
    const abort = new AbortController();
    void read({ op: "open", scope, language: openLanguage.current }, abort.signal)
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
  const group = useMemo(() => refs?.filter((r) => r.kind === selected?.kind) ?? [], [refs, selected?.kind]);
  const number = selected ? Math.floor(group.indexOf(selected) / fieldPageSize) : 0;
  const page = useMemo(
    () => group.slice(number * fieldPageSize, (number + 1) * fieldPageSize),
    [group, number]
  );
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
      setProfile((old) =>
        old && fresh.directories?.some((d) => d.unit === old.unit && d.path === old.path) ? old : undefined
      );
    },
    [refs]
  );
  useEffect(() => {
    if (!visible) {
      suspended.current = true;
      setLink(undefined);
      setProfile(undefined);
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
      if (!signal.aborted) timer = setTimeout(() => void load(true), generating ? 2000 : 10000);
    }
    void load(!!dirty || suspended.current);
    suspended.current = false;
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [read, page, scope, visible, dirty, apply, generating]);
  const active = cards.find((c) => c.id === id);
  useEffect(() => {
    if (visible && active && !error && !link && !profile && !remove) onReady();
  }, [visible, active, error, link, profile, remove, onReady]);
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
  const backButton = (
    <button type="button" ref={deviceBack} className="wm-link" onClick={back}>
      <ArrowLeft size={16} />
      {previous ? t("memory.field.backNamed", { name: previous }) : t("memory.field.back")}
    </button>
  );
  if (error || !book)
    return (
      <>
        {device && <div className="wm-row wm-device-tools">{backButton}</div>}
        {error ? <LoadError again={retry} /> : <p className="wm-message">{t("memory.field.loading")}</p>}
      </>
    );
  const { view, directories } = book,
    computer = view.kind === "machine";
  const intro = view.intro?.[english ? "en" : "zh"];
  const name = computer ? t("memory.field.computer") : view.name;
  const actions = { read, scope, profile: setProfile, changed };
  return (
    <>
      {computer ? (
        <>
          <section className="wm-project wm-device">
            <span>
              <Monitor size={30} />
            </span>
            <div>
              <h2>{name}</h2>
              {directories[0]?.deviceSummary && <p>{directories[0].deviceSummary}</p>}
            </div>
          </section>
          <div className="wm-row wm-device-tools">
            {backButton}
            {directories[0] && <ProfileAction row={directories[0]} actions={actions} />}
          </div>
        </>
      ) : (
        <section className="wm-project">
          <header className="wm-row">
            <h2>
              <Folder size={16} />
              <span>{name}</span>
              <Historical project={view} />
              {disambiguate(view, projects) && <small>{disambiguate(view, projects)}</small>}
            </h2>
            <nav className="wm-tools">
              {filter && (
                <span className="wm-filter">
                  <button type="button" onClick={pick}>
                    <Agent id={filter} />
                  </button>
                  <button type="button" onClick={clear} aria-label={t("memory.field.clearFilter")}>
                    <X size={14} />
                  </button>
                </span>
              )}
              <IconButton label={t("memory.field.search")} onClick={pick}>
                <Search size={16} />
              </IconButton>
              {prev && <Arrow label={t("memory.field.previousProject")} disabled={false} onClick={prev} />}
              {next && <Arrow next label={t("memory.field.nextProject")} disabled={false} onClick={next} />}
            </nav>
          </header>
          {intro && <p>{intro}</p>}
          <div className="wm-row wm-meta">
            <div>
              <span>
                {t(
                  preparing
                    ? "memory.field.preparedCount"
                    : view.conversations
                      ? "memory.field.stats"
                      : "memory.field.rememberedCount",
                  {
                    count: view.count,
                    conversations: view.conversations,
                    insights: view.count === 1 ? "insight" : "insights",
                    chats: view.conversations === 1 ? "chat" : "chats"
                  }
                )}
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
            {!!directories.length && (
              <button type="button" className="wm-link" aria-expanded={dirs} onClick={() => showDirs(!dirs)}>
                <Folder size={15} />
                {t("memory.field.folders")}
                <small>{directories.length}</small>
                <ChevronDown size={13} />
              </button>
            )}
          </div>
          {dirs && <Folders rows={directories} actions={actions} />}
        </section>
      )}
      {book.refs.length ? (
        <div className="wm-workspace">
          <FieldReader
            layout={layout}
            refs={book.refs}
            id={id}
            cards={cards}
            busy={!active}
            computer={computer}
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
        <ProfileDrawer
          read={read}
          directories={directories}
          target={profile}
          select={setProfile}
          scope={scope}
          close={() => setProfile(undefined)}
          changed={changed}
        />
      )}
      {link && visible && (
        <SourceDrawer
          client={client}
          scope={scope}
          link={link}
          read={read}
          close={() => setLink(undefined)}
        />
      )}
      {remove && (
        <DeleteInsight
          card={remove}
          last={!computer && book.refs.length === 1 ? name : undefined}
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
        <FirstGuide
          project={view}
          card={active}
          close={dismiss}
          reveal={async () => {
            if ((await recheck(active)) && selectedId.current === active.id) highlight((n) => n + 1);
            dismiss();
          }}
        />
      )}
      {guide === "upgrade" && (
        <UpgradeGuide
          projects={projects}
          close={dismiss}
          browse={pick}
          open={(scope) => {
            clear();
            open(scope);
          }}
        />
      )}
    </>
  );
}
