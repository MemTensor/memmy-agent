import type { QueueStage, SkillRequestSpan } from "./skill-page-timing.js";
import { ApiRequestError } from "./http.js";

interface Subscriber<T> {
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
  detach: () => void;
}
interface Pending<T> {
  controller: AbortController;
  run: (signal: AbortSignal, span?: SkillRequestSpan) => Promise<T>;
  span?: SkillRequestSpan;
  subscribers: Set<Subscriber<T>>;
  started: boolean;
}

/** One queue per runtime client: sharing never gives one caller ownership of another's cancellation. */
export class PanelRequestQueue {
  private readonly pending = new Map<string, Pending<unknown>>();
  private active = 0;
  get idle(): boolean {
    return this.active === 0 && this.pending.size === 0;
  }

  constructor(private readonly concurrency = 2, private readonly retryTransient = false,
    private readonly stage: QueueStage = "http") {}

  clear(): void {
    for (const task of this.pending.values()) {
      for (const subscriber of task.subscribers) {
        subscriber.detach();
        subscriber.reject(abortError());
      }
      task.subscribers.clear();
      task.controller.abort();
    }
    this.pending.clear();
  }

  request<T>(key: string, run: (signal: AbortSignal, span?: SkillRequestSpan) => Promise<T>,
    signal?: AbortSignal, trace?: SkillRequestSpan): Promise<T> {
    if (signal?.aborted) return Promise.reject(signal.reason ?? abortError());
    let entry = this.pending.get(key) as Pending<T> | undefined;
    if (!entry) {
      entry = { run, span: trace?.child(this.stage), controller: new AbortController(), subscribers: new Set(), started: false };
      this.pending.set(key, entry as Pending<unknown>);
    } else if (entry.span) trace?.child(this.stage, entry.span);
    const task = entry;
    const promise = new Promise<T>((resolve, reject) => {
      const onAbort = () => {
        task.subscribers.delete(subscriber);
        subscriber.detach();
        reject(signal?.reason ?? abortError());
        if (task.subscribers.size === 0) {
          if (this.pending.get(key) === task) this.pending.delete(key);
          task.controller.abort();
          this.drain();
        }
      };
      const subscriber = { resolve, reject, detach: () => signal?.removeEventListener("abort", onAbort) };
      task.subscribers.add(subscriber);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
    this.drain();
    return promise;
  }

  private drain(): void {
    for (const [key, task] of this.pending) {
      if (this.active >= this.concurrency) break;
      if (task.started || task.subscribers.size === 0) continue;
      task.started = true;
      this.active++;
      void Promise.resolve()
        .then(() => {
          if (task.controller.signal.aborted) throw abortError();
          task.span?.dispatched();
          return this.run(task);
        })
        .then(
          (value) => {
            this.finish(key, task, (subscriber) => subscriber.resolve(value));
          },
          (error) => {
            this.finish(key, task, (subscriber) => subscriber.reject(error));
          }
        );
    }
  }

  private async run(task: Pending<unknown>): Promise<unknown> {
    const signal = task.controller.signal;
    const delays = this.retryTransient ? [250, 750, 1500] : [];
    for (let attempt = 0; ; attempt++) {
      signal.throwIfAborted();
      try { return await task.run(signal, task.span); }
      catch (error) {
        signal.throwIfAborted();
        const transient = error instanceof TypeError || error instanceof ApiRequestError && [502, 503, 504].includes(error.status);
        if (!transient || attempt >= delays.length) throw error;
        await new Promise<void>((resolve, reject) => {
          const abort = () => { clearTimeout(timer); signal.removeEventListener("abort", abort); reject(abortError()); };
          const timer = setTimeout(() => { signal.removeEventListener("abort", abort); resolve(); }, delays[attempt]);
          signal.addEventListener("abort", abort, { once: true });
          if (signal.aborted) abort();
        });
      }
    }
  }

  private finish(key: string, task: Pending<unknown>, notify: (subscriber: Subscriber<unknown>) => void): void {
    // A consumer can request the same key in its next microtask. Retire this
    // execution completely before resolving/rejecting any of its subscribers.
    if (this.pending.get(key) === task) this.pending.delete(key);
    this.active--;
    const subscribers = [...task.subscribers];
    task.subscribers.clear();
    for (const subscriber of subscribers) { subscriber.detach(); notify(subscriber); }
    this.drain();
  }
}

function abortError(): DOMException {
  return new DOMException("Request aborted", "AbortError");
}
