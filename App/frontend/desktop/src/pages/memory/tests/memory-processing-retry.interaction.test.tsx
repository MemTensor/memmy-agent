// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MemoryProcessingRecord } from "@memmy/local-api-contracts";
import { createHttpMemoryRuntimeClient } from "../../../api/memory-runtime-client.js";
import { I18nProvider } from "../../../i18n/i18n-provider.js";
import { AppStateProvider } from "../../../state/app-state.js";
import { MemoriesSubPage } from "../memories-sub-page.js";
import { clearMemoryPanelCache } from "../memory-panel-cache.js";
import { createMemoryRuntimeClientStub, memoryDetailFixture, panelItemsOutput } from "./fixtures.js";

const memoryId = memoryDetailFixture.item.id;
const retryPath = `/api/v1/memory/${memoryId}/processing/retry`;
const statusPath = "/api/v1/memory/processing/status";
const serverTime = "2026-10-28T00:00:00Z";
const pending: MemoryProcessingRecord = {
  memoryId, state: "summary_pending", stage: "summary", attemptCount: 0,
  manualRetryCount: 1, retryAction: "retry", updatedAt: serverTime
};
const unavailable = "记忆服务还没准备好，请稍后重试。";
const missing = "没有找到这条记忆的处理状态";
const restart = "本地记忆服务尚未加载重试功能，请完全退出并重新打开 Memmy 后再试";
const generic = "重试未成功，请稍后再试。";

function errorResponse(status: number, code: string, message: string) {
  return Response.json({ error: { code, message, requestId: "retry-test" } }, { status });
}

describe("memory detail manual retry", () => {
  let container: HTMLDivElement;
  let root: Root;
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    clearMemoryPanelCache();
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });
  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
    vi.useRealTimers();
    clearMemoryPanelCache();
  });

  // Exercise the HTTP client and the drawer together, including the detail read after a retry.
  async function openAndRetry(settings: boolean, retryResponse?: Response, poll?: () => MemoryProcessingRecord | null | Response) {
    const initial: MemoryProcessingRecord = {
      ...pending, state: "failed", manualRetryCount: 0, retryAction: settings ? "open_settings" : "retry",
      errorCode: settings ? "model_configuration" : "processing_failed"
    };
    let processing = initial;
    const requests: string[] = [];
    vi.stubGlobal("fetch", async (url: URL, init: RequestInit) => {
      const path = url.pathname;
      if (path === `/api/v1/panel/memory/${memoryId}`) {
        return Response.json({ ...memoryDetailFixture, item: { ...memoryDetailFixture.item, processing } });
      }
      requests.push(`${init.method} ${path}`);
      if (path === retryPath) {
        if (retryResponse) return retryResponse;
        processing = pending;
        return Response.json({ accepted: true, processing, serverTime });
      }
      if (path === statusPath && poll) {
        const result = poll();
        if (result instanceof Response) return result;
        if (result) processing = result;
        return Response.json({ items: result ? [result] : [], serverTime });
      }
      throw new Error(`Unexpected path: ${path}`);
    });
    const http = createHttpMemoryRuntimeClient({ baseUrl: "http://localhost", localToken: "test" });
    const client = createMemoryRuntimeClientStub({
      listPanelItems: async () => panelItemsOutput([memoryDetailFixture.item]),
      getPanelMemory: http.getPanelMemory,
      retryMemoryProcessing: http.retryMemoryProcessing,
      getMemoryProcessingStatus: http.getMemoryProcessingStatus
    });
    const onOpenSettings = vi.fn();
    await act(async () => root.render(
      <AppStateProvider><I18nProvider language="zh-CN">
        <MemoriesSubPage client={client} openRequest={{ id: memoryId, requestId: 1 }} onOpenSettings={onOpenSettings} />
      </I18nProvider></AppStateProvider>
    ));
    expect(buttons()).toEqual(settings ? ["检查模型设置", "立即重试"] : ["立即重试"]);
    await clickRetry();
    expect(requests[0]).toBe(`POST ${retryPath}`);
    return { requests, onOpenSettings };
  }

  async function clickRetry() {
    await act(async () => container.querySelector<HTMLButtonElement>(".memory-processing-action--primary")!.click());
  }

  function buttons() {
    return Array.from(container.querySelectorAll(".memory-processing-action"), button => button.textContent);
  }

  function notice() {
    return container.querySelector(".memory-processing-notice")?.textContent;
  }

  it.each([
    [503, "memory_layer_unavailable", "Memory service is not connected", unavailable],
    [503, "memory_starting", "Memory service is starting.", unavailable],
    [503, "memory_upgrading", "Memory service is upgrading its local database.", unavailable],
    [400, "invalid_argument", `memory has no asynchronous processing state: ${memoryId}`, missing],
    [404, "not_found", `memory not found: ${memoryId}`, missing],
    [404, "not_found", `processing state not found: ${memoryId}`, missing],
    [404, "not_found", `POST ${retryPath} is not registered`, restart],
    [404, "internal", "memory layer returned an unrecognized error response", restart],
    [400, "invalid_argument", "invalid input", generic],
    [401, "unauthorized", "missing token", generic],
    [403, "forbidden", "permission denied", generic],
    [409, "conflict", "memory processing cannot be retried", generic],
    [500, "internal", "private error", generic]
  ] as const)("maps %i %s (%s) without exposing raw errors", async (status, code, message, expected) => {
    const { requests } = await openAndRetry(true, errorResponse(status, code, message));
    expect(requests).toEqual([`POST ${retryPath}`]);
    expect(notice()).toContain(expected);
    expect(notice()).not.toContain(message);
    expect(buttons()).toEqual(["检查模型设置", "立即重试"]);
  });

  it.each([null, { statusCode: 404, error: "Not Found", message: `Route POST:${retryPath} not found` }])(
    "recognizes an absent endpoint with a legacy or Fastify 404 (%j)", async body => {
      await openAndRetry(false, Response.json(body, { status: 404 }));
      expect(notice()).toContain(restart);
      expect(buttons()).toEqual(["立即重试"]);
    }
  );

  it.each([true, false])("keeps the original actions when polling finds no record (settings: %s)", async settings => {
    const { requests, onOpenSettings } = await openAndRetry(settings, undefined, () => null);
    expect(requests).toEqual([`POST ${retryPath}`, `POST ${statusPath}`]);
    expect(notice()).toContain(missing);
    expect(buttons()).toEqual(settings ? ["检查模型设置", "立即重试"] : ["立即重试"]);
    if (settings) {
      container.querySelector<HTMLButtonElement>(".memory-processing-action")!.click();
      expect(onOpenSettings).toHaveBeenCalledOnce();
    }
  });

  it.each([true, false])("keeps the original actions on timeout (settings: %s)", async settings => {
    await openAndRetry(settings, undefined, () => pending);
    expect(notice()).toBe("正在重试");
    expect(buttons()).toEqual([]);
    vi.setSystemTime(Date.now() + 10 * 60_000);
    await act(async () => vi.advanceTimersByTimeAsync(500));
    expect(notice()).toContain("重试等待超时，请稍后再试");
    expect(buttons()).toEqual(settings ? ["检查模型设置", "立即重试"] : ["立即重试"]);
  });

  it("uses the same error mapping for the status request", async () => {
    await openAndRetry(false, undefined, () => errorResponse(503, "memory_starting", "Memory service is starting."));
    expect(notice()).toContain(unavailable);
    expect(buttons()).toEqual(["立即重试"]);
  });

  it("follows a definitive new failure instead of carrying over prior actions", async () => {
    await openAndRetry(true, undefined, () => ({
      ...pending, state: "failed", retryAction: "none", errorCode: "CREDIT_CALL_UNCERTAIN"
    }));
    expect(notice()).toContain("调用结果尚待核实");
    expect(buttons()).toEqual([]);
  });

  it.each(["ready", "ready_text_only"] as const)("clears the old error and actions after a second retry reaches %s", async state => {
    let polls = 0;
    const { requests } = await openAndRetry(true, undefined, () => ++polls === 1 ? null : { ...pending, state });
    expect(notice()).toContain(missing);
    await clickRetry();
    expect(requests).toEqual([`POST ${retryPath}`, `POST ${statusPath}`, `POST ${retryPath}`, `POST ${statusPath}`]);
    expect(notice()).toBe("重试成功");
    expect(buttons()).toEqual([]);
    await act(async () => vi.advanceTimersByTimeAsync(5_000));
    expect(notice()).toBeUndefined();
  });
});
