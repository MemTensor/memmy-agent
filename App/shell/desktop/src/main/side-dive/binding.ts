import { nativeExecutableTarget, type ResolvedNativeApp } from "../native-controls/native-app-resolution.js";
import type { Probe } from "./watch.js";
import type { SideDiveSpeed } from "@memmy/desktop-interface";

// Only the live session needs to distinguish a rejected permission from a failed tool call.
export class LiveAccessDeniedError extends Error {}

// Electron's window source includes the CGWindowID. Only the trusted
// main process has the launcher window. A model cannot supply this value.
export function panelWindowId(source: string): number | undefined {
  const match = /^window:([1-9]\d{0,9}):\d+$/.exec(source);
  if (!match) return;
  const id = Number(match[1]);
  return id <= 0xffffffff ? id : undefined;
}

interface Binding {
  installed: ResolvedNativeApp;
  pid: number;
  launch: number;
}
export type ProbeApp = (bundle: string) => Promise<Probe | undefined>;

/** Retain the first unique, trusted installation lookup only for a running
 * instance. Probe its OS identity and file fingerprint on every use. A new
 * launch, replacement, duplicate instance or unavailable probe breaks the pin. */
export class LiveAppBinding {
  // The desktop and service must share the original request, binding and
  // owner. Serialized fields and calls on a different binding cannot opt in.
  static readonly #calls = new WeakMap<object, { owner: object; source: LiveAppBinding }>();
  markCall(request: object, owner: object) {
    LiveAppBinding.#calls.set(request, { owner, source: this });
  }
  static consumeCall(request: object, owner: object, source: LiveAppBinding) {
    const issued = LiveAppBinding.#calls.get(request);
    LiveAppBinding.#calls.delete(request);
    return issued?.owner === owner && issued.source === source;
  }

  // Scoped to a single in-flight invocation, never to the worker or app lease.
  dragSpeed?: SideDiveSpeed;
  dragPauses?: readonly number[];
  private entries = new Map<string, Binding>();
  private hints = new Set<string>();
  private preparing = new Map<string, { expires: number; value: Promise<ResolvedNativeApp | undefined> }>();
  expect(name: string) {
    if (
      name.trim() &&
      name.length <= 256 &&
      !name.includes("\0") &&
      this.hints.size < 2 &&
      !this.entries.has(name)
    )
      this.hints.add(name);
  }
  // Overlap bundle metadata lookup for explicitly named apps with the native
  // catalog handshake. Never start an app, capture a window or grant access.
  prefetch(scan: (query: string) => Promise<ResolvedNativeApp>) {
    for (const name of this.hints) {
      if (this.preparing.size >= 2 || this.entries.has(name) || this.preparing.has(name)) continue;
      this.preparing.set(name, { expires: Date.now() + 2500, value: scan(name).catch(() => undefined) });
    }
    this.hints.clear();
  }
  constructor(
    private probe: ProbeApp,
    readonly background: () => boolean,
    readonly panelID?: number,
  ) {}
  async resolve(query: string, scan: (query: string) => Promise<ResolvedNativeApp>) {
    const bound = this.entries.get(query);
    const pending = this.preparing.get(query);
    this.preparing.delete(query);
    const candidate = !bound && pending && pending.expires > Date.now() ? await pending.value : undefined;
    const hint = pending && pending.expires > Date.now() ? candidate : undefined;
    // An expired lookup or an installation without a running process must
    // still pass the normal resolver. Always probe the process at point of use.
    const installed = bound?.installed ?? hint ?? (await scan(query));
    const now = await this.probe(installed.app.appId);
    if (!now?.pid || !now.executable || !now.launch) {
      if (bound || this.background()) throw Error("The running application has changed");
      return hint ? scan(query) : installed;
    }
    if (
      nativeExecutableTarget(now.executable).fingerprint !== installed.fingerprint ||
      (bound && (now.pid !== bound.pid || now.launch !== bound.launch))
    )
      throw Error("The application was replaced during a live task");
    if (!bound) {
      // A localized name and its bundle ID must continue to denote the
      // same launch, including when another alias is first resolved later.
      const canonical = this.entries.get(installed.app.appId);
      if (canonical && (canonical.pid !== now.pid || canonical.launch !== now.launch ||
          canonical.installed.app.appId !== installed.app.appId ||
          canonical.installed.fingerprint !== installed.fingerprint))
        throw Error("The application was replaced during a live task");
      const pin = canonical ?? { installed, pid: now.pid, launch: now.launch };
      this.entries.set(query, pin);
      this.entries.set(installed.app.appId, pin);
    }
    return installed;
  }
  // Only fire after the service has checked macOS access and re-validated the
  // executable. Never start capture from a speculative lookup or a missing PID.
  onObservation?: (app: string, pid: number) => void;
  observing(app: string) {
    const pin = this.entries.get(app);
    if (pin && pin.installed.app.appId === app) this.onObservation?.(app, pin.pid);
  }
  async granted(app: string) {
    const state = await this.probe(app);
    return !!state?.accessibility && state.capture;
  }
  // Unlike matches(), an unbound query cannot prove an alias.
  pinned(query: string, app: string, pid: number) {
    const pin = this.entries.get(query);
    return !!pin && pin === this.entries.get(app) && pin.installed.app.appId === app && pin.pid === pid;
  }
  matches(app: string, pid: number) {
    const entry = this.entries.get(app);
    return !entry || entry.pid === pid;
  }
}
