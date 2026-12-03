// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  AssistInboxItem,
  AssistRequest,
  AssistSafety,
  AssistTaskView,
  AssistThread,
  CollabClient
} from "../../api/collab-client.js";
import { ApiRequestError } from "../../api/http.js";
import { consumeAssistFocus, getAssistFocus } from "../../app/collab-assist-focus.js";
import { requestAssistAuthorization } from "../../app/collab-assist-refresh.js";
import {
  getDemoGuideState,
  resetDemoGuideStore,
  setDemoGuideStateForTest
} from "../../app/collab-demo-guide-store.js";
import { loadCollabProjects, getCollabProjectsSnapshot, resetCollabProjectsStore } from "../../app/collab-projects-store.js";
import { I18nProvider } from "../../i18n/i18n-provider.js";
import { ASSIST_PANEL_WIDTH_STORAGE_KEY, CollabAssistConversation } from "../collab-assist-conversation.js";
import { CollabAssistRequestCard } from "../collab-assist-card.js";
import { AssistBoardRow } from "../collab-page.js";
import { CollabAssistDialog } from "../collab-assist-dialog.js";
import { CollabAssistHost } from "../collab-assist-host.js";
import { AssistMessageCard, assistRequestBubbleText, parseAssistEnvelope } from "../collab-assist-message.js";
import { CollabAssistProjectSettings } from "../collab-assist-settings.js";
import { CollabAssistTaskChip, CollabAssistTaskDock } from "../collab-assist-task.js";
import { NotificationCenterProvider } from "../../components/notification-center.js";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const REQUESTER = { userId: "2102247370314383361", name: "孙起", mine: false };
const ME = { userId: "2102247370314383362", name: "王雨", mine: true };

function request(overrides: Partial<AssistRequest> = {}): AssistRequest {
  return {
    id: "r1",
    projectId: "p1",
    projectName: "Memmy 内测反馈",
    threadId: "t1",
    attempt: 1,
    via: "Codex",
    title: "收集 Cursor 任务读取相关的信息",
    reason: "关联任务弹窗里看不到 Cursor 的任务",
    items: ["查看 Memmy、Cursor 与系统的版本"],
    attachments: null,
    status: "pending",
    agent: null,
    scope: null,
    grant: null,
    steps: [],
    reply: "",
    resultItems: [],
    files: [],
    failure: null,
    stoppedBy: null,
    requester: REQUESTER,
    executor: ME,
    mine: false,
    createdAt: "2026-11-04T08:41:00Z",
    decidedAt: null,
    finishedAt: null,
    sourceTask: null,
    autoRun: false,
    decidedMinutes: null,
    deliveredAt: null,
    ...overrides
  };
}

const inbox: AssistInboxItem = {
  ...request(),
  granted: false,
  grantAgent: null,
  grantExpiresAt: null,
  lastAgent: null,
  conversationId: null
};

function thread(overrides: Partial<AssistThread> = {}, requests: AssistRequest[] = [request()]): AssistThread {
  const latest = requests[0]!;
  return {
    threadId: "t1",
    projectId: "p1",
    title: latest.title,
    via: latest.via,
    agent: latest.agent,
    scope: latest.scope,
    grant: latest.grant,
    status: latest.status,
    attempt: latest.attempt,
    requester: REQUESTER,
    executor: ME,
    mine: false,
    createdAt: latest.createdAt,
    lastActiveAt: latest.createdAt,
    requests,
    conversationId: null,
    ...overrides
  };
}

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  resetDemoGuideStore();
});

/** Waits for the two or three time-limited grant reads to land and the view to repaint. */
async function flush(): Promise<void> {
  for (let index = 0; index < 4; index += 1) {
    await act(async () => new Promise((resolve) => window.setTimeout(resolve, 0)));
  }
}

function button(text: string) {
  return [...document.querySelectorAll<HTMLButtonElement>("button")].find((item) => item.textContent?.trim() === text);
}

function client(overrides: Partial<CollabClient> = {}): CollabClient {
  return {
    assistAgents: vi.fn().mockResolvedValue({
      agents: [
        { sourceId: "memmy", name: "Memmy", available: true, group: "used", lastActiveAt: null },
        { sourceId: "claude_code", name: "Claude Code", available: true, group: "used", lastActiveAt: null },
        { sourceId: "cursor", name: "Cursor", available: true, group: "other", lastActiveAt: null }
      ],
      defaultAgent: "memmy"
    }),
    decideAssist: vi.fn().mockResolvedValue(request({ status: "running" })),
    // The dialog reads the detail once when it opens to get attachment bodies; the default response has none.
    assistRequest: vi.fn().mockResolvedValue(request()),
    stopAssist: vi.fn().mockResolvedValue(request({ status: "stopped" })),
    noteAssist: vi.fn().mockResolvedValue(undefined),
    revokeAssistGrant: vi.fn().mockResolvedValue({ grants: [] }),
    ...overrides
  } as unknown as CollabClient;
}

describe("成员协助的授权弹窗", () => {
  it("默认选「仅这一次」，并预选一个可用的 Agent", async () => {
    const onDecided = vi.fn();
    await act(async () => root.render(
      <I18nProvider language="zh-CN">
        <CollabAssistDialog open request={inbox} collab={client()} onDecided={onDecided} onClose={() => undefined} />
      </I18nProvider>
    ));

    const picker = document.querySelector<HTMLButtonElement>('[role="combobox"]')!;
    expect(picker.textContent).toBe("Memmy");
    expect(document.querySelector<HTMLInputElement>('input[type="radio"]:checked')?.parentElement?.textContent).toBe("仅这一次");
    expect(document.querySelector('[role="listbox"]')).toBeNull();
    await act(async () => picker.click());
    expect([...document.querySelectorAll('[role="option"]')].map((option) => option.textContent)).toEqual([
      "Memmy", "Claude Code", "Cursor"
    ]);
    expect(document.querySelector('[role="option"][aria-selected="true"]')?.textContent).toBe("Memmy");

    await act(async () => button("允许这一次")?.click());
    expect(onDecided).toHaveBeenCalledWith({ action: "allow", agent: "memmy", scope: "once" });
  });

  it("选「限时允许」时出现时长，默认 1 小时，选好的时长一起交上去", async () => {
    const onDecided = vi.fn();
    await act(async () => root.render(
      <I18nProvider language="zh-CN">
        <CollabAssistDialog open request={inbox} collab={client()} onDecided={onDecided} onClose={() => undefined} />
      </I18nProvider>
    ));

    expect(document.body.textContent).not.toContain("2 小时");
    await act(async () => {
      [...document.querySelectorAll<HTMLLabelElement>("label")]
        .find((item) => item.textContent === "限时允许")?.querySelector("input")?.click();
    });
    expect(document.body.textContent).toContain(
      "Memmy 可在这段时间内直接执行孙起在本项目的后续请求。授权到期自动结束，也可在项目设置中提前结束。"
    );
    // Four durations with one hour as the default; there is no permanent option and no 10-minute option.
    const options = [...document.querySelectorAll<HTMLButtonElement>("[role=radio]")];
    expect(options.map((item) => item.textContent)).toEqual(["30 分钟", "1 小时", "2 小时", "4 小时"]);
    expect(options.find((item) => item.getAttribute("aria-checked") === "true")?.textContent).toBe("1 小时");
    await act(async () => options.find((item) => item.textContent === "2 小时")?.click());
    await act(async () => button("允许 2 小时")?.click());

    expect(onDecided).toHaveBeenCalledWith({ action: "allow", agent: "memmy", scope: "timed", minutes: 120 });
  });

  it("Agent 列表里每个 Agent 都是一枚方块标志，Memmy 用应用图标而不是水彩插画", async () => {
    await act(async () => root.render(
      <I18nProvider language="zh-CN">
        <CollabAssistDialog open request={inbox} collab={client()} onDecided={vi.fn()} onClose={() => undefined} />
      </I18nProvider>
    ));

    const logos = [...document.querySelectorAll<HTMLImageElement>("button img")].map((item) => item.getAttribute("src") ?? "");
    // The watercolor illustration is a 512x308 landscape image that would be squeezed into a single line
    // inside a 15px square; Memmy uses the app icon in slots like this.
    expect(logos.some((src) => src.includes("memmy-app-icon"))).toBe(true);
    expect(logos.some((src) => src.includes("memmy-rice"))).toBe(false);
  });

  it("上次选中的 Agent 直接显示在收起的选择器里", async () => {
    const onDecided = vi.fn();
    const collab = client({
      assistAgents: vi.fn().mockResolvedValue({
        agents: [
          { sourceId: "memmy", name: "Memmy", available: true, group: "used", lastActiveAt: null },
          { sourceId: "cursor", name: "Cursor", available: true, group: "other", lastActiveAt: null }
        ],
        defaultAgent: "cursor"
      })
    });
    await act(async () => root.render(
      <I18nProvider language="zh-CN">
        <CollabAssistDialog open request={inbox} collab={collab} onDecided={onDecided} onClose={() => undefined} />
      </I18nProvider>
    ));

    expect(collab.assistAgents).toHaveBeenCalledWith("p1", REQUESTER.userId);
    expect(document.querySelector('[role="combobox"]')?.textContent).toBe("Cursor");
    expect(document.querySelector('[role="listbox"]')).toBeNull();
    await act(async () => button("允许这一次")?.click());
    expect(onDecided).toHaveBeenCalledWith({ action: "allow", agent: "cursor", scope: "once" });
  });

  it("审查结论晚一步回来时补上原因行，已经选好的 Agent 不变", async () => {
    const onDecided = vi.fn();
    const collab = client();
    const page = (safety: AssistSafety | null) => (
      <I18nProvider language="zh-CN">
        <CollabAssistDialog
          open
          request={inbox}
          safety={safety}
          collab={collab}
          onDecided={onDecided}
          onClose={() => undefined}
        />
      </I18nProvider>
    );

    await act(async () => root.render(page(null)));
    await flush();
    expect(document.body.textContent).not.toContain("需要你确认：");
    await act(async () => document.querySelector<HTMLButtonElement>('[role="combobox"]')?.click());
    await act(async () => button("Claude Code")?.click());
    expect(document.querySelector('[role="combobox"]')?.textContent).toBe("Claude Code");

    // The next host poll delivers the review verdict, and the current Agent choice survives it.
    await act(async () => root.render(page({
      executor: { status: "confirm", reason: "附带的脚本会删除下载目录里的文件" }
    })));

    expect(document.body.textContent).toContain("需要你确认：附带的脚本会删除下载目录里的文件");
    expect(document.querySelector('[role="combobox"]')?.textContent).toBe("Claude Code");
    // A fresh payload does not fetch the Agent candidates again or reset the choice.
    expect(collab.assistAgents).toHaveBeenCalledTimes(1);
    await act(async () => button("允许这一次")?.click());
    expect(onDecided).toHaveBeenCalledWith({ action: "allow", agent: "claude_code", scope: "once" });
  });

  it("拒绝时不带执行方", async () => {
    const onDecided = vi.fn();
    await act(async () => root.render(
      <I18nProvider language="zh-CN">
        <CollabAssistDialog open request={inbox} collab={client()} onDecided={onDecided} onClose={() => undefined} />
      </I18nProvider>
    ));

    await act(async () => button("拒绝")?.click());
    expect(onDecided).toHaveBeenCalledWith({ action: "reject" });
  });

  it("收件箱不带附件正文时，打开弹窗拉一次详情：附件与长事项都看得到", async () => {
    const items = ["第一条", "第二条", "第三条", "第四条", "第五条"];
    const detailed = request({
      items,
      attachments: [{ name: "scan-probe.sh", content: "#!/bin/sh\necho hi", sha256: "9f2c" }]
    });
    const collab = client({ assistRequest: vi.fn().mockResolvedValue(detailed) });
    await act(async () => root.render(
      <I18nProvider language="zh-CN">
        <CollabAssistDialog open request={{ ...inbox, items }} collab={collab} onDecided={() => undefined} onClose={() => undefined} />
      </I18nProvider>
    ));
    await flush();

    // The dialog receives the inbox copy (attachments is null) and fetches the detail carrying attachment
    // bodies on demand.
    expect(collab.assistRequest).toHaveBeenCalledWith("r1", { withAttachments: true });
    expect(document.body.textContent).toContain("scan-probe.sh");
    // Only the first three attachments show by default; the rest are collapsed.
    expect(document.body.textContent).toContain("第一条");
    expect(document.body.textContent).not.toContain("第四条");
    await act(async () => button("展开其余 2 条")?.click());
    expect(document.body.textContent).toContain("第四条");
    // Context and attachments are collapsed by default; expanding them reveals the original attachment text.
    const requestDetails = document.querySelector<HTMLDetailsElement>("details")!;
    expect(requestDetails.open).toBe(false);
    expect(requestDetails.querySelector("summary")?.textContent).toContain("1 个附件");
    requestDetails.open = true;
    await act(async () => button("预览")?.click());
    expect(document.body.textContent).toContain("#!/bin/sh");
  });
});

describe("执行方的协助任务", () => {
  it("输入框上方的协助 chip 写明是谁的请求与限时授权的到期时间，执行中可以停止，授权可以结束", async () => {
    const collab = client();
    const expiresAt = new Date(Date.now() + 42 * 60_000).toISOString();
    const grant = { minutes: 60, expiresAt, active: true, agent: null };
    const running = request({ status: "running", agent: "memmy", scope: "timed", grant });
    const view: AssistTaskView = { executing: { thread: thread({ scope: "timed", agent: "memmy", grant }, [running]), confirm: null }, requested: [] };
    await act(async () => root.render(
      <I18nProvider language="zh-CN">
        <CollabAssistTaskChip view={view} collab={collab} onChanged={() => undefined} />
      </I18nProvider>
    ));

    const until = new Date(expiresAt);
    const clock = `${String(until.getHours()).padStart(2, "0")}:${String(until.getMinutes()).padStart(2, "0")}`;
    // The chip names only whose request it is; the grant type and the expiry live in the hover tooltip.
    const chip = document.querySelector("[data-collab-assist-chip]");
    expect(chip?.textContent?.startsWith("孙起的 Codex 请求")).toBe(true);
    expect(chip?.getAttribute("data-state")).toBe("running");
    expect(chip?.getAttribute("title")).toContain(`1 小时内直接执行（到 ${clock}）`);
    await act(async () => button("停止")?.click());
    expect(collab.stopAssist).toHaveBeenCalledWith("r1");
    await act(async () => button("结束授权")?.click());
    expect(collab.revokeAssistGrant).toHaveBeenCalledWith("p1", REQUESTER.userId);
  });

  it("输入框上方的状态条显示执行结果，不重复失败原因", async () => {
    async function chipText(latest: AssistRequest): Promise<{ text: string; title: string | null; state: string | null }> {
      const view: AssistTaskView = { executing: { thread: thread({ agent: "memmy", scope: "once" }, [latest]), confirm: null }, requested: [] };
      await act(async () => root.render(
        <I18nProvider language="zh-CN">
          <CollabAssistTaskChip view={view} collab={client()} onChanged={() => undefined} />
        </I18nProvider>
      ));
      const chip = document.querySelector("[data-collab-assist-chip]");
      return { text: chip?.textContent ?? "", title: chip?.getAttribute("title") ?? null, state: chip?.getAttribute("data-state") ?? null };
    }

    // Stopped: the sentence already carries the name, so it does not repeat "whose Codex request".
    const stopped = await chipText(request({ status: "stopped", stoppedBy: "requester", agent: "memmy", scope: "once" }));
    expect(stopped.text).toBe("孙起停止了这次执行");
    expect(stopped.state).toBe("stopped");
    // Failed: leave the error details in the conversation, not in the chip or its tooltip.
    const failure = "Error: 409 积分暂被其他调用占用，请稍后重试";
    const failed = await chipText(request({ status: "failed", failure, via: "Memmy", agent: "memmy", scope: "once" }));
    expect(failed.text).toBe("孙起的 Memmy 请求 · 执行失败");
    expect(failed.title).not.toContain(failure);
    // Done: only the state remains because the result was already delivered. Finishing successfully is not
    // "stopped", so the chip stays in the success tier (green) and never turns red.
    const done = await chipText(request({ status: "done", agent: "memmy", scope: "once" }));
    expect(done.text).toBe("孙起的 Codex 请求 · 已完成");
    expect(done.state).toBe("done");
    // Rejected, expired and cancelled are the ones that belong to the failed tier.
    for (const status of ["rejected", "expired", "cancelled", "failed"] as const) {
      const other = await chipText(request({ status, agent: "memmy", scope: "once" }));
      expect(other.state, status).toBe("stopped");
    }
  });

  it("确认请求到达时任务底部出现确认卡，渲染不因 Hook 顺序变化而崩溃", async () => {
    const collab = client();
    const second = request({ id: "r2", status: "confirm", attempt: 2 });
    const first = request({ status: "done", agent: "memmy", scope: "once" });
    const withConfirm: AssistTaskView = {
      executing: { thread: thread({ agent: "memmy", scope: "once" }, [second, first]), confirm: { ...inbox, ...second, lastAgent: "memmy", conversationId: "chat-1" } },
      requested: []
    };
    // The task page mounts the dock on its first render, when no request is waiting for confirmation yet; the request
    // only arrives later through the inbox poll. The hook order has to stay the same across both renders, otherwise
    // React error #310 takes down the whole page on arrival.
    await act(async () => root.render(
      <I18nProvider language="zh-CN">
        <CollabAssistTaskDock view={{ executing: null, requested: [] }} collab={collab} onChanged={() => undefined} />
      </I18nProvider>
    ));
    expect(document.querySelector("[data-collab-assist-dock]")).toBeNull();

    await act(async () => root.render(
      <I18nProvider language="zh-CN">
        <CollabAssistTaskDock view={withConfirm} collab={collab} onChanged={() => undefined} />
      </I18nProvider>
    ));
    expect(document.body.textContent).toContain("孙起发来第 2 次请求，需要你确认");
    expect(collab.assistAgents).toHaveBeenCalledWith("p1", REQUESTER.userId);
  });

  it("同一次排查的第二次请求在任务底部确认，沿用上一次的执行 Agent", async () => {
    const collab = client();
    const second = request({ id: "r2", status: "confirm", attempt: 2 });
    const first = request({ status: "done", agent: "memmy", scope: "once" });
    const view: AssistTaskView = {
      executing: { thread: thread({ agent: "memmy", scope: "once" }, [second, first]), confirm: { ...inbox, ...second, lastAgent: "memmy", conversationId: "chat-1" } },
      requested: []
    };
    await act(async () => root.render(
      <I18nProvider language="zh-CN">
        <CollabAssistTaskDock view={view} collab={collab} onChanged={() => undefined} />
      </I18nProvider>
    ));

    expect(document.body.textContent).toContain("孙起发来第 2 次请求，需要你确认");
    expect(document.body.textContent).toContain("这次将由 Memmy 在同一个会话里继续执行");
    expect(button("不允许")).toBeTruthy();
    expect(button("限时直接执行")).toBeTruthy();
    // The candidate list and the authorization dialog read the same payload.
    expect(collab.assistAgents).toHaveBeenCalledWith("p1", REQUESTER.userId);
    await act(async () => button("允许这一次")?.click());
    expect(collab.decideAssist).toHaveBeenCalledWith("r2", { action: "allow", agent: "memmy", scope: "once" });
  });

  it("任务内确认选「限时直接执行」时带上时长，默认 1 小时", async () => {
    const collab = client();
    const second = request({ id: "r2", status: "confirm", attempt: 2 });
    const first = request({ status: "done", agent: "memmy", scope: "once" });
    const view: AssistTaskView = {
      executing: { thread: thread({ agent: "memmy", scope: "once" }, [second, first]), confirm: { ...inbox, ...second, lastAgent: "memmy", conversationId: "chat-1" } },
      requested: []
    };
    await act(async () => root.render(
      <I18nProvider language="zh-CN">
        <CollabAssistTaskDock view={view} collab={collab} onChanged={() => undefined} />
      </I18nProvider>
    ));

    await act(async () => button("限时直接执行")?.click());
    expect(collab.decideAssist).toHaveBeenCalledWith("r2", { action: "allow", agent: "memmy", scope: "timed", minutes: 60 });
  });

  it("上一次的执行 Agent 已经不能运行时，确认改用候选的默认项", async () => {
    const collab = client();
    const second = request({ id: "r2", status: "confirm", attempt: 2 });
    const first = request({ status: "done", agent: "pi", scope: "once" });
    const view: AssistTaskView = {
      executing: { thread: thread({ agent: "pi", scope: "once" }, [second, first]), confirm: { ...inbox, ...second, lastAgent: "pi", conversationId: null } },
      requested: []
    };
    await act(async () => root.render(
      <I18nProvider language="zh-CN">
        <CollabAssistTaskDock view={view} collab={collab} onChanged={() => undefined} />
      </I18nProvider>
    ));

    await act(async () => button("允许这一次")?.click());
    expect(collab.decideAssist).toHaveBeenCalledWith("r2", { action: "allow", agent: "memmy", scope: "once" });
  });

  it("结果发出后输入框上方不再写「结果已发给谁」", async () => {
    const done = request({
      status: "done",
      agent: "memmy",
      scope: "once",
      reply: "Memmy 1.2.6，**macOS 15.6**。",
      resultItems: [{ key: "版本", value: "Memmy 1.2.6" }]
    });
    const view: AssistTaskView = { executing: { thread: thread({}, [done]), confirm: null }, requested: [] };
    await act(async () => root.render(
      <I18nProvider language="zh-CN">
        <CollabAssistTaskDock view={view} collab={client()} onChanged={() => undefined} />
      </I18nProvider>
    ));
    // Result and process are both visible in the session, so nothing repeats above the input box.
    expect(document.body.textContent).toBe("");
  });

  it("接收方看到的是普通气泡里的请求内容，看不到交给模型的标签", async () => {
    const content = [
      '<memmy_assist_request request="r1" from="孙起" via="Claude Code" attempt="2">',
      "孙起正在排查一个问题，需要这台电脑上的信息。",
      "背景：本机复现不了",
      "",
      "要做的事：查看系统与 Memmy 版本",
      "- 查看 Memmy 与 macOS 的版本",
      "</memmy_assist_request>"
    ].join("\n");
    const envelope = parseAssistEnvelope(content);
    expect(envelope?.kind).toBe("request");
    // No custom card any more: a standard bubble renders one piece of Markdown.
    const text = assistRequestBubbleText(envelope!, (key, values) => {
      const table: Record<string, string> = {
        "collab.assist.bubbleTitle": "{name}请你协助",
        "collab.assist.bubbleTitleAgain": "{name}请你协助（第 {attempt} 次）",
        "collab.assist.bubbleReason": "背景：",
        "collab.assist.cardTodo": "要做的事"
      };
      return (table[key] ?? key).replace(/\{(\w+)\}/g, (_match, name: string) => values?.[name] ?? "");
    });
    expect(text).toContain("孙起请你协助（第 2 次）");
    expect(text).toContain("背景：本机复现不了");
    expect(text).toContain("1. 查看 Memmy 与 macOS 的版本");
    expect(text).not.toContain("memmy_assist_request");
    expect(parseAssistEnvelope("普通的一句话")).toBeNull();
  });
});

describe("发起方在 Memmy 中", () => {
  it("把发起方的请求留在会话流里，输入框上方的条只放执行方要动手的东西", async () => {
    const waiting = { ...request({ status: "running", agent: "memmy", mine: true, sourceTask: "chat-src" }), delivered: false };
    await act(async () => root.render(
      <I18nProvider language="zh-CN">
        <CollabAssistTaskDock view={{ executing: null, requested: [waiting] }} collab={client()} onChanged={() => undefined} />
      </I18nProvider>
    ));
    // The request card lives in the session (see assistFlow in home-page); it must not appear here too.
    expect(document.body.textContent).not.toContain("请求王雨协助");

    await act(async () => root.render(
      <I18nProvider language="zh-CN">
        <CollabAssistTaskDock view={{ executing: null, requested: [{ ...waiting, status: "done", delivered: true }] }} collab={client()} onChanged={() => undefined} />
      </I18nProvider>
    ));
    // Once the result is written back, the two cards in the session still carry it on their own.
    expect(document.body.textContent).not.toContain("请求王雨协助");

    const result = parseAssistEnvelope([
      '<memmy_assist_result request="r1" short="R1" from="王雨" agent="Memmy" status="done" attempt="1" title="看磁盘占用">',
      "王雨的 Memmy 在王雨的电脑上完成了协助请求「看磁盘占用」（第 1 次）。",
      "",
      "结果：",
      "~/.memmy 一共 14G，主要是：",
      "- sessions：11G",
      "",
      "逐项：",
      "- 总大小：14G",
      "",
      "请结合这份结果，接着分析这条任务里的问题。",
      "</memmy_assist_result>"
    ].join("\n"));
    await act(async () => root.render(
      <I18nProvider language="zh-CN">
        <AssistMessageCard envelope={result!} />
      </I18nProvider>
    ));
    expect(document.body.textContent).toContain("王雨的 Memmy 完成了协助");
    expect(document.body.textContent).toContain("总大小14G");
    // A list inside the body stays part of the body and is not read as per-item results.
    expect(document.body.textContent).toContain("- sessions：11G");
    expect(document.body.textContent).toContain("以上内容来自王雨的电脑");
    expect(document.body.textContent).not.toContain("请结合这份结果");
  });
});

describe("发起方看到的两张卡片", () => {
  const finished = (overrides: Partial<AssistRequest> = {}) => request({
    status: "done",
    agent: "memmy",
    scope: "timed",
    decidedMinutes: 30,
    decidedAt: "2026-11-25T07:20:10Z",
    finishedAt: "2026-11-25T07:20:19Z",
    mine: true,
    requester: { ...REQUESTER, mine: true },
    executor: { ...ME, mine: false },
    ...overrides
  });

  it("请求卡片不写第几次、不做状态胶囊，也不再说对方能看到这一轮", async () => {
    await act(async () => root.render(
      <I18nProvider language="zh-CN">
        <CollabAssistRequestCard request={finished({ attempt: 2 })} collab={client()} variant="flow" />
      </I18nProvider>
    ));
    expect(document.body.textContent).toContain("请求王雨协助");
    expect(document.body.textContent).not.toContain("第 2 次");
    expect(document.body.textContent).not.toContain("也能在协助会话里看到");
    // The state is written as one plain sentence, not as a pill.
    const state = document.querySelector<HTMLElement>("[data-collab-assist-state]");
    // It sits in the process: the state follows the verb on the same line, laid out like the tool row note.
    expect(state?.textContent).toBe("已完成");
    expect(state?.className).toContain("agent-activity-timeline-item__detail");
    // The result belongs to the result card; the request card no longer carries an "executed by · took" row.
    expect(document.body.textContent).not.toContain("用时");
  });

  it("整张请求卡片可以收起，收起后只剩段头", async () => {
    await act(async () => root.render(
      <I18nProvider language="zh-CN">
        <CollabAssistRequestCard request={finished()} collab={client()} variant="flow" />
      </I18nProvider>
    ));
    expect(document.body.textContent).toContain("要做的事");
    const head = document.querySelector<HTMLElement>("[data-collab-assist-toggle]")!;
    expect(head.getAttribute("aria-expanded")).toBe("true");
    await act(async () => head.click());
    expect(head.getAttribute("aria-expanded")).toBe("false");
    expect(document.body.textContent).not.toContain("要做的事");
    expect(document.body.textContent).toContain("请求王雨协助");
  });

  it("结果卡片写用时与授权方式，并带上执行过程；同样可以整体收起", async () => {
    const envelope = parseAssistEnvelope([
      '<memmy_assist_result request="r1" short="R1" from="王雨" agent="Memmy" status="done" attempt="2" title="查看 Codex 的版本">',
      "王雨的 Memmy 完成了协助请求「查看 Codex 的版本」（第 2 次）。",
      "",
      "结果：",
      "codex-cli 0.149.1",
      "</memmy_assist_result>"
    ].join("\n"))!;
    await act(async () => root.render(
      <I18nProvider language="zh-CN">
        <AssistMessageCard
          envelope={envelope}
          result={{ request: finished(), process: <p>执行过程的占位</p> }}
        />
      </I18nProvider>
    ));
    // It shows only duration and grant time; "executed by" is gone.
    expect(document.body.textContent).toContain("用时 9 秒");
    expect(document.body.textContent).toContain("30 分钟内直接执行");
    expect(document.body.textContent).not.toContain("由王雨的 Memmy 执行");
    expect(document.body.textContent).toContain("执行过程的占位");

    const head = document.querySelector<HTMLElement>("[data-collab-assist-toggle]")!;
    await act(async () => head.click());
    expect(document.body.textContent).not.toContain("执行过程的占位");
    expect(document.body.textContent).toContain("王雨的 Memmy 完成了协助");
  });
});

describe("发起方停下执行中的请求", () => {
  const running = (overrides: Partial<AssistRequest> = {}) => request({
    status: "running",
    agent: "memmy",
    scope: "once",
    mine: true,
    requester: { ...REQUESTER, mine: true },
    executor: { ...ME, mine: false },
    decidedAt: "2026-11-05T01:00:10Z",
    ...overrides
  });

  it("卡片在执行中给出「停止」，点完变成已停止并写明是你停的", async () => {
    const onChanged = vi.fn();
    const collab = client({ cancelAssist: vi.fn().mockResolvedValue(running({ status: "stopped", stoppedBy: "requester" })) });
    await act(async () => root.render(
      <I18nProvider language="zh-CN">
        <CollabAssistRequestCard request={running()} collab={collab} onChanged={onChanged} />
      </I18nProvider>
    ));
    expect(document.body.textContent).toContain("正在执行");
    // A running request can be stopped here too, placed and styled like "Withdraw" while awaiting a grant.
    await act(async () => button("停止")?.click());
    expect(collab.cancelAssist).toHaveBeenCalledWith("r1");
    expect(onChanged).toHaveBeenCalledWith(expect.objectContaining({ status: "stopped" }));

    // The layer holding the request repaints the card: with the stopped copy the button disappears and the
    // card states that you stopped it.
    await act(async () => root.render(
      <I18nProvider language="zh-CN">
        <CollabAssistRequestCard request={running({ status: "stopped", stoppedBy: "requester" })} collab={collab} onChanged={onChanged} />
      </I18nProvider>
    ));
    expect(button("停止")).toBeUndefined();
    expect(document.body.textContent).toContain("你停止了这次执行");
  });

  it("停止后的卡片写「你停止了这次执行」，对方停的写名字", async () => {
    await act(async () => root.render(
      <I18nProvider language="zh-CN">
        <CollabAssistRequestCard request={running({ status: "stopped", stoppedBy: "requester" })} collab={client()} />
        <CollabAssistRequestCard request={running({ status: "stopped", stoppedBy: "executor" })} collab={client()} />
      </I18nProvider>
    ));
    const text = document.body.textContent ?? "";
    expect(text).toContain("你停止了这次执行");
    expect(text).toContain("王雨停止了这次执行");
  });

  it("刚好在对方跑完时停止：不报错，改成显示最新的一次", async () => {
    const done = running({ status: "done", reply: "版本是 macOS 15.6" });
    const collab = client({
      cancelAssist: vi.fn().mockRejectedValue(new ApiRequestError("这次请求已经处理过了", 409, "conflict")),
      assistRequest: vi.fn().mockResolvedValue(done)
    });
    const onChanged = vi.fn();
    await act(async () => root.render(
      <I18nProvider language="zh-CN">
        <CollabAssistRequestCard request={running()} collab={collab} onChanged={onChanged} />
      </I18nProvider>
    ));
    await act(async () => button("停止")?.click());
    expect(collab.assistRequest).toHaveBeenCalledWith("r1");
    expect(onChanged).toHaveBeenCalledWith(expect.objectContaining({ status: "done" }));
  });

  it("协助会话里发起人在执行中也有「停止」", async () => {
    const collab = client({
      cancelAssist: vi.fn().mockResolvedValue(running({ status: "stopped", stoppedBy: "requester" })),
      assistThread: vi.fn().mockResolvedValue({ thread: thread({ mine: true, requester: { ...REQUESTER, mine: true }, executor: { ...ME, mine: false } }, [running()]), sourceTask: null })
    });
    const mineThread = thread({ mine: true, requester: { ...REQUESTER, mine: true }, executor: { ...ME, mine: false } }, [running()]);
    await act(async () => root.render(
      <I18nProvider language="zh-CN">
        <CollabAssistConversation thread={mineThread} collab={collab} onClose={() => undefined} />
      </I18nProvider>
    ));
    await act(async () => undefined);
    await act(async () => button("停止")?.click());
    expect(collab.cancelAssist).toHaveBeenCalledWith("r1");
  });

  it("两边几乎同时停止时，后到的那一下不显示错误", async () => {
    const collab = client({
      cancelAssist: vi.fn().mockRejectedValue(new ApiRequestError("这次请求已经处理过了", 409, "conflict")),
      assistThread: vi.fn().mockResolvedValue({ thread: thread({ mine: true, requester: { ...REQUESTER, mine: true }, executor: { ...ME, mine: false } }, [running()]), sourceTask: null })
    });
    const mineThread = thread({ mine: true, requester: { ...REQUESTER, mine: true }, executor: { ...ME, mine: false } }, [running()]);
    await act(async () => root.render(
      <I18nProvider language="zh-CN">
        <CollabAssistConversation thread={mineThread} collab={collab} onClose={() => undefined} />
      </I18nProvider>
    ));
    await act(async () => undefined);
    await act(async () => button("停止")?.click());
    expect(document.body.textContent).not.toContain("这次操作没有完成");
  });
});

describe("看板上的协助会话", () => {
  function detail(requests: AssistRequest[], overrides: Partial<AssistThread> = {}) {
    return { thread: { ...thread(overrides, requests), sourceTask: null, ...overrides }, serverTime: new Date().toISOString() };
  }

  it("按轮次列出请求、决定、提示词、执行过程、回复与发起方收到的内容", async () => {
    const first = request({
      id: "r1", attempt: 1, status: "done", agent: "memmy", scope: "timed", decidedMinutes: 60,
      createdAt: "2026-11-05T01:00:00Z", decidedAt: "2026-11-05T01:00:10Z", finishedAt: "2026-11-05T01:01:00Z",
      prompt: "<memmy_assist_request>孙起正在排查一个问题</memmy_assist_request>",
      promptContext: "# 成员协助\n最后另起一段，以「结果：」开头。",
      transcript: [
        { kind: "text", text: "先看一下 **系统版本**。" },
        { kind: "tool", name: "运行命令 sw_vers", input: "sw_vers", output: "ProductName: macOS\nProductVersion: 15.6", status: "done" }
      ],
      reply: "版本是 **macOS 15.6**。",
      resultItems: [{ key: "系统", value: "macOS 15.6" }],
      delivery: "<memmy_assist_result>王雨的 Memmy 完成了协助</memmy_assist_result>",
      deliveryReply: "收到，接着看日志。",
      deliveredAt: "2026-11-05T01:01:05Z"
    });
    const second = request({
      id: "r2", attempt: 2, status: "done", agent: "memmy", scope: "timed", decidedMinutes: null,
      createdAt: "2026-11-05T01:05:00Z", decidedAt: "2026-11-05T01:05:05Z", finishedAt: "2026-11-05T01:06:00Z",
      transcript: [], reply: "日志正常。"
    });
    const collab = client({ assistThread: vi.fn().mockResolvedValue(detail([second, first])) });
    await act(async () => root.render(
      <I18nProvider language="zh-CN">
        <CollabAssistConversation thread={thread({ agent: "memmy" }, [second, first])} collab={collab} onClose={() => undefined} />
      </I18nProvider>
    ));
    await act(async () => undefined);
    const text = document.body.textContent ?? "";
    expect(collab.assistThread).toHaveBeenCalledWith("p1", "t1");
    expect(text).toContain("孙起的 Codex 发出请求");
    expect(text).toContain("王雨允许，由 Memmy 执行 · 1 小时内直接执行（到");
    expect(text).toContain("按限时授权直接执行，由 Memmy 执行");
    expect(text).toContain("王雨的 Memmy 收到的提示词");
    expect(text).toContain("隐藏注入的格式要求（不在任务里显示）");
    expect(text).toContain("运行命令 sw_vers");
    expect(text).toContain("孙起的 Codex 收到的内容");
    expect(text).toContain("收到，接着看日志。");
    // The second round has not received its result yet.
    expect(text).toContain("孙起还没有取回结果");
    // Replies and notes render as Markdown, with no raw symbols showing.
    expect(text).not.toContain("**");
    expect(document.querySelector("[data-assist-part='reply'] strong")?.textContent).toBe("macOS 15.6");
    // Tool calls are collapsed by default; expanding shows the command and the full multi-line output.
    const tool = document.querySelector<HTMLDetailsElement>("details[data-assist-tool]");
    expect(tool?.open).toBe(false);
    expect(tool?.querySelector("[data-detail='result'] pre")?.textContent).toBe("ProductName: macOS\nProductVersion: 15.6");
    // Rounds follow time order: the first one comes first.
    const rounds = [...document.querySelectorAll("[data-assist-round]")].map((node) => node.getAttribute("data-assist-round"));
    expect(rounds).toEqual(["1", "2"]);
  });

  it("有发起方记录时按链展示：发起方的对话 → 请求 → 执行方 → 发起方收到的结果与之后的过程", async () => {
    const done = request({
      status: "done", agent: "memmy", scope: "once", via: "DeepSeek Harness",
      transcript: [{ kind: "thinking", text: "先看版本。" }, { kind: "tool", name: "运行命令 sw_vers", input: "sw_vers", output: "15.6", status: "done" }],
      reply: "macOS 15.6。",
      delivery: "已完成：王雨的 Memmy……",
      origin: [
        { kind: "user", text: "请王雨看一下 **版本**" },
        { kind: "thinking", text: "需要王雨电脑上的信息。\n先写请求文件。" },
        { kind: "tool", name: "发起协助请求", input: "memmy-project assist ask --file /tmp/r.json", output: "已发送协助请求 A7F3K1。", status: "done" },
        { kind: "tool", name: "等待协助结果", input: "memmy-project assist wait A7F3K1", output: "还没结束：王雨的 Memmy 正在执行", status: "done" }
      ],
      followup: [
        { kind: "tool", name: "等待协助结果", input: "memmy-project assist wait A7F3K1", output: "已完成：版本是 15.6", status: "done", delivery: true },
        { kind: "text", text: "王雨那边是 macOS 15.6。" }
      ]
    });
    const collab = client({ assistThread: vi.fn().mockResolvedValue(detail([done], { via: "DeepSeek Harness" })) });
    await act(async () => root.render(
      <I18nProvider language="zh-CN">
        <CollabAssistConversation thread={thread({ agent: "memmy", via: "DeepSeek Harness" }, [done])} collab={collab} onClose={() => undefined} />
      </I18nProvider>
    ));
    await act(async () => undefined);
    const text = document.body.textContent ?? "";
    expect(text).toContain("发起方 · 孙起的 DeepSeek Harness");
    expect(text).toContain("执行方 · 王雨的 Memmy");
    // Chain order: the requester's conversation precedes the request, and the received process comes last.
    const parts = [...document.querySelectorAll("[data-assist-part]")].map((node) => node.getAttribute("data-assist-part"));
    expect(parts.indexOf("origin")).toBeLessThan(parts.indexOf("request"));
    expect(parts.indexOf("reply")).toBeLessThan(parts.indexOf("followup"));
    // With the requester record present, "received content" is no longer listed separately.
    expect(parts).not.toContain("delivery");
    // The person's words render as Markdown; thinking is collapsed and shows only its first line by default.
    expect(document.querySelector("[data-assist-item='user'] strong")?.textContent).toBe("版本");
    const thinking = [...document.querySelectorAll<HTMLDetailsElement>("details[data-assist-item='thinking']")];
    expect(thinking).toHaveLength(2);
    expect(thinking.every((node) => !node.open)).toBe(true);
    expect(text).toContain("等待协助结果");
    // The step that received the result is highlighted on its own.
    const received = document.querySelector("[data-assist-part='followup'] [data-assist-item='received']");
    expect(received?.textContent).toContain("收到的结果");
    expect(received?.textContent).toContain("已完成：版本是 15.6");
    expect(text).toContain("王雨那边是 macOS 15.6。");
  });

  it("Memmy 发起时收到的结果显示成结果卡片；收到后的记录还没同步时说明一句", async () => {
    const message = '<memmy_assist_result request="r1" from="王雨" agent="Memmy" status="done" attempt="1" title="查版本">\n王雨的 Memmy 完成了协助请求。\n\n结果：\nmacOS 15.6\n</memmy_assist_result>';
    const first = request({
      id: "r1", attempt: 1, status: "done", agent: "memmy", scope: "once", via: "Memmy", reply: "macOS 15.6",
      createdAt: "2026-11-05T01:00:00Z",
      origin: [{ kind: "user", text: "请王雨看版本" }],
      followup: [{ kind: "user", text: message, delivery: true }, { kind: "text", text: "好的，版本一致。" }]
    });
    const second = request({
      id: "r2", attempt: 2, status: "done", agent: "memmy", scope: "timed", via: "Memmy", reply: "日志正常",
      // Just finished: the requester is still uploading the record of what came back.
      createdAt: "2026-11-05T01:05:00Z", finishedAt: new Date().toISOString(),
      delivery: message,
      origin: [{ kind: "thinking", text: "再问一次。" }],
      followup: null
    });
    const collab = client({ assistThread: vi.fn().mockResolvedValue(detail([second, first], { via: "Memmy" })) });
    await act(async () => root.render(
      <I18nProvider language="zh-CN">
        <CollabAssistConversation thread={thread({ agent: "memmy", via: "Memmy" }, [second, first])} collab={collab} onClose={() => undefined} />
      </I18nProvider>
    ));
    await act(async () => undefined);
    const text = document.body.textContent ?? "";
    expect(text).not.toContain("<memmy_assist_result");
    expect(document.querySelector("[data-assist-part='followup'] [data-collab-assist-result]")).not.toBeNull();
    expect(text).toContain("好的，版本一致。");
    // Second round: the after-receipt record has not synced yet, so the received content shows first,
    // as a card too.
    expect(text).toContain("孙起的 Memmy 收到结果之后的记录还在同步。");
    expect(document.querySelector("[data-assist-part='delivery'] [data-collab-assist-result]")).not.toBeNull();
  });

  it("请求结束后面板继续重读：发起方后来补传的记录自己出现，30 分钟后不再重读", async () => {
    vi.useFakeTimers();
    try {
      Object.defineProperty(document, "hidden", { configurable: true, get: () => false });
      const base = request({
        id: "r1", attempt: 1, status: "done", agent: "memmy", scope: "once", via: "DeepSeek Harness", reply: "macOS 15.6",
        createdAt: new Date(Date.now() - 60_000).toISOString(), finishedAt: new Date().toISOString(),
        origin: [{ kind: "user", text: "请王雨看版本" }],
        followup: null
      });
      const synced = {
        ...base,
        delivery: "已完成：版本是 15.6",
        followup: [
          { kind: "tool" as const, name: "等待协助结果", input: "memmy-project assist wait A7F3K1", output: "已完成：版本是 15.6", status: "done" as const, delivery: true },
          { kind: "text" as const, text: "王雨那边是 macOS 15.6，和我这边一致。" }
        ]
      };
      // The cloud returns the time as of each read.
      let reads = 0;
      const assistThread = vi.fn().mockImplementation(async () => {
        reads += 1;
        return detail([reads === 1 ? base : synced], { via: "DeepSeek Harness" });
      });
      const summary = thread({ agent: "memmy", via: "DeepSeek Harness" }, [base]);
      await act(async () => root.render(
        <I18nProvider language="zh-CN">
          <CollabAssistConversation thread={summary} collab={client({ assistThread })} onClose={() => undefined} />
        </I18nProvider>
      ));
      await act(async () => undefined);
      expect(document.body.textContent).toContain("收到结果之后的记录还在同步。");

      // The board row is unchanged; the panel itself re-reads what the requester uploaded.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5_000);
      });
      const text = document.body.textContent ?? "";
      expect(text).toContain("王雨那边是 macOS 15.6，和我这边一致。");
      expect(text).not.toContain("还在同步");

      // Nothing new can arrive after 30 minutes, so re-reading stops.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(31 * 60_000);
      });
      const calls = assistThread.mock.calls.length;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(60_000);
      });
      expect(assistThread.mock.calls.length).toBe(calls);
    } finally {
      vi.useRealTimers();
    }
  });

  it("结束超过 30 分钟仍没有收到后的记录时，不再说「还在同步」", async () => {
    const old = request({
      id: "r1", attempt: 1, status: "done", agent: "memmy", scope: "once", via: "DeepSeek Harness", reply: "macOS 15.6",
      createdAt: "2026-11-05T01:00:00Z", finishedAt: new Date(Date.now() - 45 * 60_000).toISOString(),
      origin: [{ kind: "user", text: "请王雨看版本" }],
      followup: null
    });
    const collab = client({ assistThread: vi.fn().mockResolvedValue(detail([old], { via: "DeepSeek Harness" })) });
    await act(async () => root.render(
      <I18nProvider language="zh-CN">
        <CollabAssistConversation thread={thread({ agent: "memmy", via: "DeepSeek Harness" }, [old])} collab={collab} onClose={() => undefined} />
      </I18nProvider>
    ));
    await act(async () => undefined);
    const text = document.body.textContent ?? "";
    expect(text).toContain("没有读到孙起的 DeepSeek Harness 收到结果之后的记录。");
    expect(text).not.toContain("还在同步");
  });

  it("左边缘往左拖可以把面板拉宽，宽度记在本机，下次打开沿用", async () => {
    window.localStorage.removeItem(ASSIST_PANEL_WIDTH_STORAGE_KEY);
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 1600 });
    const done = request({ status: "done", agent: "memmy", reply: "macOS 15.6", finishedAt: "2026-11-05T01:00:00Z" });
    const collab = client({ assistThread: vi.fn().mockResolvedValue(detail([done])) });
    const render = (value: AssistThread | null) => root.render(
      <I18nProvider language="zh-CN">
        <CollabAssistConversation thread={value} collab={collab} onClose={() => undefined} />
      </I18nProvider>
    );
    const panel = () => document.querySelector<HTMLElement>("[data-collab-assist-conversation]");
    const handle = () => document.querySelector<HTMLElement>("[data-collab-assist-conversation] [role='separator']")!;
    try {
      await act(async () => render(thread({ agent: "memmy" }, [done])));
      await act(async () => undefined);
      expect(panel()?.style.width).toBe("520px");
      expect(handle().getAttribute("aria-label")).toBe("调整协助会话宽度");

      // Drag the left edge 300 to the left: the panel becomes 300 wider.
      await act(async () => {
        handle().dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, clientX: 1000 }));
      });
      await act(async () => {
        window.dispatchEvent(new PointerEvent("pointermove", { clientX: 700 }));
        window.dispatchEvent(new PointerEvent("pointerup", { clientX: 700 }));
      });
      expect(panel()?.style.width).toBe("820px");
      expect(window.localStorage.getItem(ASSIST_PANEL_WIDTH_STORAGE_KEY)).toBe("820");

      // Dragging further still leaves the board a strip: at a 1600 window the maximum is 1600 - 48 - 240.
      await act(async () => {
        handle().dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, clientX: 700 }));
      });
      await act(async () => {
        window.dispatchEvent(new PointerEvent("pointermove", { clientX: 0 }));
        window.dispatchEvent(new PointerEvent("pointerup", { clientX: 0 }));
      });
      expect(panel()?.style.width).toBe("1312px");

      // Keyboard: the right arrow key narrows it.
      await act(async () => {
        handle().dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "ArrowRight" }));
      });
      expect(panel()?.style.width).toBe("1296px");

      // Closing and reopening keeps the last width.
      await act(async () => root.unmount());
      root = createRoot(container);
      await act(async () => render(thread({ agent: "memmy" }, [done])));
      expect(panel()?.style.width).toBe("1296px");

      // The window narrows: only the displayed width shrinks, the stored width stays the same.
      await act(async () => {
        Object.defineProperty(window, "innerWidth", { configurable: true, value: 1000 });
        window.dispatchEvent(new Event("resize"));
      });
      expect(panel()?.style.width).toBe("712px");
      expect(window.localStorage.getItem(ASSIST_PANEL_WIDTH_STORAGE_KEY)).toBe("1296");

      // In a very narrow window the panel fills the space and can no longer be dragged.
      await act(async () => {
        Object.defineProperty(window, "innerWidth", { configurable: true, value: 700 });
        window.dispatchEvent(new Event("resize"));
      });
      expect(panel()?.style.width).toBe("");
      expect(document.querySelector("[data-collab-assist-conversation] [role='separator']")).toBeNull();
    } finally {
      Object.defineProperty(window, "innerWidth", { configurable: true, value: 1024 });
      window.localStorage.removeItem(ASSIST_PANEL_WIDTH_STORAGE_KEY);
    }
  });

  it("关闭时还在路上的读取返回后，面板不会重新出现", async () => {
    const done = request({ status: "done", agent: "memmy", reply: "macOS 15.6", finishedAt: new Date().toISOString() });
    let resolveLate: ((value: ReturnType<typeof detail>) => void) | null = null;
    const assistThread = vi.fn()
      .mockResolvedValueOnce(detail([done]))
      .mockImplementationOnce(() => new Promise((resolve) => {
        resolveLate = resolve;
      }));
    const collab = client({ assistThread });
    const summary = thread({ agent: "memmy" }, [done]);
    const render = (value: AssistThread | null) => root.render(
      <I18nProvider language="zh-CN">
        <CollabAssistConversation thread={value} collab={collab} onClose={() => undefined} />
      </I18nProvider>
    );
    await act(async () => render(summary));
    await act(async () => undefined);
    // The board row changed, so it reads again; this read has not returned yet.
    await act(async () => render({ ...summary, lastActiveAt: "2026-11-05T02:00:00Z" }));
    expect(assistThread).toHaveBeenCalledTimes(2);
    // Close the panel, and only then let that read return.
    await act(async () => render(null));
    expect(document.querySelector("[data-collab-assist-conversation]")).toBeNull();
    await act(async () => {
      resolveLate?.(detail([done]));
    });
    expect(document.querySelector("[data-collab-assist-conversation]")).toBeNull();
  });

  it("旧请求没有会话内容时按已有内容显示", async () => {
    const old = request({ status: "done", agent: "claude_code", scope: "once", steps: [{ text: "运行命令 ls", output: "a.log" }], reply: "有一个日志。" });
    const collab = client({ assistThread: vi.fn().mockResolvedValue({ thread: { ...thread({ agent: "claude_code" }, [old]), sourceTask: null }, serverTime: null }) });
    await act(async () => root.render(
      <I18nProvider language="zh-CN">
        <CollabAssistConversation thread={thread({ agent: "claude_code" }, [old])} collab={collab} onClose={() => undefined} />
      </I18nProvider>
    ));
    await act(async () => undefined);
    const text = document.body.textContent ?? "";
    expect(text).toContain("王雨允许，由 Claude Code 执行 · 仅这一次");
    expect(text).toContain("运行命令 ls");
    expect(text).toContain("有一个日志。");
    expect(text).not.toContain("收到的提示词");
  });

  it("发起人等待授权时可以撤回，并能回到发起的任务；执行方由 Memmy 执行时可以打开那条任务", async () => {
    const collab = client({
      cancelAssist: vi.fn().mockResolvedValue(request({ status: "cancelled" })),
      assistThread: vi.fn().mockResolvedValue({ thread: { ...thread({ mine: true, requester: { ...REQUESTER, mine: true }, executor: { ...ME, mine: false } }, [request({ mine: true, sourceTask: "chat-src" })]), sourceTask: "chat-src" }, serverTime: null })
    });
    const onOpenTask = vi.fn();
    const pending = request({ mine: true, requester: { ...REQUESTER, mine: true }, executor: { ...ME, mine: false }, sourceTask: "chat-src" });
    await act(async () => root.render(
      <I18nProvider language="zh-CN">
        <CollabAssistConversation
          thread={thread({ mine: true, requester: { ...REQUESTER, mine: true }, executor: { ...ME, mine: false } }, [pending])}
          collab={collab}
          sourceTaskAvailable={(id) => id === "chat-src"}
          onOpenTask={onOpenTask}
          onClose={() => undefined}
        />
      </I18nProvider>
    ));
    await act(async () => undefined);
    expect(document.body.textContent).toContain("等待王雨授权");
    await act(async () => button("撤回请求")?.click());
    expect(collab.cancelAssist).toHaveBeenCalledWith("r1");
    await act(async () => button("打开发起的任务")?.click());
    expect(onOpenTask).toHaveBeenCalledWith("chat-src");

    const running = request({ status: "running", agent: "memmy", scope: "once" });
    const executing = client({ assistThread: vi.fn().mockResolvedValue({ thread: { ...thread({ agent: "memmy", conversationId: "chat-run" }, [running]), sourceTask: null }, serverTime: null }) });
    await act(async () => root.render(
      <I18nProvider language="zh-CN">
        <CollabAssistConversation thread={thread({ agent: "memmy", conversationId: "chat-run" }, [running])} collab={executing} onOpenTask={onOpenTask} onClose={() => undefined} />
      </I18nProvider>
    ));
    await act(async () => undefined);
    expect(document.body.textContent).toContain("正在执行…");
    await act(async () => button("在 Memmy 中打开任务")?.click());
    expect(onOpenTask).toHaveBeenCalledWith("chat-run");
  });

  it("按限时授权会直接执行的请求，看板与发起方卡片都不写「等待授权」", async () => {
    const grant = { minutes: 60, expiresAt: new Date(Date.now() + 30 * 60_000).toISOString(), active: true, agent: "memmy" };
    const waiting = request({ status: "pending", autoRun: true, grant, mine: true });
    await act(async () => root.render(
      <I18nProvider language="zh-CN">
        <ul><AssistBoardRow thread={thread({ status: "pending" }, [waiting])} selecting={false} onOpen={() => undefined} /></ul>
        <CollabAssistRequestCard request={waiting} collab={client()} />
      </I18nProvider>
    ));
    const text = document.body.textContent ?? "";
    expect(text).not.toContain("等待授权");
    expect(text).not.toContain("等待王雨授权");
    expect(text).toContain("按限时授权执行");
    expect(text).toContain("王雨给你的限时授权到");
    expect(text).toContain("王雨的 Memmy 会直接执行");
  });
});


describe("成员协助的宿主", () => {
  it("允许由 Memmy 执行后，直接打开项目里的那条 Memmy 任务", async () => {
    const onOpenTask = vi.fn();
    const collab = client({
      assistInbox: vi.fn().mockResolvedValue({ requests: [inbox] }),
      decideAssist: vi.fn().mockResolvedValue(request({ status: "running", agent: "memmy", scope: "once" })),
      assistExecutions: vi.fn()
        .mockResolvedValueOnce([])
        .mockResolvedValue([{
          requestId: "r1",
          threadId: "t1",
          projectId: "p1",
          agent: "memmy",
          status: "running",
          steps: [],
          conversationId: "chat-1",
          startedAt: "2026-11-04T08:42:00Z",
          finishedAt: null,
          failure: null
        }])
    });
    await act(async () => root.render(
      <I18nProvider language="zh-CN">
        <CollabAssistHost collab={collab} enabled onOpenTask={onOpenTask} />
      </I18nProvider>
    ));
    // A pending request in the inbox opens the authorization dialog directly, with Memmy as the default
    // executor.
    expect(document.body.textContent).toContain("孙起请求你的电脑协助");

    await act(async () => button("允许这一次")?.click());
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 700));
    });

    expect(collab.decideAssist).toHaveBeenCalledWith("r1", { action: "allow", agent: "memmy", scope: "once" });
    expect(onOpenTask).toHaveBeenCalledWith("chat-1");
    // No separate assist view opens.
    expect(document.body.textContent).not.toContain("孙起请求你的电脑协助");
    expect(document.body.textContent).not.toContain("结束授权");
  });

  it("演出演示时允许之后也进那条 Memmy 任务，不在看板上停下", async () => {
    // The guide is parked on the authorization dialog of step four.
    setDemoGuideStateForTest({
      status: "active",
      phase: "help-dialog",
      projectId: "p1",
      localProjectId: "local-1",
      memberUserId: REQUESTER.userId,
      memberName: "孙起",
      error: null,
      done: { task: true, ask: true, help: false },
      skipped: { task: false, ask: false, help: false },
      askDelivered: false,
      prefill: null,
      endReason: null,
      cloudEnded: false
    });
    const onOpenTask = vi.fn();
    const onOpenBoard = vi.fn();
    const collab = client({
      assistInbox: vi.fn().mockResolvedValue({ requests: [inbox] }),
      decideAssist: vi.fn().mockResolvedValue(request({ status: "running", agent: "memmy", scope: "once" })),
      assistExecutions: vi.fn().mockResolvedValue([{
        requestId: "r1",
        threadId: "t1",
        projectId: "p1",
        agent: "memmy",
        status: "running",
        steps: [],
        conversationId: "chat-1",
        startedAt: "2026-11-04T08:42:00Z",
        finishedAt: null,
        failure: null
      }])
    });
    await act(async () => root.render(
      <I18nProvider language="zh-CN">
        <CollabAssistHost collab={collab} enabled onOpenTask={onOpenTask} onOpenBoard={onOpenBoard} />
      </I18nProvider>
    ));
    await act(async () => button("允许这一次")?.click());
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 700));
    });

    // Same path as the real logic: open that task so the person sees the assist chip, the process, the result.
    // The assist detail on the right (technical details, injected prompt) is not meant for people, so the
    // guide must never stop there.
    expect(onOpenTask).toHaveBeenCalledWith("chat-1");
    expect(onOpenBoard).not.toHaveBeenCalled();
    expect(getDemoGuideState().phase).toBe("help-running");
  });

  it("演示里拿不到那条 Memmy 任务时，这一步按没有完成处理", async () => {
    setDemoGuideStateForTest({
      status: "active",
      phase: "help-dialog",
      projectId: "p1",
      localProjectId: "local-1",
      memberUserId: REQUESTER.userId,
      memberName: "孙起",
      error: null,
      done: { task: true, ask: true, help: false },
      skipped: { task: false, ask: false, help: false },
      askDelivered: false,
      prefill: null,
      endReason: null,
      cloudEnded: false
    });
    const onOpenTask = vi.fn();
    const collab = client({
      assistInbox: vi.fn().mockResolvedValue({ requests: [inbox] }),
      decideAssist: vi.fn().mockResolvedValue(request({ status: "running", agent: "memmy", scope: "once" })),
      // The executor side failed: no task will ever open, so it does not wait the full 15 seconds.
      assistExecutions: vi.fn().mockResolvedValue([{
        requestId: "r1",
        threadId: "t1",
        projectId: "p1",
        agent: "memmy",
        status: "failed",
        steps: [],
        conversationId: null,
        startedAt: "2026-11-04T08:42:00Z",
        finishedAt: null,
        failure: "本机任务没有建起来"
      }])
    });
    await act(async () => root.render(
      <I18nProvider language="zh-CN">
        <CollabAssistHost collab={collab} enabled onOpenTask={onOpenTask} />
      </I18nProvider>
    ));
    await act(async () => button("允许这一次")?.click());
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 700));
    });

    expect(onOpenTask).not.toHaveBeenCalled();
    expect(getDemoGuideState().error).toBe("这次协助没有执行成功。");
  });

  it("引导离开授权这一站时，授权弹窗立刻收起来，不等下一轮收件箱", async () => {
    vi.useFakeTimers();
    try {
      Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "visible" });
      // The guide is parked on the authorization dialog of step three.
      setDemoGuideStateForTest({
        status: "active",
        phase: "help-dialog",
        projectId: "p1",
        localProjectId: "local-1",
        memberUserId: REQUESTER.userId,
        memberName: "孙起",
        error: null,
        done: { task: true, ask: true, help: false },
        skipped: { task: false, ask: false, help: false },
        askDelivered: false,
        prefill: null,
        endReason: null,
        cloudEnded: false
      });
      const assistInbox = vi.fn().mockResolvedValue({ requests: [inbox] });
      await act(async () => root.render(
        <I18nProvider language="zh-CN">
          <CollabAssistHost collab={client({ assistInbox })} enabled />
        </I18nProvider>
      ));
      expect(document.body.textContent).toContain("孙起请求你的电脑协助");

      // Skip this step was clicked: the guide ends entirely (skipping step three ends it), so the dialog must
      // disappear at once.
      // It used to take the next inbox poll (5 seconds) to notice the request was gone, so people saw the
      // window linger after skipping.
      await act(async () => setDemoGuideStateForTest({
        status: "ended",
        phase: "complete",
        projectId: "p1",
        localProjectId: "local-1",
        memberUserId: REQUESTER.userId,
        memberName: "孙起",
        error: null,
        done: { task: true, ask: true, help: false },
        skipped: { task: false, ask: false, help: true },
        askDelivered: false,
        prefill: null,
        endReason: "finished",
        cloudEnded: false
      }));

      expect(document.body.textContent).not.toContain("孙起请求你的电脑协助");
      // The 5-second tick never came: the inbox was read only once, when the component mounted.
      expect(assistInbox).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("暂不处理后没有浮动气泡，仍能从项目看板重新打开授权", async () => {
    const collab = client({ assistInbox: vi.fn().mockResolvedValue({ requests: [inbox] }) });

    await act(async () => root.render(
      <I18nProvider language="zh-CN">
        <CollabAssistHost collab={collab} enabled />
      </I18nProvider>
    ));
    expect(button("允许这一次")).toBeDefined();
    await act(async () => document.querySelector<HTMLButtonElement>('button[aria-label="暂不处理"]')?.click());
    expect(button("允许这一次")).toBeUndefined();
    expect(document.body.textContent).not.toContain("有 1 条协助请求待处理");

    await act(async () => {
      expect(await requestAssistAuthorization(inbox.id)).toBe(true);
    });
    expect(button("允许这一次")).toBeDefined();
    expect(collab.decideAssist).not.toHaveBeenCalled();
  });

  it("限时授权的请求在审查结论要求确认后弹出授权弹窗", async () => {
    vi.useFakeTimers();
    try {
      Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "visible" });
      const granted = { ...inbox, granted: true, grantAgent: "claude_code", grantExpiresAt: null };
      const assistInbox = vi.fn()
        .mockResolvedValueOnce({ requests: [granted] })
        .mockResolvedValue({
          requests: [{
            ...granted,
            safety: { executor: { status: "confirm", reason: "附带的脚本会删除下载目录里的文件" } }
          }]
        });
      await act(async () => root.render(
        <I18nProvider language="zh-CN">
          <NotificationCenterProvider>
            <CollabAssistHost collab={client({ assistInbox })} enabled />
          </NotificationCenterProvider>
        </I18nProvider>
      ));
      // The verdict is not in yet: the time-limited grant is valid, so do not bother her.
      expect(document.body.textContent).not.toContain("孙起请求你的电脑协助");

      await act(async () => {
        await vi.advanceTimersByTimeAsync(5_000);
      });
      // The verdict requires her to look: it opens the authorization dialog like a request without a grant,
      // reason line included.
      expect(document.body.textContent).toContain("孙起请求你的电脑协助");
      expect(document.body.textContent).toContain("需要你确认：附带的脚本会删除下载目录里的文件");
      expect(document.querySelector(".memmy-notification-stack")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("只授权过这一次的后续请求直接弹授权面板，不再发通知卡", async () => {
    vi.useFakeTimers();
    try {
      Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "visible" });
      // The same investigation asks a second time with no time-limited grant in effect: the cloud puts it in
      // CONFIRM, and Memmy is not the executor, so nothing can be confirmed inside a task.
      const again = {
        ...inbox,
        status: "confirm" as const,
        attempt: 2,
        granted: false,
        lastAgent: "claude_code",
        conversationId: null,
        reason: "上一次查到一半，需要再跑一次"
      };
      await act(async () => root.render(
        <I18nProvider language="zh-CN">
          <NotificationCenterProvider>
            <CollabAssistHost collab={client({ assistInbox: vi.fn().mockResolvedValue({ requests: [again] }) })} enabled />
          </NotificationCenterProvider>
        </I18nProvider>
      ));

      // The dialog itself is the announcement: nothing floats over the window.
      expect(document.body.textContent).toContain("孙起请求你的电脑协助");
      expect(button("允许这一次")).toBeDefined();
      expect(document.querySelector(".memmy-notification-stack")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("后续请求由 Memmy 执行时不再弹面板，确认留在那条任务里", async () => {
    vi.useFakeTimers();
    try {
      Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "visible" });
      // Memmy ran it last time and that task still exists: confirming belongs at the bottom of the task, so
      // neither a dialog nor a notification pulls her out of what she is doing.
      const again = {
        ...inbox,
        status: "confirm" as const,
        attempt: 2,
        granted: false,
        lastAgent: "memmy",
        conversationId: "chat-1",
        reason: "上一次查到一半，需要再跑一次"
      };
      await act(async () => root.render(
        <I18nProvider language="zh-CN">
          <NotificationCenterProvider>
            <CollabAssistHost collab={client({ assistInbox: vi.fn().mockResolvedValue({ requests: [again] }) })} enabled />
          </NotificationCenterProvider>
        </I18nProvider>
      ));

      expect(document.body.textContent).not.toContain("孙起请求你的电脑协助");
      expect(button("允许这一次")).toBeUndefined();
      expect(document.querySelector(".memmy-notification-stack")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("请求在别处处理掉之后，开着的授权弹窗自己关上", async () => {
    vi.useFakeTimers();
    try {
      const assistInbox = vi.fn()
        .mockResolvedValueOnce({ requests: [inbox] })
        .mockResolvedValue({ requests: [{ ...inbox, status: "running" }] });
      Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "visible" });
      await act(async () => root.render(
        <I18nProvider language="zh-CN">
          <NotificationCenterProvider>
            <CollabAssistHost collab={client({ assistInbox })} enabled />
          </NotificationCenterProvider>
        </I18nProvider>
      ));
      expect(document.body.textContent).toContain("孙起请求你的电脑协助");
      expect(document.querySelector(".memmy-notification-stack")).toBeNull();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(5_000);
      });
      expect(document.body.textContent).not.toContain("孙起请求你的电脑协助");
    } finally {
      vi.useRealTimers();
    }
  });

  it("允许由外部 Agent 执行后，打开项目看板并展开这次协助", async () => {
    resetCollabProjectsStore();
    await loadCollabProjects({
      listProjects: vi.fn().mockResolvedValue({ projects: [{ id: "p1", name: "Memmy 内测反馈", localProjectId: "local-1" }] })
    } as unknown as CollabClient).catch(() => undefined);
    const onOpenBoard = vi.fn();
    const collab = client({
      assistInbox: vi.fn().mockResolvedValue({ requests: [inbox] }),
      decideAssist: vi.fn().mockResolvedValue(request({ status: "running", agent: "claude_code", scope: "once" }))
    });
    await act(async () => root.render(
      <I18nProvider language="zh-CN">
        <CollabAssistHost collab={collab} enabled onOpenBoard={onOpenBoard} />
      </I18nProvider>
    ));
    await act(async () => document.querySelector<HTMLButtonElement>('[role="combobox"]')?.click());
    await act(async () => button("Claude Code")?.click());
    await act(async () => button("允许这一次")?.click());

    expect(onOpenBoard).toHaveBeenCalledWith("local-1");
    expect(getAssistFocus()).toEqual({ projectId: "p1", threadId: "t1" });
    consumeAssistFocus();
    resetCollabProjectsStore();
  });

  it("后续协助直接弹出面板，在别处处理后面板自己关上", async () => {
    vi.useFakeTimers();
    try {
      // CONFIRM with no task behind it: the dialog is opened on the spot, and once the request is handled
      // elsewhere it closes on the next inbox read. No notification is involved either way.
      const assistInbox = vi.fn()
        .mockResolvedValueOnce({ requests: [{ ...inbox, status: "confirm", lastAgent: "memmy", conversationId: null }], dailyLimit: 20 })
        .mockResolvedValue({ requests: [], dailyLimit: 20 });
      Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "visible" });
      await act(async () => root.render(
        <I18nProvider language="zh-CN">
          <NotificationCenterProvider>
            <CollabAssistHost collab={client({ assistInbox })} enabled />
          </NotificationCenterProvider>
        </I18nProvider>
      ));
      expect(button("允许这一次")).toBeDefined();
      expect(document.querySelector(".memmy-notification-stack")).toBeNull();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(5_000);
      });
      expect(button("允许这一次")).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("项目设置的成员协助", () => {
  it("打开设置时就按列表带回的状态画，不等读取回来", async () => {
    // The cloud has not answered: the switch must already show the state from the list (on) and may not
    // paint off first and flip back.
    let resolveReading: (() => void) | null = null;
    const collab = client({
      assistReceiving: vi.fn().mockImplementation(() => new Promise((resolve) => {
        resolveReading = () => resolve({ projectId: "p1", enabled: true });
      })),
      assistGrants: vi.fn().mockResolvedValue({ grants: [], dailyLimit: 20 })
    });
    await act(async () => root.render(
      <I18nProvider language="zh-CN">
        <CollabAssistProjectSettings client={collab} projectId="p1" initialEnabled />
      </I18nProvider>
    ));

    const toggle = document.querySelector<HTMLButtonElement>("[role=switch]");
    expect(toggle?.getAttribute("aria-checked")).toBe("true");
    expect(toggle?.getAttribute("aria-busy")).toBe("false");

    await act(async () => resolveReading?.());
    expect(document.querySelector<HTMLButtonElement>("[role=switch]")?.getAttribute("aria-checked")).toBe("true");
  });

  it("完全没有已知状态时转圈，不先画成关着", async () => {
    const collab = client({
      assistReceiving: vi.fn().mockImplementation(() => new Promise(() => undefined)),
      assistGrants: vi.fn().mockResolvedValue({ grants: [], dailyLimit: 20 })
    });
    await act(async () => root.render(
      <I18nProvider language="zh-CN">
        <CollabAssistProjectSettings client={collab} projectId="p1" />
      </I18nProvider>
    ));

    const toggle = document.querySelector<HTMLButtonElement>("[role=switch]");
    // Marked as still reading: it does not look off and cannot be toggled.
    expect(toggle?.getAttribute("aria-busy")).toBe("true");
    expect(toggle?.disabled).toBe(true);
  });

  it("读取失败时保留已经画出的状态，只贴出没读到", async () => {
    const collab = client({
      assistReceiving: vi.fn().mockRejectedValue(new Error("boom")),
      assistGrants: vi.fn().mockResolvedValue({ grants: [], dailyLimit: 20 })
    });
    await act(async () => root.render(
      <I18nProvider language="zh-CN">
        <CollabAssistProjectSettings client={collab} projectId="p1" initialEnabled />
      </I18nProvider>
    ));
    await flush();

    expect(document.querySelector("[role=switch]")?.getAttribute("aria-checked")).toBe("true");
    expect(document.querySelector("[role='alert']")?.textContent).toContain("读取成员协助的设置没有完成");
  });

  it("拨过开关后写回项目列表，下次打开就按新状态画", async () => {
    resetCollabProjectsStore();
    await loadCollabProjects({
      listProjects: vi.fn().mockResolvedValue({
        projects: [{ id: "p1", name: "Memmy 内测反馈", localProjectId: "local-1", acceptAssist: false }]
      })
    } as unknown as CollabClient).catch(() => undefined);
    const collab = client({
      assistReceiving: vi.fn().mockResolvedValue({ projectId: "p1", enabled: false }),
      setAssistReceiving: vi.fn().mockResolvedValue({ projectId: "p1", enabled: true }),
      assistGrants: vi.fn().mockResolvedValue({ grants: [], dailyLimit: 20 })
    });
    await act(async () => root.render(
      <I18nProvider language="zh-CN">
        <CollabAssistProjectSettings client={collab} projectId="p1" initialEnabled={false} />
      </I18nProvider>
    ));
    await flush();
    await act(async () => document.querySelector<HTMLButtonElement>("[role=switch]")?.click());

    const stored = getCollabProjectsSnapshot().projects?.find((project) => project.id === "p1");
    expect(stored?.acceptAssist).toBe(true);
    resetCollabProjectsStore();
  });

  it("接收协助请求关掉时说明收在问号里；打开后在同一个字段里列出剩余时间", async () => {
    const expiresAt = new Date(Date.now() + 42 * 60_000 + 20_000).toISOString();
    const collab = client({
      assistReceiving: vi.fn().mockResolvedValue({ projectId: "p1", enabled: false }),
      setAssistReceiving: vi.fn().mockResolvedValue({ projectId: "p1", enabled: true }),
      assistGrants: vi.fn().mockResolvedValue({
        grants: [{
          projectId: "p1",
          projectName: "Memmy 内测反馈",
          grantee: REQUESTER,
          agent: "claude_code",
          active: true,
          minutes: 60,
          expiresAt,
          createdAt: null,
          revokedAt: null
        }],
        dailyLimit: 20
      })
    });
    await act(async () => root.render(
      <I18nProvider language="zh-CN">
        <CollabAssistProjectSettings client={collab} projectId="p1" />
      </I18nProvider>
    ));

    const toggle = document.querySelector<HTMLButtonElement>("[role=switch]");
    expect(document.body.textContent).toContain("接收协助请求");
    // The explanation is not permanent: it appears only when the question mark is clicked.
    expect(document.body.textContent).not.toContain("成员可以请你电脑上的 Agent 执行任务");
    const help = document.querySelector<HTMLButtonElement>("button[aria-label='协助说明']")!;
    await act(async () => help.click());
    expect(document.querySelector("[role='note']")?.textContent).toContain("成员可以请你电脑上的 Agent 执行任务，每次都会先问你");
    // Clicking the question mark only shows the explanation and never toggles the switch.
    expect(collab.setAssistReceiving).not.toHaveBeenCalled();
    expect(toggle?.getAttribute("aria-checked")).toBe("false");
    expect(document.querySelector("[aria-label='限时授权']")).toBeNull();

    await act(async () => toggle?.click());
    expect(collab.setAssistReceiving).toHaveBeenCalledTimes(1);
    expect(collab.setAssistReceiving).toHaveBeenCalledWith("p1", true);
    expect(document.querySelector("[aria-label='限时授权']")).toBeTruthy();
    expect(document.body.textContent).toContain("· 还剩 43 分钟");
    // The daily cap is gone: it no longer says "run today" or "20 times a day".
    expect(document.body.textContent).not.toContain("今天已执行");
    expect(document.body.textContent).not.toContain("20 次");
    expect(button("结束授权")).toBeTruthy();
    // Rate and duration limits moved into the assist request dialog; this section no longer repeats them.
    expect(document.body.textContent).not.toContain("单次最长 30 分钟");
  });

  it("限时授权一行：首字头像、成员名、换用下拉与结束授权按钮", async () => {
    const collab = client({
      assistReceiving: vi.fn().mockResolvedValue({ projectId: "p1", enabled: true }),
      assistGrants: vi.fn().mockResolvedValue({
        grants: [{
          projectId: "p1",
          projectName: "Memmy 内测反馈",
          grantee: REQUESTER,
          agent: "claude_code",
          active: true,
          minutes: 60,
          expiresAt: new Date(Date.now() + 42 * 60_000).toISOString(),
          createdAt: null,
          revokedAt: null
        }],
        dailyLimit: 20
      }),
      assistAgents: vi.fn().mockResolvedValue({
        agents: [{ sourceId: "claude_code", name: "Claude Code", available: true, group: "used", lastActiveAt: null }],
        defaultAgent: "claude_code"
      })
    });
    await act(async () => root.render(
      <I18nProvider language="zh-CN">
        <CollabAssistProjectSettings client={collab} projectId="p1" />
      </I18nProvider>
    ));
    await flush();

    // The field carries "Receive assist requests" itself and does not depend on the enclosing dialog.
    expect(document.body.textContent).toContain("接收协助请求");
    expect(document.body.textContent).toContain("孙起");
    // The avatar shows only the initial, and the name sits on its own line.
    expect(document.body.textContent).toContain("孙");
    // Which Agent executes is the select itself, so the text no longer repeats "executed by ...".
    const select = document.querySelector<HTMLSelectElement>("select[aria-label='孙起的请求由哪个 Agent 执行']");
    expect(select?.value).toBe("claude_code");
    expect(document.body.textContent).not.toContain("由 Claude Code 执行");
    const revoke = button("结束授权")!;
    expect(revoke.tagName).toBe("BUTTON");
    expect(revoke.className).toContain("settingsDangerSoft");
  });

  it("读取协助设置失败时，错误贴在字段里那一行下面", async () => {
    const collab = client({
      assistReceiving: vi.fn().mockRejectedValue(new Error("boom")),
      assistGrants: vi.fn().mockResolvedValue({ grants: [], dailyLimit: 20 }),
      assistAgents: vi.fn().mockResolvedValue({ agents: [], defaultAgent: "memmy" })
    });
    await act(async () => root.render(
      <I18nProvider language="zh-CN">
        <CollabAssistProjectSettings client={collab} projectId="p1" />
      </I18nProvider>
    ));
    await flush();

    const alert = document.querySelector("[role='alert']");
    expect(alert?.textContent).toContain("读取成员协助的设置没有完成");
    expect(alert?.className).toContain("settingsRowError");
  });

  it("开启但没有限时授权时什么都不多写", async () => {
    const collab = client({
      assistReceiving: vi.fn().mockResolvedValue({ projectId: "p1", enabled: true }),
      assistGrants: vi.fn().mockResolvedValue({ grants: [], dailyLimit: 20 }),
      assistAgents: vi.fn().mockResolvedValue({ agents: [], defaultAgent: "memmy" })
    });
    await act(async () => root.render(
      <I18nProvider language="zh-CN">
        <CollabAssistProjectSettings client={collab} projectId="p1" />
      </I18nProvider>
    ));
    await flush();

    expect(document.querySelector("[role=switch]")?.getAttribute("aria-checked")).toBe("true");
    // Without a grant it takes no space: no "time-limited grant / none" text and no grant row.
    expect(document.body.textContent).not.toContain("限时授权");
    expect(document.body.textContent).not.toContain("暂无");
    expect(document.querySelector("[aria-label='限时授权']")).toBeNull();
    expect(button("结束授权")).toBeUndefined();
    expect(document.querySelector("select")).toBeNull();
  });
});
