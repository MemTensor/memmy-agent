import { sameVideoDesktop } from "./desktop-picture.js";
import type { DesktopObservation } from "./desktop-vision.js";
import type { NativeBootstrap, NativeTaskChanges } from "./native-context.js";

// A transport may need a new raster. It can never transfer a gesture or
// an authorization across a different physical grid or input revision.
export function sameWorkDesktop(a: DesktopObservation["layout"], b: DesktopObservation["layout"]) {
  return a.topology === b.topology && (a.topology != null || a.generation === b.generation) &&
    a.activeDisplayID === b.activeDisplayID && a.displays.length === b.displays.length &&
    a.displays.every(d => {
      const other = b.displays.find(t => t.displayID === d.displayID);
      return d.available && other?.available && d.bounds.every((v, i) => v === other.bounds[i]);
    });
}

// Scoped to one uninterrupted microphone lease. The archive can outlive
// Stop, but the ability to continue work without more input cannot.
export class NativeVoiceWork {
  private readonly active = new Map<number, string>();
  private boundary?: { input: number; layout: DesktopObservation["layout"] };
  constructor(private show: (title?: string) => void) {}

  get pending() { return !!this.active.size; }
  get count() { return this.active.size; }
  get taskKey() { return [...this.active.keys()].sort((a, b) => a - b).join(","); }
  get single() { return this.active.size === 1; }

  update(changes: NativeTaskChanges, admitted: boolean) {
    for (const id of changes.removed) this.active.delete(id);
    for (const task of changes.tasks) {
      const id = task.id as number;
      if (!admitted && !this.active.has(id)) continue;
      this.active.delete(id);
      if (task.state === "active" && task.hidden !== true)
        this.active.set(id, typeof task.title === "string" ? task.title.trim() : "");
    }
    const titles = [...this.active.values()];
    this.show(titles.reverse().find(Boolean) ?? titles[0]);
  }

  clear() {
    this.boundary = undefined;
    this.active.clear();
    this.show();
  }

  suspend(view?: DesktopObservation) {
    const edge = view?.boundary;
    if (!this.pending || !view || edge?.inputRevision == null || edge.keysDown !== false || edge.buttonsDown !== false)
      return this.clear();
    this.boundary = { input: edge.inputRevision, layout: view.layout };
  }

  unchanged(view: DesktopObservation, phase: "resume" | "following" = "resume") {
    return !!this.boundary && view.boundary?.inputRevision === this.boundary.input &&
      view.boundary.keysDown === false && view.boundary.buttonsDown === false &&
      (phase === "following" && view.layout.topology != null
        ? view.layout.displays.some(d => d.displayID === view.layout.activeDisplayID) &&
          sameVideoDesktop(this.boundary.layout, view.layout)
        : sameWorkDesktop(this.boundary.layout, view.layout));
  }

  // Called only after matching the session, history ID and state revision.
  // A new writer must send its own commands against the new picture.
  resume(offer: NativeBootstrap, view: DesktopObservation) {
    if (offer.history.resume && this.unchanged(view) && offer.state_snapshot.tasks.some(task =>
      task.state === "active" && task.hidden !== true && this.active.has(task.id as number))) {
      // Pin the newly admitted raster. A verified app can later become
      // foreground on another pictured tile without changing this grid.
      this.suspend(view);
      return true;
    }
    this.clear();
    return false;
  }
}
