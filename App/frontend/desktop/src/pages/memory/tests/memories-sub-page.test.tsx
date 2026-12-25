import { legacyScoringPanel } from "../../../../../../../Memory/tests/fixtures/legacy-plugin.js";
/** Memories sub page tests. */
import { renderToString } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../../../i18n/i18n-provider.js";
import { agentSourceDisplayName, MEMORY_AGENT_SOURCE_VALUES } from "../../agent-source-logos.js";
import {
  buildPanelItemsInput,
  loadMemoryDetail,
  loadMemoriesData,
  MemoriesSubPageView,
  processingRetryErrorKey
} from "../memories-sub-page.js";
import { ApiRequestError } from "../../../api/http.js";
import {
  createMemoryRuntimeClientStub,
  memoryDetailFixture,
  memoryListItemFixture,
  panelItemsFixture,
  panelItemsOutput
} from "./fixtures.js";
import { createMockMemoryRuntimeClient } from "./memory-runtime-fixtures.js";
import { displayMemoryTitle, independentGeneratedTitle, memoryDisplaySource, showsGeneratedSummaryRow } from "../memory-display.js";
import {
  MEMORY_SOURCE_AGENT_EXCLUSIONS,
  OTHER_MEMORY_SOURCE_AGENT
} from "../memory-agent-filter.js";

describe("MemoriesSubPage", () => {
  it("uses the canonical detail summary when legacy trace metadata still has a placeholder", () => {
    const detail = { ...memoryDetailFixture, item: { ...memoryDetailFixture.item,
      summary: "有效存储摘要", processing: undefined,
      metadata: { ...memoryDetailFixture.item.metadata, traceDetail: {
        ...(memoryDetailFixture.item.metadata.traceDetail as Record<string, unknown>), summary: "摘要总结中"
      } }
    } };
    const html = renderMemories({ status: "ready", data: panelItemsOutput([]), detail: { status: "ready", data: detail } });
    expect(html).toContain("有效存储摘要");
    expect(html).not.toContain("摘要总结中");
    detail.item.summary = "";
    const empty = renderMemories({ status: "ready", data: panelItemsOutput([]), detail: { status: "ready", data: detail } });
    expect(empty).not.toContain("摘要总结中");
  });
  it("在所有记忆列表明确标注没有提炼为记忆的观察和原因", () => {
    const html = renderMemories({ status: "ready", data: panelItemsOutput([{
      ...memoryListItemFixture,
      kind: "observed_activity",
      status: "archived",
      summary: "重复的窗口切换没有提供新上下文。",
      metadata: { source: "computer_history", observationStatus: "skipped", observationSkipReason: "重复的窗口切换没有提供新上下文。" }
    }]), detail: null });
    expect(html).toContain("未提炼为记忆");
    expect(html).toContain("重复的窗口切换没有提供新上下文。");
    expect(html).not.toContain("memory-card__score");
  });

  it("shows source envelopes and adjacent requests in the user detail block", () => {
    const detail = { ...memoryDetailFixture, item: { ...memoryDetailFixture.item,
      metadata: { ...memoryDetailFixture.item.metadata, traceDetail: {
        ...(memoryDetailFixture.item.metadata.traceDetail as Record<string, unknown>),
        userQuery: '<in-app-browser-context>\n上下文\n</in-app-browser-context>\n请保留记忆请求。'
      } }
    } };
    const html = renderMemories({ status: "ready", data: panelItemsOutput([memoryListItemFixture]), detail: { status: "ready", data: detail } });
    expect(html).toContain("请保留记忆请求。");
    expect(html).toContain("&lt;in-app-browser-context&gt;");
    expect(html).not.toContain("<in-app-browser-context>");
  });

  it("把搜索转换为只读取原始记忆的 PanelItemsInput", () => {
    expect(buildPanelItemsInput({ query: "偏好" })).toEqual({
      q: "偏好",
      layer: "L1",
      page: 1
    });
    expect(buildPanelItemsInput({ query: "偏好", page: 3 })).toEqual({
      q: "偏好",
      layer: "L1",
      page: 3
    });
    expect(buildPanelItemsInput({ sourceAgent: "cursor" })).toEqual({
      layer: "L1",
      sourceAgent: "cursor",
      page: 1
    });
    expect(buildPanelItemsInput({ sourceAgent: OTHER_MEMORY_SOURCE_AGENT })).toEqual({
      layer: "L1",
      excludedSourceAgents: MEMORY_SOURCE_AGENT_EXCLUSIONS,
      page: 1
    });
  });

  it("在 L1 搜索框内展示带图标的 Agent 筛选", () => {
    const html = renderMemories({ status: "ready", data: panelItemsOutput([]), detail: null });

    expect(html).toContain("memory-source-search-control");
    expect(html).toContain('id="memory-l1-agent-filter"');
    expect(html).toContain("memory-source-filter__all-icon");
    expect(html.match(/memory-source-filter__all-avatar/g)).toHaveLength(3);
    expect(html).toContain("memmy-rice.png");
    expect(html).not.toContain("lucide-bot");
    expect(html).toContain("全部 Agent");
    expect(html).toContain("按来源 Agent 筛选");
    expect(MEMORY_AGENT_SOURCE_VALUES).not.toContain("computer_history");
    expect(MEMORY_SOURCE_AGENT_EXCLUSIONS).toContain("computer_history");
  });

  it("筛选器和详情共用统一的 Agent 名称格式", () => {
    expect(MEMORY_AGENT_SOURCE_VALUES.map(agentSourceDisplayName)).toEqual([
      "Memmy",
      "Cursor",
      "Claude Code",
      "Codex",
      "Antigravity",
      "OpenCode",
      "OpenClaw",
      "Hermes",
      "DeepSeek Harness",
      "WorkBuddy",
      "Pi",
      "QwenWork"
    ]);
    expect(agentSourceDisplayName("MEMMY_AGENT")).toBe("Memmy");
    expect(agentSourceDisplayName("computer_history")).toBe("Memmy");
    expect(agentSourceDisplayName("claude-code")).toBe("Claude Code");
    expect(agentSourceDisplayName("OPENCLAW")).toBe("OpenClaw");
  });

  it("从导入 trace 的 tags 中识别来源 agent", () => {
    expect(memoryDisplaySource({ tags: ["trace", "cursor", "agent-source", "摘要排队中"] })).toBe("cursor");
  });

  it("优先使用列表项 metadata.source 展示来源 agent", () => {
    expect(memoryDisplaySource({ tags: ["database", "http"], metadata: { source: "codex" } })).toBe("codex");
  });

  it("展示自定义来源 agent 的原始名称", () => {
    expect(memoryDisplaySource({ tags: ["trace"], metadata: { source: "test_agent" } })).toBe("test_agent");
  });

  it("没有来源信息时归为未知，而不是 Memmy", () => {
    expect(memoryDisplaySource({ tags: ["trace"] })).toBe("unknown");
  });

  it("记忆列表使用与日志页一致的来源 Agent 标签", () => {
    const html = renderMemories({
      status: "ready",
      data: panelItemsOutput([{
        ...memoryListItemFixture,
        metadata: { source: "CODEX" }
      }]),
      detail: null
    });

    expect(html).toContain("memory-agent-source-tag");
    expect(html).toContain("memory-agent-source-tag__logo");
    expect(html).toContain('src="data:image/svg+xml');
    expect(html).toContain('aria-label="来源: Codex"');
    expect(html).toContain(">Codex</span>");
    expect(html).not.toContain("来源: codex");
    expect(html).not.toContain("memory-pill--source");
  });

  it("电脑历史记忆显示为 Memmy，同时保留真实来源供详情溯源", () => {
    const item = {
      ...memoryListItemFixture,
      metadata: { source: "computer_history" }
    };
    const html = renderMemories({ status: "ready", data: panelItemsOutput([item]), detail: null });

    expect(memoryDisplaySource(item)).toBe("computer_history");
    expect(html).toContain('aria-label="来源: Memmy"');
    expect(html).not.toContain('aria-label="来源: 电脑历史"');
  });

  it("摘要完成前展示用户原句，生成后把独立标题和摘要分成两行", () => {
    const trace = {
      id: "memory-trace-import",
      kind: "trace" as const,
      title: "修复自动扫描卡顿和标题占位",
      generatedTitle: "修复自动扫描卡顿和标题占位",
      memoryLayer: "L1",
      body: "## user\n\n修复自动扫描卡顿和标题占位\n\n## assistant\n\n已开始排查。"
    } as const;

    expect(displayMemoryTitle({
      ...trace,
      summary: ""
    })).toBe("修复自动扫描卡顿和标题占位");
    expect(displayMemoryTitle({
      ...trace,
      summary: "摘要整理中"
    })).toBe("修复自动扫描卡顿和标题占位");
    expect(displayMemoryTitle({
      ...trace,
      summary: "已修复自动扫描卡顿，并替换临时标题"
    })).toBe("修复自动扫描卡顿和标题占位");
    expect(displayMemoryTitle({
      id: "memory-trace-legacy",
      kind: "trace",
      title: "已修复自动扫描卡顿，并替换临时标题",
      summary: "已修复自动扫描卡顿，并替换临时标题",
      memoryLayer: "L1"
    })).toBe("已修复自动扫描卡顿，并替换临时标题");
  });

  it("trace 列表展示完整摘要", () => {
    const trace = {
      id: "memory-trace-summary-length",
      kind: "trace" as const,
      title: "fallback title",
      memoryLayer: "L1" as const
    };

    expect(displayMemoryTitle({
      ...trace,
      title: "甲".repeat(21),
      summary: "甲".repeat(21)
    })).toBe("甲".repeat(21));
    expect(displayMemoryTitle({
      ...trace,
      title: Array.from({ length: 21 }, (_value, index) => `word${index + 1}`).join(" "),
      summary: Array.from({ length: 21 }, (_value, index) => `word${index + 1}`).join(" ")
    })).toBe(Array.from({ length: 21 }, (_value, index) => `word${index + 1}`).join(" "));
  });

  it("Work Memory 列表标题使用 work topic，而不是 requirement 摘要", () => {
    expect(displayMemoryTitle({
      id: "memory-work-topic",
      kind: "work_memory",
      title: "SFT training pipeline",
      summary: "固定数据清洗流程",
      memoryLayer: "L1"
    })).toBe("SFT training pipeline");
  });

  it("经验列表使用生成标题，草稿标题走 waiting 用户原句", () => {
    expect(displayMemoryTitle({
      id: "policy_ready",
      kind: "policy",
      title: "使用 focused pytest",
      generatedTitle: "使用 focused pytest",
      summary: "当 pytest 失败时检查 sqlite 迁移输出",
      memoryLayer: "L2"
    })).toBe("使用 focused pytest");
    expect(displayMemoryTitle({
      id: "policy_draft",
      kind: "policy",
      title: "Policy: pytest retry",
      summary: "pytest workflow fails around sqlite migration output",
      sourceText: "请修 pytest 失败",
      memoryLayer: "L2"
    })).toBe("请修 pytest 失败");
  });

  it("span 列表展示子目标，详情只展示子目标和摘要", () => {
    const spanItem = {
      ...memoryListItemFixture,
      id: "span_38dff97911bbdf533513",
      kind: "span" as const,
      title: "span_38dff97911bbdf533513",
      generatedTitle: "单独生成的标题",
      summary: "阅读策略、指标和组合模型相关文件。",
      metadata: { spanGoal: "读取并分析源码，分类金融策略" }
    };
    const spanDetail = {
      item: {
        ...spanItem,
        body: "Goal: 读取并分析源码，分类金融策略\nSummary: 阅读策略、指标和组合模型相关文件。",
        sourceMemoryIds: [],
        metadata: {
          spanDetail: {
            toolCallStart: 1,
            toolCalls: [
              { id: "tool-1", name: "rg", input: { pattern: "span" }, output: "match" },
              { id: "tool-2", name: "npm_test", output: "passed" }
            ]
          },
          properties: {
            internal_info: {
              span: { span_goal: "读取并分析源码，分类金融策略" }
            }
          }
        }
      },
      version: 1,
      etag: "span-detail"
    };

    const html = renderMemories({
      status: "ready",
      data: panelItemsOutput([spanItem]),
      detail: { status: "ready", data: spanDetail }
    });

    expect(displayMemoryTitle(spanItem)).toBe("读取并分析源码，分类金融策略");
    expect(html).not.toContain('class="memory-card__title">读取并分析源码，分类金融策略');
    expect(html).not.toContain("memory-card__summary");
    expect(html).not.toContain("memory-drawer__title");
    expect(html).not.toContain("单独生成的标题");
    expect(html).toContain("子目标");
    expect(html).toContain("摘要");
    expect(html).toContain("阅读策略、指标和组合模型相关文件。");
    expect(html).toContain("相关步骤");
    expect(html).not.toContain("工具调用 · rg");
    expect(html).not.toContain("工具调用 · npm_test");
    expect(html).toContain('memory-tool-card__name">rg');
    expect(html).toContain('memory-tool-card__name">npm_test');
    expect(html).not.toContain("正文");
    expect(html).not.toContain("Goal:");
    expect(html).not.toContain("Summary:");
  });

  it("生成完成后的记忆卡显示标题和摘要两行，waiting 时只留用户原句和 pill", () => {
    const readyHtml = renderMemories({
      status: "ready",
      data: panelItemsOutput([memoryListItemFixture]),
      detail: null
    });
    expect(readyHtml).toContain("Memmy 记忆管理模块执行规范");
    expect(readyHtml).toContain("按照 codex 规范补齐 MemoryPage 页壳、MemOS Local View 子页和接入源管理复用。");
    expect(readyHtml).toContain("memory-card__summary");
    expect(readyHtml).not.toContain("摘要总结中");

    const waitingHtml = renderMemories({
      status: "ready",
      data: panelItemsOutput([{
        ...memoryListItemFixture,
        title: "尚未生成的标题",
        generatedTitle: undefined,
        summary: "RawTurn: raw_pending",
        sourceText: "请修复自动扫描卡顿",
        processing: processingRecord(memoryListItemFixture.id, "summary_pending", "summary")
      }]),
      detail: null
    });
    expect(waitingHtml).toContain("请修复自动扫描卡顿");
    expect(waitingHtml).not.toContain("尚未生成的标题");
    expect(waitingHtml).not.toContain("memory-card__summary");
    expect(waitingHtml).toContain("摘要总结中");
    expect(waitingHtml).not.toContain('memory-card__title">摘要总结中');
  });

  it("waiting 列表标题是记忆 id 时使用 sourceText", () => {
    const html = renderMemories({
      status: "ready",
      data: panelItemsOutput([{
        ...memoryListItemFixture,
        id: "trace_457c41a4ec1e730ecd39",
        title: "trace_457c41a4ec1e730ecd39",
        generatedTitle: undefined,
        sourceText: "旧经验为什么全变成这样了？我们最开始说的是「不要影响已有数据」",
        summary: "",
        processing: processingRecord("trace_457c41a4ec1e730ecd39", "summary_pending", "summary")
      }]),
      detail: null
    });
    expect(html).toContain('class="memory-card__title">旧经验为什么全变成这样了？我们最开始说的是「不要影响已有数据」');
    expect(html).toContain("摘要总结中");
    expect(html).not.toContain('class="memory-card__title">trace_457c41a4ec1e730ecd39');
  });

  it("waiting 列表缺少 sourceText 时使用 id，不重新提取原始正文", () => {
    const html = renderMemories({
      status: "ready",
      data: panelItemsOutput([{
        ...memoryListItemFixture,
        id: "trace_waiting_raw",
        title: "RawTurn: raw_pending",
        generatedTitle: undefined,
        sourceText: undefined,
        summary: "",
        body: "User:\n请修复自动扫描卡顿",
        processing: processingRecord("trace_waiting_raw", "summary_pending", "summary")
      }]),
      detail: null
    });
    expect(html).toContain('class="memory-card__title">trace_waiting_raw');
    expect(html).not.toContain('class="memory-card__title">请修复自动扫描卡顿');
    expect(html).toContain("摘要总结中");
    expect(html).not.toContain("RawTurn: raw_pending");
  });

  it.each(["summary_pending", "summarizing"] as const)("%s 不从正文恢复已过滤的上下文或占位状态", (state) => {
    for (const sourceText of [undefined, "摘要总结中"]) {
      const html = renderMemories({
        status: "ready",
        data: panelItemsOutput([{
          ...memoryListItemFixture,
          id: "trace_context_only", title: "<timestamp>today</timestamp>",
          generatedTitle: undefined, sourceText, summary: "",
          body: 'User:\n<in-app-browser-context source="ambient-ui-state">\n页面正文\n</in-app-browser-context>\nAssistant:\nDone',
          processing: processingRecord("trace_context_only", state, "summary")
        }]), detail: null
      });
      expect(html).toContain('class="memory-card__title">trace_context_only');
      expect(html).toContain("摘要总结中");
      expect(html).not.toContain("in-app-browser-context");
      expect(html).not.toContain("页面正文");
      expect(html).not.toContain("timestamp");
    }
  });

  it.each(["failed", "ready"] as const)("%s 的 trace 使用语义预览或 ID，不能恢复历史标签", (state) => {
    for (const summary of ["", "摘要总结中"]) {
      for (const sourceText of ["请修复标题", undefined, "摘要总结中"]) {
        const html = renderMemories({
          status: "ready",
          data: panelItemsOutput([{
            ...memoryListItemFixture, kind: "trace", id: "trace_context_fallback",
            title: "<timestamp>today</timestamp>", generatedTitle: undefined, summary, sourceText,
            body: 'User:\n<in-app-browser-context source="ambient-ui-state">\n页面正文\n</in-app-browser-context>\nAssistant:\nDone',
            processing: { ...processingRecord("trace_context_fallback", "ready", "summary"), state }
          }]), detail: null
        });
        expect(html).toContain(`class="memory-card__title">${sourceText === "请修复标题" ? sourceText : "trace_context_fallback"}`);
        expect(html).not.toContain("in-app-browser-context");
        expect(html).not.toContain("timestamp");
        expect(html).not.toContain("页面正文");
      }
    }
  });

  it("摘要完成进入 embedding 阶段后使用生成标题，不继续显示预览", () => {
    const html = renderMemories({
      status: "ready",
      data: panelItemsOutput([{
        ...memoryListItemFixture,
        generatedTitle: "扫描标题修复", sourceText: "请修复扫描后的记忆标题",
        processing: processingRecord(memoryListItemFixture.id, "embedding_pending", "embedding")
      }]), detail: null
    });
    expect(html).toContain('class="memory-card__title">扫描标题修复');
    expect(html).not.toContain('class="memory-card__title">请修复扫描后的记忆标题');
  });

  it("waiting 的记忆详情不显示标题，并把记忆摘要固定成摘要总结中", () => {
    const waitingDetail = {
      ...memoryDetailFixture,
      item: {
        ...memoryDetailFixture.item,
        title: "尚未生成的标题",
        summary: "RawTurn: raw_pending",
        processing: processingRecord(memoryDetailFixture.item.id, "summarizing", "summary"),
        metadata: {
          ...memoryDetailFixture.item.metadata,
          traceDetail: {
            ...(memoryDetailFixture.item.metadata.traceDetail as Record<string, unknown>),
            summary: "RawTurn: raw_pending"
          }
        }
      }
    };
    const html = renderMemories({
      status: "ready",
      data: panelItemsOutput([{
        ...memoryListItemFixture,
        processing: processingRecord(memoryListItemFixture.id, "summarizing", "summary")
      }]),
      detail: { status: "ready", data: waitingDetail }
    });
    expect(html).toContain("记忆摘要");
    expect(html).toContain("摘要总结中");
    expect(html).not.toContain("尚未生成的标题");
    expect(html).not.toContain("RawTurn: raw_pending");
    expect(html).not.toContain("memory-drawer__title");
  });

  it("旧记忆没有独立标题时不把截断摘要排成两行", () => {
    const summary = "已修复自动扫描卡顿，并验证标题与摘要显示。".repeat(6);
    const truncated = `${summary.slice(0, 77)}...`;
    const legacy = {
      ...memoryListItemFixture,
      id: "trace_legacy_long",
      title: truncated,
      generatedTitle: undefined,
      summary,
      processing: undefined
    };
    expect(independentGeneratedTitle(legacy)).toBeUndefined();
    expect(showsGeneratedSummaryRow(legacy, false)).toBe(false);
    const html = renderMemories({
      status: "ready",
      data: panelItemsOutput([legacy]),
      detail: {
        status: "ready",
        data: {
          ...memoryDetailFixture,
          item: {
            ...memoryDetailFixture.item,
            ...legacy,
            body: `Summary: ${summary}`,
            sourceMemoryIds: [],
            metadata: memoryDetailFixture.item.metadata
          }
        }
      }
    });
    expect(html).not.toContain("memory-card__summary");
    expect(html).not.toContain(truncated);
    expect(html).toContain(summary);
    expect(html).not.toContain("memory-drawer__title");
  });

  it("记忆抽屉把生成标题放在 id 下面", () => {
    const html = renderMemories({
      status: "ready",
      data: panelItemsOutput([memoryListItemFixture]),
      detail: { status: "ready", data: memoryDetailFixture }
    });
    const identity = html.match(/<div class="memory-drawer__identity">([\s\S]*?)<\/div>/);
    expect(identity?.[1]).toContain("memory-drawer__eyebrow");
    expect(identity?.[1]).not.toContain("memory-drawer__title");
    expect(html).toContain("memory-drawer__title");
    expect(html.indexOf("memory-drawer__eyebrow")).toBeLessThan(html.indexOf("memory-drawer__title"));
  });

  it("搜索列表和点击详情都调用 memoryRuntime client", async () => {
    const client = createMemoryRuntimeClientStub({
      listPanelItems: vi.fn(async () => panelItemsFixture),
      getMemory: vi.fn(async () => memoryDetailFixture)
    });

    await expect(loadMemoriesData(client, buildPanelItemsInput({ query: "偏好" }))).resolves.toEqual(panelItemsFixture);
    await expect(loadMemoryDetail(client, memoryListItemFixture)).resolves.toEqual(memoryDetailFixture);

    expect(client.listPanelItems).toHaveBeenCalledWith({ q: "偏好", layer: "L1", page: 1 });
    expect(client.getMemory).toHaveBeenCalledWith("memory-trace-1");
  });

  it("mock runtime 列表搜索索引包含记忆 id", async () => {
    const client = createMockMemoryRuntimeClient();

    const list = await client.listPanelItems({ layer: "L1", q: "memory-trace-1", page: 1 });

    expect(list.items.map((item) => item.id)).toEqual(["memory-trace-1"]);
  });

  it("多页记忆列表渲染分页控件", () => {
    const html = renderMemories({
      status: "ready",
      data: {
        ...panelItemsOutput([memoryListItemFixture]),
        total: 43,
        totalPages: 3,
        hasNext: true
      },
      detail: null
    });

    expect(html).toContain("记忆分页");
    expect(html).toContain('value="1"');
    expect(html).toContain("/ 3 页");
    expect(html).toContain('data-icon="chevron-left"');
    expect(html).toContain('data-icon="chevron-right"');
    expect(html).not.toContain("共 43 条");
  });

  it.each(["openclaw", "hermes", "dsh"] as const)("renders actual %s migration panel scores including historical zeros", async (agent) => {
    for (const scenario of ["zero", "historical-zero", "pending", "reflection-only", "nonzero", "historical-pending"] as const) {
      const { panel } = await legacyScoringPanel(agent, scenario);
      const html = renderMemories({ status: "ready", data: panel, detail: null });
      if (scenario === "zero" || scenario === "historical-zero") {
        expect(html).toContain("V 0.00 · α 0.00");
        expect(html).toContain("反思");
      } else if (scenario === "nonzero") {
        expect(html).toContain("V 0.25 · α 0.50");
      } else {
        expect(html).not.toContain("memory-card__score");
        if (scenario === "reflection-only") expect(html).toContain("反思");
      }
    }
  });

  it("隐藏未评分指标和执行片段并保留真实零分", () => {
    const render = (patch: Partial<typeof memoryListItemFixture>) => renderMemories({
      status: "ready", data: panelItemsOutput([{ ...memoryListItemFixture, ...patch }]), detail: null
    });
    const pending = render({ metrics: { value: 0, alpha: 0, reflectionDone: false, valuePending: true, alphaPending: true } });
    expect(pending).not.toContain("memory-card__score");
    expect(pending).not.toContain("V 0.00");
    const zero = render({ metrics: { value: 0, alpha: 0, reflectionDone: true } });
    expect(zero).toContain("V 0.00 · α 0.00");
    const partial = render({ metrics: { value: 0, alpha: 0.5, reflectionDone: true, valuePending: true } });
    expect(partial).not.toContain("memory-card__score");
    const span = render({ kind: "span", title: "hidden-span-title", metrics: undefined });
    expect(span).not.toContain("hidden-span-title");
    expect(span).not.toContain("V -");
    expect(span).not.toContain("暂无评分数据");
    expect(render({ metrics: undefined })).not.toContain("memory-card__score");
  });

  it("把结构化处理状态渲染成用户可理解的提示", () => {
    const base = {
      ...memoryListItemFixture,
      metrics: undefined,
      tags: ["agent-source", "cursor"]
    };

    const summaryHtml = renderMemories({
      status: "ready",
      data: panelItemsOutput([{
        ...base,
        id: "memory-summary",
        processing: processingRecord("memory-summary", "summary_pending", "summary")
      }]),
      detail: null
    });
    expect(summaryHtml).toContain("摘要总结中");

    const indexHtml = renderMemories({
      status: "ready",
      data: panelItemsOutput([{
        ...base,
        id: "memory-index",
        processing: processingRecord("memory-index", "embedding_pending", "embedding")
      }]),
      detail: null
    });
    expect(indexHtml).toContain("索引建立中");

    const readyHtml = renderMemories({
      status: "ready",
      data: panelItemsOutput([{
        ...base,
        id: "memory-ready",
        summary: "已完成的真实摘要",
        processing: processingRecord("memory-ready", "ready", null)
      }]),
      detail: null
    });
    expect(readyHtml).not.toContain("摘要总结中");
    expect(readyHtml).not.toContain("索引建立中");

    const doneHtml = renderMemories({
      status: "ready",
      data: panelItemsOutput([
        {
          ...base,
          id: "memory-reflection-done",
          processing: processingRecord("memory-reflection-done", "ready", null),
          metrics: { value: 0.8, alpha: 0.6, reflectionDone: true }
        }
      ]),
      detail: null
    });
    expect(doneHtml).toContain('data-icon="sparkles"');
    expect(doneHtml).toContain("反思");
    expect(doneHtml).not.toContain("反思生成中");
  });

  it("保留结果未知的记忆并禁止立即重复请求", () => {
    const processing = {
      memoryId: memoryListItemFixture.id, state: "failed" as const, stage: "summary" as const,
      activeJobId: null, attemptCount: 1, manualRetryCount: 0, retryAction: "none" as const,
      errorCode: "CREDIT_CALL_UNCERTAIN", errorMessage: "provider outcome unknown",
      failedAt: "2026-06-03T09:30:00.000Z", updatedAt: "2026-06-03T09:30:00.000Z"
    };
    const html = renderMemories({
      status: "ready", data: panelItemsOutput([{ ...memoryListItemFixture, processing }]),
      detail: { status: "ready", data: { ...memoryDetailFixture, item: { ...memoryDetailFixture.item, processing } } }
    }, "zh-CN", { onRetryProcessing: vi.fn(), onOpenSettings: vi.fn() });
    expect(html).toContain("调用结果尚待核实");
    expect(html).toContain("不会自动重复请求");
    expect(html).not.toContain("立即重试");
    expect(html).not.toContain("稍后将自动重试");
  });

  it.each(["摘要模型未配置", "summary model is not configured", "source summary model is not configured"])("识别摘要模型配置错误并提供设置与重试操作：%s", errorMessage => {
    const processing = {
      memoryId: memoryListItemFixture.id,
      state: "failed" as const,
      stage: "summary" as const,
      activeJobId: null,
      attemptCount: 3,
      manualRetryCount: 0,
      retryAction: "open_settings" as const,
      errorCode: "model_configuration",
      errorMessage,
      failedAt: "2026-06-03T09:30:00.000Z",
      updatedAt: "2026-06-03T09:30:00.000Z"
    };
    const html = renderMemories({
      status: "ready",
      data: panelItemsOutput([{ ...memoryListItemFixture, processing }]),
      detail: {
        status: "ready",
        data: {
          ...memoryDetailFixture,
          item: { ...memoryDetailFixture.item, processing }
        }
      }
    }, "zh-CN", {
      onRetryProcessing: vi.fn(),
      onOpenSettings: vi.fn()
    });

    expect(html).toContain("处理失败");
    expect(html).toContain("这条记忆处理失败");
    expect(html).not.toContain("当前模型 Token 余额不足");
    expect(html).toContain("请先配置摘要模型。");
    expect(html).not.toContain("收起详情");
    expect(html).not.toContain("error-notice-detail");
    expect(html).not.toContain("失败原因");
    expect(html).not.toContain("失败时间");
    expect(html).toContain("重试");
    expect(html).toContain("检查模型设置");
    expect(html).toContain("memory-pill--failed");
    expect(html).not.toContain("已尝试次数");
  });

  it.each(["quota_exhausted", "40308", "40309"])("收到额度错误码 %s 时提示模型 Token 余额不足", (errorCode) => {
    const processing = {
      memoryId: memoryListItemFixture.id,
      state: "failed" as const,
      stage: "summary" as const,
      activeJobId: null,
      attemptCount: 3,
      manualRetryCount: 0,
      retryAction: "open_settings" as const,
      errorCode,
      errorMessage: "account quota exhausted",
      failedAt: "2026-06-03T09:30:00.000Z",
      updatedAt: "2026-06-03T09:30:00.000Z"
    };
    const html = renderMemories({
      status: "ready",
      data: panelItemsOutput([{ ...memoryListItemFixture, processing }]),
      detail: {
        status: "ready",
        data: {
          ...memoryDetailFixture,
          item: { ...memoryDetailFixture.item, processing }
        }
      }
    });

    expect(html).toContain("这条记忆处理失败");
    expect(html).toContain("当前模型 Token 余额不足，请更换模型后重试");
    expect(html).not.toContain("account quota exhausted");
    expect(html).not.toContain("收起详情");
  });

  it.each([
    ["summary_pending", "summary", false, null],
    // Older services also set autoRetryScheduled on the first queued attempt.
    ["summary_pending", "summary", true, null],
    ["summary_pending", "summary", true, "temporary provider failure"],
    ["summarizing", "summary", false, "temporary provider failure"],
    ["embedding_pending", "embedding", true, "temporary provider failure"],
    ["embedding", "embedding", false, "temporary provider failure"],
    ["ready", null, true, null],
    ["ready_text_only", null, false, "input too long"]
  ] as const)("后台状态 %s / %s / autoRetry=%s 不显示失败卡", (state, stage, autoRetryScheduled, errorMessage) => {
    const processing = {
      memoryId: memoryListItemFixture.id,
      state,
      stage,
      activeJobId: "summary-retry",
      attemptCount: errorMessage ? 1 : 0,
      manualRetryCount: 0,
      retryAction: "retry" as const,
      errorCode: errorMessage ? "transient_provider_error" : null,
      errorMessage,
      failedAt: errorMessage ? "2026-06-03T09:30:00.000Z" : null,
      autoRetryScheduled,
      updatedAt: "2026-06-03T09:30:00.000Z"
    };
    const html = renderMemories({
      status: "ready",
      data: panelItemsOutput([{ ...memoryListItemFixture, processing }]),
      detail: {
        status: "ready",
        data: {
          ...memoryDetailFixture,
          item: { ...memoryDetailFixture.item, processing }
        }
      }
    });

    expect(html).not.toContain("memory-processing-notice");
    expect(html).not.toContain("记忆处理失败");
    expect(html).not.toContain("temporary provider failure");
    expect(html).not.toContain("正在重试");
    if (stage) expect(html).toContain(stage === "summary" ? "摘要总结中" : "索引建立中");
  });

  it("用户主动重试时展示进度，不再告警上次失败", () => {
    const processing = {
      memoryId: memoryListItemFixture.id,
      state: "embedding_pending" as const,
      stage: "embedding" as const,
      activeJobId: "embedding-retry",
      attemptCount: 0,
      manualRetryCount: 1,
      retryAction: "retry" as const,
      errorCode: "model_configuration",
      errorMessage: "摘要模型未配置",
      failedAt: "2026-06-03T09:30:00.000Z",
      updatedAt: "2026-06-03T09:31:00.000Z"
    };
    const html = renderMemories({
      status: "ready",
      data: panelItemsOutput([{ ...memoryListItemFixture, processing }]),
      detail: {
        status: "ready",
        data: {
          ...memoryDetailFixture,
          item: { ...memoryDetailFixture.item, processing }
        }
      }
    }, "zh-CN", {
      onRetryProcessing: vi.fn(),
      onOpenSettings: vi.fn(),
      retryFeedback: { memoryId: memoryListItemFixture.id, status: "running" }
    });

    expect(html.split("正在重试")).toHaveLength(2);
    expect(html).toContain('role="status"');
    expect(html).toContain("memory-processing-notice--progress");
    expect(html).not.toContain("摘要模型未配置");
    expect(html).not.toContain("收起详情");
    expect(html).not.toContain("上次失败原因");
    expect(html).not.toContain("上次失败时间");
    expect(html).not.toContain("已尝试次数");
    expect(html).not.toContain("检查模型设置");
    expect(html).not.toContain("立即重试");
  });

  it.each(["failed", "summary_pending"] as const)("重试接口失败时在 %s 状态仍展示最新错误", (state) => {
    const processing = {
      memoryId: memoryListItemFixture.id,
      state,
      stage: "summary" as const,
      activeJobId: null,
      attemptCount: 3,
      manualRetryCount: 0,
      retryAction: "open_settings" as const,
      errorCode: "model_configuration",
      errorMessage: "openai_compatible HTTP 200: expected JSON but received HTML instead of a model API response",
      failedAt: "2026-06-03T09:30:00.000Z",
      updatedAt: "2026-06-03T09:30:00.000Z"
    };
    const html = renderMemories({
      status: "ready",
      data: panelItemsOutput([{ ...memoryListItemFixture, processing }]),
      detail: {
        status: "ready",
        data: {
          ...memoryDetailFixture,
          item: { ...memoryDetailFixture.item, processing }
        }
      }
    }, "zh-CN", {
      onRetryProcessing: vi.fn(),
      retryFeedback: {
        memoryId: memoryListItemFixture.id,
        status: "error",
        reason: "memory.memories.processing.retryEndpointUnavailable"
      }
    });

    const latestError = "本地记忆服务尚未加载重试功能，请完全退出并重新打开 Memmy 后再试";
    expect(html.split(latestError)).toHaveLength(2);
    expect(html).not.toContain(processing.errorMessage);
    expect(html).not.toContain("本次重试未成功");
    expect(html).not.toContain("memory-processing-failure__retry-error");
    expect(html).toContain('role="alert"');
  });

  it("只把没有结构化错误体的 404 识别为旧的本地重试接口", () => {
    expect(processingRetryErrorKey(new ApiRequestError("Request failed", 404)))
      .toBe("memory.memories.processing.retryEndpointUnavailable");
    expect(processingRetryErrorKey(new ApiRequestError("memory not found", 404, "not_found")))
      .toBe("memory.memories.processing.missing");
    expect(processingRetryErrorKey(new Error("HTTP 500: internal_error")))
      .toBe("memory.memories.processing.retryFailed");
  });

  it.each([
    ["zh-CN", "PAUSED_CREDIT", "积分不足，请补充积分后再试。"],
    ["en-US", "CREDIT_INSUFFICIENT", "Add credits and try again."],
    ["zh-CN", "unexpected_code", "原始内容已保留，请稍后重试。"]
  ])("只展示本地化的失败说明 %s / %s", (language, errorCode, reason) => {
    const processing = {
      ...processingRecord(memoryListItemFixture.id, "failed", "summary"),
      retryAction: "retry" as const, errorCode, errorMessage: "HTTP 500: internal_error /api/model"
    };
    const state = {
      status: "ready" as const, data: panelItemsOutput([{ ...memoryListItemFixture, processing }]),
      detail: { status: "ready" as const, data: { ...memoryDetailFixture, item: { ...memoryDetailFixture.item, processing } } }
    };
    const html = renderMemories(state, language, { onRetryProcessing: vi.fn() });
    expect(html).toContain(reason);
    expect(html).not.toContain(processing.errorMessage);
    expect(html).not.toContain(errorCode);
    const success = renderMemories(state, language, {
      onRetryProcessing: vi.fn(), retryFeedback: { memoryId: processing.memoryId, status: "succeeded" }
    });
    expect(success.split(language === "zh-CN" ? "重试成功" : "Retry succeeded")).toHaveLength(2);
    expect(success).not.toContain(reason);
  });

  it("英文模式下详情里的导入摘要占位文案使用英文", () => {
    const traceDetail = memoryDetailFixture.item.metadata.traceDetail as Record<string, unknown>;
    const pendingDetail = {
      ...memoryDetailFixture,
      item: {
        ...memoryDetailFixture.item,
        summary: "摘要排队中",
        tags: [...memoryDetailFixture.item.tags, "摘要排队中"],
        metadata: {
          ...memoryDetailFixture.item.metadata,
          traceDetail: {
            ...traceDetail,
            summary: "摘要排队中"
          }
        }
      }
    };
    const html = renderMemories({
      status: "ready",
      data: panelItemsOutput([{ ...memoryListItemFixture, summary: "摘要排队中", tags: [...memoryListItemFixture.tags, "摘要排队中"] }]),
      detail: { status: "ready", data: pendingDetail }
    }, "en-US");

    expect(html).toContain("Memory summary");
    expect(html).toContain("Preparing summary");
    expect(html).not.toContain("摘要排队中");
  });

  it("渲染 L1 trace 里的思考", () => {
    const thinkingDetail = {
      ...memoryDetailFixture,
      item: {
        ...memoryDetailFixture.item,
        metadata: {
          ...memoryDetailFixture.item.metadata,
          traceDetail: {
            ...(memoryDetailFixture.item.metadata.traceDetail as Record<string, unknown>),
            agentThinking: "先检查后端是否把 reasoningSummary 暴露到 refs.rawTurn，再补前端气泡。"
          }
        }
      }
    };
    const html = renderMemories({
      status: "ready",
      data: panelItemsOutput([memoryListItemFixture]),
      detail: { status: "ready", data: thinkingDetail }
    });

    expect(html).toContain("思考");
    expect(html).toContain("memory-turn-block--thinking");
    expect(html).toContain("先检查后端是否把 reasoningSummary 暴露到 refs.rawTurn");
  });

  it("按收到顺序渲染 L1 trace 的思考和工具调用", () => {
    const orderedDetail = {
      ...memoryDetailFixture,
      item: {
        ...memoryDetailFixture.item,
        metadata: {
          ...memoryDetailFixture.item.metadata,
          traceDetail: {
            ...(memoryDetailFixture.item.metadata.traceDetail as Record<string, unknown>),
            agentThinking: "先调用系统命令检查内存。\n\n工具返回 16 GB 后确认答案。",
            finalResponse: "这台电脑的内存是 16 GB。",
            toolCalls: [{
              id: "tool-memory-check",
              name: "exec",
              input: { cmd: "sysctl -n hw.memsize" },
              output: "16 GB",
              success: true,
              thinkingBefore: "先调用系统命令检查内存。"
            }]
          }
        }
      }
    };

    const html = renderMemories({
      status: "ready",
      data: panelItemsOutput([memoryListItemFixture]),
      detail: { status: "ready", data: orderedDetail }
    });

    const firstThinkingIndex = html.indexOf("先调用系统命令检查内存。");
    const toolIndex = html.indexOf('memory-tool-card__name">exec');
    const secondThinkingIndex = html.indexOf("工具返回 16 GB 后确认答案。");
    const assistantIndex = html.indexOf("这台电脑的内存是 16 GB。");
    expect(firstThinkingIndex).toBeGreaterThan(-1);
    expect(toolIndex).toBeGreaterThan(firstThinkingIndex);
    expect(secondThinkingIndex).toBeGreaterThan(toolIndex);
    expect(assistantIndex).toBeGreaterThan(secondThinkingIndex);
    expect(html).not.toContain("工具前思考");
  });

  it("渲染 loading/error/empty/ready 和右侧详情抽屉内容", () => {
    expect(renderMemories({ status: "loading" })).toContain("正在加载记忆列表");
    expect(renderMemories({ status: "error", message: "list failed" })).toContain("list failed");
    const emptyHtml = renderMemories({ status: "ready", data: panelItemsOutput([]), detail: null });
    expect(emptyHtml).toContain("暂无记忆");
    expect(emptyHtml).toContain("memory-state-box");
    expect(emptyHtml).not.toContain("rounded-card p-5 text-sm");
    const detailWithInternalStatus = {
      ...memoryDetailFixture,
      item: {
        ...memoryDetailFixture.item,
        title: "trace:memmy-agent::cli:memory-e2e:cb643e2f-b21c-4750-b162-b5f4f90135cd:0",
        summary: "Summary: Memmy 记忆管理模块执行规范",
        tags: ["hermes", ...memoryDetailFixture.item.tags],
        metadata: {
          ...memoryDetailFixture.item.metadata,
          source: "hermes",
          status: "succeeded",
          traceDetail: {
            ...(memoryDetailFixture.item.metadata.traceDetail as Record<string, unknown>),
            reflection: "PIVOTAL"
          },
          nested: {
            status: "nested-status-value",
            keep: "visible metadata"
          },
          raw: {
            sourceId: "sqlite-source",
            dbPath: "/tmp/memory.sqlite"
          }
        }
      }
    };

    const html = renderMemories({
      status: "ready",
      data: panelItemsOutput([
        {
          ...memoryListItemFixture,
          title: "trace:memmy-agent::cli:memory-e2e:cb643e2f-b21c-4750-b162-b5f4f90135cd:0",
          summary: "Summary: Memmy 记忆管理模块执行规范",
          tags: ["hermes", ...memoryListItemFixture.tags, "debug-tag-hidden"],
          version: 7
        }
      ]),
      detail: { status: "ready", data: detailWithInternalStatus }
    });
    expect(html).toContain('data-icon="brain-circuit"');
    expect(html).toContain('data-icon="search"');
    expect(html).toContain('data-icon="chevron-right"');
    expect(html).toContain('data-icon="x"');
    expect(html).toContain('aria-label="关闭"');
    expect(html).not.toContain("全部类型");
    expect(html).not.toContain("策略");
    expect(html).not.toContain("场域认知");
    expect(html).not.toContain("技能");
    expect(html).not.toContain('aria-label="来源"');
    expect(html).not.toContain("<select");
    expect(html).toContain("Memmy 记忆管理模块执行规范");
    expect(html.match(/aria-label="来源: Hermes"/g)?.length).toBe(2);
    expect(html).toContain(">Hermes</span>");
    expect(html).toContain("V 0.74");
    expect(html).toContain("α 0.50");
    expect(html).toContain("memory-pill--reflection-done");
    expect(html).toContain('data-icon="sparkles"');
    expect(html).toContain("反思");
    expect(html).not.toContain("待反思");
    expect(html).not.toContain("debug-tag-hidden");
    expect(html).not.toContain("Summary:");
    expect(html).not.toContain("trace:memmy-agent::cli");
    expect(html).not.toContain("版本 7");
    expect(html).not.toContain("原始记忆");
    expect(html).not.toContain("可召回");
    expect(html).not.toContain("共 1 条");
    expect(html).toContain('role="button"');
    expect(html).toContain('aria-selected="true"');
    expect(html).toContain('role="dialog"');
    expect(html).toContain("memory-card");
    expect(html).toContain("memory-drawer-backdrop");
    expect(html).toContain("memory-drawer");
    expect(html).toContain('memory-drawer__eyebrow">memory-trace-1');
    expect(html).toContain("memory-delete-button");
    expect(html).toContain('data-icon="trash-2"');
    expect(html).toContain("memory-detail-card");
    expect(html).toContain("元数据");
    expect(html).toContain("时间");
    expect(html).toContain("价值");
    expect(html).toContain("反思权重 α");
    expect(html).not.toContain("PIVOTAL");
    expect(html).toContain("优先级");
    expect(html).toContain("0.735");
    expect(html).toContain("0.500");
    expect(html).toContain("记忆摘要");
    expect(html).not.toContain("用于检索");
    expect(html).toContain("本轮步骤");
    expect(html).toContain("用户");
    expect(html).not.toContain("用户 Query");
    expect(html).toContain("<strong>记忆管理</strong>");
    expect(html).not.toContain("工具调用 · read_file");
    expect(html.match(/read_file/g)?.length).toBe(1);
    expect(html).toContain('memory-tool-card__name">read_file');
    expect(html).toContain("输入");
    expect(html).toContain("输出");
    expect(html).toContain("读取 MemoryPage 页面结构。");
    expect(html).toContain("助手");
    expect(html).not.toContain("Agent 最终回复");
    expect(html).toContain("<code");
    expect(html).toContain("listPanelItems");
    expect(html).not.toContain("原始记忆 ·");
    expect(html).not.toContain("<dt>类型</dt>");
    expect(html).not.toContain("<dt>层级</dt>");
    expect(html).not.toContain("<dt>状态</dt>");
    expect(html).not.toContain("正文");
    expect(html).not.toContain("visible metadata");
    expect(html).not.toContain("sourceId");
    expect(html).not.toContain("dbPath");
    expect(html).not.toContain("succeeded");
    expect(html).not.toContain("nested-status-value");
    expect(html).not.toContain("flex-row");
    expect(html).not.toContain("w-80");
    expect(html).not.toContain("完整正文");
  });

  it("历史 trace 详情中的 Markdown 链接只保留文字不生成跳转", () => {
    const linkedDetail = {
      ...memoryDetailFixture,
      item: {
        ...memoryDetailFixture.item,
        metadata: {
          ...memoryDetailFixture.item.metadata,
          traceDetail: {
            ...(memoryDetailFixture.item.metadata.traceDetail as Record<string, unknown>),
            finalResponse: "改动在 [onboarding-insight-service.ts](http://127.0.0.1:19000/Users/jiang/MyProject/mindock-agent/App/backend/src/services/onboarding-insight-service.ts)"
          }
        }
      }
    };
    const html = renderMemories({
      status: "ready",
      data: panelItemsOutput([memoryListItemFixture]),
      detail: { status: "ready", data: linkedDetail }
    });

    expect(html).toContain("onboarding-insight-service.ts");
    expect(html).not.toContain("<a ");
    expect(html).not.toContain("127.0.0.1:19000");
  });

  it("历史 trace 详情渲染 GFM 表格", () => {
    const tableDetail = {
      ...memoryDetailFixture,
      item: {
        ...memoryDetailFixture.item,
        metadata: {
          ...memoryDetailFixture.item.metadata,
          traceDetail: {
            ...(memoryDetailFixture.item.metadata.traceDetail as Record<string, unknown>),
            finalResponse: "| | 黄瓤（β-胡萝卜素） | 红瓤（番茄红素） |\n|---|---|---|\n| 护眼 | ✅✅ 可转化为维A | ❌ 无此功能 |"
          }
        }
      }
    };
    const html = renderMemories({
      status: "ready",
      data: panelItemsOutput([memoryListItemFixture]),
      detail: { status: "ready", data: tableDetail }
    });

    expect(html).toContain("memory-markdown__table-scroll");
    expect(html).toContain('<table class="memory-markdown__table">');
    expect(html).toContain('<th class="memory-markdown__th">红瓤（番茄红素）</th>');
    expect(html).toContain('<td class="memory-markdown__td">❌ 无此功能</td>');
    expect(html).not.toContain("|---|---|---|");
  });
});

/** Renders render memories. */
function renderMemories(
  state: Parameters<typeof MemoriesSubPageView>[0]["state"],
  language = "zh-CN",
  actions: {
    onRetryProcessing?: (id: string) => void;
    onOpenSettings?: () => void;
    retryFeedback?: NonNullable<Parameters<typeof MemoriesSubPageView>[0]["retryFeedback"]>;
  } = {}
): string {
  return renderToString(
    <I18nProvider language={language}>
      <MemoriesSubPageView
        state={state}
        query=""
        sourceAgent=""
        onQueryChange={vi.fn()}
        onSourceAgentChange={vi.fn()}
        onSearch={vi.fn()}
        onPageChange={vi.fn()}
        onRefresh={vi.fn()}
        onOpenDetail={vi.fn()}
        onDeleteDetail={vi.fn(async () => undefined)}
        onRetryProcessing={actions.onRetryProcessing}
        onOpenSettings={actions.onOpenSettings}
        retryFeedback={actions.retryFeedback}
        onCloseDetail={vi.fn()}
      />
    </I18nProvider>
  );
}

function processingRecord(
  memoryId: string,
  state: "summary_pending" | "summarizing" | "embedding_pending" | "ready" | "failed",
  stage: "summary" | "embedding" | null
) {
  return {
    memoryId,
    state,
    stage,
    activeJobId: null,
    attemptCount: 0,
    manualRetryCount: 0,
    retryAction: "none" as const,
    errorCode: null,
    errorMessage: null,
    failedAt: null,
    updatedAt: "2026-06-03T09:30:00.000Z"
  };
}
