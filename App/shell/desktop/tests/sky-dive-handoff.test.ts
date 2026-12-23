import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { setImmediate } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import { NativeComputerUseClient } from "../src/main/native-controls/native-computer-use-client.js";

const processes = vi.hoisted(() => ({ fork: vi.fn(), spawn: vi.fn() }));
vi.mock("node:child_process", async importOriginal => ({
  ...await importOriginal<typeof import("node:child_process")>(), ...processes,
}));

class Helper extends EventEmitter {
  pid = 57;
  stdin = new PassThrough();
  stdout = new PassThrough();
  stderr = new PassThrough();
  exitCode: number | null = null;
  signalCode: string | null = null;
  kill = vi.fn(() => true);
  exit() {
    this.signalCode = "SIGTERM";
    this.emit("exit", null, this.signalCode);
  }
  constructor(onWrite: (index: string, observation: string) => boolean) {
    super();
    this.stdin.on("data", bytes => {
      const { id, method, params } = JSON.parse(String(bytes));
      if (id == null) return;
      const write = method === "tools/call";
      if (write && !onWrite(params.arguments.element_index, params.arguments.observation_id)) return;
      const result = write ? {
        _meta: { memmyComputerUse: { actionDispatched: true } },
        content: [{ type: "text", text: "private-helper-output" }],
      } : {};
      this.stdout.write(JSON.stringify({ id, result }) + "\n");
    });
  }
}

function gate() {
  let open!: () => void;
  const ready = new Promise<void>(resolve => { open = resolve; });
  return { open, ready };
}

afterEach(() => vi.clearAllMocks());

describe("native helper cancellation outside a live write", () => {
  it.each([
    { live: false, name: "click" },
    { live: false, name: "get_app_state" },
    { live: true, name: "get_app_state" },
    { live: true, name: "list_apps" },
  ])("retains immediate cancellation for live=$live $name", async ({ live, name }) => {
    const reached = gate();
    const helper = new Helper(() => { reached.open(); return false; });
    processes.spawn.mockReturnValue(helper);
    const client = new NativeComputerUseClient("fixture", undefined, live);
    const controller = new AbortController();
    const cancelled = vi.fn();
    const result = client.invoke(name, {}, controller.signal).catch(cancelled);
    await reached.ready;
    controller.abort();
    await setImmediate();
    expect(helper.kill).toHaveBeenCalledOnce();
    expect(cancelled).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringMatching(/cancelled/) }));
    helper.exit();
    await result;
    client.dispose();
  });
});
