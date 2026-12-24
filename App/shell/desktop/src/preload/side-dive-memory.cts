import type { TraceRow, TraceView } from "../main/side-dive/memory-trace.js";
const { ipcRenderer }: typeof import("electron") = require("electron");
const channel = "memmy:side-dive:memory-debug";
const $ = (id: string) => document.getElementById(id)!;
const text = (id: string, value: string) => { $(id).textContent = value; };
const time = (stamp: number) => new Date(stamp).toTimeString().slice(0, 8);
const fmt = (n: unknown, unit = "条") => typeof n === "number" ? n + " " + unit : "—";
const tools: Record<string, string> = {
  registering: "正在注册", registered: "工具就绪", tool_unavailable: "未获工具", peer_closed: "连接结束", peer_error: "连接失败",
};
const reasons: Record<string, string> = {
  model_timeout: "模型编码超时", model_missing: "模型未加载", model_error: "本地编码异常",
  no_compatible_vectors: "无兼容向量", document_error: "历史向量计算失败", no_terms: "无有效关键词",
  rate_limit: "调用过于频繁", disconnect: "连接断开", before_input: "尚未输入", invalid_arguments: "参数异常",
  correction: "用户改口，已取消", invalidated: "数据已变更", timeout: "检索超时", service_error: "记忆服务异常",
};
const indexLabels: Record<string, string> = {
  loading: "正在预热", indexing: "384 维 · 建索引中", ready: "384 维 · 仅本地",
  unavailable: "模型或索引不可用", disabled: "记忆检索已关闭",
};
let last: TraceView | undefined;
let selected: number | undefined;
let reveal: number | undefined;
type Call = { start: TraceRow; result?: TraceRow; end?: TraceRow };

function callsFor(events: TraceRow[]) {
  const calls = new Map<string, Call>();
  for (const event of events) {
    if (!event.call) continue;
    if (event.stage === "lookup" || event.stage === "rejected" && !calls.has(event.call))
      calls.set(event.call, { start: event });
    const call = calls.get(event.call);
    if (!call) continue;
    if (event.stage === "retrieved") call.result = event;
    else if (["sent", "rejected", "not_sent", "send_failed", "cancelled"].includes(event.stage)) call.end = event;
  }
  return [...calls.values()].reverse();
}

function status(call: Call) {
  const { result, end } = call;
  const reason = end?.reason ?? result?.reason;
  if (reason) return reasons[reason] ?? reason;
  if (!end) return result ? "正在回传" : "正在检索";
  if (end.stage === "sent") return result?.count ? "工具结果已回传" : "空结果已回传";
  return end.stage === "send_failed" ? "回传失败" : "未回传";
}

function render(view: TraceView) {
  last = view;
  const { events, index } = view;
  const latest = events.at(-1);
  const all = callsFor(events);
  const current = all.find(call => call.start.seq === selected);
  if (!current) selected = undefined;
  const input = [...events].reverse().find(event => ["typing", "voice"].includes(event.stage));
  const active = current ?? (all[0] && (!input || all[0].start.seq > input.seq) ? all[0] : undefined);
  if (reveal !== active?.start.seq) reveal = undefined;
  text("tool", tools[view.tool] ?? "等待连接");
  $("tool").classList.toggle("warn", ["tool_unavailable", "peer_error"].includes(view.tool));
  const issue = latest?.stage === "prepare_failed" || latest?.stage === "prepare_unavailable";
  text("model", index ? indexLabels[index.state] ?? "等待状态" : issue ? "记忆服务不可用" : "正在预热");
  $("model").classList.toggle("warn", issue || index?.state === "unavailable");
  const bar = $("progress") as HTMLProgressElement;
  bar.max = index?.total || 1;
  bar.value = index?.indexed || 0;
  text("coverage", index ? index.indexed.toLocaleString() + " / " + index.total.toLocaleString() : "—");
  $("coverage").title = index ? "预热 " + index.warmMs + " ms，跳过 " + index.skipped + " 条" : "";
  const building = index?.state === "indexing" || index?.state === "ready";
  text("disk", !building ? "" : index.persistent ? "已从磁盘恢复 " + fmt(index.restored ?? 0) :
    index.persistent === false ? "磁盘不可用，仅本次有效" : "");
  $("disk").classList.toggle("warn", building && index.persistent === false);
  text("remaining", !building ? "" : index.state === "ready" ? "新建 " + fmt(index.indexed - (index.restored ?? 0)) :
    "待处理 " + fmt(index.total - index.indexed - index.skipped));
  text("heading", current ? "历史查询" : "本次查询");
  $("latest").hidden = !current;
  const start = active?.start, result = active?.result, metrics = result?.metrics;
  const finished = !!input && events.some(e => (e.stage === "task_finished" || e.stage === "peer_closed") && e.seq > input.seq);
  text("time", start ? "#" + start.seq + "　" + time(start.at) + "." + String(start.at % 1000).padStart(3, "0") : "");
  text("query", start ? start.query ?? "调用被拒绝" : finished ? "本次任务未调用记忆工具" : "等待模型调用记忆工具");
  text("keywords", fmt(metrics?.keywords));
  text("vectors", fmt(metrics?.scored));
  text("elapsed", fmt(metrics?.totalMs, "ms"));
  text("hits", result ? result.reason ? "检索中止" : "命中 " + result.count + " 条" : active?.end ? "未执行检索" : active ? "等待结果" : "尚未检索");
  const sent = active?.end?.stage === "sent" && !result?.reason;
  text("delivery", active ? status(active) : view.tool === "tool_unavailable" ? "服务端未注册工具" : input ? "暂无调用" : "等待输入");
  $("delivery").classList.toggle("warn", !!active && !sent && !!active.end);
  text("notice", sent && result?.count ? "模型是否采用尚未确认" : "");
  const fallback = metrics?.fallback;
  const timing = [];
  if (fallback) timing.push((reasons[String(fallback)] ?? fallback) + "，仅关键词");
  if (metrics?.dim === 384) timing.push("编码 " + fmt(metrics.queryMs, "ms"));
  if (metrics?.dbMs != null) timing.push("候选 " + fmt(metrics.dbMs, "ms"));
  if (metrics?.rerankMs != null) timing.push("重排 " + fmt(metrics.rerankMs, "ms"));
  if (active?.end) timing.push("工具总计 " + fmt(active.end.elapsedMs, "ms"));
  text("timing", timing.join(" · "));
  const refs = result?.references ?? [];
  ($("reveal") as HTMLButtonElement).disabled = !refs.length;
  text("reveal", reveal ? "收起原文  ‹" : "查看本次原文  ›");
  $("refs").hidden = !reveal;
  text("refs", reveal ? refs.map((r, i) => (i + 1) + ". " + r).join("\n\n") : "");
  $("reveal").onclick = () => { reveal = reveal ? undefined : start?.seq; render(view); };
  const rows = all.filter(call => call !== active).slice(0, 10).map(call => {
    const row = document.createElement("button");
    row.className = "row";
    row.title = call.start.query ?? "";
    const value = document.createElement("span");
    value.textContent = call.end?.stage === "sent" && !call.end.reason && !call.result?.reason
      ? call.result?.count ? "命中 " + call.result.count + " 条 · 已回传" : "未命中" : status(call);
    row.append(time(call.start.at), value, fmt(call.result?.metrics?.totalMs, "ms"));
    row.onclick = () => { selected = call.start.seq; render(view); };
    return row;
  });
  $("history").replaceChildren(...rows);
  if (!rows.length) text("history", "暂无其他记录");
}

window.addEventListener("DOMContentLoaded", () => {
  $("folder").onclick = () => ipcRenderer.send(channel, "folder");
  $("copy").onclick = () => ipcRenderer.send(channel, "copy");
  $("latest").onclick = () => { selected = undefined; if (last) render(last); };
  ipcRenderer.on(channel + ":copied", () => {
    text("copy", "已复制，不含记忆正文");
    setTimeout(() => text("copy", "复制本次诊断"), 1800);
  });
  ipcRenderer.on(channel, (_event, view: TraceView) => render(view));
});
