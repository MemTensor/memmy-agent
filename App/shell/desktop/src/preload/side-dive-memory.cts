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
  rate_limit: "并发检索已达上限（4 / 4）", duplicate: "相同查询正在执行", empty: "暂未找到相关记忆",
  exhausted: "当前检索方向已无新增记忆", no_new_evidence: "未获得新增记忆", disconnect: "连接断开", before_input: "尚未输入", invalid_arguments: "参数异常",
  correction: "用户改口，已取消", invalidated: "请求已失效", timeout: "本地检索超时", service_error: "记忆服务异常",
};
const indexLabels: Record<string, string> = {
  loading: "正在预热", indexing: "补建中", ready: "已完成",
  unavailable: "模型或索引不可用", disabled: "记忆检索已关闭",
};
let last: TraceView | undefined;
let selected: number | undefined;
let reveal: number | undefined;
type Call = { start: TraceRow; result?: TraceRow; end?: TraceRow; rejection?: TraceRow; accepted?: TraceRow };

function callsFor(events: TraceRow[]) {
  const calls = new Map<string, Call>();
  for (const event of events) {
    if (!event.call) continue;
    if (event.stage === "lookup" || event.stage === "rejected" && !calls.has(event.call))
      calls.set(event.call, { start: event });
    const call = calls.get(event.call);
    if (!call) continue;
    if (event.stage === "retrieved") call.result = event;
    else if (event.stage === "rejected") call.rejection = event;
    else if (event.stage === "result_accepted") call.accepted = event;
    else if (["sent", "not_sent", "send_failed", "cancelled"].includes(event.stage)) call.end = event;
  }
  return [...calls.values()].reverse();
}

function outcome(call: Call) {
  const { result, rejection } = call;
  const reason = rejection?.reason ?? result?.reason ?? result?.metrics?.status;
  if (typeof reason === "string" && reasons[reason]) return reasons[reason];
  return result ? (result.count ? "命中 " + result.count + " 条" : reasons.empty)
    : rejection ? "未执行检索" : "等待结果";
}

function status(call: Call) {
  if (call.accepted) return "服务端已接收";
  if (!call.end) return call.result || call.rejection ? "正在回传" : "正在检索";
  if (call.end.stage === "sent") return "工具结果已回传";
  return call.end.stage === "send_failed" ? "回传失败" : "未回传";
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
  text("model", index ? index.state === "ready" && !index.modelReady ? "模型未加载" :
    index.scanning ? "扫描中" : indexLabels[index.state] ?? "等待状态" : issue ? "记忆服务不可用" : "正在预热");
  $("model").classList.toggle("warn", issue || index?.state === "unavailable");
  const bar = $("progress") as HTMLProgressElement;
  bar.max = index?.total || 1;
  bar.value = index?.indexed || 0;
  text("coverage", index ? index.indexed.toLocaleString() + " / " + index.total.toLocaleString() + " 条" : "—");
  $("coverage").title = index ? "预热 " + index.warmMs + " ms，跳过 " + index.skipped + " 条" : "";
  text("disk", index ? "关键词可查 " + fmt(index.total) : "");
  $("disk").title = index?.persistent === false ? "磁盘不可用，仅本次有效" : "已恢复 " + fmt(index?.restored);
  $("disk").classList.toggle("warn", index?.persistent === false);
  text("remaining", index ? "待建 " + fmt(index.pending) + " · 失败 " + fmt(index.failed) : "");
  text("heading", current ? "历史查询" : "本次查询");
  $("latest").hidden = !current;
  const start = active?.start, result = active?.result, metrics = result?.metrics;
  const finished = !!input && events.some(e => (e.stage === "task_finished" || e.stage === "peer_closed") && e.seq > input.seq);
  text("time", start ? "#" + start.seq + "　" + time(start.at) + "." + String(start.at % 1000).padStart(3, "0") : "");
  text("query", start ? start.query ?? "调用被拒绝" : finished ? "本轮输入后未调用记忆工具" : "等待模型调用记忆工具");
  text("keywords", fmt(metrics?.keywords));
  text("vectors", fmt(metrics?.dense));
  text("elapsed", fmt(metrics?.totalMs, "ms"));
  text("hits", active ? outcome(active) : "尚未检索");
  const sent = !!active?.accepted || active?.end?.stage === "sent";
  text("delivery", active ? status(active) : view.tool === "tool_unavailable" ? "服务端未注册工具" : input ? "暂无调用" : "等待输入");
  $("delivery").classList.toggle("warn", !!active && !sent && !!active.end);
  text("notice", sent && result?.count ? "模型是否采用尚未确认" : "");
  const fallback = metrics?.fallback;
  const timing = [];
  if (fallback) timing.push((reasons[String(fallback)] ?? fallback) + "，仅关键词");
  if (metrics?.dim === 512) timing.push("编码 " + fmt(metrics.queryMs, "ms"));
  if (metrics?.dbMs != null) timing.push("候选 " + fmt(metrics.dbMs, "ms"));
  if (metrics?.fusionMs != null) timing.push("融合 " + fmt(metrics.fusionMs, "ms"));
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
    value.textContent = outcome(call) + " · " + status(call);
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
