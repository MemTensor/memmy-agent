import { SkillPageTiming, type SkillRequestSpan } from "./skill-page-timing.js";
import { ApiRequestError } from "./http.js";
import {
  PanelBrowseCheckSchema,
  PanelBrowsePageSchema,
  type PanelBrowseInput,
  type PanelBrowseOutput,
  type PanelBrowsePage,
  type PanelItemsInput
} from "@memmy/local-api-contracts";
import { PanelRequestQueue } from "./panel-request-queue.js";

export interface SkillBrowseEvents {
  timing?: SkillPageTiming;
  recovering(): void;
  invalidate(reason: "visibility" | "scope"): void;
}
// A budget conflict or a failed request is not a request to rebuild the view.
function expired(error: unknown): error is ApiRequestError {
  return (
    error instanceof ApiRequestError &&
    error.status === 409 &&
    [
      "Panel view expired; refresh",
      "Panel view expired; visibility changed",
      "Panel view expired; scope unknown",
      "Panel changed during read; refresh",
      "Panel changed while preparing; refresh",
      "Panel visibility changed during preparation"
    ].includes(error.message)
  );
}

interface View {
  key: string;
  filter: NonNullable<PanelBrowseInput["filter"]>;
  identity: Pick<PanelBrowsePage, "viewId" | "instanceId" | "safety" | "totalPages">;
  pages: Map<number, PanelBrowsePage>;
  lastPage?: number;
}
interface Selection {
  key: string;
  generation: number;
  controller: AbortController;
  refresh: boolean;
}

/** The client owns creation/publication; callers only own their subscription. */
export class PanelBrowseClient {
  private views = new Map<string, View>();
  private selections = new Map<string, Selection>();
  private requests = new PanelRequestQueue(2, false, "browse");
  private creations = new PanelRequestQueue(2, false, "create");
  private cached = new Map<PanelBrowsePage, { view: View; page: number; bytes: number }>();
  private nextGeneration = 0;
  get idle(): boolean {
    return this.requests.idle && this.creations.idle;
  }
  hasView(section: string): boolean {
    return this.views.has(section) || this.selections.has(section);
  }
  private unsupported = false;
  constructor(
    private readonly request: (input: PanelBrowseInput, signal?: AbortSignal, span?: SkillRequestSpan) => Promise<PanelBrowseOutput>,
    private readonly missing: (error: unknown) => boolean,
    private readonly budget = 5 * 1024 * 1024
  ) {}

  list(
    section: string,
    input: PanelItemsInput,
    signal?: AbortSignal,
    events?: SkillBrowseEvents
  ): Promise<PanelBrowsePage | undefined> {
    if (this.unsupported) return Promise.resolve(undefined);
    const { page: requestedPage = 1, ...filterInput } = input;
    const filter = { ...filterInput, section: section === "tasks" ? ("tasks" as const) : ("items" as const) };
    const key = JSON.stringify(filter);
    let selection = this.selections.get(section);
    if (!selection || selection.key !== key) selection = this.select(section, key, false);
    const selected = selection;
    const current = this.views.get(section);
    const combined = signal ? AbortSignal.any([signal, selected.controller.signal]) : selected.controller.signal;
    return this.requests.request(
      `${section}:${selected.generation}:${requestedPage}`,
      async (sharedSignal, span) => {
        const valid = () => {
          if (this.selections.get(section) !== selected || sharedSignal.aborted) throw abortError();
        };
        const skills = section === "Skill";
        let attempted = false;
        let withdrawn = false;
        const withdraw = () => {
          if (!withdrawn) events?.invalidate("visibility");
          withdrawn = true;
        };
        for (;;) {
          let view = this.views.get(section);
          try {
            const refreshing = selected.refresh;
            let createdNow = false;
            if (!view || view.key !== key || refreshing) {
              createdNow = true;
              view = await this.creations.request(
                `${section}:${selected.generation}`,
                async (createSignal, creating) => {
                  const created = PanelBrowsePageSchema.parse(
                    await this.request({ op: "create", filter }, createSignal, creating)
                  );
                  if (this.selections.get(section) !== selected || createSignal.aborted) {
                    this.release(created.viewId, filter);
                    throw abortError();
                  }
                  const replacement: View = { key, filter, identity: identity(created), pages: new Map() };
                  const previous = this.views.get(section);
                  this.views.set(section, replacement);
                  selected.refresh = false;
                  this.cache(replacement, created);
                  if (previous) this.dispose(previous);
                  return replacement;
                },
                sharedSignal, span
              );
            }
            valid();
            if (skills && current && current.identity.instanceId !== view.identity.instanceId) {
              events?.invalidate("scope");
            } else if (skills && current && current.identity.safety !== view.identity.safety) {
              withdraw();
            }
            // Only an explicit toolbar refresh resets pagination. Recovery keeps the target page.
            const page = refreshing ? 1 : Math.min(requestedPage, view.identity.totalPages);
            const cached = view.pages.get(page);
            let result = cached;
            if (cached && !(createdNow && page === 1)) {
              const checked = PanelBrowseCheckSchema.parse(
                await this.request(
                  { op: "check", viewId: view.identity.viewId, filter, ...(skills && { page }) },
                  sharedSignal, span
                )
              );
              valid();
              if (
                checked.instanceId !== cached.instanceId ||
                checked.safety !== cached.safety ||
                checked.viewId !== cached.viewId
              ) {
                if (skills && checked.instanceId !== cached.instanceId) events?.invalidate("scope");
                throw new ApiRequestError(
                  skills ? "Panel view expired; visibility changed" : "Panel view expired; refresh",
                  409,
                  "conflict"
                );
              }
              if (skills && (checked.pageRevision !== cached.pageRevision || checked.updated)) {
                this.cached.delete(cached);
                view.pages.delete(page);
                result = undefined;
              }
            }
            if (result && !createdNow && span) span.cached = true;
            if (!result) {
              result = PanelBrowsePageSchema.parse(
                await this.request({ op: "page", viewId: view.identity.viewId, page, filter }, sharedSignal, span)
              );
            }
            valid();
            if (this.views.get(section) !== view || result.viewId !== view.identity.viewId) throw abortError();
            if (result.instanceId !== view.identity.instanceId || result.safety !== view.identity.safety) {
              if (!skills) throw abortError();
              if (result.instanceId !== view.identity.instanceId) events?.invalidate("scope");
              throw new ApiRequestError("Panel view expired; visibility changed", 409, "conflict");
            }
            const newer = view.pages.get(result.page);
            if (skills && newer && (newer.pageRevision ?? -1) > (result.pageRevision ?? -1)) return newer;
            view.identity = identity(result);
            view.lastPage = result.page;
            this.cache(view, result);
            return result;
          } catch (error) {
            valid();
            if (skills && expired(error)) {
              if (view && this.views.get(section) === view) {
                this.views.delete(section);
                this.dispose(view);
              }
              if (error.message !== "Panel view expired; refresh") withdraw();
              if (!attempted) {
                attempted = true;
                if (span) span.recovered = true;
                events?.recovering();
                continue;
              }
            }
            if (
              skills &&
              error instanceof ApiRequestError &&
              [401, 403, 404].includes(error.status) &&
              !this.missing(error)
            ) {
              events?.invalidate(error.status === 401 ? "scope" : "visibility");
              if (view && this.views.get(section) === view) {
                this.views.delete(section);
                this.dispose(view);
              }
            }
            if (!current && this.missing(error)) {
              this.unsupported = true;
              return undefined;
            }
            throw error;
          }
        }
      },
      combined, events?.timing
    );
  }

  async check(section: string, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const view = this.views.get(section);
    if (!view) return { updated: false };
    if (section === "Skill") {
      const page = view.lastPage ?? 1;
      const cached = view.pages.get(page);
      const { section: _section, ...filter } = view.filter;
      const timing = new SkillPageTiming("check", page, page);
      timing.submit();
      try {
        const result = await this.list(section, { ...filter, page }, signal,
          { timing, recovering() {}, invalidate() {} });
        timing.end("completed", result?.page);
        return { updated: result !== cached };
      } catch (error) {
        timing.end(signal?.aborted ? "cancelled" : "failed");
        throw error;
      }
    }
    const checked = PanelBrowseCheckSchema.parse(
      await this.request({ op: "check", viewId: view.identity.viewId, filter: view.filter }, signal)
    );
    signal?.throwIfAborted();
    if (this.views.get(section) !== view) throw abortError();
    return checked;
  }

  /** Refresh is atomic: retain the valid view until its replacement succeeds. */
  refresh(section: string) {
    const selection = this.selections.get(section);
    if (selection) this.select(section, selection.key, true);
  }

  reset(section?: string) {
    if (section) {
      this.selections.get(section)?.controller.abort();
      this.selections.delete(section);
      const view = this.views.get(section);
      this.views.delete(section);
      if (view) this.dispose(view);
    } else {
      for (const key of new Set([...this.views.keys(), ...this.selections.keys()])) this.reset(key);
      this.unsupported = false;
    }
  }

  private select(section: string, key: string, refresh: boolean): Selection {
    this.selections.get(section)?.controller.abort();
    const selection = { key, generation: ++this.nextGeneration, controller: new AbortController(), refresh };
    this.selections.set(section, selection);
    return selection;
  }
  private cache(view: View, value: PanelBrowsePage) {
    const previous = view.pages.get(value.page);
    if (previous) this.cached.delete(previous);
    view.pages.delete(value.page);
    view.pages.set(value.page, value);
    this.cached.set(value, { view, page: value.page, bytes: JSON.stringify(value).length * 2 });
    let bytes = [...this.cached.values()].reduce((sum, item) => sum + item.bytes, 0);
    for (const [entry, owner] of this.cached) {
      if (bytes <= this.budget && view.pages.size <= 10) break;
      if (bytes <= this.budget && owner.view !== view) continue;
      owner.view.pages.delete(owner.page);
      this.cached.delete(entry);
      bytes -= owner.bytes;
    }
  }
  private dispose(view: View) {
    for (const page of view.pages.values()) this.cached.delete(page);
    view.pages.clear();
    this.release(view.identity.viewId, view.filter);
  }
  private release(viewId: string, filter: View["filter"]) {
    void this.request({ op: "release", viewId, filter }).catch(() => undefined);
  }
}
function abortError() {
  return new DOMException("Superseded panel request", "AbortError");
}

function identity(page: PanelBrowsePage): View["identity"] {
  const { viewId, instanceId, safety, totalPages } = page;
  return { viewId, instanceId, safety, totalPages };
}
