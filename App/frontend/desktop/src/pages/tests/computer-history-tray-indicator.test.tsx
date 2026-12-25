// @vitest-environment happy-dom

import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MemmyAgentClient } from "../../api/memmy-agent-client.js";
import { refreshComputerHistoryTrayIndicator, useComputerHistoryTrayIndicator, writeComputerHistoryTrayIndicator } from "../../app/computer-history-tray-indicator.js";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function Indicator({ client }: { client: MemmyAgentClient }) {
  useComputerHistoryTrayIndicator(client);
  return null;
}

describe("Computer History menu bar indicator", () => {
  let container: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;

  beforeEach(() => {
    window.localStorage.clear();
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    Reflect.deleteProperty(window, "memmy");
    vi.useRealTimers();
  });

  it("shows a running recording and immediately hides it when opted out", async () => {
    const publish = vi.fn();
    Object.defineProperty(window, "memmy", { configurable: true, value: {
      platform: "darwin", setComputerHistoryTrayIndicator: publish,
    } });
    const client = { getComputerHistoryObservationStatus: vi.fn().mockResolvedValue({ state: "running" }) } as unknown as MemmyAgentClient;
    await act(async () => root.render(<Indicator client={client} />));
    expect(publish).toHaveBeenCalledWith({ enabled: true, recording: true });

    act(() => writeComputerHistoryTrayIndicator(false));
    expect(publish).toHaveBeenLastCalledWith({ enabled: false, recording: false });
    expect(client.getComputerHistoryObservationStatus).toHaveBeenCalledOnce();
  });
  it("hides the recording signal without changing preferences when stopped outside History", async () => {
    const publish = vi.fn();
    Object.defineProperty(window, "memmy", { configurable: true, value: {
      platform: "darwin", setComputerHistoryTrayIndicator: publish,
    } });
    const client = { getComputerHistoryObservationStatus: vi.fn().mockResolvedValue({ state: "stopped" }) } as unknown as MemmyAgentClient;
    await act(async () => root.render(<Indicator client={client} />));
    expect(window.localStorage.getItem("memmy.computerHistory.trayIndicatorEnabled")).toBeNull();
    expect(publish).toHaveBeenLastCalledWith({ enabled: true, recording: false });
  });

  it("lets a slow status request finish across polling ticks and resumes polling afterwards", async () => {
    vi.useFakeTimers();
    const publish = vi.fn();
    window.memmy = { platform: "darwin", setComputerHistoryTrayIndicator: publish } as unknown as NonNullable<Window["memmy"]>;
    const getStatus = vi.fn().mockResolvedValueOnce({ state: "running" })
      .mockImplementation(() => new Promise(resolve => window.setTimeout(() => resolve({ state: "stopped" }), 11_000)));
    const client = { getComputerHistoryObservationStatus: getStatus } as unknown as MemmyAgentClient;
    await act(async () => root.render(<Indicator client={client} />));
    expect(publish).toHaveBeenLastCalledWith({ enabled: true, recording: true });
    await act(async () => vi.advanceTimersByTimeAsync(21_000));
    expect(publish).toHaveBeenLastCalledWith({ enabled: true, recording: false });
    expect(getStatus).toHaveBeenCalledTimes(2);
    await act(async () => vi.advanceTimersByTimeAsync(10_000));
    expect(getStatus).toHaveBeenCalledTimes(3);
  });

  it("ignores an old running result after stop and applies the saved choice on restart", async () => {
    const publish = vi.fn();
    Object.defineProperty(window, "memmy", { configurable: true, value: {
      platform: "darwin", setComputerHistoryTrayIndicator: publish,
    } });
    let finish!: (result: { state: "running" }) => void;
    const getStatus = vi.fn()
      .mockReturnValueOnce(new Promise(resolve => { finish = resolve; }))
      .mockResolvedValueOnce({ state: "stopped" })
      .mockResolvedValueOnce({ state: "stopped" })
      .mockResolvedValue({ state: "running" });
    const client = { getComputerHistoryObservationStatus: getStatus } as unknown as MemmyAgentClient;
    await act(async () => root.render(<Indicator client={client} />));
    await act(async () => refreshComputerHistoryTrayIndicator());
    await act(async () => finish({ state: "running" }));
    expect(publish).toHaveBeenCalledExactlyOnceWith({ enabled: true, recording: false });
    await act(async () => writeComputerHistoryTrayIndicator(false));
    expect(publish).toHaveBeenLastCalledWith({ enabled: false, recording: false });
    await act(async () => writeComputerHistoryTrayIndicator(true));
    expect(publish).toHaveBeenLastCalledWith({ enabled: true, recording: false });
    await act(async () => refreshComputerHistoryTrayIndicator());
    expect(publish).toHaveBeenLastCalledWith({ enabled: true, recording: true });
  });
});
