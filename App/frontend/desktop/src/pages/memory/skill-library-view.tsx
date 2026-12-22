import { formatMessage, messageCatalogs, type MessageKey, type MessageValues } from "../../i18n/messages.js";
import {
  Component,
  createContext,
  useContext,
  useId,
  createRef,
  memo,
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
  type RefObject
} from "react";
import { ChevronRight, ChevronDown, ChevronUp, Copy, Ellipsis, Pencil, LoaderCircle } from "lucide-react";
import { SkillTabs, SkillFilter, fromMemmy, type TabOption } from "./skill-navigation.js";
import { skillSources, type SkillStatus, type SkillCounts } from "./skill-filters.js";
import { useTranslation } from "../../i18n/use-translation.js";
import { userTimeZone } from "../../lib/user-time-zone.js";
import { agentSourceLogoUrl, agentSourceDisplayName } from "../agent-source-logos.js";
import "./skill-library.css";
import { MemoryRefreshButton } from "./memory-refresh-button.js";
import { MemoryPagination } from "./memory-pagination.js";
import { MemoryStateBox } from "./memory-state-box.js";
import { MemoryDrawerDeleteAction } from "./memory-delete-action.js";
import { SkillBody, useBodyFit } from "./skill-original.js";
import { SkillTimeline, type SkillReader } from "./skill-sections.js";
import { SkillConversation } from "./skill-conversation.js";
import { Wand2, Search, X, RefreshCw } from "./memory-prototype-icons.js";

export interface Skill {
  instance: string;
  record: string;
  contentRevision?: number;
  permissionRevision?: number;
  source: string;
  name: string;
  state: "active" | "candidate" | "archived";
  title: [string, string];
  description: [string, string];
  time: string;
  created: string;
  pending: boolean;
  retryVersion?: string;
  setupIssue?: "failed" | "credit_uncertain";
  version?: string | null;
}
export type SkillGroup = { item: Skill; choices: Skill[]; openInstance?: string };
export interface Detail extends Skill {
  body: string;
  revision: number;
  language?: string;
  relatedCount: number;
  tasksEpoch?: number;
  historyEpoch?: number;
  historyCount: number;
  edited?: boolean;
  changed?: boolean;
  loadState?: "loading" | "failed";
}
type Selector = (item: Skill) => void;
type DetailTab = "body" | "tasks" | "versions" | "more";
type SourcesProps = { current: Detail; choices: Skill[]; select: Selector };
type DrawerProps = SourcesProps & {
  close: () => void;
  toggle: () => void;
  remove: () => Promise<void>;
  update: (body: string) => Promise<boolean>;
  revoked: boolean;
  busy: boolean;
  reader: SkillReader;
  readingTask: string;
  setReadingTask: (id: string) => void;
  updateCount: (field: "relatedCount" | "historyCount", count: number) => void;
};
interface ListProps {
  status: SkillStatus;
  counts: SkillCounts;
  chooseStatus: (status: SkillStatus) => void;
  records: SkillGroup[];
  search: string;
  filter: string;
  setSearch: (query: string) => void;
  setFilter: (source: string) => void;
  page: number;
  changePage: (page: number, search?: boolean) => void;
  open: Selector;
  picked?: Skill;
  refresh: () => Promise<void>;
  retry: () => void;
  available: string[];
  total: number;
  error?: string;
  recovering?: boolean;
  loading: boolean;
}

export function sourceName(source: string, english: boolean) {
  switch (source) {
    case "memmy":
    case "teach-mode":
    case "computer_history":
      return "Memmy";
    case "other":
      return copyText(Number(english), "memory.skills.library.others");
    default:
      return agentSourceDisplayName(source);
  }
}
const names = (source: string, l: number) => sourceName(source, !!l);
function copyText(language: number, key: MessageKey, values?: MessageValues) {
  return formatMessage(messageCatalogs[language ? "en-US" : "zh-CN"][key], values);
}
function useLocale() {
  return useTranslation().language === "zh-CN" ? 0 : 1;
}
function format(value: string, english: number, showYear = false) {
  const date = new Date(value),
    timeZone = userTimeZone();
  if (Number.isNaN(date.getTime())) return value;
  const time = date.toLocaleTimeString("en-GB", { timeZone, hour: "2-digit", minute: "2-digit" });
  if (english)
    return (
      date.toLocaleDateString("en-US", {
        timeZone,
        month: "short",
        day: "numeric",
        ...(showYear ? { year: "numeric" } : {})
      }) +
      ", " +
      time
    );
  const [year, month, day] = date.toLocaleDateString("sv-SE", { timeZone }).split("-").map(Number);
  return copyText(english, showYear ? "memory.skills.library.dateYear" : "memory.skills.library.date", {
    year: year!,
    month: month!,
    day: day!,
    time
  });
}
function Logo({ s, filter = false }: { s: string; filter?: boolean }) {
  const memmyIcon = fromMemmy(s);
  const url = agentSourceLogoUrl(memmyIcon ? "memmy" : s);
  const icon = <Ellipsis size={15} />;
  const base = filter ? "memory-source-filter__logo" : "sk-source-img";
  const tag = memmyIcon ? base + " " + base + "--memmy" : base;
  return url ? (
    <img alt="" className={tag} src={url} draggable={false} />
  ) : (
    <span className={"sk-svg sk-svg--" + s} aria-hidden="true">
      {icon}
    </span>
  );
}
function SourceIcon({ item, multiple }: { item: Skill; multiple: boolean }) {
  const logo = <Logo s={item.source} />;
  return multiple && item.state === "archived" ? (
    <span className="sk-paused-source" aria-hidden="true">
      {logo}
    </span>
  ) : (
    logo
  );
}
function sourceLabel(item: Skill, l: number) {
  return (
    names(item.source, l) + (item.state === "archived" ? copyText(l, "memory.skills.library.disabled") : "")
  );
}
function State({ item, choices = [] }: { item: Skill; choices?: Skill[] }) {
  const l = useLocale();
  const enabled = choices.filter((x) => x.state === "active").length;
  if (enabled > 0 && choices.some((x) => x.state === "archived")) {
    return (
      <span className="memory-pill memory-pill--skill-partial">
        {copyText(l, "memory.skills.library.partial", { enabled, total: choices.length })}
      </span>
    );
  }

  const state = enabled ? "active" : choices.some((x) => x.state === "candidate") ? "candidate" : item.state;
  return (
    <span className={"memory-pill memory-pill--skill-" + state}>
      {copyText(l, ("memory.skills.library." + state) as MessageKey)}
    </span>
  );
}
export const LearningContext = createContext<{
  inFlight: ReadonlyMap<string, string>;
  retry: (item: Skill) => void;
} | null>(null);

function Learning({ item, revoked = false }: { item: Skill; revoked?: boolean }) {
  const { t } = useTranslation();
  const l = useLocale();
  const learning = useContext(LearningContext);
  const busy =
    item.pending || (!!item.retryVersion && learning?.inFlight.get(item.instance) === item.retryVersion);
  const state = t(busy ? "memory.skills.learning" : "memory.skills.incomplete");
  return (
    <span className="sk-pending" data-phase={busy ? "learning" : "incomplete"}>
      <span
        role="status"
        data-reserve={t(busy ? "memory.skills.incomplete" : "memory.skills.learning")}
        aria-live="polite"
        aria-atomic="true"
      >
        {state}
      </span>
      <button
        type="button"
        className="sk-retry"
        disabled={busy || revoked || !item.retryVersion || !learning}
        aria-busy={busy}
        aria-label={busy ? state : t("memory.skills.retryLearning") + " · " + item.title[l]}
        onClick={(event) => {
          event.preventDefault();
          event.stopPropagation();
          if (!busy && !revoked) learning?.retry(item);
        }}
      >
        <RefreshCw size={13} aria-hidden="true" />
      </button>
    </span>
  );
}
const Card = memo(function Card({
  item,
  choices,
  openInstance,
  open,
  selected
}: SkillGroup & { open: Selector; selected: boolean }) {
  const l = useLocale();
  // The card stays bound to its representative. Opening the title can instead
  // select a live installation, but only within this group's readable choices.
  const target = choices.find((x) => x.instance === openInstance) ?? item;
  const logoKey = (x: Skill) => (fromMemmy(x.source) ? "memmy" : x.source);
  const logos = Array.from(new Set(choices.map(logoKey)), (source) => {
    const items = choices.filter((x) => logoKey(x) === source);
    return items.find((x) => x.state === "active") ?? items.find((x) => x.state === "candidate") ?? items[0]!;
  });
  return (
    <article
      className={"memory-card sk-card" + (selected ? " memory-card--selected" : "")}
      data-card={item.name}
    >
      <div className="memory-card__body">
        <div className="sk-row">
          <h4 className="memory-card__title">
            <button type="button" className="sk-open" onClick={() => open(target)}>
              {item.title[l]}
            </button>
          </h4>
          <State item={item} choices={choices} />
        </div>
        <div className="memory-card__summary">{item.description[l]}</div>
        <div className="memory-card__meta">
          <div className="sk-icons" aria-label={copyText(l, "memory.skills.library.sources")}>
            {logos.map((x) => (
              <button
                type="button"
                key={x.instance}
                data-source={x.source}
                className={fromMemmy(x.source) ? "sk-avatar sk-brand" : "sk-avatar"}
                onClick={() => open(x)}
                aria-label={
                  copyText(l, "memory.skills.library.openSource", { source: names(x.source, l) }) +
                  (x.state === "archived" ? copyText(l, "memory.skills.library.disabled") : "")
                }
              >
                <SourceIcon item={x} multiple={logos.length > 1} />
                {fromMemmy(x.source) && "Memmy"}
                <span className="sk-tip" aria-hidden="true">
                  {sourceLabel(x, l)}
                </span>
              </button>
            ))}
          </div>
          <i className="sk-rule" aria-hidden="true" />
          {(item.pending || item.setupIssue) && (
            <>
              <Learning item={item} />
              <i className="sk-sep" />
            </>
          )}
          <time dateTime={item.time.replace(" ", "T")}>
            {copyText(l, "memory.skills.library.updated")}
            {format(item.time, l)}
          </time>
          <span className="memory-card__tail">
            <ChevronRight size={15} />
          </span>
        </div>
      </div>
    </article>
  );
});

type Anchor = { scroll: Element; offset: number; cards: { node: Element; top: number }[] };
// Capture the actual scroll parent immediately before React changes the DOM.
// Waiting for a layout effect to measure both sides would lose the old position.
class SkillCards extends Component<
  Pick<ListProps, "page" | "records" | "open" | "picked">,
  object,
  Anchor | null
> {
  private list = createRef<HTMLDivElement>();
  getSnapshotBeforeUpdate(previous: Readonly<SkillCards["props"]>): Anchor | null {
    const list = this.list.current;
    if (!list || previous.records === this.props.records) return null;
    let scroll: Element | null = list.parentElement;
    while (scroll && !/auto|scroll|overlay/.test(getComputedStyle(scroll).overflowY))
      scroll = scroll.parentElement;
    scroll ??= document.scrollingElement;
    if (!scroll || !scroll.scrollTop) return null;
    if (previous.page !== this.props.page) return { scroll, cards: [], offset: scroll.scrollTop };
    const bounds =
      scroll === document.scrollingElement
        ? { top: 0, bottom: window.innerHeight }
        : scroll.getBoundingClientRect();
    const cards = Array.from(list.children).flatMap((node) => {
      const { top, bottom } = node.getBoundingClientRect();
      return top < bounds.bottom && bottom > bounds.top ? [{ node, top }] : [];
    });
    return { scroll, cards, offset: scroll.scrollTop };
  }
  componentDidUpdate(previous: Readonly<SkillCards["props"]>, _state: object, snapshot?: Anchor | null) {
    if (!snapshot) return;
    if (previous.page !== this.props.page) {
      snapshot.scroll.scrollTop = 0;
      return;
    }
    if (snapshot.scroll.scrollTop !== snapshot.offset) return;
    const card = snapshot.cards.find(({ node }) => node.isConnected);
    if (card) snapshot.scroll.scrollTop += card.node.getBoundingClientRect().top - card.top;
  }
  render() {
    const { records, open, picked } = this.props;
    return (
      <div className="memory-list" ref={this.list}>
        {records.map(({ item, choices, openInstance }) => (
          <Card
            key={item.instance}
            item={item}
            choices={choices}
            openInstance={openInstance}
            open={open}
            selected={choices.some((c) => c.instance === picked?.instance)}
          />
        ))}
      </div>
    );
  }
}

export function SkillList({
  status,
  counts,
  chooseStatus,
  records,
  search,
  filter,
  setSearch,
  setFilter,
  page,
  changePage,
  open,
  picked,
  refresh,
  retry,
  available,
  total,
  error,
  recovering,
  loading
}: ListProps) {
  const l = useLocale(),
    { t } = useTranslation();
  const id = useId();
  const pages = Math.ceil(total / 20);
  const latestOpen = useRef(open);
  useLayoutEffect(() => {
    latestOpen.current = open;
  }, [open]);
  const openCard = useCallback<Selector>((item) => latestOpen.current(item), []);
  const sources = skillSources.filter((s) => available.includes(s) || s === filter);
  return (
    <section className="memory-panel sk-page">
      <div className="memory-panel__header">
        <div className="memory-panel__header-main">
          <h3 className="memory-panel__title">
            <Wand2 size={18} className="text-text-ink/60" />
            {t("memory.skills.title")}
          </h3>
          <p className="memory-panel__subtitle">{t("memory.skills.intro")}</p>
        </div>
        <MemoryRefreshButton onClick={refresh} />
      </div>
      <div className="memory-toolbar">
        <div className="memory-source-search-control" data-skill-source={filter}>
          <label className="memory-search">
            <Search size={15} className="memory-search__icon" />
            <input
              type="search"
              value={search}
              autoComplete="off"
              placeholder={
                filter === "teach-mode" && window.innerWidth < 410
                  ? copyText(l, "memory.skills.library.shortSearch")
                  : l && window.innerWidth < 530
                    ? "Search skills"
                    : t("memory.skills.searchPurpose")
              }
              aria-label={copyText(l, "memory.skills.library.search")}
              className="memory-search__input"
              onChange={(e) => setSearch(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.nativeEvent.isComposing) changePage(1, true);
              }}
            />
          </label>
          <SkillFilter value={filter} apply={setFilter} Logo={Logo} sources={sources} />
        </div>
      </div>
      <SkillTabs<SkillStatus>
        id={id}
        group="status"
        label={t("memory.skills.library.statusTabs")}
        value={status}
        choose={chooseStatus}
        options={[
          ["all", t("memory.skills.library.any"), counts.all],
          [
            "resolving",
            t("memory.skills.library.candidate"),
            counts.resolving,
            false,
            t("memory.skills.library.shortCandidate")
          ],
          ["activated", t("memory.skills.library.active"), counts.activated],
          ["archived", t("memory.skills.library.archived"), counts.archived]
        ]}
      />
      <div role="tabpanel" id={id + "-panel"} aria-labelledby={id + "-" + status}>
        <span className="sr-only" aria-live="polite">
          {total}
          {copyText(l, "memory.skills.library.count")}
        </span>
        {error && (
          <div className="sk-page-error" role="alert">
            {error}
            <button type="button" className="memory-delete-cancel-button" onClick={retry}>
              {t("app.error.retry")}
            </button>
          </div>
        )}
        {loading ? (
          error ? null : (
            <MemoryStateBox message={t("common.loading")} />
          )
        ) : total > 0 ? (
          <>
            <SkillCards page={page} records={records} picked={picked} open={openCard} />
            <div className="sk-pager">
              {recovering && (
                <span className="sk-page-recovery" role="status" aria-label={t("common.loading")}>
                  <LoaderCircle size={14} />
                </span>
              )}
              <MemoryPagination
                deferPageChange
                data={{
                  page,
                  pageSize: 20,
                  total,
                  totalPages: pages,
                  hasPrev: page > 1,
                  hasNext: page < pages
                }}
                onPageChange={changePage}
              />
            </div>
          </>
        ) : (
          <div className="sk-empty">
            <MemoryStateBox
              message={
                filter || search || status !== "all"
                  ? copyText(l, "memory.skills.library.empty")
                  : t("memory.skills.empty")
              }
            />
            {(search || filter) && (
              <button
                type="button"
                className="memory-delete-cancel-button"
                onClick={() => {
                  setSearch("");
                  setFilter("");
                }}
              >
                {copyText(l, "memory.skills.library.clear")}
              </button>
            )}
          </div>
        )}
      </div>
    </section>
  );
}

function Sources({ current: x, choices, select }: SourcesProps) {
  const l = useLocale();
  return (
    <section className="sk-source-area">
      <div className="sk-provenance">
        <span className="sk-key">{copyText(l, "memory.skills.library.source")}</span>
        <div className="sk-switch" role="group" aria-label={copyText(l, "memory.skills.library.skillSource")}>
          {choices.map((other) => {
            const on = other.instance === x.instance;
            const installs = choices.filter((peer) => names(peer.source, l) === names(other.source, l));
            const number = installs.length > 1 ? " · " + (installs.indexOf(other) + 1) : "";
            return choices.length > 1 ? (
              <button
                key={other.instance}
                type="button"
                className="sk-source"
                aria-label={sourceLabel(other, l) + number}
                aria-pressed={on}
                onClick={(e) => {
                  e.currentTarget.focus({ preventScroll: true });
                  if (!on) select(other);
                }}
              >
                <SourceIcon item={other} multiple />
                <span>{names(other.source, l) + number}</span>
              </button>
            ) : (
              <span key={other.instance} className="sk-source sk-single" aria-current="true">
                <Logo s={other.source} />
                <span>{names(other.source, l)}</span>
              </span>
            );
          })}
        </div>
      </div>
    </section>
  );
}
function OriginDetails({ current: x }: { current: Detail }) {
  const { t } = useTranslation();
  const l = useLocale();
  const recorded = x.source === "teach-mode";
  const history = x.source === "computer_history";
  return (
    <>
      {(recorded || history) && (
        <div>
          <dt>{t("memory.skills.library.origin")}</dt>
          <dd>
            {t(
              recorded
                ? "memory.skills.library.recorded"
                : x.state === "candidate"
                  ? "memory.skills.library.inferred"
                  : x.edited
                    ? "memory.skills.library.edited"
                    : "memory.skills.library.unverified"
            )}
            {x.changed && <span className="sk-hint">{t("memory.skills.library.sourceChanged")}</span>}
          </dd>
        </div>
      )}
      {!recorded && !history && x.source !== "memmy" && (
        <div>
          <dt>{t("memory.skills.library.installedIn")}</dt>
          <dd>{t("memory.skills.library.installed", { source: names(x.source, l) })}</dd>
        </div>
      )}
      {x.version && (
        <div>
          <dt>{t("memory.skills.library.versionLabel")}</dt>
          <dd>{x.version}</dd>
        </div>
      )}
    </>
  );
}
function MoreInfo({ current }: { current: Detail }) {
  const l = useLocale();
  const [copy, setCopy] = useState("");
  const idRef = useRef<HTMLElement>(null);
  async function copyName() {
    let copied = false;
    try {
      await navigator.clipboard.writeText(current.name);
      copied = true;
    } catch {
      if (!idRef.current) return;
      const sel = window.getSelection();
      const range = document.createRange();
      range.selectNodeContents(idRef.current);
      sel?.removeAllRanges();
      sel?.addRange(range);
      try {
        copied = document.execCommand("copy");
      } catch {}
      if (copied) sel?.removeAllRanges();
    }
    setCopy(
      copied ? copyText(l, "memory.skills.library.copied") : copyText(l, "memory.skills.library.manualCopy")
    );
    setTimeout(() => setCopy(""), 1900);
  }
  return (
    <section className="sk-more">
      <dl>
        <div>
          <dt>{copyText(l, "memory.skills.library.identifier")}</dt>
          <dd>
            <code ref={idRef}>{current.name}</code>
            <button
              type="button"
              className="sk-copy"
              aria-label={copyText(l, "memory.skills.library.copyIdentifier")}
              onClick={copyName}
            >
              {copy ? <span role="status">{copy}</span> : <Copy size={13} />}
            </button>
          </dd>
        </div>
        <OriginDetails current={current} />
        <div>
          <dt>{copyText(l, "memory.skills.library.created")}</dt>
          <dd>{format(current.created, l, true)}</dd>
        </div>
        <div>
          <dt>{copyText(l, "memory.skills.library.updatedLabel")}</dt>
          <dd>{format(current.time, l, true)}</dd>
        </div>
      </dl>
    </section>
  );
}

type ReadingPosition = { node: Element; top: number };
type DrawerBodyProps = {
  tab: DetailTab;
  id: string;
  bodyRef: RefObject<HTMLDivElement | null>;
  item: Detail;
  children: React.ReactNode;
};

// The fixed header can gain a line when a missing purpose arrives. Preserve the
// position of the text on screen during a learning update.
class DrawerBody extends Component<DrawerBodyProps, object, ReadingPosition | null> {
  getSnapshotBeforeUpdate(previous: DrawerBodyProps): ReadingPosition | null {
    const { bodyRef, item } = this.props;
    const frame = bodyRef.current;
    if (
      !frame?.scrollTop ||
      previous.tab !== this.props.tab ||
      previous.item === item ||
      previous.item.instance !== item.instance ||
      previous.item.record !== item.record ||
      previous.item.body !== item.body
    )
      return null;
    const node = frame.querySelector(".sk-text:not([hidden]), .sk-extras:not([hidden])");
    return node && { node, top: node.getBoundingClientRect().top };
  }
  componentDidUpdate(_previous: DrawerBodyProps, _state: object, snapshot?: ReadingPosition | null) {
    const frame = this.props.bodyRef.current;
    if (frame && snapshot && frame.contains(snapshot.node)) {
      frame.scrollTop += snapshot.node.getBoundingClientRect().top - snapshot.top;
    }
  }
  render() {
    return (
      <div
        ref={this.props.bodyRef}
        className="memory-drawer__body"
        role="tabpanel"
        id={this.props.id + "-panel"}
        aria-labelledby={this.props.id + "-" + this.props.tab}
        tabIndex={0}
      >
        {this.props.children}
      </div>
    );
  }
}

export function Drawer({
  current,
  choices,
  select,
  close,
  revoked,
  toggle,
  remove,
  update,
  reader,
  readingTask,
  setReadingTask,
  updateCount,
  busy
}: DrawerProps) {
  const l = useLocale(),
    { t } = useTranslation(),
    x = current;
  const body = useRef<HTMLDivElement>(null),
    closeBtn = useRef<HTMLButtonElement>(null);
  const [editing, edit] = useState(false),
    [draft, setDraft] = useState("");
  const tabsId = useId();
  const [requested, setTab] = useState<DetailTab>("body");
  const positions = useRef<Partial<Record<DetailTab, number>>>({});
  const [full, setFull] = useState(false);
  const history = x.source === "computer_history",
    pending = x.state === "candidate";
  const blocked = revoked || !!x.loadState;
  const tabs: TabOption<DetailTab>[] = [["body", t("memory.skills.library.contentTab")]];
  if (x.relatedCount)
    tabs.push([
      "tasks",
      t("memory.skills.library.related"),
      x.relatedCount,
      blocked && requested !== "tasks",
      t("memory.skills.library.shortTasks")
    ]);
  if (x.historyCount)
    tabs.push([
      "versions",
      t("memory.skills.library.versions"),
      x.historyCount,
      blocked && requested !== "versions",
      t("memory.skills.library.shortVersions")
    ]);
  tabs.push([
    "more",
    t("memory.skills.library.more"),
    undefined,
    !!x.loadState,
    t("memory.skills.library.shortMore")
  ]);
  const tab = tabs.some(([key]) => key === requested) ? requested : "body";
  function switchTab(next: DetailTab) {
    if (tab === next) return;
    positions.current[tab] = body.current?.scrollTop ?? 0;
    setTab(next);
  }
  const selection = [x.instance, x.record, x.contentRevision, x.permissionRevision].join(":");
  const returnTo = useRef<{ top: number; link: HTMLButtonElement } | null>(null);
  const back = () => setReadingTask("");
  const formatTime = (value: string) => format(value, l, true);
  useLayoutEffect(() => {
    returnTo.current = null;
    edit(false);
    setDraft("");
    setFull(false);
    positions.current = {};
    setTab("body");
    if (body.current) body.current.scrollTop = 0;
    // A permission-only refresh must not discard an unsaved local draft.
  }, [x.instance, x.record, x.contentRevision]);
  useLayoutEffect(() => {
    if (readingTask || !returnTo.current || !body.current) return;
    const { top, link } = returnTo.current;
    body.current.scrollTop = top;
    (link.isConnected && !link.disabled ? link : closeBtn.current)?.focus({ preventScroll: true });
    returnTo.current = null;
  }, [readingTask]);
  const limit = useBodyFit(body, selection, editing, l, x.body, tab === "body");
  useLayoutEffect(() => {
    if (requested !== tab) setTab(tab);
    if (body.current) body.current.scrollTop = positions.current[tab] ?? 0;
  }, [tab, x.instance]);
  useLayoutEffect(() => {
    if (limit === null) setFull(false);
  }, [limit]);
  const preview = limit !== null && !full;
  const resetEditor = () => {
    edit(false);
    setFull(false);
    if (body.current) body.current.scrollTop = 0;
  };
  useLayoutEffect(() => {
    closeBtn.current?.focus({ preventScroll: true });
  }, []);
  useLayoutEffect(() => {
    if (editing) {
      const editor = body.current?.querySelector("textarea");
      editor?.focus({ preventScroll: true });
      if (editor && body.current)
        body.current.scrollTop +=
          editor.getBoundingClientRect().top - body.current.getBoundingClientRect().top - 12;
    }
  }, [editing]);
  return (
    <div className="memory-drawer-backdrop">
      <div
        aria-hidden="true"
        className="memory-drawer-backdrop__close"
        onClick={readingTask ? back : close}
      />
      <aside
        className="memory-drawer sk-detail sk-main"
        role="dialog"
        aria-modal="true"
        aria-labelledby="sk-title"
        inert={!!readingTask}
        aria-hidden={!!readingTask}
      >
        <header className="memory-drawer__header">
          <div className="sk-name">
            {choices.map((peer) => {
              const active = peer.instance === x.instance;
              const item = active ? x : peer;
              return (
                <div key={item.instance} className="sk-name-slot" aria-hidden={!active} inert={!active}>
                  <div className="sk-headerline">
                    <h4
                      className="memory-drawer__title"
                      id={active ? "sk-title" : undefined}
                      data-reserve={active ? undefined : item.title[l]}
                    >
                      {active && item.title[l]}
                    </h4>
                    <State item={item} />
                    {(item.pending || item.setupIssue) &&
                      (active ? (
                        <Learning item={item} revoked={blocked} />
                      ) : (
                        <span className="sk-pending sk-measure-phase">
                          <span role="status" data-reserve={t("memory.skills.incomplete")}>
                            {t("memory.skills.learning")}
                          </span>
                        </span>
                      ))}
                  </div>
                  <p data-reserve={active ? undefined : item.description[l]}>
                    {active && item.description[l]}
                  </p>
                </div>
              );
            })}
          </div>
          <button
            ref={closeBtn}
            className="memory-drawer__close"
            onClick={close}
            aria-label={copyText(l, "memory.skills.library.close")}
            type="button"
          >
            <X size={16} />
          </button>
        </header>
        <div className="sk-navigation">
          <Sources current={x} choices={choices} select={select} />
          <SkillTabs
            id={tabsId}
            group="detail"
            label={t("memory.skills.library.detailTabs")}
            options={tabs}
            value={tab}
            choose={switchTab}
          />
        </div>
        <DrawerBody bodyRef={body} item={x} tab={tab} id={tabsId}>
          {x.loadState ? (
            <div className="sk-read-status" role="status">
              {x.loadState === "loading" ? (
                t("common.loading")
              ) : (
                <>
                  {t("memory.detailUnavailable")}
                  <button type="button" onClick={() => select(x)}>
                    {t("app.error.retry")}
                  </button>
                </>
              )}
            </div>
          ) : (
            <>
              <section
                className="memory-detail-card sk-text"
                hidden={tab !== "body"}
                data-body={limit === null ? "fits" : preview ? "preview" : "open"}
              >
                <div className="sk-text-heading">
                  <h5>{copyText(l, "memory.skills.library.body")}</h5>
                  {x.language && (
                    <span className="sk-language">
                      {x.language === "zh"
                        ? copyText(l, "memory.skills.library.chinese")
                        : copyText(l, "memory.skills.library.english")}
                    </span>
                  )}
                  {history && !editing && (
                    <button
                      className="sk-edit"
                      type="button"
                      disabled={revoked || busy}
                      onClick={() => {
                        setDraft(x.body);
                        edit(true);
                      }}
                    >
                      <Pencil size={12} />
                      {t("common.edit")}
                    </button>
                  )}
                  {limit !== null && (
                    <button
                      className="sk-body-toggle"
                      type="button"
                      aria-expanded={!preview}
                      aria-controls="sk-skill-content"
                      onClick={() => {
                        if (!preview && body.current) body.current.scrollTop = 0;
                        setFull(preview);
                      }}
                    >
                      {t(preview ? "memory.skills.library.expandBody" : "memory.skills.library.collapseBody")}
                      {preview ? <ChevronDown size={14} aria-hidden /> : <ChevronUp size={14} aria-hidden />}
                    </button>
                  )}
                </div>
                {editing ? (
                  <form
                    onSubmit={async (e) => {
                      e.preventDefault();
                      if (!revoked && draft.trim()) {
                        if (await update(draft)) resetEditor();
                      }
                    }}
                  >
                    <textarea
                      aria-label={t("memory.skills.editBody")}
                      className="memory-skill-editor__body"
                      value={draft}
                      onChange={(e) => setDraft(e.target.value)}
                      maxLength={50000}
                    />
                    <div className="sk-hint">
                      {revoked ? copyText(l, "memory.skills.library.draft") : t("memory.skills.editHint")}
                    </div>
                    <div className="memory-skill-editor__actions">
                      <button
                        className="memory-skill-editor__button"
                        type="submit"
                        disabled={revoked || busy || !draft.trim()}
                      >
                        {t("common.save")}
                      </button>
                      <button
                        className="memory-skill-editor__button"
                        type="button"
                        onClick={() => {
                          resetEditor();
                          setDraft("");
                        }}
                      >
                        {t("common.cancel")}
                      </button>
                    </div>
                  </form>
                ) : (
                  <div
                    className="sk-reading"
                    id="sk-skill-content"
                    style={preview ? { maxHeight: limit } : undefined}
                  >
                    <SkillBody key={selection} language={x.language} text={x.body} />
                  </div>
                )}
              </section>
              <div key={selection} className="sk-extras" hidden={tab === "body"}>
                {x.relatedCount > 0 && (
                  <SkillTimeline
                    visible={tab === "tasks"}
                    key={"tasks-" + (x.tasksEpoch ?? 0)}
                    reader={reader}
                    total={x.relatedCount}
                    bodyRef={body}
                    onTotal={(n) => updateCount("relatedCount", n)}
                    formatTime={formatTime}
                    openTask={(id, link) => {
                      returnTo.current = { top: body.current?.scrollTop ?? 0, link };
                      setReadingTask(id);
                    }}
                  />
                )}
                {x.historyCount > 0 && (
                  <SkillTimeline
                    visible={tab === "versions"}
                    key={"versions-" + (x.historyEpoch ?? 0)}
                    reader={reader}
                    total={x.historyCount}
                    bodyRef={body}
                    onTotal={(n) => updateCount("historyCount", n)}
                    formatTime={formatTime}
                  />
                )}
                {tab === "more" && <MoreInfo current={x} />}
              </div>
            </>
          )}
        </DrawerBody>
        <div
          className="sk-actions"
          inert={blocked || editing || busy}
          aria-disabled={blocked || editing || busy}
        >
          <MemoryDrawerDeleteAction
            key={selection + x.state}
            confirmHint={t("memory.skills.confirmSourceDelete")}
            onDelete={remove}
            secondaryAction={
              <button
                type="button"
                className={"memory-delete-cancel-button sk-status-action" + (pending ? " sk-confirm" : "")}
                disabled={blocked || editing || busy}
                onClick={toggle}
              >
                {pending
                  ? copyText(l, "memory.skills.library.enable")
                  : t(x.state === "archived" ? "memory.skills.reactivate" : "memory.skills.archive")}
              </button>
            }
          />
        </div>
      </aside>
      {readingTask && (
        <SkillConversation
          key={readingTask}
          id={readingTask}
          reader={reader}
          back={back}
          formatTime={formatTime}
        />
      )}
    </div>
  );
}
