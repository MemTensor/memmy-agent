import { SkillPageTiming } from "../../api/skill-page-timing.js";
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
import { skillScope, useSkillCounts, type SkillStatus } from "./skill-filters.js";
import { memmyGroup } from "./skill-navigation.js";
import { clearMemoryPanelCache } from "./memory-panel-cache.js";
import type { MemoryReferenceOpenRequest } from "./memory-reference-tags.js";
import { toMemoryDetailErrorMessage } from "./memory-detail-error.js";
import {
  Drawer,
  LearningContext,
  SkillList,
  sourceName,
  type Detail,
  type SkillGroup,
  type Skill
} from "./skill-library-view.js";

const pair = z.object({ "zh-CN": z.string().optional(), "en-US": z.string().optional() });
const choice = z.object({
  instance: z.string().min(1),
  record: z.string().min(1),
  contentRevision: z.number().optional(),
  permissionRevision: z.number().optional(),
  name: z.string(),
  source: z.string(),
  status: z.enum(["resolving", "archived", "activated"]),
  version: z.string().nullish(),
  updatedAt: z.string(),
  createdAt: z.string(),
  pending: z.boolean(),
  retryVersion: z.string().optional(),
  setupIssue: z.enum(["failed", "credit_uncertain"]).optional(),
  fallbackLabel: z.string().optional(),
  displayTitle: pair,
  displayDescription: pair
});
const group = z.object({
  instance: z.string(),
  openInstance: z.string().optional(),
  choices: z.array(choice),
  availableSources: z.array(z.string()).optional()
});
const detail = group.extend({
  historyCount: z.number().default(0),
  contentLanguage: z.string().nullish(),
  relatedCount: z.number().int().nonnegative().default(0),
  edited: z.boolean().optional(),
  sourceChanged: z.boolean().optional()
});
function matchesDetail(a: Skill, b: Skill) {
  return (
    a.instance === b.instance &&
    a.record === b.record &&
    a.contentRevision === b.contentRevision &&
    a.permissionRevision === b.permissionRevision
  );
}
function display(x: z.infer<typeof choice>): Skill {
  const readable = (value?: string) => (value && !/·\s*[0-9A-F]{4,64}\s*$/i.test(value) ? value : undefined);
  const product = readable(x.fallbackLabel)?.trim();
  const fallback = (english: boolean) =>
    product &&
    !/[_/\\]|^[a-f0-9]{4,}$|^[a-z0-9]+(?:-[a-z0-9]+)+$|技能接入中|技能学习中|Setting up skill|Learning in progress/i.test(
      product
    )
      ? product
      : sourceName(x.source, english);
  const title = { "zh-CN": readable(x.displayTitle["zh-CN"]), "en-US": readable(x.displayTitle["en-US"]) };
  const description = x.displayDescription;
  return {
    ...x,
    state: x.status === "activated" ? "active" : x.status === "archived" ? "archived" : "candidate",
    time: x.updatedAt,
    created: x.createdAt,
    title: [title["zh-CN"] || fallback(false), title["en-US"] || fallback(true)],
    description: [
      description["zh-CN"] || messageCatalogs["zh-CN"]["memory.skills.noDescription"],
      description["en-US"] || messageCatalogs["en-US"]["memory.skills.noDescription"]
    ]
  };
}
function readGroup(metadata: unknown): SkillGroup {
  const data = group.parse(metadata);
  const choices = data.choices.map(display);
  const item = choices.find((c) => c.instance === data.instance);
  if (!item) throw new Error("Invalid skill instance");
  return { item, choices, openInstance: data.openInstance };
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
      historyCount: m.historyCount,
      language: m.contentLanguage?.startsWith("zh")
        ? "zh"
        : m.contentLanguage?.startsWith("en")
          ? "en"
          : undefined,
      relatedCount: m.relatedCount,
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
  const [list, setList] = useState<{
    records: SkillGroup[];
    timing: SkillPageTiming;
    total: number;
    page: number;
    query: string;
    filter: string;
    status: SkillStatus;
  }>();
  const [recovering, setRecovering] = useState(false);
  const requestedPage = useRef(1);
  const firstChange = useRef(true);
  const activeTiming = useRef<SkillPageTiming | undefined>(undefined);
  useLayoutEffect(() => {
    if (list && activeTiming.current === list.timing) list.timing.committed(list.page);
  }, [list]);
  const lastItems = useRef<unknown>(null);
  const [available, setAvailable] = useState<string[]>([]);
  const [error, setError] = useState<string>();
  const [query, setQuery] = useState(""),
    [filter, setFilter] = useState("");
  const [status, setStatus] = useState<SkillStatus>("all");
  const scope = skillScope(query, filter, available);
  const totals = useSkillCounts(client, scope, filter, visible);
  const [opened, setOpened] = useState<Opened>(),
    [revoked, setRevoked] = useState(false);
  const [readingTask, setReadingTask] = useState("");
  const extraEpoch = useRef(0);
  const [busy, setBusy] = useState(false);
  const listing = useRef<AbortController | null>(null),
    reading = useRef<AbortController | null>(null);
  const checking = useRef<AbortController | null>(null);
  const mutating = useRef<symbol | null>(null);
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
  async function refresh(reason?: "search" | "refresh" | "poll", click?: SkillPageTiming) {
    if (!canRead()) return;
    if (
      reason === "poll" &&
      (listing.current ||
        !list ||
        error ||
        mutating.current ||
        query !== list.query ||
        filter !== list.filter ||
        status !== list.status)
    )
      return;
    activeTiming.current?.end("superseded");
    listing.current?.abort();
    const action =
      reason === "poll"
        ? "check"
        : (reason ??
          (!list
            ? "initial"
            : query !== list.query
              ? "search"
              : filter !== list.filter || status !== list.status
                ? "filter"
                : error
                  ? "retry"
                  : "update"));
    const timing = click ?? new SkillPageTiming(action, list?.page ?? 0, requestedPage.current);
    activeTiming.current = timing;
    const request = new AbortController();
    listing.current = request;
    const page = requestedPage.current;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = () => {
      if (request.signal.aborted) timing.end("cancelled");
      clearTimeout(timer);
      if (listing.current !== request) return;
      listing.current = null;
      setRecovering(false);
    };
    request.signal.addEventListener("abort", finish, { once: true });
    if (reason !== "poll") setError(undefined);
    if (reason === "refresh") client.refreshPanelView?.("Skill");
    try {
      timing.submit();
      const result = await client.listPanelItems(
        {
          ...scope,
          page,
          ...(status !== "all" ? { status } : {})
        },
        request.signal,
        {
          timing,
          recovering() {
            timing.recovered = true;
            timer = setTimeout(() => {
              if (!request.signal.aborted && canRead()) setRecovering(true);
            }, 201);
          },
          invalidate(reason) {
            if (request.signal.aborted || !canRead()) return;
            clearList();
            stopReading();
            if (reason === "scope") close();
            else void checkAccess(true);
          }
        }
      );
      timing.received();
      if (request.signal.aborted || !canRead()) return timing.end("cancelled");
      const sources = group.safeParse(result.items[0]?.metadata).data?.availableSources;
      if (sources) {
        setAvailable(sources);
        // A new installation can appear between enumerating sources and querying
        // the union. Never publish the page under an incomplete exclusion list.
        if (
          filter === memmyGroup &&
          JSON.stringify(skillScope(query, filter, sources)) !== JSON.stringify(scope)
        )
          return timing.end("superseded");
      }
      if (result.page > 1 && (result.page - 1) * 20 >= result.total) {
        requestedPage.current = Math.max(1, Math.ceil(result.total / 20));
        return void refresh();
      }
      if (reason === "poll" && lastItems.current === result.items && result.total === list?.total)
        return timing.end("completed", result.page);
      lastItems.current = result.items;
      const records = result.items.map((item) => readGroup(item.metadata));
      requestedPage.current = result.page;
      const membership = (items: SkillGroup[]) =>
        JSON.stringify(items.map((r) => r.choices.map((c) => [c.instance, c.state, c.permissionRevision])));
      const changed =
        list &&
        list.filter === filter &&
        list.query === query &&
        list.page === result.page &&
        list.status === status &&
        membership(list.records) !== membership(records);
      totals.update(
        status,
        result.total,
        !!changed ||
          reason === "refresh" ||
          mutating.current !== null ||
          (!!sources && JSON.stringify([...sources].sort()) !== JSON.stringify([...available].sort()))
      );
      setList((old) => {
        const prior = new Map(old?.records.map((r) => [r.item.instance, r]));
        const stable = records.map((r) => {
          const prev = prior.get(r.item.instance);
          return prev &&
            prev.openInstance === r.openInstance &&
            JSON.stringify(prev.choices) === JSON.stringify(r.choices)
            ? prev
            : r;
        });
        return { records: stable, page: result.page, total: result.total, query, filter, status, timing };
      });
      setError(undefined);
      view.clear();
      if (reason && reason !== "poll")
        track(
          (reason === "search" ? buildMemoryUiSearchSubmittedEvent : buildMemoryUiPanelRefreshedEvent)({
            ...tracking,
            resultCount: result.total
          })
        );
    } catch (e) {
      if (request.signal.aborted || !canRead() || (e instanceof Error && e.name === "AbortError"))
        return timing.end("cancelled");
      timing.end("failed");
      if (e instanceof ApiRequestError && [401, 403, 404].includes(e.status)) clearList();
      setError(t("memory.skills.pageError"));
      if (reason === "refresh") throw e;
    } finally {
      request.signal.removeEventListener("abort", finish);
      finish();
    }
  }
  function clearList() {
    lastItems.current = null;
    totals.reset();
    setList(undefined);
    setAvailable([]);
    setError(undefined);
  }
  function invalidate() {
    listing.current?.abort();
    stopReading();
    clearList();
  }
  const view = usePanelViewStatus(
    client,
    "Skill",
    invalidate,
    async () => {
      await Promise.all([refresh(), checkAccess(true)]);
    },
    {
      run: () => refresh("poll"),
      interval: list?.records.some((g) => g.choices.some((c) => c.pending)) || query ? 3000 : 10000
    }
  );
  const submit = usePanelLoad({
    query,
    identity: [client, filter, status, JSON.stringify(scope.excludedSourceAgents)],
    load: refresh,
    invalidate: () => listing.current?.abort()
  });
  function stopReading() {
    reading.current?.abort();
    checking.current?.abort();
    extraEpoch.current++;
  }
  function close() {
    stopReading();
    const restore = previousFocus.current;
    previousFocus.current = null;
    if (restore?.isConnected) queueMicrotask(() => restore.focus({ preventScroll: true }));
    setOpened(undefined);
    setRevoked(false);
    setReadingTask("");
  }
  useLayoutEffect(() => {
    close();
    firstChange.current = true;
    requestedPage.current = 1;
    clearList();
    setBusy(false);
    mutating.current = null;
    return () => {
      mutating.current = null;
      stopReading();
      activeTiming.current?.end("cancelled");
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
      if (event.key === "Escape") {
        if (readingTask) setReadingTask("");
        else close();
      }
      if (event.key === "Tab") {
        const elements = Array.from(
          document.querySelectorAll<HTMLElement>(
            readingTask
              ? ".sk-full-task button:enabled"
              : ".sk-detail button:enabled:not([tabindex='-1']), .sk-detail [role=tabpanel], .sk-detail textarea, .memmy-notification button"
          )
        ).filter((element) => !element.closest("[inert], [hidden]"));
        const position = elements.findIndex((element) => element === document.activeElement);
        if (
          elements.length &&
          (position < 0 || (event.shiftKey ? position === 0 : position === elements.length - 1))
        ) {
          event.preventDefault();
          elements[event.shiftKey ? elements.length - 1 : 0]?.focus();
        }
      }
    };
    window.addEventListener("keydown", escape);
    return () => window.removeEventListener("keydown", escape);
  }, [current?.instance, visible, readingTask]);
  function resource(id: string, part: string, signal?: AbortSignal) {
    return client.getPanelMemory!("skill-view:" + id + ":" + part, signal);
  }
  async function open(id: string, afterChange = false) {
    if (!canRead() || (!afterChange && mutating.current)) return;
    const old = state.current;
    const selected = old?.choices.find((x) => x.instance === id);
    if (old && !afterChange && old.item.instance === id && !old.item.loadState) return;
    stopReading();
    const request = new AbortController();
    reading.current = request;
    if (!afterChange && !old && document.activeElement instanceof HTMLElement)
      previousFocus.current = document.activeElement;
    if (old && selected && !afterChange) {
      setReadingTask("");
      setRevoked(false);
      setOpened({
        choices: revoked ? old.choices.filter((x) => x.instance !== old.item.instance) : old.choices,
        item: { ...selected, body: "", revision: 0, relatedCount: 0, historyCount: 0, loadState: "loading" }
      });
    }
    try {
      const next = readDetail(await resource(id, "detail", request.signal));
      if (!canRead() || request.signal.aborted) return;
      if (next.item.instance !== id && (selected || next.item.record !== id))
        throw new Error("Mismatched skill");
      setRevoked(false);
      if (!afterChange) track(buildMemoryUiDetailOpenedEvent(tracking));
      if (old && !matchesDetail(old.item, next.item)) setReadingTask("");
      setOpened(next);
    } catch (e) {
      if (request.signal.aborted || !canRead()) return;
      if (selected && !afterChange) {
        setOpened((prev) =>
          prev && prev.item.instance === id ? { ...prev, item: { ...prev.item, loadState: "failed" } } : prev
        );
      } else report(e);
    }
  }
  useEffect(() => {
    if (openRequest) void open(openRequest.id);
  }, [openRequest?.requestId, client]);
  // Only a confirmed loss of access freezes the existing reading session. It is never put in the list cache.
  async function checkAccess(reloading = false, missing?: { part: string; signal: AbortSignal }) {
    const old = state.current;
    if (!old || !canRead() || mutating.current) return;
    if (old.item.loadState) {
      if (old.item.loadState === "loading" && reading.current?.signal.aborted) await open(old.item.instance);
      return;
    }
    checking.current?.abort();
    const request = new AbortController();
    checking.current = request;
    const valid = () =>
      !request.signal.aborted &&
      !missing?.signal.aborted &&
      canRead() &&
      !!state.current &&
      matchesDetail(state.current.item, old.item);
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
      extraEpoch.current++;
      if (!revoked) {
        setRevoked(true);
        if (!reloading) {
          clearList();
          client.resetPanelView?.("Skill");
          void refresh();
        }
      }
      peers = [old.item, ...peers];
    } else if (revoked) {
      if (matchesDetail(latest, old.item)) setRevoked(false);
      if (!reloading) {
        client.resetPanelView?.("Skill");
        void refresh();
      }
    }
    if (latest && !matchesDetail(latest, old.item)) {
      await open(old.item.instance, true);
      return;
    }
    if (latest && missing) {
      // A removed child does not revoke the parent. Drop only that section's
      // snapshot, keeping the other section and any draft in this drawer.
      try {
        const fresh = readDetail(await resource(latest.instance, "detail", request.signal)).item;
        if (!valid() || !matchesDetail(fresh, old.item)) return;
        const history = /^(history|version:)/.test(missing.part);
        if (!history) setReadingTask("");
        setOpened((prev) =>
          prev && matchesDetail(prev.item, fresh)
            ? {
                choices: peers,
                item: history
                  ? {
                      ...prev.item,
                      historyCount: fresh.historyCount,
                      historyEpoch: (prev.item.historyEpoch ?? 0) + 1
                    }
                  : {
                      ...prev.item,
                      relatedCount: fresh.relatedCount,
                      tasksEpoch: (prev.item.tasksEpoch ?? 0) + 1
                    }
              }
            : prev
        );
      } catch {
        // The failed read keeps its local retry control.
      }
      return;
    }
    if (JSON.stringify(peers) !== JSON.stringify(old.choices)) {
      setOpened((prev) =>
        prev && prev.item.instance === old.item.instance
          ? {
              choices: peers,
              item: latest && matchesDetail(latest, prev.item) ? { ...prev.item, ...latest } : prev.item
            }
          : prev
      );
    }
  }
  usePanelPoll(!!current, checkAccess, 3000);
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
  async function readSection(part: string, signal: AbortSignal) {
    const epoch = extraEpoch.current;
    const valid = () =>
      !signal.aborted &&
      epoch === extraEpoch.current &&
      canRead() &&
      !!current &&
      !!state.current &&
      matchesDetail(current, state.current.item);
    if (!current || current.loadState || revoked || !valid()) throw new Error("Skill read cancelled");
    try {
      const { item } = await resource(current.instance, part, signal);
      if (!valid()) throw new Error("Skill read cancelled");
      if (item.id !== current.record || !matchesDetail(readGroup(item.metadata).item, current)) {
        void checkAccess();
        throw new Error("Stale skill response");
      }
      return item;
    } catch (e) {
      if (valid() && e instanceof ApiRequestError && [403, 404].includes(e.status))
        void checkAccess(false, { part, signal });
      throw e;
    }
  }
  function updateCount(field: "historyCount" | "relatedCount", count: number) {
    setOpened((prev) =>
      prev && current && matchesDetail(prev.item, current) && prev.item[field] !== count
        ? { ...prev, item: { ...prev.item, [field]: count } }
        : prev
    );
  }
  async function change(action: "archive" | "reactivate" | "approve" | "delete" | "edit", body?: string) {
    if (!canRead() || !current || current.loadState || revoked || mutating.current) return false;
    const x = current;
    checking.current?.abort();
    const operation = Symbol();
    mutating.current = operation;
    setBusy(true);
    try {
      const access = await resource(x.instance, "access");
      const latest = readGroup(access.item.metadata).item;
      if (!canRead() || state.current?.item.instance !== x.instance) return false;
      if (!matchesDetail(latest, x) || latest.state !== x.state || latest.time !== x.time)
        throw new Error(t("memory.detailUnavailable"));
      if (
        x.source === "teach-mode" &&
        (action === "archive" || action === "reactivate" || action === "delete")
      ) {
        await client.manageRecordedSkill!(x.instance, action);
      } else if (action === "delete") await client.deleteMemory(x.record);
      else if (action === "archive") await client.archiveSkill!(x.record);
      else if (action === "reactivate") await client.reactivateSkill!(x.record);
      else if (action === "approve") await client.approveObservedSkill!(x.record);
      else if (action === "edit" && body)
        await client.updateObservedSkill!(x.record, { body, expectedVersion: x.revision });
      clearMemoryPanelCache();
      if (action === "delete") client.resetPanelView?.("Skill");
      if (!canRead()) return false;
      if (state.current?.item.instance === x.instance) {
        if (action === "delete") {
          close();
          track(buildMemoryUiDeletedEvent(tracking));
        } else await open(x.instance, true);
      }
      // Filters can change during the write, and the client can change during the detail read.
      if (!canRead()) return false;
      await submit();
      return true;
    } catch (e) {
      if (canRead()) report(e);
      return false;
    } finally {
      // A retained page may be hidden, but only the operation that acquired the lock can release it.
      if (mutating.current === operation) {
        mutating.current = null;
        setBusy(false);
      }
    }
  }
  const requests = useRef(new Map<string, string>());
  const [inFlight, setInFlight] = useState<ReadonlyMap<string, string>>(new Map());
  useLayoutEffect(() => {
    setInFlight(new Map());
    return () => requests.current.clear();
  }, [client]);
  async function retry(item: Skill) {
    const { instance, retryVersion: version } = item;
    if (!canRead() || !version || !client.retrySkillLearning || requests.current.has(instance)) return;
    const operationId = crypto.randomUUID();
    const input = { instance, version, operationId };
    requests.current.set(instance, operationId);
    setInFlight((old) => new Map(old).set(instance, version));
    const valid = () => canRead() && requests.current.get(instance) === operationId;
    try {
      // A timeout can follow a successful submission. Only look up this receipt.
      const lookup = () => client.retrySkillLearning!({ ...input, checkOnly: true });
      const result = await client.retrySkillLearning(input).catch(lookup);
      if (!valid() || result.status === "declined") return;
      const { item: response } = await resource(instance, "access");
      const next = readGroup(response.metadata).choices.find((x) => x.instance === instance);
      if (!valid() || !next || !matchesDetail(next, item) || next.time !== item.time) return;
      // Merge presentation only. A concurrent archive or a switch to another
      // installation must not be rolled back by an older access response.
      const merge = <T extends Skill>(x: T): T => {
        if (
          x.instance !== instance ||
          !matchesDetail(x, item) ||
          x.time !== item.time ||
          x.retryVersion !== version
        )
          return x;
        return {
          ...x,
          title: next.title,
          description: next.description,
          pending: next.pending,
          setupIssue: next.setupIssue,
          retryVersion: next.retryVersion
        };
      };
      setList(
        (old) =>
          old && {
            ...old,
            records: old.records.map((r) =>
              r.choices.some((x) => x.instance === instance)
                ? { ...r, item: merge(r.item), choices: r.choices.map(merge) }
                : r
            )
          }
      );
      setOpened((old) => old && { item: merge(old.item), choices: old.choices.map(merge) });
    } catch {
      // Keep the last confirmed state. Normal panel polling reconciles late receipts.
    } finally {
      if (requests.current.get(instance) === operationId) {
        requests.current.delete(instance);
        setInFlight((old) => {
          const next = new Map(old);
          next.delete(instance);
          return next;
        });
      }
    }
  }
  const dialog = opened && current && (
    <div className="sk-frame" lang={language} style={!visible ? { display: "none" } : undefined}>
      <Drawer
        current={current}
        choices={opened.choices}
        select={(s) => void open(s.instance)}
        close={close}
        revoked={revoked}
        busy={busy}
        toggle={() =>
          void change(
            current.state === "candidate"
              ? "approve"
              : current.state === "archived"
                ? "reactivate"
                : "archive"
          )
        }
        remove={async () => {
          await change("delete");
        }}
        update={(body) => change("edit", body)}
        reader={{ load: readSection, blocked: revoked || !visible || !!current.loadState }}
        readingTask={readingTask}
        setReadingTask={setReadingTask}
        updateCount={updateCount}
      />
    </div>
  );
  // Escape the scrolling panel's stacking context, including the sidebar resize handle.
  const shell = panel.current?.closest(".sidebar-shell");
  return (
    <div className="sk-frame" ref={panel} lang={language}>
      <LearningContext.Provider value={{ inFlight, retry }}>
        <SkillList
          records={list?.records ?? []}
          status={status}
          counts={totals.counts}
          chooseStatus={(next) => {
            if (next === status) return;
            listing.current?.abort();
            requestedPage.current = 1;
            setStatus(next);
          }}
          search={query}
          filter={filter}
          setSearch={(q) => {
            listing.current?.abort();
            setQuery(q);
            requestedPage.current = 1;
          }}
          setFilter={(s) => {
            if (s === filter) return;
            listing.current?.abort();
            setFilter(s);
            requestedPage.current = 1;
          }}
          page={list?.page ?? 1}
          changePage={(n, search) => {
            const repeat = listing.current && n === requestedPage.current;
            const action = search
              ? "search"
              : repeat
                ? "repeat"
                : firstChange.current
                  ? "firstPageChange"
                  : "page";
            const click = new SkillPageTiming(action, list?.page ?? 1, n);
            if (!search) firstChange.current = false;
            requestedPage.current = n;
            void submit(() => refresh(search ? "search" : undefined, click));
          }}
          open={(x) => void open(x.instance)}
          picked={current}
          refresh={() => refresh("refresh")}
          retry={() => void refresh()}
          available={available}
          total={list?.total ?? 0}
          error={error}
          recovering={recovering}
          loading={!list}
        />
        {shell && dialog ? createPortal(dialog, shell) : dialog}
      </LearningContext.Provider>
    </div>
  );
}
