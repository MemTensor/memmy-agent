// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { KnowledgePage } from "../src/ui/page.js";
import type { KnowledgeSettings } from "../src/types.js";

let root: Root | undefined;
it.each(["zh-CN", "en-US"])("shows storage quota errors separately from other upload failures (%s)", async (language) => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const state: KnowledgeSettings = {
    authenticated: true, enabled: true, serviceAvailable: true,
    bases: [{ id: "base-1", name: "KB-2", selected: true }],
  };
  vi.stubGlobal("fetch", vi.fn(async (url: URL, init: RequestInit) => {
    const path = String(url);
    if (path.endsWith("/files") && init.method === "POST") {
      const file = (init.body as FormData).get("file") as File;
      return new Response(JSON.stringify(file.name === "quota.txt"
        ? { error: "Storage request rejected", code: "KNOWLEDGE_STORAGE_LIMIT_EXCEEDED" }
        : { error: "Service unavailable" }), { status: file.name === "quota.txt" ? 409 : 503 });
    }
    if (path.includes("/files")) return new Response(JSON.stringify({ files: [], total: 0, page: 1 }));
    if (path.includes("/folders")) return new Response(JSON.stringify({ folders: [] }));
    return new Response(JSON.stringify(state));
  }));
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(<KnowledgePage connection={{ baseUrl: "http://localhost:1234", localToken: "test" }} language={language} />);
  });
  const input = container.querySelector<HTMLInputElement>('input[type="file"]')!;
  Object.defineProperty(input, "files", { configurable: true, value: [new File(["quota"], "quota.txt"), new File(["other"], "other.txt")] });
  await act(async () => { input.dispatchEvent(new Event("change", { bubbles: true })); });
  const notice = container.querySelector(".mk-upload-toast")!.textContent;
  expect(notice).toContain(language === "zh-CN"
    ? "上传完成：成功 0 个，失败 2 个"
    : "Upload complete: 0 succeeded, 2 failed");
  const alert = container.querySelector<HTMLElement>(".mk-storage-alert")!;
  expect(alert.getAttribute("role")).toBe("alert");
  expect(alert.querySelector(".mk-toast-text")!.textContent).toBe(language === "zh-CN"
    ? "1 个文件未能上传：知识库总容量超限，请整理文件或升级套餐。"
    : "1 file(s) could not be uploaded: knowledge base storage limit exceeded. Remove files or upgrade your plan.");
  expect(alert.previousElementSibling?.classList.contains("mk-toolbar")).toBe(true);
  expect(alert.nextElementSibling?.classList.contains("mk-body")).toBe(true);
  expect(notice).toContain(language === "zh-CN" ? "1 个文件未能上传" : "1 file(s) failed to upload");
  expect(notice).not.toContain(language === "zh-CN" ? "2 个文件未能上传" : "2 file(s) failed to upload");
  Object.defineProperty(input, "files", { configurable: true, value: [new File(["quota"], "quota.txt")] });
  await act(async () => { input.dispatchEvent(new Event("change", { bubbles: true })); });
  expect(container.querySelector(".mk-upload-toast")).toBeNull();
  expect(container.querySelector(".mk-storage-alert")).not.toBeNull();
  await act(async () => { container.querySelector<HTMLButtonElement>(".mk-storage-alert button")!.click(); });
  expect(container.querySelector(".mk-storage-alert")).toBeNull();
});
afterEach(async () => {
  if (root) await act(async () => root?.unmount());
  root = undefined;
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
  vi.useRealTimers();
});
it("shows management only, with recall off by default and no exposed saved secret", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const state: KnowledgeSettings = {
    authenticated: true,
    enabled: false,
    serviceAvailable: true,
    maxBases: 50, currentPlanCode: "PRO",
    limits: { baseLimit: 50, storageBytes: 53687091200, membersPerBase: 10 },
    usage: { baseCount: 1, storageBytes: 1073741824, reservedUploadBytes: 0, reconciled: true },
    bases: [{ id: "base-1", name: "差旅制度", selected: false }],
  };
  const calls: { url: string; body?: Record<string, unknown> }[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: URL, init: RequestInit) => {
      const body = init.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ url: String(url), body });
      if (String(url).includes("/files"))
        return new Response(JSON.stringify({ files: [], total: 0, page: 1 }));
      if (body?.enabled !== undefined) state.enabled = body.enabled;
      if (Array.isArray(body?.selectedIds))
        state.bases.forEach(
          (base) =>
            (base.selected = (body.selectedIds as string[]).includes(base.id)),
        );
      return new Response(JSON.stringify(state));
    }),
  );
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(
      <KnowledgePage
        connection={{
          baseUrl: "http://localhost:1234",
          localToken: "local-test",
        }}
      />,
    );
  });
  const toggle = [
    ...container.querySelectorAll<HTMLButtonElement>('[role="switch"]'),
  ].find((item) =>
    (item.getAttribute("aria-label") ?? "").includes("差旅制度"),
  )!;
  expect(toggle).toBeDefined();
  expect(toggle.getAttribute("aria-checked")).toBe("false");
  expect(toggle.disabled).toBe(false);
  expect(container.textContent).toContain("差旅制度");
  expect(container.textContent).toContain("总容量：1.00G/50G");
  expect(container.textContent).toContain("可创建的知识库：1/50");
  expect(container.querySelector("textarea")).toBeNull();
  const fileInput =
    container.querySelector<HTMLInputElement>('input[type="file"]')!;
  expect(fileInput.multiple).toBe(true);
  expect(fileInput.hidden).toBe(true);
  expect(container.querySelector(".mk-empty-cta")).toBeNull();
  expect(container.textContent).toContain("每个文件最多 100 MB");
  const toolbar = container.querySelector(".mk-toolbar");
  expect(toolbar?.querySelector(".mk-count")).toBeNull();
  expect(toolbar?.textContent).toContain("直接上传");
  expect(toolbar?.textContent).toContain("新建文件夹");
  expect(toolbar?.textContent).toContain("共享管理");
  expect(toolbar?.textContent).toContain("参与召回");
  expect(toolbar?.querySelector(".mk-hactions .mk-recall-inline")).toBeNull();
  expect(
    toolbar?.querySelector('[aria-label="搜索文件"]')?.previousElementSibling?.classList.contains("mk-recall-inline"),
  ).toBe(true);
  expect(toolbar?.querySelector('[aria-label="更多操作"]')).toBeTruthy();
  expect(toolbar?.querySelector('[aria-label="搜索文件"]')).toBeTruthy();
  expect(container.querySelector(".mk-kbheader .mk-hactions")).toBeNull();
  expect(container.textContent).not.toContain("默认排序");
  expect(container.textContent).not.toContain("按名称");
  expect(container.textContent).not.toContain("内容(0)");
  expect(container.textContent).not.toMatch(/文件\s*\(\d+\)/);
  expect(container.textContent).not.toMatch(/\d+ 个文件/);
  // Group counts in the sidebar and the creation limit
  expect(container.querySelector(".mk-group-title")?.textContent).toBe(
    "个人 (1)",
  );
  expect(container.querySelector(".mk-group-count")).toBeNull();
  expect(container.querySelector(".mk-cover svg")).not.toBeNull();
  expect(container.querySelector(".mk-cover")?.textContent).toBe("");
  expect(container.querySelector("style")?.textContent).toContain(
    ".mk-group-title{display:flex;align-items:center;gap:6px;margin:0 0 2px;",
  );
  expect(container.querySelector(".mk-quota")?.textContent).toContain(
    "可创建的知识库：1/50",
  );
  expect(container.querySelector("style")?.textContent).toContain(
    ".mk-side-foot{padding:10px 16px}",
  );
  expect(container.querySelector("style")?.textContent).not.toContain(
    ".mk-side-foot{padding:10px 16px;border-top",
  );
  const createTrigger = container.querySelector<HTMLButtonElement>(".mk-new-btn");
  expect(createTrigger?.textContent?.trim()).toBe("");
  expect(createTrigger?.getAttribute("aria-label")).toContain("新建");
  expect(createTrigger?.dataset.windowDragExclusion).toBe("knowledge-create");
  expect(createTrigger).not.toBeNull();
  const knowledgeStyles = container.querySelector("style")?.textContent ?? "";
  expect(knowledgeStyles).toContain(".mk-side{");
  expect(knowledgeStyles).toContain("padding-top:24px");
  expect(knowledgeStyles).toContain(
    ".mk-side-head h2{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:20px;font-weight:500;line-height:28px;margin:0}",
  );
  expect(knowledgeStyles).toContain(
    ".mk-side-search{display:flex;align-items:center;gap:6px;margin:12px 12px 8px;",
  );
  expect(knowledgeStyles).toContain(
    ".mk-titleblock h1{font-size:20px;font-weight:500;line-height:28px;letter-spacing:0;margin:0;text-align:left}",
  );
  expect(knowledgeStyles).toContain(
    "margin-top:calc(24px - var(--codex-toolbar-height,46px))",
  );
  expect(knowledgeStyles).toContain(
    ".mk-kb{display:flex;align-items:center;gap:8px;min-height:32px;padding:5px 8px;",
  );
  expect(knowledgeStyles).toContain(
    ".mk-kb-name{font-size:13.5px;font-weight:400;line-height:20px;",
  );
  expect(knowledgeStyles).toContain("-webkit-app-region:no-drag");
  expect(knowledgeStyles).toContain(
    ".memmy-knowledge .mk-new-btn{position:relative;z-index:10000;",
  );
  expect(knowledgeStyles).toMatch(
    /\.memmy-knowledge \.mk-new-btn\{[^}]*background:var\(--mk-accent\)/,
  );
  await act(async () => {
    createTrigger!.click();
  });
  const createInput = [
    ...container.querySelectorAll<HTMLInputElement>("input"),
  ].find((item) => item.placeholder === "请输入知识库名称");
  expect(createInput?.maxLength).toBe(20);
  expect(container.querySelector(".mk-name-count")?.textContent).toBe("0/20");
  expect(container.querySelector('input[type="password"]')).toBeNull();
  expect(container.textContent).not.toContain("API Key");
  expect(container.textContent).not.toContain("MemOS 云服务连接");
  expect(container.querySelector('a[href*="memos-dashboard"]')).toBeNull();
  expect(calls.some((call) => call.url.includes("/credentials/reveal"))).toBe(
    false,
  );
  expect(calls.some((call) => call.url.includes("search"))).toBe(false);
  await act(async () => {
    toggle.click();
  });
  expect(
    calls.some(
      (call) =>
        call.body?.enabled === true &&
        Array.isArray(call.body?.selectedIds) &&
        (call.body.selectedIds as string[]).includes("base-1"),
    ),
  ).toBe(true);
  expect(toggle.getAttribute("aria-checked")).toBe("true");
});

it("moves read-only shared controls into the title row without an empty toolbar", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const state: KnowledgeSettings = {
    authenticated: true,
    enabled: true,
    serviceAvailable: true,
    bases: [
      {
        id: "shared-base",
        name: "质量报告",
        selected: true,
        shared: true,
        ownerName: "曹小滨",
      },
    ],
  };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: URL) => {
      const path = String(url);
      if (path.includes("/files"))
        return new Response(JSON.stringify({ files: [], total: 0, page: 1 }));
      if (path.includes("/folders"))
        return new Response(JSON.stringify({ folders: [] }));
      return new Response(JSON.stringify(state));
    }),
  );
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(
      <KnowledgePage
        connection={{
          baseUrl: "http://localhost:1234",
          localToken: "local-test",
        }}
      />,
    );
  });

  const header = container.querySelector(".mk-kbheader-readonly");
  const actions = header?.querySelector<HTMLElement>(".mk-kbheader-actions");
  expect(header?.querySelector("h1")?.textContent).toContain("质量报告");
  expect(actions?.textContent).toContain("参与召回");
  expect(actions?.querySelector('[aria-label="搜索文件"]')).toBeTruthy();
  expect(actions?.dataset.windowDragExclusion).toBe(
    "knowledge-readonly-actions",
  );
  expect(container.querySelector(".mk-toolbar")).toBeNull();
  expect(container.querySelector(".mk-search-bar")).toBeNull();
  expect(container.querySelector('[aria-label="更多操作"]')).toBeNull();
  expect(container.textContent).not.toContain("直接上传");
  expect(container.textContent).not.toContain("新建文件夹");
  expect(container.textContent).not.toContain("共享管理");
  expect(container.querySelector("style")?.textContent).toContain(
    ".mk-kbheader-actions{position:relative;z-index:10000;",
  );
  expect(container.querySelector("style")?.textContent).toContain(
    "pointer-events:auto;-webkit-app-region:no-drag",
  );

  await act(async () => {
    actions
      ?.querySelector<HTMLButtonElement>('[aria-label="搜索文件"]')
      ?.click();
  });
  expect(
    header?.querySelector<HTMLInputElement>('[aria-label="在知识库中搜索"]'),
  ).toBeTruthy();
  expect(header?.querySelector('[aria-label="关闭搜索"]')).toBeTruthy();
  expect(
    header?.querySelector(".mk-kbheader-actions-search"),
  ).toBeTruthy();
  expect(container.querySelector(".mk-search-bar")).toBeNull();
});

it("keeps long file names inside the name column and exposes the full name on hover", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const longName =
    "李佳奇-去哪儿旅行 L3 AI Coding 的研发平台与 Skills 实践.pdf";
  const state: KnowledgeSettings = {
    authenticated: true,
    enabled: true,
    serviceAvailable: true,
    bases: [{ id: "base-1", name: "质量报告", selected: true }],
  };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: URL) => {
      const path = String(url);
      if (path.includes("/files"))
        return new Response(
          JSON.stringify({
            files: [
              {
                id: "long-file",
                name: longName,
                status: "AVAILABLE",
                message: "",
              },
            ],
            total: 1,
            page: 1,
          }),
        );
      if (path.includes("/folders"))
        return new Response(JSON.stringify({ folders: [] }));
      if (path.includes("/members"))
        return new Response(JSON.stringify({ members: [] }));
      return new Response(JSON.stringify(state));
    }),
  );
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(
      <KnowledgePage
        connection={{
          baseUrl: "http://localhost:1234",
          localToken: "local-test",
        }}
      />,
    );
  });

  const name = container.querySelector<HTMLElement>(".mk-fname-wrap");
  expect(name?.getAttribute("aria-label")).toBe(longName);
  expect(name?.querySelector(".mk-fname")?.textContent).toBe(longName);
  expect(name?.querySelector('[role="tooltip"]')?.textContent).toBe(longName);
  const styles = container.querySelector("style")?.textContent ?? "";
  expect(styles).toContain(
    ".mk-fmeta{width:100%;max-width:100%;min-width:0;justify-self:stretch;",
  );
  expect(styles).toContain(
    ".mk-fname{display:block;width:100%;max-width:100%;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;",
  );
  expect(styles).toContain(
    ".mk-fname-wrap:hover .mk-fname-tooltip{opacity:1;visibility:visible;",
  );
});

it.each([
  ["zh", "处理中", "失败", "可用"],
  ["en", "Processing", "Failed", "Available"],
])("shows processing failures and stops polling them (%s)", async (language, processing, failed, available) => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  const reason = "文档内容超过解析长度上限，请拆分文件后重新上传";
  let fileRequests = 0;
  vi.stubGlobal("fetch", vi.fn(async (url: URL) => {
    const path = String(url);
    if (path.includes("/files")) {
      fileRequests++;
      return new Response(JSON.stringify({
        files: [
          { id: "large", name: "large.txt", status: fileRequests === 1 ? "PROCESSING" : "PROCESSING_FAILED", message: fileRequests === 1 ? "" : reason },
          { id: "ready", name: "ready.txt", status: "AVAILABLE", message: "" },
        ],
        total: 2,
        page: 1,
      }));
    }
    if (path.includes("/folders")) return new Response(JSON.stringify({ folders: [] }));
    if (path.includes("/members")) return new Response(JSON.stringify({ members: [] }));
    return new Response(JSON.stringify({
      authenticated: true,
      enabled: true,
      serviceAvailable: true,
      bases: [{ id: "base-1", name: "资料库", selected: true }],
    }));
  }));
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(<KnowledgePage connection={{ baseUrl: "http://localhost:1234", localToken: "local-test" }} language={language} />);
  });
  expect(fileRequests).toBe(1);
  expect(container.querySelector(".mk-dot-busy")?.textContent).toBe(processing);
  expect(container.querySelector(".mk-dot-ok")?.textContent).toBe(available);

  await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
  expect(fileRequests).toBe(2);
  expect(container.querySelector(".mk-dot-fail")?.textContent).toBe(failed);
  expect(container.querySelector(".mk-dot-busy")).toBeNull();
  expect(container.querySelector(".mk-fsub")?.textContent).toBe(reason);

  await act(async () => { await vi.advanceTimersByTimeAsync(15000); });
  expect(fileRequests).toBe(2);
});

it("lists a base linked through a collaboration project as shared, without a personal recall switch", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const state: KnowledgeSettings = {
    authenticated: true,
    enabled: false,
    serviceAvailable: true,
    bases: [
      {
        id: "project-base",
        name: "项目资料",
        selected: false,
        shared: true,
        ownerName: "丰盈锦鲤",
        viaProject: true,
      },
    ],
  };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: URL) => {
      const path = String(url);
      if (path.includes("/files"))
        return new Response(JSON.stringify({ files: [], total: 0, page: 1 }));
      if (path.includes("/folders"))
        return new Response(JSON.stringify({ folders: [] }));
      return new Response(JSON.stringify(state));
    }),
  );
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(
      <KnowledgePage
        connection={{
          baseUrl: "http://localhost:1234",
          localToken: "local-test",
        }}
      />,
    );
  });

  // The sidebar keeps the shared presentation: it appears under the shared group and states who it came from.
  const side = container.querySelector(".mk-side");
  expect(side?.textContent).toContain("共享 (1)");
  expect(side?.textContent).toContain("项目资料");
  expect(side?.textContent).toContain("来自 丰盈锦鲤");

  const row = [...container.querySelectorAll('[role="button"]')].find(
    (item) => item.textContent?.includes("项目资料"),
  )!;
  await act(async () => {
    row.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });

  const header = container.querySelector(".mk-kbheader-readonly");
  expect(header?.querySelector("h1")?.textContent).toContain("项目资料");
  // It explains where the base is visible from and its recall scope, and no longer offers a personal recall switch:
  // it takes part in recall only inside project tasks.
  expect(header?.textContent).toContain("项目成员可检索，仅在项目任务中参与召回");
  expect(header?.querySelector('[role="switch"]')).toBeNull();
  expect(header?.querySelector(".mk-recall-inline")).toBeNull();
  expect(container.querySelector('[aria-label="更多操作"]')).toBeNull();
  expect(container.textContent).not.toContain("直接上传");
});

it("removes a knowledge base from the list without waiting for delete to finish", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const state: KnowledgeSettings = {
    authenticated: true,
    enabled: true,
    serviceAvailable: true,
    bases: [
      { id: "keep", name: "保留库", selected: false },
      { id: "gone", name: "待删库", selected: true },
      {
        id: "share",
        name: "共享库",
        selected: false,
        shared: true,
        ownerName: "胡朗铿",
      },
    ],
  };
  let releaseDelete: ((value: Response) => void) | undefined;
  vi.stubGlobal(
    "fetch",
    vi.fn((url: URL, init: RequestInit) => {
      const path = String(url);
      if (path.includes("/files"))
        return Promise.resolve(
          new Response(JSON.stringify({ files: [], total: 0, page: 1 })),
        );
      if (path.includes("/folders"))
        return Promise.resolve(new Response(JSON.stringify({ folders: [] })));
      if (init.method === "DELETE" && path.includes("/bases/gone"))
        return new Promise<Response>((resolve) => {
          releaseDelete = resolve;
        });
      return Promise.resolve(new Response(JSON.stringify(state)));
    }),
  );
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(
      <KnowledgePage
        connection={{
          baseUrl: "http://localhost:1234",
          localToken: "local-test",
        }}
      />,
    );
  });
  const goneRow = [...container.querySelectorAll('[role="button"]')].find(
    (item) => item.textContent?.includes("待删库"),
  )!;
  await act(async () => {
    goneRow.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
  await act(async () => {
    container
      .querySelector<HTMLButtonElement>('[aria-label="更多操作"]')!
      .click();
  });
  await act(async () => {
    [...container.querySelectorAll("button")]
      .find((button) => button.textContent === "删除知识库")!
      .click();
  });
  expect(container.querySelector("#mk-delete-title")).not.toBeNull();
  await act(async () => {
    [...container.querySelectorAll("button")]
      .find((button) => button.textContent === "确认删除")!
      .click();
  });
  expect(container.querySelector("#mk-delete-title")).toBeNull();
  expect(container.textContent).not.toContain("待删库");
  expect(container.textContent).toContain("保留库");
  expect(container.textContent).toContain("共享库");
  expect(container.querySelector("h1")).toBeNull();
  expect(container.textContent).not.toContain("创建你的第一个知识库");
  expect(container.querySelector(".mk-kb-active")).toBeNull();
  expect(releaseDelete).toBeDefined();
});

it("removes a file from the list without waiting for delete to finish", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const state: KnowledgeSettings = {
    authenticated: true,
    enabled: true,
    serviceAvailable: true,
    bases: [{ id: "base-1", name: "资料库", selected: true }],
  };
  let releaseDelete: ((value: Response) => void) | undefined;
  vi.stubGlobal(
    "fetch",
    vi.fn((url: URL, init: RequestInit) => {
      const path = String(url);
      if (init.method === "DELETE" && path.includes("/files/big"))
        return new Promise<Response>((resolve) => {
          releaseDelete = resolve;
        });
      if (path.includes("/files"))
        return Promise.resolve(
          new Response(
            JSON.stringify({
              files: [
                {
                  id: "big",
                  name: "大文件.pdf",
                  status: "AVAILABLE",
                  message: "",
                },
                {
                  id: "small",
                  name: "小文件.txt",
                  status: "AVAILABLE",
                  message: "",
                },
              ],
              total: 2,
              page: 1,
            }),
          ),
        );
      if (path.includes("/folders"))
        return Promise.resolve(new Response(JSON.stringify({ folders: [] })));
      return Promise.resolve(new Response(JSON.stringify(state)));
    }),
  );
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(
      <KnowledgePage
        connection={{
          baseUrl: "http://localhost:1234",
          localToken: "local-test",
        }}
      />,
    );
  });
  expect(container.textContent).toContain("大文件.pdf");
  expect(container.textContent).toContain("小文件.txt");
  await act(async () => {
    container
      .querySelector<HTMLButtonElement>('[aria-label="删除 大文件.pdf"]')!
      .click();
  });
  expect(container.querySelector("#mk-file-delete-title")).not.toBeNull();
  await act(async () => {
    [...container.querySelectorAll("button")]
      .find((button) => button.textContent === "确认删除")!
      .click();
  });
  expect(container.querySelector("#mk-file-delete-title")).toBeNull();
  expect(container.textContent).not.toContain("大文件.pdf");
  expect(container.textContent).toContain("小文件.txt");
  expect(container.querySelector(".mk-modal-backdrop")).toBeNull();
  expect(releaseDelete).toBeDefined();
});

it("does not render the knowledge list while settings are still loading", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>(() => {})));
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(
      <KnowledgePage
        connection={{
          baseUrl: "http://localhost:1234",
          localToken: "local-test",
        }}
      />,
    );
  });
  expect(container.textContent).toContain("正在读取知识库配置…");
  expect(container.querySelector(".mk-side")).toBeNull();
  expect(container.querySelector(".mk-resize")).toBeNull();
});

async function renderKnowledge(state: KnowledgeSettings, onSignIn?: () => void) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response(JSON.stringify(state))),
  );
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(
      <KnowledgePage
        connection={{
          baseUrl: "http://localhost:1234",
          localToken: "local-test",
        }}
        onSignIn={onSignIn}
      />,
    );
  });
  return container;
}

it("shows a centered sign-in empty state without extra copy", async () => {
  const onSignIn = vi.fn();
  const container = await renderKnowledge(
    {
      authenticated: false,
      enabled: false,
      serviceAvailable: false,
      bases: [],
    },
    onSignIn,
  );
  expect(container.textContent).toContain("登录后即可使用知识库");
  expect(container.textContent).not.toContain("无需");
  expect(container.textContent).not.toContain("会出现在这里");
  expect(container.textContent).not.toContain("还没有知识库");
  expect(container.textContent).not.toContain("可创建的知识库");
  expect(container.querySelector(".mk-notice")).toBeNull();
  expect(container.querySelector(".mk-group-empty")).toBeNull();
  const signIn = [...container.querySelectorAll("button")].find((button) =>
    button.textContent?.includes("登录 Memmy"),
  );
  expect(signIn?.className).toContain("mk-primary");
  // While signed out there is no knowledge base sidebar and no drag divider
  expect(container.querySelector(".mk-side")).toBeNull();
  expect(container.querySelector(".mk-resize")).toBeNull();
  expect(container.querySelector(".mk-new-btn")).toBeNull();
  await act(async () => {
    signIn!.click();
  });
  expect(onSignIn).toHaveBeenCalledTimes(1);
});

it.each([
  [404, "目标用户不存在"],
  [409, "该成员已加入知识库"],
] as const)("shows the sharing error text in the modal for HTTP %i", async (status, message) => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const state: KnowledgeSettings = {
    authenticated: true,
    enabled: true,
    serviceAvailable: true,
    bases: [{ id: "base-1", name: "资料库", selected: true }],
  };
  vi.stubGlobal(
    "fetch",
    vi.fn((url: URL, init: RequestInit) => {
      const path = String(url);
      if (init.method === "POST" && path.includes("/members"))
        return Promise.resolve(
          new Response(JSON.stringify({ error: `[HTTP ${status}] ${message}` }), {
            status,
          }),
        );
      if (path.includes("/members"))
        return Promise.resolve(new Response(JSON.stringify({ members: [] })));
      if (path.includes("/files"))
        return Promise.resolve(
          new Response(JSON.stringify({ files: [], total: 0, page: 1 })),
        );
      if (path.includes("/folders"))
        return Promise.resolve(new Response(JSON.stringify({ folders: [] })));
      return Promise.resolve(new Response(JSON.stringify(state)));
    }),
  );
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(
      <KnowledgePage
        connection={{
          baseUrl: "http://localhost:1234",
          localToken: "local-test",
        }}
      />,
    );
  });
  await act(async () => {
    [...container.querySelectorAll("button")]
      .find((button) => button.textContent === "共享管理")!
      .click();
  });
  expect(container.textContent).toContain("用户 ID、手机号或邮箱");
  const knowledgeStyles = container.querySelector("style")?.textContent ?? "";
  expect(knowledgeStyles).toContain(
    ".mk-share-modal .mk-share-hint{font-size:12.5px;color:var(--mk-sub);line-height:1.7;margin:0 0 14px!important;white-space:normal;overflow-wrap:anywhere}",
  );
  expect(knowledgeStyles).not.toMatch(/\.mk-share-hint\{[^}]*white-space:nowrap/);
  expect(knowledgeStyles).toContain(
    ".mk-modal-backdrop{position:fixed;inset:0;top:var(--mk-modal-top,0px);background:rgba(27,42,39,.26);z-index:10050;display:grid;place-items:center}",
  );
  expect(knowledgeStyles).not.toContain("backdrop-filter");
  expect(knowledgeStyles).toContain(
    ".mk-action-modal{position:relative;box-sizing:border-box;width:400px;max-width:calc(100vw - 48px);min-width:0;overflow:hidden;",
  );
  expect(knowledgeStyles).toContain("grid-template-columns:minmax(0,1fr)");
  expect(knowledgeStyles).toContain(
    ".mk-name-field input{display:block;width:100%;max-width:100%;min-width:0;box-sizing:border-box;padding-right:52px}",
  );
  expect(getComputedStyle(container.querySelector(".mk-share-hint")!).whiteSpace).toBe("normal");
  const input = container.querySelector<HTMLInputElement>(
    '[aria-label="用户 ID、手机号或邮箱"]',
  )!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
      input,
      "1111",
    );
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => {
    container
      .querySelector<HTMLButtonElement>(".mk-share-form .mk-primary")!
      .click();
  });
  const shareError = container.querySelector(".mk-share-modal .mk-share-error");
  expect(shareError?.textContent).toBe(message);
  expect(getComputedStyle(shareError!).color).toBe("#c05a55");
  expect(container.querySelector(".mk-error")).toBeNull();
  expect(container.textContent).not.toContain("HTTP 404");
});

it("shows a centered retry empty state when knowledge is unavailable", async () => {
  const container = await renderKnowledge({
    authenticated: true,
    enabled: false,
    serviceAvailable: false,
    bases: [],
  });
  expect(container.textContent).toContain("知识库暂时还没准备好");
  expect(container.textContent).not.toContain("连不上");
  expect(container.textContent).not.toContain("会出现在这里");
  expect(container.textContent).not.toContain("可继续使用");
  expect(container.textContent).not.toContain("还没有知识库");
  expect(container.textContent).not.toContain("可创建的知识库");
  expect(container.querySelector(".mk-illust-warn")).not.toBeNull();
  // The sidebar is also absent when the service is unavailable
  expect(container.querySelector(".mk-side")).toBeNull();
  expect(container.querySelector(".mk-resize")).toBeNull();
  expect(
    [...container.querySelectorAll("button")].find((button) =>
      button.textContent === "重试",
    ),
  ).toBeDefined();
});

it("resizes the knowledge list from the divider and keeps the new button inside it", async () => {
  const store = new Map<string, string>();
  Object.defineProperty(window, "localStorage", {
    configurable: true,
    value: {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => { store.set(key, value); },
      removeItem: (key: string) => { store.delete(key); },
    },
  });
  const container = await renderKnowledge({
    authenticated: true,
    enabled: false,
    serviceAvailable: true,
    bases: [{ id: "base-1", name: "差旅制度", selected: false }],
  });
  const styles = container.querySelector("style")?.textContent ?? "";
  expect(styles).toContain(".mk-side{");
  expect(styles).toContain("box-shadow:none");
  expect(styles).not.toContain("border-right:1px solid var(--mk-line)");
  const handle = container.querySelector<HTMLElement>(".mk-resize");
  const side = container.querySelector<HTMLElement>(".mk-side");
  const button = container.querySelector<HTMLElement>(".mk-new-btn");
  expect(handle?.getAttribute("aria-valuenow")).toBe("244");
  expect(side?.contains(button ?? null)).toBe(true);
  expect(side?.style.width).toBe("244px");
  await act(async () => {
    handle?.dispatchEvent(new PointerEvent("pointerdown", { button: 0, clientX: 300, bubbles: true }));
  });
  await act(async () => {
    window.dispatchEvent(new PointerEvent("pointermove", { clientX: 360 }));
    window.dispatchEvent(new PointerEvent("pointerup"));
  });
  expect(side?.style.width).toBe("304px");
  expect(handle?.getAttribute("aria-valuenow")).toBe("304");
  expect(side?.contains(button ?? null)).toBe(true);
  expect(window.localStorage.getItem("memmy.knowledge.list-width")).toBe("304");
});

for (const maxBases of [10, 50]) {
  it(`keeps create enabled at ${maxBases}, shows the limit toast, and sends no create request`, async () => {
    const container = await renderKnowledge({
      authenticated: true, enabled: true, serviceAvailable: true, maxBases,
      bases: Array.from({ length: maxBases }, (_, i) => ({ id: `base-${i}`, name: `知识库${i}`, selected: false })),
    });
    const create = container.querySelector<HTMLButtonElement>(".mk-new-btn")!;
    expect(create.disabled).toBe(false);
    for (let i = 0; i < 2; i++) {
      await act(async () => { create.click(); });
      expect(container.querySelector('.mk-limit-toast[role="alert"]')?.textContent).toBe(`知识库数量已达上限（${maxBases}/${maxBases}）`);
      expect(container.querySelector('[role="dialog"]')).toBeNull();
    }
    expect(vi.mocked(fetch).mock.calls.some(([, init]) => init?.method === "POST")).toBe(false);
  });
}
