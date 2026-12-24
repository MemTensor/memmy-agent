import { timePanelStage } from "./skill-timing.js";
import type { PanelMemoryBudget } from "./memory-budget.js";
import { randomUUID } from "node:crypto";
import { MemoryServiceError } from "../../utils/error.js";
import type { PanelReadModel } from "../read-model/panel-read.js";
import type { skillPanelDelta } from "../read-model/skill-panel.js";
type Input = Parameters<PanelReadModel["panelMembers"]>[0];
type PageData = ReturnType<PanelReadModel["panelPageByIds"]>;
interface PageRead {
  controller: AbortController;
  subscribers: Set<object>;
  promise: Promise<PageData>;
  settled: boolean;
}
interface View {
  id: string;
  scope: string;
  input: Input;
  ids: string[];
  safety: string;
  change: string;
  createdAt: string;
  touched: number;
  bytes: number;
  pages: Map<number, PageData>;
  building: Map<number, PageRead>;
  skills?: { revision: number; base: number; pages: Map<number, number>; rebuild: boolean };
}
export class PanelBrowse {
  readonly instanceId = randomUUID();
  private views = new Map<string, View>();
  constructor(
    private readonly deps: {
      read: <T>(method: string, args: unknown[], signal?: AbortSignal) => Promise<{ safety: string; data: T }>;
      safety: () => string;
      change: () => string | number;
      skillRevision?: () => number;
      skillDelta?: (since: number, input: Input, ids: string[]) => ReturnType<typeof skillPanelDelta>;
      budget?: number;
      memory?: PanelMemoryBudget;
      idleMs?: number;
    }
  ) {}
  private scope(input: Input) {
    return JSON.stringify(input.namespace ?? {});
  }
  private get(id: string, input: Input): View {
    return timePanelStage("view", () => this.checkedView(id, input));
  }
  private checkedView(id: string, input: Input): View {
    const view = this.views.get(id);
    if (!view || view.scope !== this.scope(input))
      throw new MemoryServiceError(
        "conflict",
        input.layer === "Skill" ? "Panel view expired; scope unknown" : "Panel view expired; refresh"
      );
    const unsafe = view.safety !== this.deps.safety();
    if (unsafe || Date.now() - view.touched > (this.deps.idleMs ?? 30 * 60_000)) {
      const error = new MemoryServiceError(
        "conflict",
        unsafe && view.skills ? "Panel view expired; visibility changed" : "Panel view expired; refresh"
      );
      this.dispose(view, error);
      throw error;
    }
    view.touched = Date.now();
    this.deps.memory?.touch(view);
    const state = view.skills;
    if (state) {
      const delta = this.deps.skillDelta?.(state.revision, view.input, view.ids);
      if (delta) {
        state.revision = delta.revision;
        if (delta.rebuild) {
          state.rebuild = true;
          state.base = delta.revision;
          state.pages.clear();
          view.pages.clear();
          view.bytes = Buffer.byteLength(JSON.stringify(view.ids));
        } else {
          for (const page of delta.pages) {
            state.pages.set(page, delta.revision);
            const cached = view.pages.get(page);
            if (cached) view.bytes -= Buffer.byteLength(JSON.stringify(cached));
            view.pages.delete(page);
          }
        }
        this.limit(view);
      }
    }
    return view;
  }
  async create(input: Input, signal?: AbortSignal) {
    if (signal?.aborted) throw cancellation(signal);
    const change = String(this.deps.change());
    const revision = input.layer === "Skill" ? this.deps.skillRevision?.() : undefined;
    const result = await this.deps.read<string[]>("members", [input], signal);
    if (signal?.aborted) throw new DOMException("Panel view cancelled", "AbortError");
    if (result.safety !== this.deps.safety())
      throw new MemoryServiceError("conflict", "Panel changed while preparing; refresh");
    const view: View = {
      id: randomUUID(),
      scope: this.scope(input),
      input,
      ids: result.data,
      safety: result.safety,
      change,
      skills: revision === undefined ? undefined : { revision, base: revision, pages: new Map(), rebuild: false },
      createdAt: new Date().toISOString(),
      touched: Date.now(),
      bytes: Buffer.byteLength(JSON.stringify(result.data)),
      pages: new Map(),
      building: new Map()
    };
    this.views.set(view.id, view);
    try {
      this.limit(view);
      const page = await this.page(view.id, 1, input, signal);
      if (signal?.aborted) throw new DOMException("Panel view cancelled", "AbortError");
      return page;
    } catch (error) {
      this.dispose(view);
      throw error;
    }
  }
  async page(id: string, requested: number, input: Input, signal?: AbortSignal) {
    for (;;) {
      if (signal?.aborted) throw cancellation(signal);
      const view = this.get(id, input);
      if (view.skills?.rebuild) {
        const revision = view.skills.revision;
        const result = await this.deps.read<string[]>("members", [view.input], signal);
        if (signal?.aborted) throw cancellation(signal);
        this.get(id, input);
        if (result.safety !== view.safety)
          throw new MemoryServiceError("conflict", "Panel view expired; visibility changed");
        if (revision !== view.skills.revision) continue;
        if (view.skills.rebuild) {
          view.ids = result.data;
          view.bytes = Buffer.byteLength(JSON.stringify(view.ids));
          this.limit(view);
          view.skills.rebuild = false;
        }
      }
      const total = view.ids.length;
      const totalPages = Math.max(1, Math.ceil(total / 20));
      const page = view.skills ? Math.min(requested, totalPages) : requested;
      if (!Number.isSafeInteger(page) || page < 1 || page > totalPages)
        throw new MemoryServiceError("invalid_argument", "Invalid panel page");
      let data = view.pages.get(page);
      if (!data) {
        const building = view.building.get(page) ?? this.readPage(view, page, input);
        data = await this.subscribe(view, page, building, signal);
      }
      if (signal?.aborted) throw cancellation(signal);
      this.get(id, input);
      // A concurrent write can retire this read before its subscribers resume.
      if (view.skills && (view.skills.rebuild || view.pages.get(page) !== data)) continue;
      return {
        viewId: id,
        instanceId: this.instanceId,
        safety: view.safety,
        ...(view.skills && { pageRevision: view.skills.pages.get(page) ?? view.skills.base }),
        createdAt: view.createdAt,
        page,
        pageSize: 20 as const,
        total,
        totalPages,
        hasNext: page < totalPages,
        hasPrev: page > 1,
        ...data,
        serverTime: new Date().toISOString()
      };
    }
  }
  private readPage(view: View, page: number, input: Input): PageRead {
    const revision = view.skills?.pages.get(page) ?? view.skills?.base;
    const controller = new AbortController();
    let building: PageRead;
    const promise = Promise.resolve()
      .then(async () => {
        if (controller.signal.aborted) throw cancellation(controller.signal);
        const result = await this.deps.read<PageData>(
          "page",
          [view.ids.slice((page - 1) * 20, page * 20), view.input],
          controller.signal
        );
        if (controller.signal.aborted) throw cancellation(controller.signal);
        this.get(view.id, input);
        if (result.safety !== view.safety) {
          const error = new MemoryServiceError(
            "conflict",
            view.skills ? "Panel view expired; visibility changed" : "Panel view expired; refresh"
          );
          this.dispose(view, error);
          throw error;
        }
        if (view.skills && (view.skills.rebuild || revision !== (view.skills.pages.get(page) ?? view.skills.base)))
          return result.data;
        view.bytes += Buffer.byteLength(JSON.stringify(result.data));
        this.limit(view);
        view.pages.set(page, result.data);
        return result.data;
      })
      .finally(() => {
        building.settled = true;
        if (view.building.get(page) === building) view.building.delete(page);
      });
    building = { controller, subscribers: new Set(), promise, settled: false };
    view.building.set(page, building);
    return building;
  }
  private subscribe(view: View, page: number, building: PageRead, signal?: AbortSignal): Promise<PageData> {
    const combined = signal ? AbortSignal.any([signal, building.controller.signal]) : building.controller.signal;
    return new Promise((resolve, reject) => {
      const subscriber = {};
      let done = false;
      const finish = () => {
        if (done) return false;
        done = true;
        building.subscribers.delete(subscriber);
        combined.removeEventListener("abort", abort);
        return true;
      };
      const abort = () => {
        if (!finish()) return;
        reject(cancellation(combined));
        if (!building.settled && !building.subscribers.size) {
          if (view.building.get(page) === building) view.building.delete(page);
          building.controller.abort();
        }
      };
      building.subscribers.add(subscriber);
      combined.addEventListener("abort", abort, { once: true });
      building.promise.then(
        (value) => {
          if (finish()) resolve(value);
        },
        (error) => {
          if (finish()) reject(error);
        }
      );
      if (combined.aborted) abort();
    });
  }
  private dispose(view: View, reason: Error = cancellation()): void {
    this.views.delete(view.id);
    for (const building of view.building.values()) building.controller.abort(reason);
    this.deps.memory?.release(view);
    view.building.clear();
    view.pages.clear();
  }
  check(id: string, input: Input, page = 1) {
    const view = this.get(id, input);
    return {
      viewId: id,
      instanceId: this.instanceId,
      safety: view.safety,
      ...(view.skills && { pageRevision: view.skills.pages.get(page) ?? view.skills.base }),
      updated: view.skills
        ? view.skills.rebuild || !view.pages.has(page)
        : view.change !== String(this.deps.change()),
      serverTime: new Date().toISOString()
    };
  }
  release(id: string, input: Input) {
    const view = this.views.get(id);
    if (view && view.scope === this.scope(input)) this.dispose(view);
    return { ok: true };
  }
  clear() {
    for (const view of this.views.values())
      this.dispose(view, new MemoryServiceError("conflict", "Panel view expired; refresh"));
  }
  private limit(current: View) {
    try {
      this.deps.memory?.reserve(current, current.bytes, () =>
        this.dispose(current, new MemoryServiceError("conflict", "Panel view expired; refresh"))
      );
    } catch (error) {
      this.dispose(current, error instanceof Error ? error : new Error(String(error)));
      throw error;
    }
    const budget = this.deps.budget ?? 64 * 1024 * 1024;
    let total = [...this.views.values()].reduce((sum, view) => sum + view.bytes, 0);
    for (const view of [...this.views.values()].sort((a, b) => a.touched - b.touched)) {
      if (total <= budget) return;
      if (view === current) continue;
      this.dispose(view, new MemoryServiceError("conflict", "Panel view expired; refresh"));
      total -= view.bytes;
    }
    if (total > budget) {
      const error = new MemoryServiceError("conflict", "Panel view exceeds memory budget; narrow the filter");
      this.dispose(current, error);
      throw error;
    }
  }
}

function cancellation(signal?: AbortSignal): Error {
  return signal?.reason instanceof Error
    ? signal.reason
    : new DOMException("Panel request cancelled", "AbortError");
}
