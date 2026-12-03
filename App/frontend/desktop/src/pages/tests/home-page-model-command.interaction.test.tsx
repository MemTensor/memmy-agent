// @vitest-environment happy-dom

import { webcrypto } from "node:crypto";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppClients } from "../../api/client-types.js";
import { AppProviders, useApiClients, type ApiClientsContextValue } from "../../app/providers.js";
import { agentActions, appActions } from "../../state/app-actions.js";
import { useAppState, type AppStateContextValue } from "../../state/app-state.js";
import { assignCatalogPreset, createModelWorkspace, upsertByokPreset } from "../../state/model-workspace.js";
import { HomePage } from "../home-page.js";
import { mockBootstrap } from "./fixtures/bootstrap.js";

const runtime = vi.hoisted(() => ({
  connection: {
    getReadyGeneration: vi.fn(() => 1),
    submitMessage: vi.fn(() => Promise.resolve()),
    status: vi.fn(),
    onStatusResult: vi.fn((handler: (chatId: string, content: string) => void) => {
      runtime.statusHandler = handler;
      return () => undefined;
    }),
    onHistoryDagResult: vi.fn(() => () => undefined),
    onChat: vi.fn(() => () => undefined)
  },
  ensureChatSubscription: vi.fn(),
  taskStateCoordinator: { refreshTaskState: vi.fn() },
  statusHandler: null as ((chatId: string, content: string) => void) | null
}));

vi.mock("../../app/agent-runtime-bridge.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../app/agent-runtime-bridge.js")>(),
  useAgentRuntimeBridge: () => runtime
}));

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const HASH_PRESET = "memmy-account-db8cf6de6ab1-agent";
const CHAT_ID = "model-command-test";

describe("HomePage slash menu actions", () => {
  let root: Root;
  let app: AppStateContextValue;
  let api: ApiClientsContextValue;

  function ObserveContexts() {
    app = useAppState();
    api = useApiClients();
    return null;
  }

  beforeEach(async () => {
    vi.stubGlobal("crypto", webcrypto);
    vi.clearAllMocks();
    Object.defineProperty(window, "localStorage", { configurable: true, value: createMemoryStorage() });
    Object.defineProperty(window, "sessionStorage", { configurable: true, value: createMemoryStorage() });
    const container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    const preset = upsertByokPreset(createModelWorkspace(), {
      presetId: HASH_PRESET,
      provider: "openai",
      endpoint: "https://model.example.test/v1",
      protocol: "openai-chat-completions",
      model: "test-model",
      capabilities: ["agent"]
    });
    const workspace = assignCatalogPreset(preset.workspace, "byok", "agent", preset.presetId);
    const clients = {
      runtimeConfig: {},
      memmyAgent: {
        listSlashCommands: vi.fn().mockResolvedValue([
          { command: "/new", title: "New chat", description: "Start a new chat", icon: "square-pen", argHint: "" },
          { command: "/model", title: "Model", description: "Show or switch model", icon: "brain", argHint: "[list|preset]" },
          { command: "/status", title: "Status", description: "Show status", icon: "activity", argHint: "" },
          { command: "/weather", title: "Weather", description: "Get current weather.", icon: "wand", argHint: "", kind: "skill", skillName: "weather" }
        ]),
        readWorkspaceEnvironment: vi.fn().mockResolvedValue(null)
      }
    } as unknown as AppClients;

    await act(async () => root.render(<AppProviders><ObserveContexts /><HomePage /></AppProviders>));
    await act(async () => {
      api.setClients(clients);
      app.dispatch(appActions.bootstrapLoaded({ ...mockBootstrap, app: { ...mockBootstrap.app, userMode: "byok" } }, "/main"));
      app.dispatch(appActions.modelConfigUpdated({ catalog: workspace.catalog }));
      app.dispatch(agentActions.modelCatalogLoaded([
        { name: HASH_PRESET, provider: "openai", model: "test-model", is_default: true, available: true }
      ], HASH_PRESET));
      app.dispatch(agentActions.newChatCreated(CHAT_ID));
      app.dispatch(agentActions.wsEventReceived({ event: "ready", connection_generation: 1 }));
      app.dispatch(agentActions.recoveryFinished(1));
    });
  });

  afterEach(() => {
    act(() => root.unmount());
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    document.body.replaceChildren();
  });

  it.each([["Enter", "/model"], ["Tab", "/model"], ["Enter", "/mod"]])("opens the model list on %s for %s instead of sending text", async (key, draft) => {
    setDraft(draft);
    const options = [...document.querySelectorAll('[role="option"]')];
    expect(options.map((option) => option.getAttribute("data-command"))).toEqual(["/model"]);
    expect(modelSelector().getAttribute("aria-expanded")).toBe("false");

    // Nothing is highlighted until the person arrows; ↑/↓ or a click picks the row.
    await pressKey("Down");
    await pressKey(key);

    expect(runtime.connection.submitMessage).not.toHaveBeenCalled();
    expect(composer().value).toBe("");
    expect(modelSelector().getAttribute("aria-expanded")).toBe("true");
    expect(document.activeElement).toBe(modelSelector());
    expect(document.querySelector(".agent-model-selector__menu")?.textContent).toContain("test-model");
  });

  it("opens the model list when /model is typed in full and sent", async () => {
    setDraft("/model");
    await pressKey("Escape");
    expect(document.querySelector('[role="listbox"]')).toBeNull();

    await pressKey("Enter");

    expect(runtime.connection.submitMessage).not.toHaveBeenCalled();
    expect(modelSelector().getAttribute("aria-expanded")).toBe("true");
  });

  it.each([`/model ${HASH_PRESET}`, "/model test-model"])("submits the manually entered command %s", async (command) => {
    setDraft(command);
    expect(document.querySelector('[role="listbox"]')).toBeNull();

    await pressKey("Enter");

    expect(runtime.connection.submitMessage).toHaveBeenCalledOnce();
    expect(runtime.connection.submitMessage).toHaveBeenCalledWith(expect.objectContaining({ content: command }), 1);
  });

  it("returns to the blank composer for /new without sending anything to the agent", async () => {
    setDraft("/new");
    expect([...document.querySelectorAll('[role="option"]')].map((option) => option.getAttribute("data-command"))).toEqual(["/new"]);

    await pressKey("Down");
    await pressKey("Enter");

    expect(runtime.connection.submitMessage).not.toHaveBeenCalled();
    expect(app.state.agent.currentChatId).toBeNull();
    expect(app.state.agent.blankDraftActive).toBe(true);
  });

  it("lists one flat menu for a bare slash", () => {
    setDraft("/");

    expect(document.querySelector('[role="listbox"] [role="group"]')).toBeNull();
    // An open conversation has no project picker, so the project entry is left out here.
    expect([...document.querySelectorAll('[role="option"]')].map((option) => option.getAttribute("data-command")))
      .toEqual(["/new", "/model", "/status", "/weather", "/tools"]);
    expect(document.querySelector('[role="listbox"]')?.textContent).toContain("天气");

    setDraft("/sta");
    expect([...document.querySelectorAll('[role="option"]')].map((option) => option.getAttribute("data-command")))
      .toEqual(["/status"]);
  });

  it("reads the context usage once when the menu opens and shows the share in its row", async () => {
    setDraft("/");
    setDraft("/s");
    expect(runtime.connection.status).toHaveBeenCalledOnce();
    expect(runtime.connection.status).toHaveBeenCalledWith(CHAT_ID);
    expect(statusRow()?.textContent).toContain("上下文用量");
    expect(statusRow()?.textContent).toContain("查看这段对话已经用了多少上下文。");

    await act(async () => runtime.statusHandler?.(CHAT_ID, "Model: openai / test-model\nContext: ~68k / 200k\nConversation: 3 user turns"));

    expect(statusRow()?.textContent).toContain("已用 34%，约 68k / 200k");
    // Nothing opens until the person picks the entry.
    expect(document.querySelector('[role="progressbar"]')).toBeNull();
    setDraft("/");
    expect(runtime.connection.status).toHaveBeenCalledOnce();
  });

  it("opens the usage card from the menu", async () => {
    setDraft("/上下文");
    await pressKey("Down");
    await pressKey("Enter");
    expect(runtime.connection.status).toHaveBeenLastCalledWith(CHAT_ID);
    expect(runtime.connection.submitMessage).not.toHaveBeenCalled();

    await act(async () => runtime.statusHandler?.(CHAT_ID, "Model: openai / test-model\nContext: ~180k / 200k\nConversation: 3 user turns"));

    const bar = document.querySelector('[role="progressbar"]');
    expect(bar?.getAttribute("aria-valuenow")).toBe("90");
    expect(document.querySelector('[role="status"]')?.textContent).toContain("快满了");
  });

  it("opens the plugins tab of Tool connections from /tools", async () => {
    setDraft("/tools");
    await pressKey("Down");
    await pressKey("Enter");

    expect(runtime.connection.submitMessage).not.toHaveBeenCalled();
    expect(app.state.navigation.currentPath).toBe("/tools");
    expect(window.location.hash).toBe("#tools-plugins");
  });

  it("finds a skill by its Chinese title and sends it as an explicit skill reference", async () => {
    setDraft("/天气");
    await pressKey("Down");
    await pressKey("Enter");
    expect(document.querySelector(".agent-composer-shell .composer-command-token")?.textContent).toBe("天气");

    const input = composer();
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
    act(() => {
      setter?.call(input, "天气 明天北京下雨吗");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(composer().value).toBe("天气 明天北京下雨吗");
    expect(document.querySelector('[role="listbox"]')).toBeNull();
    await pressKey("Enter");

    expect(runtime.connection.submitMessage).toHaveBeenCalledOnce();
    expect(runtime.connection.submitMessage).toHaveBeenCalledWith(
      expect.objectContaining({ chatId: CHAT_ID, content: "$weather 明天北京下雨吗" }),
      1
    );
  });

  it("inserts an inline capability at the caret and sends its skill reference without losing surrounding text", async () => {
    const draft = "先 /we 再总结";
    setDraft(draft, "先 /we".length);
    expect([...document.querySelectorAll('[role="option"]')].map((option) => option.getAttribute("data-command")))
      .toEqual(["/weather"]);

    await pressKey("Down");
    await pressKey("Enter");
    expect(composer().value).toBe("先 /weather 再总结");
    expect([composer().selectionStart, composer().selectionEnd]).toEqual(["先 /weather ".length, "先 /weather ".length]);

    await pressKey("Enter");
    expect(runtime.connection.submitMessage).toHaveBeenCalledWith(
      expect.objectContaining({ content: "先 $weather 再总结" }),
      1
    );
    expect(app.state.agent.messages.find((message) => message.role === "user")?.content)
      .toBe("先 /weather 再总结");
  });

  it("uses the moved caret to reopen a slash query without another text edit", async () => {
    setDraft("先 /we 再总结");
    expect(document.querySelector('[role="listbox"]')).toBeNull();
    const input = composer();
    await act(async () => {
      input.setSelectionRange("先 /we".length, "先 /we".length);
      input.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect([...document.querySelectorAll('[role="option"]')].map((option) => option.getAttribute("data-command")))
      .toEqual(["/weather"]);
  });

  it("keeps surrounding text when an inline action opens its panel", async () => {
    setDraft("先 /mod 再说", "先 /mod".length);
    await pressKey("Down");
    await pressKey("Enter");
    expect(composer().value).toBe("先 再说");
    expect(modelSelector().getAttribute("aria-expanded")).toBe("true");
  });

  function setDraft(value: string, caret = value.length) {
    const input = composer();
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
    act(() => {
      setter?.call(input, value);
      input.setSelectionRange(caret, caret);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(composer().value).toBe(value);
  }
});

function statusRow(): Element | undefined {
  return [...document.querySelectorAll('[role="option"]')].find((option) => option.getAttribute("data-command") === "/status");
}

function modelSelector(): HTMLButtonElement {
  const button = document.querySelector<HTMLButtonElement>('.agent-model-selector [role="combobox"]');
  if (!button) throw new Error("Missing model selector");
  return button;
}

function composer(): HTMLTextAreaElement {
  const input = document.querySelector<HTMLTextAreaElement>(".agent-composer-shell textarea");
  if (!input) throw new Error("Missing model command composer");
  return input;
}

async function pressKey(key: string) {
  await act(async () => composer().dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true })));
}

function createMemoryStorage(): Storage {
  const values = new Map<string, string>();
  return {
    get length() { return values.size; },
    clear: () => values.clear(),
    getItem: (key) => values.get(key) ?? null,
    key: (index) => [...values.keys()][index] ?? null,
    removeItem: (key) => values.delete(key),
    setItem: (key, value) => values.set(key, value)
  };
}
