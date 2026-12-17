import { createRequire } from "node:module";

export interface SystemSleepBlock {
  acquire(): void;
  release(): void;
}

export interface SystemSleepPowerSource {
  isOnBatteryPower(): boolean;
  listen(onChange: (onBattery: boolean) => void): () => void;
}

export interface SystemSleepPowerMonitor {
  isOnBatteryPower(): boolean;
  on(event: "on-ac" | "on-battery", listener: () => void): void;
  off(event: "on-ac" | "on-battery", listener: () => void): void;
}

export interface SystemPowerRequest {
  hold(): void;
  clear(): void;
}

export interface SystemSleepBlockOptions {
  report?: (error: unknown) => void;
  onReady?: () => void;
  onBattery?: () => void;
  power?: SystemSleepPowerSource;
  requests?: SystemPowerRequest;
}

const POWER_REQUEST_SYSTEM_REQUIRED = 1;
const POWER_REQUEST_CONTEXT_VERSION = 0;
const POWER_REQUEST_CONTEXT_SIMPLE_STRING = 1;
const REASON = "Memmy lock-screen remote";

/**
 * Electron prevent-app-suspension already blocks idle sleep on macOS and session
 * suspend on Linux. On Windows that call is only PowerRequestExecutionRequired,
 * which does not stop Modern Standby. While the computer is plugged in, Windows
 * also holds PowerRequestSystemRequired. On battery, Modern Standby drops that
 * request about five minutes after the sleep timeout, so it is not held there.
 */
export function createSystemSleepBlock(platform: NodeJS.Platform, options: SystemSleepBlockOptions = {}): SystemSleepBlock | null {
  if (platform !== "win32") return null;
  return new WindowsSystemSleepBlock({
    power: options.power ?? missingPowerSource(),
    requests: options.requests ?? createWindowsSystemPowerRequest(),
    report: options.report ?? (() => {}),
    onReady: options.onReady ?? (() => {}),
    onBattery: options.onBattery ?? (() => {})
  });
}

export function createAcPowerSource(monitor: SystemSleepPowerMonitor): SystemSleepPowerSource {
  return {
    isOnBatteryPower: () => monitor.isOnBatteryPower(),
    listen(onChange) {
      const onAc = () => onChange(false);
      const onBattery = () => onChange(true);
      monitor.on("on-ac", onAc);
      monitor.on("on-battery", onBattery);
      return () => {
        monitor.off("on-ac", onAc);
        monitor.off("on-battery", onBattery);
      };
    }
  };
}

interface WindowsSystemSleepDependencies {
  power: SystemSleepPowerSource;
  requests: SystemPowerRequest;
  report: (error: unknown) => void;
  onReady: () => void;
  onBattery: () => void;
}

export class WindowsSystemSleepBlock implements SystemSleepBlock {
  readonly #power: SystemSleepPowerSource;
  readonly #requests: SystemPowerRequest;
  readonly #report: (error: unknown) => void;
  readonly #onReady: () => void;
  readonly #onBattery: () => void;
  #enabled = false;
  #held = false;
  #stopListening: (() => void) | null = null;

  constructor(dependencies: WindowsSystemSleepDependencies) {
    this.#power = dependencies.power;
    this.#requests = dependencies.requests;
    this.#report = dependencies.report;
    this.#onReady = dependencies.onReady;
    this.#onBattery = dependencies.onBattery;
  }

  acquire(): void {
    if (this.#enabled) return;
    this.#enabled = true;
    try {
      this.#stopListening = this.#power.listen((onBattery) => {
        try {
          this.#sync(onBattery);
        } catch (error) {
          this.#report(error);
        }
      });
      this.#sync(this.#power.isOnBatteryPower());
    } catch (error) {
      this.#report(error);
    }
  }

  release(): void {
    if (!this.#enabled) return;
    this.#enabled = false;
    this.#stopListening?.();
    this.#stopListening = null;
    this.#releaseRequest();
  }

  #sync(onBattery: boolean): void {
    if (!this.#enabled || onBattery) {
      this.#releaseRequest();
      if (this.#enabled && onBattery) this.#onBattery();
      return;
    }
    if (this.#held) return;
    try {
      this.#requests.hold();
    } catch (error) {
      this.#report(error);
      return;
    }
    this.#held = true;
    this.#onReady();
  }

  #releaseRequest(): void {
    if (!this.#held) return;
    this.#held = false;
    try {
      this.#requests.clear();
    } catch (error) {
      this.#report(error);
    }
  }
}

function missingPowerSource(): SystemSleepPowerSource {
  const fail = () => {
    throw new Error("Windows system sleep block needs a power source");
  };
  return { isOnBatteryPower: fail, listen: fail };
}

export function createWindowsSystemPowerRequest(): SystemPowerRequest {
  let active: number | null = null;
  return {
    hold() {
      if (active !== null) return;
      const power = win32Power();
      const created = power.create();
      if (created === null) throw new Error(`PowerCreateRequest failed (${power.lastError()})`);
      if (!power.setSystemRequired(created)) {
        const error = power.lastError();
        power.close(created);
        throw new Error(`PowerSetRequest failed (${error})`);
      }
      active = created;
    },
    clear() {
      const current = active;
      if (current === null) return;
      active = null;
      const power = win32Power();
      power.clearSystemRequired(current);
      if (!power.close(current)) throw new Error(`CloseHandle failed (${power.lastError()})`);
    }
  };
}

interface Kernel32Power {
  create(): number | null;
  setSystemRequired(handle: number): boolean;
  clearSystemRequired(handle: number): void;
  close(handle: number): boolean;
  lastError(): number;
}

let kernel32: Kernel32Power | null = null;

function win32Power(): Kernel32Power {
  kernel32 ??= loadWin32Power();
  return kernel32;
}

function loadWin32Power(): Kernel32Power {
  if (process.platform !== "win32") throw new Error("Windows system sleep block is unavailable");
  if (process.arch !== "x64" && process.arch !== "arm64") {
    throw new Error("Windows system sleep block supports 64-bit Windows only");
  }
  const require = createRequire(import.meta.url);
  const koffi = require("koffi") as {
    load(file: string): { func(definition: string): (...args: unknown[]) => unknown };
    struct(name: string, definition: Record<string, unknown>): unknown;
    union(name: string, definition: Record<string, unknown>): unknown;
    sizeof(type: unknown): number;
  };
  const detailed = koffi.struct("DetailedReason", {
    LocalizedReasonModule: "void *",
    LocalizedReasonId: "uint32",
    ReasonStringCount: "uint32",
    ReasonStrings: "void *"
  });
  // PowerCreateRequest copies the reason string, so koffi's call-scoped UTF-16 buffer is enough.
  const reason = koffi.union("PowerRequestReason", {
    SimpleReasonString: "str16",
    Detailed: detailed
  });
  const context = koffi.struct("REASON_CONTEXT", {
    Version: "uint32",
    Flags: "uint32",
    Reason: reason
  });
  const size = koffi.sizeof(context);
  if (size !== 32) throw new Error(`Unexpected REASON_CONTEXT size ${size}`);
  const library = koffi.load("kernel32.dll");
  const powerCreateRequest = library.func("intptr __stdcall PowerCreateRequest(_In_ REASON_CONTEXT *context)");
  const powerSetRequest = library.func("int __stdcall PowerSetRequest(intptr handle, int requestType)");
  const powerClearRequest = library.func("int __stdcall PowerClearRequest(intptr handle, int requestType)");
  const closeHandle = library.func("int __stdcall CloseHandle(intptr handle)");
  const getLastError = library.func("uint32 __stdcall GetLastError()");
  return {
    create() {
      return requestHandle(powerCreateRequest({
        Version: POWER_REQUEST_CONTEXT_VERSION,
        Flags: POWER_REQUEST_CONTEXT_SIMPLE_STRING,
        Reason: { SimpleReasonString: REASON }
      }));
    },
    setSystemRequired(handle) {
      return powerSetRequest(handle, POWER_REQUEST_SYSTEM_REQUIRED) !== 0;
    },
    clearSystemRequired(handle) {
      powerClearRequest(handle, POWER_REQUEST_SYSTEM_REQUIRED);
    },
    close(handle) {
      return closeHandle(handle) !== 0;
    },
    lastError() {
      const error = getLastError();
      return typeof error === "number" ? error : 0;
    }
  };
}

function requestHandle(value: unknown): number | null {
  const handle = typeof value === "bigint" ? Number(value) : value;
  // PowerCreateRequest fails with NULL or INVALID_HANDLE_VALUE (-1, or 0xffffffff when truncated).
  if (typeof handle !== "number" || !Number.isSafeInteger(handle) || handle <= 0 || handle === 0xffffffff) return null;
  return handle;
}
