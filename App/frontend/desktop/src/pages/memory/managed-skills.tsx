import { createPortal } from "react-dom";
import { useState, useEffect, useLayoutEffect, useRef } from "react";
import { messageCatalogs } from "../../i18n/messages.js";
import { z } from "zod";
import type { GetMemoryOutput } from "@memmy/local-api-contracts";
import type { MemoryRuntimeClient } from "../../api/memory-runtime-client.js";
import { ApiRequestError } from "../../api/http.js";
import { useNotificationCenter } from "../../components/notification-center.js";
import { useTranslation } from "../../i18n/use-translation.js";
import { useAnalytics } from "../../analytics/use-analytics.js";
import {
  buildMemoryUiDeletedEvent,
  buildMemoryUiDetailOpenedEvent,
  buildMemoryUiPanelRefreshedEvent,
  buildMemoryUiSearchSubmittedEvent
} from "../../analytics/memory-ui-analytics.js";
import { usePanelLoad } from "./use-panel-load.js";
import { usePanelViewStatus } from "./panel-view-status.js";
import { usePanelPoll } from "./use-panel-poll.js";
import { usePanelVisible, usePanelReadGuard } from "./panel-visibility.js";
import { OTHER_MEMORY_SOURCE_AGENT } from "./memory-agent-filter.js";
import { clearMemoryPanelCache } from "./memory-panel-cache.js";
import type { MemoryReferenceOpenRequest } from "./memory-reference-tags.js";
import { toMemoryDetailErrorMessage } from "./memory-detail-error.js";
import {
  Drawer,
  SkillList,
  skillSources,
  sourceName,
  type Detail,
  type SkillGroup,
  type Skill
} from "./skill-library-view.js";

const pair = z.object({ "zh-CN": z.string().optional(), "en-US": z.string().optional() });
const choice = z.object({
  instance: z.string().min(1),
  record: z.string().min(1),
  name: z.string(),
  source: z.string(),
  status: z.enum(["resolving", "archived", "activated"]),
  version: z.string().nullish(),
  updatedAt: z.string(),
  createdAt: z.string(),
  pending: z.boolean(),
  displayTitle: pair,
  displayDescription: pair
});
const group = z.object({
  instance: z.string(),
  choices: z.array(choice),
  availableSources: z.array(z.string()).optional()
});
const detail = group.extend({
  historyCount: z.number().default(0),
  contentLanguage: z.string().nullish(),
  trigger: z.string().optional(),
  related: z.array(z.object({ title: z.string(), summary: z.string() })).catch([]),
  edited: z.boolean().optional(),
  sourceChanged: z.boolean().optional()
});
const versions = z.array(z.object({ id: z.string(), time: z.string(), label: z.string().nullish() }));
function display(x: z.infer<typeof choice>): Skill {
  const fallback = x.name.length <= 30 ? x.name : "";
  const title = x.displayTitle,
    description = x.displayDescription;
  return {
    ...x,
    state: x.status === "activated" ? "active" : x.status === "archived" ? "archived" : "candidate",
    time: x.updatedAt,
    created: x.createdAt,
    title: [
      title["zh-CN"] || title["en-US"] || fallback || messageCatalogs["zh-CN"]["memory.skills.title"],
      title["en-US"] || title["zh-CN"] || fallback || messageCatalogs["en-US"]["memory.skills.title"]
    ],
    description: [
      description["zh-CN"] || description["en-US"] || messageCatalogs["zh-CN"]["memory.skills.noDescription"],
      description["en-US"] || description["zh-CN"] || messageCatalogs["en-US"]["memory.skills.noDescription"]
    ]
  };
}
function readGroup(metadata: unknown): SkillGroup {
  const data = group.parse(metadata);
  const choices = data.choices.map(display);
  const item = choices.find((c) => c.instance === data.instance);
  if (!item) throw new Error("Invalid skill instance");
  return { item, choices };
}
type Opened = { item: Detail; choices: Skill[] };
function readDetail({ item }: GetMemoryOutput): Opened {
  const m = detail.parse(item.metadata),
    current = readGroup(m);
  if (current.item.record !== item.id) throw new Error("Invalid skill record");
  return {
    choices: current.choices,
    item: {
      ...current.item,
      body: item.body,
      revision: item.version,
      history: [],
      historyCount: m.historyCount,
      language: m.contentLanguage?.startsWith("zh") ? "zh" : m.contentLanguage?.startsWith("en") ? "en" : undefined,
      when: m.trigger,
      related: m.related,
      edited: m.edited,
      changed: m.sourceChanged
    }
  };
}
const tracking = { subPage: "skills", filterLayer: "Skill" } as const;

export function ManagedSkills({
  client,
  openRequest
}: {
  client: MemoryRuntimeClient;
  openRequest?: MemoryReferenceOpenRequest;
}) {
  const { t, language } = useTranslation();
  const { notify, dismiss } = useNotificationCenter();
  const { track } = useAnalytics();
  const visible = usePanelVisible(),
    canRead = usePanelReadGuard(client);
  const [list, setList] = useState<{ records: SkillGroup[]; total: number }>();
  const [available, setAvailable] = useState<string[]>([]);
  const [error, setError] = useState<string>();
  const [query, setQuery] = useState(""),
    [filter, setFilter] = useState(""),
    [page, setPage] = useState(1);
  const [opened, setOpened] = useState<Opened>(),
    [revoked, setRevoked] = useState(false);
  const [expanded, setExpanded] = useState(false),
    [version, setVersion] = useState(""),
    [more, setMore] = useState(false);
  const [busy, setBusy] = useState(false);
  const listing = useRef<AbortController | null>(null),
    reading = useRef<AbortController | null>(null),
    history = useRef<AbortController | null>(null);
  const checking = useRef<AbortController | null>(null);
  const mutating = useRef(false);
  const panel = useRef<HTMLDivElement>(null);
  const previousFocus = useRef<HTMLElement | null>(null);
  const current = opened?.item;
  const state = useRef(opened);
  state.current = opened;
  function report(e: unknown) {
    notify({
      variant: "warning",
      title: t("memory.detailUnavailable"),
      body: toMemoryDetailErrorMessage(e, t("memory.detailUnavailable")),
      autoDismissMs: 5000
    });
  }
  async function refresh(reason?: "search" | "refresh") {
    if (!canRead()) return;
    listing.current?.abort();
    const request = new AbortController();
    listing.current = request;
    if (reason === "refresh") client.refreshPanelView?.("Skill");
    try {
      const result = await client.listPanelItems(
        {
          layer: "Skill",
          page,
          ...(query.trim() ? { q: query.trim() } : {}),
          ...(filter === OTHER_MEMORY_SOURCE_AGENT
            ? { excludedSourceAgents: skillSources }
            : filter
              ? { sourceAgent: filter }
              : {})
        },
        request.signal
      );
      if (request.signal.aborted || !canRead()) return;
      if (result.page > 1 && (result.page - 1) * 20 >= result.total) {
        setPage(Math.max(1, Math.ceil(result.total / 20)));
        return;
      }
      const records = result.items.map((item) => readGroup(item.metadata));
      if (result.page !== page) setPage(result.page);
      const sources = group.safeParse(result.items[0]?.metadata).data?.availableSources;
      if (sources || (!filter && !query)) setAvailable(sources ?? []);
      setList({ records, total: result.total });
      setError(undefined);
      view.clear();
      if (reason)
        track(
          (reason === "search" ? buildMemoryUiSearchSubmittedEvent : buildMemoryUiPanelRefreshedEvent)({
            ...tracking,
            resultCount: result.total
          })
        );
    } catch (e) {
      if (request.signal.aborted || !canRead()) return;
      setError(toMemoryDetailErrorMessage(e, t("memory.detailUnavailable")));
      if (reason === "refresh") throw e;
    }
  }
  function invalidate() {
    listing.current?.abort();
    setList(undefined);
    setError(undefined);
  }
  const view = usePanelViewStatus(client, "Skill", invalidate, async () => {
    await Promise.all([refresh(), checkAccess()]);
  });
  const submit = usePanelLoad({
    query,
    identity: [client, page, filter],
    load: refresh,
    invalidate: () => listing.current?.abort()
  });
  function stopReading() {
    reading.current?.abort();
    checking.current?.abort();
    history.current?.abort();
  }
  function close() {
    stopReading();
    const restore = previousFocus.current;
    previousFocus.current = null;
    if (restore?.isConnected) queueMicrotask(() => restore.focus({ preventScroll: true }));
    setOpened(undefined);
    setRevoked(false);
    setExpanded(false);
    setVersion("");
    setMore(false);
  }
  useLayoutEffect(() => {
    close();
    setAvailable([]);
    setBusy(false);
    mutating.current = false;
    return () => {
      stopReading();
      listing.current?.abort();
    };
  }, [client]);
  useLayoutEffect(() => {
    if (!visible) stopReading();
  }, [visible]);
  useEffect(() => {
    if (!current || !visible) return;
    const escape = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing) return;
      if (event.key === "Escape") close();
      if (event.key === "Tab") {
        const elements = Array.from(
          document.querySelectorAll<HTMLElement>(
            ".sk-detail button:enabled, .sk-detail textarea, .memmy-notification button"
          )
        ).filter((element) => !element.closest("[inert]"));
        const position = elements.findIndex((element) => element === document.activeElement);
        if (elements.length && (position < 0 || (event.shiftKey ? position === 0 : position === elements.length - 1))) {
          event.preventDefault();
          elements[event.shiftKey ? elements.length - 1 : 0]?.focus();
        }
      }
    };
    window.addEventListener("keydown", escape);
    return () => window.removeEventListener("keydown", escape);
  }, [current?.instance, visible]);
  function resource(id: string, part: string, signal?: AbortSignal) {
    return client.getPanelMemory!("skill-view:" + id + ":" + part, signal);
  }
  async function open(id: string, afterChange = false) {
    if (!canRead() || (!afterChange && mutating.current)) return;
    stopReading();
    const request = new AbortController();
    reading.current = request;
    try {
      const next = readDetail(await resource(id, "detail", request.signal));
      if (!canRead() || request.signal.aborted) return;
      setRevoked(false);
      if (!afterChange) {
        if (!state.current && document.activeElement instanceof HTMLElement)
          previousFocus.current = document.activeElement;
        setExpanded(false);
        setMore(false);
        setVersion("");
        track(buildMemoryUiDetailOpenedEvent(tracking));
      } else if (state.current?.item.instance === next.item.instance) next.item.history = state.current.item.history;
      setOpened(next);
    } catch (e) {
      if (!request.signal.aborted && canRead()) report(e);
    }
  }
  useEffect(() => {
    if (openRequest) void open(openRequest.id);
  }, [openRequest?.requestId, client]);
  // Only a confirmed loss of access freezes the existing reading session. It is never put in the list cache.
  async function checkAccess() {
    const old = state.current;
    if (!old || !canRead() || mutating.current) return;
    checking.current?.abort();
    const request = new AbortController();
    checking.current = request;
    const valid = () => !request.signal.aborted && canRead() && state.current?.item.instance === old.item.instance;
    let peers: Skill[];
    try {
      const result = await resource(old.item.instance, "access", request.signal);
      if (!valid()) return;
      peers = group.parse(result.item.metadata).choices.map(display);
    } catch (e) {
      if (!valid() || !(e instanceof ApiRequestError) || ![403, 404].includes(e.status)) return;
      peers = [];
    }
    const latest = peers.find((c) => c.instance === old.item.instance);
    if (!latest) {
      history.current?.abort();
      if (!revoked) {
        setRevoked(true);
        client.resetPanelView?.("Skill");
        void refresh();
      }
      peers = [old.item, ...peers];
    } else if (revoked) {
      setRevoked(false);
      client.resetPanelView?.("Skill");
      void refresh();
    }
    if (JSON.stringify(peers) !== JSON.stringify(old.choices)) {
      setOpened((prev) =>
        prev && prev.item.instance === old.item.instance
          ? {
              choices: peers,
              item:
                latest && latest.record === prev.item.record && latest.time === prev.item.time
                  ? { ...prev.item, ...latest }
                  : prev.item
            }
          : prev
      );
    }
  }
  usePanelPoll(!!current, checkAccess, 3000);
  usePanelPoll(
    !!list?.records.some((g) => g.choices.some((c) => c.pending)),
    async () => {
      client.resetPanelView?.("Skill");
      await refresh();
    },
    10000
  );
  const hasPeer = (opened?.choices.length ?? 0) > 1;
  useEffect(() => {
    if (!revoked || !current) return;
    const id = notify({
      variant: "info",
      placement: "bottom-left",
      title: t(hasPeer ? "memory.skills.changedTitle" : "memory.skills.unavailableTitle"),
      body: hasPeer
        ? t("memory.skills.changedBody", { source: sourceName(current.source, language === "en-US") })
        : t("memory.skills.unavailableBody")
    });
    return () => dismiss(id);
  }, [revoked, current?.instance, language, notify, dismiss]);
  async function readHistory(id?: string) {
    history.current?.abort();
    if (!current || revoked || !canRead()) return;
    const request = new AbortController();
    history.current = request;
    try {
      const { item } = await resource(current.instance, id ? "version:" + id : "history", request.signal);
      if (!canRead() || request.signal.aborted || item.id !== current.record) return;
      const data = id
        ? current.history.map((v) => (v.id === id ? { ...v, body: item.body } : v))
        : versions.parse(item.metadata.history);
      setOpened((prev) =>
        prev?.item.instance === current.instance
          ? { ...prev, item: { ...prev.item, history: data, historyCount: data.length } }
          : prev
      );
      if (id) setVersion(id);
      else setExpanded(true);
    } catch (e) {
      if (!request.signal.aborted && canRead()) {
        report(e);
        void checkAccess();
      }
    }
  }
  async function change(action: "archive" | "reactivate" | "approve" | "delete" | "edit", body?: string) {
    if (!canRead() || !current || revoked || mutating.current) return false;
    const x = current;
    checking.current?.abort();
    mutating.current = true;
    setBusy(true);
    try {
      const access = await resource(x.instance, "access");
      const latest = readGroup(access.item.metadata).item;
      if (!canRead() || state.current?.item.instance !== x.instance) return false;
      if (latest.record !== x.record || latest.state !== x.state || latest.time !== x.time)
        throw new Error(t("memory.detailUnavailable"));
      if (x.source === "teach-mode" && (action === "archive" || action === "reactivate" || action === "delete")) {
        await client.manageRecordedSkill!(x.instance, action);
      } else if (action === "delete") await client.deleteMemory(x.record);
      else if (action === "archive") await client.archiveSkill!(x.record);
      else if (action === "reactivate") await client.reactivateSkill!(x.record);
      else if (action === "approve") await client.approveObservedSkill!(x.record);
      else if (action === "edit" && body)
        await client.updateObservedSkill!(x.record, { body, expectedVersion: x.revision });
      clearMemoryPanelCache();
      client.resetPanelView?.("Skill");
      if (!canRead()) return false;
      if (state.current?.item.instance === x.instance) {
        if (action === "delete") {
          close();
          track(buildMemoryUiDeletedEvent(tracking));
        } else await open(x.instance, true);
      }
      await refresh();
      return true;
    } catch (e) {
      if (canRead()) report(e);
      return false;
    } finally {
      mutating.current = false;
      if (canRead()) setBusy(false);
    }
  }
  const dialog = opened && current && (
    <div className="sk-frame" lang={language} style={!visible ? { display: "none" } : undefined}>
      <Drawer
        key={current.instance}
        current={current}
        choices={opened.choices}
        select={(s) => void open(s.instance)}
        close={close}
        revoked={revoked}
        busy={busy}
        toggle={() =>
          void change(
            current.state === "candidate" ? "approve" : current.state === "archived" ? "reactivate" : "archive"
          )
        }
        remove={async () => {
          await change("delete");
        }}
        update={(body) => change("edit", body)}
        expanded={expanded}
        onExpand={(on) => {
          if (on) void readHistory();
          else {
            history.current?.abort();
            setExpanded(false);
            setVersion("");
          }
        }}
        version={version}
        onVersion={(id) => {
          if (id) void readHistory(id);
          else {
            history.current?.abort();
            setVersion("");
          }
        }}
        more={more}
        onMore={setMore}
      />
    </div>
  );
  // Escape the scrolling panel's stacking context, including the sidebar resize handle.
  const shell = panel.current?.closest(".sidebar-shell");
  return (
    <div className="sk-frame" ref={panel} lang={language}>
      <SkillList
        records={list?.records ?? []}
        search={query}
        filter={filter}
        setSearch={(q) => {
          setQuery(q);
          setPage(1);
        }}
        setFilter={(s) => {
          setFilter(s);
          setPage(1);
        }}
        page={page}
        changePage={(n) => {
          if (n === page) void submit(() => refresh("search"));
          else setPage(n);
        }}
        open={(x) => void open(x.instance)}
        picked={current}
        refresh={() => refresh("refresh")}
        available={available}
        total={list?.total ?? 0}
        error={error}
        loading={!list}
      />
      {shell && dialog ? createPortal(dialog, shell) : dialog}
    </div>
  );
}
