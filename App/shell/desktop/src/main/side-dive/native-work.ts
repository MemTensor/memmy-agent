import type { DesktopObservation } from "./desktop-vision.js";
import type { NativeBootstrap, NativeTaskChanges } from "./native-context.js";

// Scoped to one uninterrupted microphone lease. The archive can outlive
// Stop, but the ability to continue work without more input cannot.
export class NativeVoiceWork {
  private readonly active = new Map<number, string>();
  private boundary?: { input: number; display: number };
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
    this.boundary = { input: edge.inputRevision, display: view.layout.topology ?? view.layout.generation };
  }

  unchanged(view: DesktopObservation) {
    return !!this.boundary && view.boundary?.inputRevision === this.boundary.input &&
      view.boundary.keysDown === false && view.boundary.buttonsDown === false &&
      (view.layout.topology ?? view.layout.generation) === this.boundary.display;
  }

  // Called only after matching the session, history ID and state revision.
  // A new writer must send its own commands against the new picture.
  resume(offer: NativeBootstrap, view: DesktopObservation) {
    if (offer.history.resume && this.unchanged(view) && offer.state_snapshot.tasks.some(task =>
      task.state === "active" && task.hidden !== true && this.active.has(task.id as number))) return true;
    this.clear();
    return false;
  }
}
