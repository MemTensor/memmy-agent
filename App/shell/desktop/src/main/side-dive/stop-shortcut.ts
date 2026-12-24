import type { GlobalShortcut, Input } from "electron";
import type { PanelState } from "./contract.js";
import type { InputNotice } from "./input-boundary.js";

const accelerator = "Command+Shift+.";
type Keys = Pick<GlobalShortcut, "isRegistered" | "register" | "unregister">;
type Status = Pick<PanelState, "phase" | "busy">;

// Command-Shift-Period belongs to Finder outside an executing task.
// Never unregister a binding that we did not successfully obtain.
export class StopShortcut {
  private token?: symbol;
  private attempted = false;
  private holdingModifiers = false;
  private stopping = false;

  constructor(
    private keys: Keys,
    private state: () => Status | undefined,
    private stop: () => void,
  ) {}

  private eligible() {
    const s = this.state();
    if (this.stopping || !s?.busy) return false;
    // A physical modifier may pause a running input before the final
    // key arrives. Keep only an existing registration through that chord.
    if (s.phase === "paused") return !!this.token && this.holdingModifiers;
    return s.phase === "thinking" || s.phase === "looking" || s.phase === "acting" || s.phase === "waiting";
  }

  input(notice?: InputNotice) {
    const previous = this.holdingModifiers;
    this.holdingModifiers = !!this.token && notice?.edge === "flags" && notice.keysDown === true;
    return previous && !this.holdingModifiers;
  }

  sync() {
    if (!this.eligible()) {
      this.release();
      return false;
    }
    if (this.attempted) return !!this.token;
    this.attempted = true;
    const token = Symbol();
    try {
      if (!this.keys.isRegistered(accelerator) && this.keys.register(accelerator, () => this.press(token)))
        this.token = token;
    } catch {
      // The existing button and double Escape remain available.
    }
    return !!this.token;
  }

  private press(token: symbol) {
    if (this.token !== token) return false;
    if (!this.eligible()) {
      this.release();
      return false;
    }
    this.stopping = true;
    try {
      this.release();
      this.stop();
    } finally {
      this.stopping = false;
    }
    return true;
  }

  local(key: Input) {
    // Physical period (Mac key code 47), independent of the shifted text.
    if (!this.token || key.type !== "keyDown" || key.isAutoRepeat || key.isComposing ||
        !key.meta || !key.shift || key.alt || key.control || key.code !== "Period") return false;
    return this.press(this.token);
  }

  release() {
    this.holdingModifiers = this.attempted = false;
    if (!this.token) return;
    this.token = undefined;
    this.keys.unregister(accelerator);
  }
}
