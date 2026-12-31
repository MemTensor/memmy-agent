import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { SystemSleepBlock } from "./system-sleep-block.js";

export interface PowerSaveBlocker {
  start(type: "prevent-app-suspension" | "prevent-display-sleep"): number;
  stop(id: number): void;
  isStarted(id: number): boolean;
}

/** Keeps this desktop awake while locked so a phone can still reach it. The choice stays on the device. */
export class LockScreenRemoteController {
  readonly #filePath: string;
  readonly #blocker: PowerSaveBlocker | null;
  readonly #systemSleep: SystemSleepBlock | null;
  #blockerId: number | null = null;
  #systemSleepHeld = false;

  constructor(userDataPath: string, blocker?: PowerSaveBlocker | null, systemSleep?: SystemSleepBlock | null) {
    this.#filePath = path.join(userDataPath, "memmy-state", "lock-screen-remote.json");
    this.#blocker = blocker ?? null;
    this.#systemSleep = systemSleep ?? null;
  }

  read(): boolean {
    try {
      const parsed: unknown = JSON.parse(readFileSync(this.#filePath, "utf8"));
      if (parsed && typeof parsed === "object" && "enabled" in parsed && typeof parsed.enabled === "boolean") {
        return parsed.enabled;
      }
    } catch {
      // Missing or damaged preferences leave lock-screen remote access off until enabled.
    }
    return false;
  }

  apply(): boolean {
    const enabled = this.read();
    this.#sync(enabled);
    return enabled;
  }

  /** Drop process resources on quit without changing the next startup preference. */
  dispose(): void {
    this.#sync(false);
  }

  set(enabled: boolean): boolean {
    const next = enabled === true;
    mkdirSync(path.dirname(this.#filePath), { recursive: true });
    const temporary = `${this.#filePath}.tmp`;
    writeFileSync(temporary, `${JSON.stringify({ enabled: next })}\n`, { encoding: "utf8", mode: 0o600 });
    // Never persist an enabled preference when Electron rejected the request.
    try {
      this.#sync(next);
      renameSync(temporary, this.#filePath);
    } catch (error) {
      this.apply();
      throw error;
    }
    return next;
  }

  #sync(enabled: boolean): void {
    this.#syncAppSuspension(enabled);
    const systemSleep = this.#systemSleep;
    if (!systemSleep) return;
    if (enabled) {
      if (this.#systemSleepHeld) return;
      systemSleep.acquire();
      this.#systemSleepHeld = true;
      return;
    }
    if (!this.#systemSleepHeld) return;
    systemSleep.release();
    this.#systemSleepHeld = false;
  }

  #syncAppSuspension(enabled: boolean): void {
    const blocker = this.#blocker;
    if (!blocker) return;
    if (enabled) {
      if (this.#blockerId === null || !blocker.isStarted(this.#blockerId)) {
        this.#blockerId = blocker.start("prevent-app-suspension");
      }
      return;
    }
    if (this.#blockerId !== null && blocker.isStarted(this.#blockerId)) blocker.stop(this.#blockerId);
    this.#blockerId = null;
  }
}
