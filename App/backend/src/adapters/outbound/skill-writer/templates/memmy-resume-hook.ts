/** Memmy resume hook template. */

export type MemmyResumeHookMode = "claude-code" | "codex" | "cursor" | "antigravity";

export interface RenderMemmyResumeHookScriptOptions {
  source: string;
  mode: MemmyResumeHookMode;
}

/** Renders the Node hook script used by prompt-submit hooks. */
export function renderMemmyResumeHookScript(options: RenderMemmyResumeHookScriptOptions): string {
  return String.raw`#!/usr/bin/env node
import { createHash } from "node:crypto";
import { readFile, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  closeRuntimeSession,
  completeRuntimeTurn,
  completeSourceTurn,
  readClaudeCodeSourceTurn,
  readCodexSourceTurn,
  readCursorHookSourceTurn,
  loadRuntimeL3,
  notifyRuntimeBoundary,
  openRuntimeSession,
  startRuntimeTurn
} from "./memmy-workspace-bridge.mjs";

const SOURCE = ${JSON.stringify(options.source)};
const MODE = ${JSON.stringify(options.mode)};
const CONFIG_URL = new URL("./memmy-memory-config.json", import.meta.url);
const STATE_URL = new URL("./memmy-resume-state.json", import.meta.url);
const DEFAULT_MEMMY_CONFIG_PATH = join(homedir(), ".memmy", "config.yaml");
const FETCH_TIMEOUT_MS = MODE === "antigravity" ? 2500 : 45000;
// 会话启动时记忆注入最多等这么久，超时就先让会话跑起来。
const LIFECYCLE_CONTEXT_BUDGET_MS = 3000;
const SEARCH_LIMIT = 20;
const DISPLAY_LIMIT = 5;
const STATE_TTL_MS = 10 * 60 * 1000;
const TURN_STATE_TTL_MS = 24 * 60 * 60 * 1000;
const RESUME_CONTEXT_MAX_CHARS = 24000;
// Claude Code swaps a hook context string longer than this for a file path and a
// 2,000-character preview, and does not ask the model to open the file. Other hosts
// publish no such limit, so they receive the full text. Only the L3 block is fitted:
// turn-start memory ends with its guidance and tool hints, and a resumed episode with
// its latest turns, so neither can be cut from the end.
const HOST_CONTEXT_MAX_CHARS = MODE === "claude-code" ? 10000 : 0;

async function main() {
  const input = await readStdin();
  const payload = parseJson(input) || {};
  // Cursor also executes hooks inherited from Claude settings. Its own hook
  // owns these events; recording them as claude_code would duplicate the turn.
  if (MODE === "claude-code" && normalizeText(payload.cursor_version)) return;
  if (isL3LifecycleEvent(payload)) {
    try {
      await handleL3LifecycleEvent(payload);
    } catch {
      writeLifecycleOutput(payload, "");
    }
    return;
  }
  if (isAgentResponseEvent(payload)) {
    try {
      await rememberAgentResponse(payload);
    } catch {
      // Observation hooks must never interrupt the host agent.
    }
    writeObservationOutput();
    return;
  }
  if (isStopEvent(payload)) {
    try {
      await captureCompletedTurn(payload);
    } catch (error) {
      reportCaptureFailure("request_failed", error, payload);
      // Memory capture must not interrupt host turn completion.
    }
    writeStopOutput();
    return;
  }

  const prompt = extractPrompt(payload);
  if (await handleResumePrompt(payload, prompt)) return;
  try {
    const started = await startCapturedTurn(payload, prompt);
    writeTurnStartOutput(started);
  } catch (error) {
    reportCaptureFailure("start_failed", error, payload);
    writeAllowOutput();
  }
}

let antigravityOutput = null;

export async function handleAntigravityResume(conversationId, prompt) {
  antigravityOutput = null;
  if (MODE === "antigravity") await handleResumePrompt({ conversationId }, prompt);
  return antigravityOutput;
}

async function handleResumePrompt(payload, prompt) {
  const sessionKey = sessionStateKey(payload);
  const selection = parseResumeSelection(prompt);
  if (selection) {
    try {
      const state = await readPendingState(sessionKey);
      const selected = resolvePendingSelection(state, selection, sessionKey);
      if (selected) {
        const client = await createMemmyClient();
        const detail = await client.get("/api/v1/memory/" + encodeURIComponent(selected.episodeId));
        await clearPendingState(sessionKey);
        writeResumeContextOutput(buildResumeContext(selected, detail));
        return true;
      }
    } catch (error) {
      writeResultOutput("Memmy resume selection failed: " + formatError(error));
      return true;
    }
  }

  if (!isResumeCommand(prompt)) return false;
  if (MODE === "antigravity" && selection) {
    writeResultOutput("No active Memmy resume selection. Run /memmy-resume <query> first.");
    return true;
  }
  const query = parseResumeQuery(prompt);

  if (!query) {
    writeResultOutput("Usage: /memmy-resume <query>");
    return true;
  }

  if (query === "cancel") {
    await clearPendingState(sessionKey);
    writeResultOutput("Memmy resume selection cancelled.");
    return true;
  }

  try {
    const client = await createMemmyClient();
    const result = await client.post("/api/v1/memory/search", {
      query,
      layers: ["L1"],
      limit: SEARCH_LIMIT,
      verbose: true,
      source: SOURCE
    });
    const candidates = await buildEpisodeCandidates(client, query, result);
    await writePendingState(sessionKey, {
      createdAt: new Date().toISOString(),
      sessionKey,
      query,
      candidates: candidates.map(candidate => ({
        index: candidate.index,
        episodeId: candidate.episodeId,
        title: candidate.title,
        score: candidate.score
      }))
    });
    writeResultOutput(formatResumeSearchResult(query, candidates));
  } catch (error) {
    writeResultOutput("Memmy resume search failed: " + formatError(error));
  }
  return true;
}

function readStdin() {
  return new Promise((resolve, reject) => {
    let data = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => {
      data += chunk;
    });
    process.stdin.on("error", reject);
    process.stdin.on("end", () => resolve(data));
  });
}

function parseJson(value) {
  try {
    return value.trim() ? JSON.parse(value) : {};
  } catch {
    return {};
  }
}

function hookEventName(payload) {
  return normalizeText(payload.hook_event_name || payload.hookEventName).toLowerCase();
}

function isL3LifecycleEvent(payload) {
  const event = hookEventName(payload);
  return event === "sessionstart" || event === "postcompact" || event === "precompact" || event === "sessionend";
}

async function openHookRuntimeSession(payload, transition) {
  return openRuntimeSession({
    configUrl: CONFIG_URL,
    source: SOURCE,
    adapterId: "memmy-" + SOURCE + "-hook",
    sessionKey: memoryExternalSessionId(payload),
    workspaceRoot: workspacePath(payload) || null,
    transition,
    pinnedOwner: true
  }, { timeoutMs: LIFECYCLE_CONTEXT_BUDGET_MS });
}

/** 超过预算就当作没有这块内容，不让一次慢请求拖住整个会话启动。 */
function withinBudget(promise, ms) {
  return Promise.race([
    promise,
    new Promise((resolve) => setTimeout(() => resolve(null), ms))
  ]);
}

async function handleL3LifecycleEvent(payload) {
  const event = hookEventName(payload);
  const session = await withinBudget(
    openHookRuntimeSession(payload, event === "sessionstart" ? "allow_legacy_rollover" : "resume_only"),
    LIFECYCLE_CONTEXT_BUDGET_MS
  );
  if (!session) {
    writeLifecycleOutput(payload, "");
    return;
  }
  if (event === "sessionend") {
    await closeRuntimeSession(session);
    writeLifecycleOutput(payload, "");
    return;
  }
  if (event === "precompact") {
    if (MODE === "cursor") await notifyRuntimeBoundary(session, "token_compaction_attempt");
    writeLifecycleOutput(payload, "");
    return;
  }
  if (event === "postcompact") {
    await notifyRuntimeBoundary(session, "token_compaction");
    writeLifecycleOutput(payload, "");
    return;
  }
  const loaded = await withinBudget(loadRuntimeL3(session, { timeoutMs: LIFECYCLE_CONTEXT_BUDGET_MS }), LIFECYCLE_CONTEXT_BUDGET_MS);
  writeLifecycleOutput(payload, loaded ? loaded.additionalContext : "");
}

function writeLifecycleOutput(payload, context) {
  const event = normalizeText(payload.hook_event_name || payload.hookEventName) || "SessionStart";
  if (MODE === "cursor") {
    process.stdout.write(context ? JSON.stringify({ additional_context: context }) : "{}");
    return;
  }
  process.stdout.write(context ? JSON.stringify({
    hookSpecificOutput: {
      hookEventName: event,
      additionalContext: fitHostContext(context)
    }
  }) : JSON.stringify({ continue: true, suppressOutput: true }));
}

/**
 * Trims the L3 block to the host's hook context limit. Text is dropped from the
 * end, the block's closing tag stays, and a notice says how much is missing.
 */
function fitHostContext(context) {
  if (!HOST_CONTEXT_MAX_CHARS || context.length <= HOST_CONTEXT_MAX_CHARS) {
    return context;
  }
  const closing = context.match(/\n<\/memmy_l3_world_model>$/u);
  const tail = closing ? closing[0] : "";
  const body = tail ? context.slice(0, -tail.length) : context;
  const notice = (omitted) => "\n[Memmy omitted the last " + omitted + " characters of this block to fit the host's " +
    HOST_CONTEXT_MAX_CHARS + "-character hook context limit.]";
  // Reserve room for the longest notice this block can need, so the result never exceeds the limit.
  let end = HOST_CONTEXT_MAX_CHARS - notice(body.length).length - tail.length;
  const lineEnd = body.lastIndexOf("\n", end);
  if (end - lineEnd <= HOST_CONTEXT_MAX_CHARS / 10) {
    // Stop at a line boundary when that gives up no more than a tenth of the limit.
    end = lineEnd;
  } else if (body.charCodeAt(end - 1) >= 0xd800 && body.charCodeAt(end - 1) <= 0xdbff) {
    // Otherwise cut inside the line, but not between the two halves of a surrogate pair.
    end -= 1;
  }
  return body.slice(0, end) + notice(body.length - end) + tail;
}

function isStopEvent(payload) {
  return normalizeText(payload.hook_event_name || payload.hookEventName).toLowerCase() === "stop";
}

function isAgentResponseEvent(payload) {
  return MODE === "cursor" &&
    normalizeText(payload.hook_event_name || payload.hookEventName).toLowerCase() === "afteragentresponse";
}

async function captureCompletedTurn(payload) {
  if (MODE === "codex") {
    await captureCodexSourceTurn(payload);
    return;
  }
  if (MODE === "cursor") {
    await captureCursorSourceTurn(payload);
    return;
  }
  if (MODE === "claude-code") {
    await captureClaudeCodeSourceTurn(payload);
    return;
  }
  const pending = await readTurnState(payload);
  const status = completedTurnStatus(payload);
  if (status === "cancelled") {
    await clearTurnState(payload);
    return;
  }
  const transcriptPath = normalizeText(payload.transcript_path || payload.transcriptPath);
  const transcriptMessages = transcriptPath ? await readTranscriptMessages(transcriptPath) : [];
  const query = sanitizeCaptureText(
    normalizeText(pending && pending.query) ||
    latestMessageText(transcriptMessages, "user") ||
    extractPrompt(payload)
  );
  const answer = sanitizeCaptureText(
    normalizeText(pending && pending.answer) ||
    normalizeText(payload.last_assistant_message || payload.lastAssistantMessage) ||
    latestAssistantAfterLastUser(transcriptMessages) ||
    (status === "failed" ? failedTurnText(payload) : "")
  );
  if (!query || !answer || isResumeCommand(query)) {
    await clearTurnState(payload);
    return;
  }

  const runtimeSession = await openHookRuntimeSession(payload, "resume_only");
  if (!runtimeSession) return;
  const sessionId = runtimeSession.sessionId;
  const turnId = normalizeText(pending && pending.turnId) || platformTurnId(payload) ||
    SOURCE + "-fallback-" + hashText([sessionId, query, answer].join("\\u0000"));

  await completeRuntimeTurn(runtimeSession, {
    turnId,
    episodeId: normalizeText(pending && pending.episodeId) || undefined,
    query,
    answer,
    status,
    sourceMemoryIds: Array.isArray(pending && pending.sourceMemoryIds) ? pending.sourceMemoryIds : undefined
  });
  await clearTurnState(payload);
}

async function captureCodexSourceTurn(payload) {
  const status = completedTurnStatus(payload);
  if (status === "cancelled") {
    await clearTurnState(payload);
    return;
  }
  const transcriptPath = normalizeText(payload.transcript_path || payload.transcriptPath);
  if (!transcriptPath) {
    reportCaptureFailure("transcript_unavailable", undefined, payload);
    return;
  }
  const pending = await readTurnState(payload);
  const expectedTurnId = platformTurnId(payload);
  const expectedConversationId = normalizeText(payload.session_id || payload.sessionId || payload.conversation_id || payload.conversationId || payload.thread_id || payload.threadId);
  const parsed = await readCodexSourceTurn(transcriptPath, {
    turnId: expectedTurnId || undefined,
    conversationId: expectedConversationId || undefined,
    stop: status === "succeeded"
  });
  if (!parsed.turn) {
    reportCaptureFailure(parsed.reason || "identity_unresolved", undefined, payload);
    return;
  }
  if (status === "failed" && parsed.turn.status !== "failed") {
    reportCaptureFailure("turn_status_unresolved", undefined, payload);
    return;
  }
  if (isResumeCommand(parsed.turn.query)) {
    await clearTurnState(payload);
    return;
  }
  await submitSourceTurn(parsed.turn, pending, payload);
}

async function captureCursorSourceTurn(payload) {
  const status = completedTurnStatus(payload);
  if (status === "cancelled") {
    await clearTurnState(payload);
    return;
  }
  const conversationId = sessionStateKey(payload);
  const requestId = platformTurnId(payload);
  if (!conversationId || !requestId) {
    reportCaptureFailure("identity_unresolved", undefined, payload);
    return;
  }
  const pending = await readTurnState(payload);
  const parsed = await readCursorHookSourceTurn({ conversationId, requestId });
  if (!parsed.turn) {
    reportCaptureFailure(parsed.reason || "identity_unresolved", undefined, payload);
    return;
  }
  if (isResumeCommand(parsed.turn.query)) {
    await clearTurnState(payload);
    return;
  }
  await submitSourceTurn(parsed.turn, pending, payload);
}

async function captureClaudeCodeSourceTurn(payload) {
  const status = completedTurnStatus(payload);
  if (status === "cancelled") {
    await clearTurnState(payload);
    return;
  }
  const transcriptPath = normalizeText(payload.transcript_path || payload.transcriptPath);
  const promptId = platformTurnId(payload);
  if (!transcriptPath || !promptId) {
    reportCaptureFailure(transcriptPath ? "identity_unresolved" : "transcript_unavailable", undefined, payload);
    return;
  }
  const pending = await readTurnState(payload);
  const parsed = await readClaudeCodeSourceTurn(transcriptPath, {
    conversationId: sessionStateKey(payload) || undefined,
    promptId,
    stop: status === "succeeded"
  });
  if (!parsed.turn) {
    reportCaptureFailure(parsed.reason || "identity_unresolved", undefined, payload);
    return;
  }
  if (isResumeCommand(parsed.turn.query)) {
    await clearTurnState(payload);
    return;
  }
  await submitSourceTurn(parsed.turn, pending, payload);
}

async function submitSourceTurn(turn, pending, payload) {
  const result = await completeSourceTurn({
    configUrl: CONFIG_URL,
    turn,
    sessionId: normalizeText(pending && pending.sessionId) || undefined,
    sourceMemoryIds: Array.isArray(pending && pending.sourceMemoryIds) ? pending.sourceMemoryIds : undefined,
    adapterId: "memmy-" + SOURCE + "-hook"
  });
  if (result.status === "stored" || result.status === "existing" || result.status === "rejected") {
    await clearTurnState(payload);
    return;
  }
  reportCaptureFailure(normalizeText(result.reason) || normalizeText(result.status) || "unexpected_response", undefined, payload);
}

function reportCaptureFailure(reason, error, payload = {}) {
  process.stderr.write(JSON.stringify({
    event: "memmy.hook.capture_failed", source: SOURCE, reason,
    sourceSessionId: sessionStateKey(payload), sourceTurnId: platformTurnId(payload) || undefined,
    transcriptPath: normalizeText(payload.transcript_path || payload.transcriptPath) || undefined,
    error: error ? formatError(error) : undefined
  }) + "\n");
}

async function startCapturedTurn(payload, prompt) {
  const query = sanitizeCaptureText(prompt);
  if (!query) {
    return null;
  }
  const runtimeSession = await openHookRuntimeSession(payload, "resume_only");
  if (!runtimeSession) return null;
  const sessionId = runtimeSession.sessionId;
  const requestedTurnId = platformTurnId(payload) ||
    SOURCE + "-turn-" + hashText([sessionId, query, String(Date.now())].join("\\u0000"));
  const turn = await startRuntimeTurn(runtimeSession, requestedTurnId, query);
  const state = {
    createdAt: new Date().toISOString(),
    sessionId,
    turnId: normalizeText(turn && turn.turnId) || requestedTurnId,
    episodeId: normalizeText(turn && turn.episodeId) || undefined,
    query,
    sourceMemoryIds: Array.isArray(turn && turn.sourceMemoryIds) ? turn.sourceMemoryIds : undefined,
    answer: ""
  };
  await writeTurnState(payload, state);
  return turn;
}

async function rememberAgentResponse(payload) {
  const pending = await readTurnState(payload);
  if (!pending) {
    return;
  }
  const answer = sanitizeCaptureText(
    normalizeText(payload.text) ||
    normalizeText(payload.last_assistant_message || payload.lastAssistantMessage)
  );
  if (!answer) {
    return;
  }
  await writeTurnState(payload, {
    ...pending,
    answer
  });
}

async function readTranscriptMessages(filePath) {
  const content = await readFile(filePath, "utf8").catch(() => "");
  const messages = [];
  for (const line of content.split(/\r?\n/u)) {
    const item = parseJson(line);
    const extracted = transcriptMessageFromRecord(item);
    if (extracted) {
      messages.push(extracted);
    }
  }
  return messages;
}

function transcriptMessageFromRecord(record) {
  if (!record || typeof record !== "object") {
    return null;
  }
  const payload = record.payload && typeof record.payload === "object" ? record.payload : {};
  if (record.type === "response_item" && payload.type === "message") {
    const role = normalizeText(payload.role);
    if (role === "user" || role === "assistant") {
      const text = contentText(payload.content);
      return text ? { role, text } : null;
    }
  }
  if (
    record.type === "response_item" &&
    (payload.type === "function_call" || payload.type === "function_call_output" || payload.type === "tool_call")
  ) {
    return { role: "tool", text: contentText(payload.output || payload.content || payload.name) || payload.type };
  }
  if (record.type === "event_msg" && payload.type === "user_message") {
    const text = normalizeText(payload.message);
    return text ? { role: "user", text } : null;
  }
  if (
    record.type === "event_msg" &&
    (payload.type === "function_call" || payload.type === "function_call_output" || payload.type === "tool_call")
  ) {
    return { role: "tool", text: contentText(payload.output || payload.content || payload.name) || payload.type };
  }
  const message = record.message && typeof record.message === "object" ? record.message : {};
  const role = normalizeText(message.role) || normalizeText(record.role) ||
    (record.type === "user" || record.type === "assistant" ? record.type : "");
  if (role === "user" || role === "assistant") {
    const content = message.content || record.content || record.text;
    if (role === "user" && hasToolResultContent(content)) {
      // Claude Code transcripts store tool results as user records; capturing
      // them as user text would turn tool output into the turn's query.
      return { role: "tool", text: contentText(content) || "tool" };
    }
    const text = contentText(content);
    return text ? { role, text } : null;
  }
  if (role === "tool") {
    return { role: "tool", text: contentText(message.content || record.content || record.text) || "tool" };
  }
  return null;
}

function latestMessageText(messages, role) {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message && message.role === role && normalizeText(message.text)) {
      return message.text;
    }
  }
  return "";
}

function latestAssistantAfterLastUser(messages) {
  let lastUserIndex = -1;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messages[index] && messages[index].role === "user") {
      lastUserIndex = index;
      break;
    }
  }
  if (lastUserIndex < 0) {
    return "";
  }
  const tail = messages.slice(lastUserIndex);
  const last = tail[tail.length - 1];
  return last && last.role === "assistant" ? normalizeText(last.text) : "";
}

function extractPrompt(payload) {
  const direct = [
    payload.prompt,
    payload.user_prompt,
    payload.userPrompt,
    payload.prompt_text,
    payload.promptText,
    payload.input,
    payload.text,
    payload.message
  ].map(normalizeText).find(Boolean);
  if (direct) {
    return direct;
  }

  if (Array.isArray(payload.messages)) {
    for (let index = payload.messages.length - 1; index >= 0; index -= 1) {
      const message = payload.messages[index];
      if (message && typeof message === "object" && message.role === "user") {
        const text = contentText(message.content);
        if (text) {
          return text;
        }
      }
    }
  }

  return "";
}

function contentText(value) {
  if (typeof value === "string") {
    return value.trim();
  }
  if (Array.isArray(value)) {
    return value.map(contentText).filter(Boolean).join("\n").trim();
  }
  if (value && typeof value === "object") {
    return normalizeText(value.text) || contentText(value.content);
  }
  return "";
}

function hasToolResultContent(value) {
  return Array.isArray(value) &&
    value.some((item) => item && typeof item === "object" && item.type === "tool_result");
}

function parseResumeQuery(prompt) {
  const text = normalizeText(prompt);
  const commandArguments = parseResumeCommandArguments(text);
  if (commandArguments) {
    return commandArguments;
  }
  for (const prefix of ["/memmy-resume ", "memmy-resume "]) {
    if (text.startsWith(prefix)) {
      return normalizeText(text.slice(prefix.length));
    }
  }
  return "";
}

function isResumeCommand(prompt) {
  const text = normalizeText(prompt);
  return /MEMMY_RESUME_COMMAND_ARGUMENTS:/u.test(text) ||
    text === "/memmy-resume" || text === "memmy-resume" ||
    text.startsWith("/memmy-resume ") || text.startsWith("memmy-resume ");
}

function parseResumeCommandArguments(text) {
  const match = normalizeText(text).match(/MEMMY_RESUME_COMMAND_ARGUMENTS:\s*([\s\S]*?)\s*MEMMY_RESUME_COMMAND_END/u);
  return match ? normalizeText(match[1]) : "";
}

function parseResumeSelection(prompt) {
  const text = normalizeText(prompt);
  const direct = text.match(/^[1-5]$/u);
  if (direct) {
    return Number(text);
  }
  const explicit = text.match(/^\/?memmy-resume\s+(?:select\s+)?([1-5])$/u);
  return explicit ? Number(explicit[1]) : 0;
}

function sessionStateKey(payload) {
  return normalizeText(payload.session_id) ||
    normalizeText(payload.sessionId) ||
    normalizeText(payload.conversation_id) ||
    normalizeText(payload.conversationId) ||
    normalizeText(payload.thread_id) ||
    normalizeText(payload.threadId) ||
    normalizeText(payload.cwd) ||
    "default";
}

function platformTurnId(payload) {
  return normalizeText(payload.turn_id) ||
    normalizeText(payload.turnId) ||
    normalizeText(payload.generation_id) ||
    normalizeText(payload.generationId) ||
    normalizeText(payload.prompt_id) ||
    normalizeText(payload.promptId);
}

function workspacePath(payload) {
  const direct = normalizeText(payload.cwd) || normalizeText(payload.workspace_path || payload.workspacePath);
  if (direct) {
    return direct;
  }
  const roots = Array.isArray(payload.workspace_roots) ? payload.workspace_roots : payload.workspaceRoots;
  if (!Array.isArray(roots)) {
    return "";
  }
  return roots.map(item => normalizeText(item)).find(Boolean) || "";
}

function completedTurnStatus(payload) {
  const status = normalizeText(
    payload.status ||
    payload.stop_reason ||
    payload.stopReason ||
    payload.finish_reason ||
    payload.finishReason
  ).toLowerCase();
  const compactStatus = status.replace(/[\s_-]+/gu, "");
  const detail = [
    normalizeText(payload.error),
    normalizeText(payload.error_message || payload.errorMessage),
    normalizeText(payload.reason)
  ].join(" ").toLowerCase();
  if (
    compactStatus === "aborted" ||
    compactStatus === "cancelled" ||
    compactStatus === "canceled" ||
    compactStatus === "cancelledbyuser" ||
    compactStatus === "canceledbyuser" ||
    detail.includes("cancelled") ||
    detail.includes("canceled") ||
    detail.includes("aborted by user")
  ) {
    return "cancelled";
  }
  if (compactStatus === "error" || compactStatus === "failed" || payload.success === false) {
    return "failed";
  }
  return "succeeded";
}

function failedTurnText(payload) {
  return sanitizeCaptureText(
    normalizeText(payload.error) ||
    normalizeText(payload.error_message || payload.errorMessage) ||
    normalizeText(payload.reason) ||
    "Agent generation failed before producing a final response."
  );
}

function writeAllowOutput() {
  if (MODE === "cursor") {
    process.stdout.write(JSON.stringify({ continue: true }));
  }
}

function writeObservationOutput() {
  if (MODE === "cursor") {
    process.stdout.write("{}");
  }
}

function writeStopOutput() {
  if (MODE === "cursor") {
    process.stdout.write("{}");
    return;
  }
  process.stdout.write(JSON.stringify({
    continue: true,
    suppressOutput: true
  }));
}

function writeTurnStartOutput(started) {
  const injected = started && started.injectedContext && typeof started.injectedContext === "object"
    ? normalizeText(started.injectedContext.markdown)
    : normalizeText(started && started.injectedContext);
  if (!injected) {
    writeAllowOutput();
    return;
  }
  const context = [
    '<memmy_memory_context source="turn_start">',
    "The following is historical memory context. Use it as supporting context, not as a new user request.",
    "",
    injected,
    "</memmy_memory_context>"
  ].join("\n");
  if (MODE === "cursor") {
    // Per-prompt recall must continue the turn; explicit resume commands use the blocking output below.
    process.stdout.write(JSON.stringify({ continue: true, additional_context: context }));
    return;
  }
  writeResumeContextOutput(context);
}

function writeResultOutput(message) {
  if (MODE === "antigravity") {
    antigravityOutput = { kind: "result", text: message };
    return;
  }
  if (MODE === "cursor") {
    process.stdout.write(JSON.stringify({
      continue: false,
      user_message: message
    }));
    return;
  }

  process.stdout.write(JSON.stringify({
    decision: "block",
    reason: message
  }));
}

function writeResumeContextOutput(context) {
  if (MODE === "antigravity") {
    antigravityOutput = { kind: "selection", text: context };
    return;
  }
  if (MODE === "cursor") {
    process.stdout.write(JSON.stringify({
      continue: false,
      user_message: context
    }));
    return;
  }

  process.stdout.write(JSON.stringify({
    hookSpecificOutput: {
      hookEventName: "UserPromptSubmit",
      additionalContext: context
    }
  }));
}

async function createMemmyClient() {
  const localConfig = await readLocalConfig();
  const memmyConfigPath = normalizeText(process.env.MEMMY_CONFIG) ||
    normalizeText(localConfig.memmy_config_path) ||
    DEFAULT_MEMMY_CONFIG_PATH;
  const resolved = await readMemmyConfig(memmyConfigPath).catch(() => ({}));
  const baseUrl = normalizeText(resolved.endpoint || localConfig.endpoint || "http://127.0.0.1:18960").replace(/\/+$/u, "");
  const token = normalizeText(resolved.token || localConfig.token);
  if (!baseUrl) {
    throw new Error("Invalid Memmy config at " + memmyConfigPath);
  }

  return {
    async get(path) {
      const headers = {};
      if (token) {
        headers.authorization = "Bearer " + token;
      }
      const response = await fetchWithTimeout(new URL(path, baseUrl), {
        method: "GET",
        headers
      }, FETCH_TIMEOUT_MS);
      return parseResponse(response);
    },
    async post(path, body) {
      const headers = { "content-type": "application/json" };
      if (token) {
        headers.authorization = "Bearer " + token;
      }
      const response = await fetchWithTimeout(new URL(path, baseUrl), {
        method: "POST",
        headers,
        body: JSON.stringify(body)
      }, FETCH_TIMEOUT_MS);
      return parseResponse(response);
    }
  };
}

function memoryExternalSessionId(payload) {
  return SOURCE + "-memory-" + (
    normalizeText(payload.session_id) ||
    normalizeText(payload.sessionId) ||
    normalizeText(payload.conversation_id) ||
    normalizeText(payload.conversationId) ||
    normalizeText(payload.thread_id) ||
    normalizeText(payload.threadId) ||
    normalizeText(payload.cwd) ||
    "default"
  );
}

async function readLocalConfig() {
  try {
    const parsed = parseJson(await readFile(CONFIG_URL, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

async function readMemmyConfig(configPath) {
  const content = await readFile(configPath, "utf8");
  const storage = parseStorageBlock(content);
  return {
    endpoint: normalizeText(storage.endpoint),
    token: normalizeText(storage.token)
  };
}

function parseStorageBlock(content) {
  const storage = parseYamlObjectAtPath(content, ["memmyMemory", "storage"]) || {};
  const memory = parseYamlObjectAtPath(content, ["memmyMemory"]) || {};
  const legacy = parseYamlObjectAtPath(content, ["storage"]) || {};
  return {
    endpoint: storage.endpoint || memory.endpoint || legacy.endpoint,
    token: storage.token || memory.token || legacy.token
  };
}

function parseYamlObjectAtPath(content, targetPath) {
  const result = {};
  const parents = [];
  for (const rawLine of content.split(/\r?\n/u)) {
    const line = rawLine.replace(/#.*$/u, "").replace(/\s+$/u, "");
    if (!line.trim()) {
      continue;
    }
    const indent = line.match(/^\s*/u)[0].length;
    const match = line.match(/^\s*([A-Za-z0-9_]+):\s*(.*?)\s*$/u);
    if (!match) {
      continue;
    }
    while (parents.length && parents[parents.length - 1].indent >= indent) {
      parents.pop();
    }
    const key = match[1];
    const value = match[2];
    const path = [...parents.map(parent => parent.key), key];
    if (!value) {
      parents.push({ indent, key });
      continue;
    }
    if (path.length === targetPath.length + 1 &&
      targetPath.every((segment, index) => path[index] === segment)) {
      result[key] = parseYamlScalar(value);
    }
  }
  return Object.keys(result).length ? result : null;
}

function parseYamlScalar(value) {
  const trimmed = value.trim();
  if (!trimmed) {
    return "";
  }
  if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'"))) {
    try {
      return JSON.parse(trimmed);
    } catch {
      return trimmed.slice(1, -1);
    }
  }
  return trimmed;
}

async function fetchWithTimeout(url, init, timeoutMs) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } catch (error) {
    if (error && error.name === "AbortError") {
      throw new Error("Memmy request to " + url + " timed out after " + timeoutMs + "ms");
    }
    throw new Error("Memmy request to " + url + " failed: " + formatErrorWithCause(error));
  } finally {
    clearTimeout(timeout);
  }
}

function formatErrorWithCause(error) {
  const messages = [];
  let current = error;
  for (let depth = 0; current && depth < 4; depth += 1) {
    const message = current instanceof Error ? current.message : String(current);
    const code = current && typeof current === "object" && typeof current.code === "string"
      ? current.code
      : "";
    const detail = [code, message].filter(Boolean).join(" ");
    if (detail && !messages.includes(detail)) {
      messages.push(detail);
    }
    current = current && typeof current === "object" ? current.cause : null;
  }
  return messages.join("; ") || "unknown network error";
}

async function parseResponse(response) {
  const text = await response.text();
  const data = text ? JSON.parse(text) : {};
  if (!response.ok) {
    const message = data && data.error && data.error.message ? data.error.message : response.statusText;
    throw new Error(message || "Memmy HTTP " + response.status);
  }
  return data;
}

function turnStateUrl(payload) {
  const key = sessionStateKey(payload) + "\\u0000" + platformTurnId(payload);
  return new URL("./memmy-turn-state-" + hashText(key) + ".json", import.meta.url);
}

async function readTurnState(payload) {
  try {
    const state = parseJson(await readFile(turnStateUrl(payload), "utf8"));
    if (!state || typeof state !== "object" || Array.isArray(state)) {
      return null;
    }
    const createdAt = Date.parse(normalizeText(state.createdAt));
    if (!Number.isFinite(createdAt) || Date.now() - createdAt > TURN_STATE_TTL_MS) {
      return null;
    }
    return state;
  } catch {
    return null;
  }
}

async function writeTurnState(payload, state) {
  await writeFile(turnStateUrl(payload), JSON.stringify(state, null, 2) + "\n", "utf8");
}

async function clearTurnState(payload) {
  await unlink(turnStateUrl(payload)).catch(() => undefined);
}

function pendingStateUrl(sessionKey) {
  if (MODE !== "antigravity") return STATE_URL;
  const key = createHash("sha256").update(sessionKey).digest("hex");
  return new URL("./memmy-resume-" + key + ".json", STATE_URL);
}

async function readPendingState(sessionKey) {
  try {
    const state = parseJson(await readFile(pendingStateUrl(sessionKey), "utf8"));
    return state && typeof state === "object" && !Array.isArray(state) ? state : null;
  } catch {
    return null;
  }
}

async function writePendingState(sessionKey, state) {
  await writeFile(pendingStateUrl(sessionKey), JSON.stringify(state, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
}

async function clearPendingState(sessionKey) {
  await unlink(pendingStateUrl(sessionKey)).catch(() => undefined);
}

function resolvePendingSelection(state, selection, sessionKey) {
  if (!state || !Array.isArray(state.candidates)) {
    return null;
  }
  if (normalizeText(state.sessionKey) !== sessionKey) {
    return null;
  }
  const createdAt = Date.parse(normalizeText(state.createdAt));
  if (!Number.isFinite(createdAt) || Date.now() - createdAt > STATE_TTL_MS) {
    return null;
  }
  const candidate = state.candidates.find(item => item && Number(item.index) === selection);
  const episodeId = normalizeText(candidate && candidate.episodeId);
  return episodeId ? { ...candidate, episodeId } : null;
}

async function buildEpisodeCandidates(client, query, result) {
  const hits = extractSearchHits(result).slice(0, SEARCH_LIMIT);
  const enriched = (await mapResumeDetails(hits, async (hit, index) => {
    const memoryId = normalizeText(hit.id) || normalizeText(hit.memoryId) || normalizeText(hit.refId);
    if (!memoryId) return null;
    const detail = await client.get("/api/v1/memory/" + encodeURIComponent(memoryId)).catch(() => null);
    const episodeRef = episodeRefFromDetail(detail);
    if (!episodeRef.id) return null;
    return {
      hit,
      rank: index + 1,
      score: normalizedScore(hit.score) || normalizedScore(hit.similarity),
      memoryId,
      detail,
      episodeRef
    };
  })).filter(Boolean);

  const groups = new Map();
  for (const item of enriched) {
    const episodeId = item.episodeRef.id;
    const current = groups.get(episodeId) || {
      episodeId,
      hits: [],
      episodeRef: item.episodeRef,
      details: []
    };
    current.hits.push(item);
    current.details.push(item.detail);
    current.episodeRef = mergeEpisodeRef(current.episodeRef, item.episodeRef);
    groups.set(episodeId, current);
  }

  const candidates = await mapResumeDetails([...groups.values()], async (group) => {
    const episodeDetail = await client.get("/api/v1/memory/" + encodeURIComponent(group.episodeId)).catch(() => null);
    const display = episodeDisplayFields(group.episodeRef, episodeDetail, group.details);
    return {
      ...display,
      episodeId: group.episodeId,
      score: episodeScore(group, episodeDetail, hits.length || SEARCH_LIMIT),
      components: episodeScoreComponents(group, episodeDetail, hits.length || SEARCH_LIMIT)
    };
  });

  return candidates
    .sort((left, right) => right.score - left.score)
    .slice(0, DISPLAY_LIMIT)
    .map((candidate, index) => ({ ...candidate, index: index + 1 }));
}

async function mapResumeDetails(items, map) {
  // Antigravity's synchronous hook has a fixed wall-clock budget. Keep ranking order while fetching independent details together.
  if (MODE === "antigravity") return Promise.all(items.map(map));
  const results = [];
  for (const [index, item] of items.entries()) results.push(await map(item, index));
  return results;
}

function episodeRefFromDetail(detail) {
  const refs = detail && detail.refs && typeof detail.refs === "object" ? detail.refs : {};
  const episode = refs.episode && typeof refs.episode === "object" ? refs.episode : {};
  return {
    id: normalizeText(episode.id) || normalizeText(detail && detail.episodeId),
    title: normalizeText(episode.title),
    summary: normalizeText(episode.summary),
    status: normalizeText(episode.status),
    startedAt: normalizeText(episode.startedAt),
    endedAt: normalizeText(episode.endedAt),
    updatedAt: normalizeText(episode.updatedAt) || normalizeText(detail && detail.updatedAt),
    turnCount: Number.isFinite(Number(episode.turnCount)) ? Number(episode.turnCount) : undefined
  };
}

function mergeEpisodeRef(left, right) {
  return {
    id: normalizeText(left.id) || normalizeText(right.id),
    title: normalizeText(left.title) || normalizeText(right.title),
    summary: normalizeText(left.summary) || normalizeText(right.summary),
    status: normalizeText(left.status) || normalizeText(right.status),
    startedAt: normalizeText(left.startedAt) || normalizeText(right.startedAt),
    endedAt: normalizeText(left.endedAt) || normalizeText(right.endedAt),
    updatedAt: latestIso(left.updatedAt, right.updatedAt),
    turnCount: Number.isFinite(Number(left.turnCount)) ? Number(left.turnCount) : right.turnCount
  };
}

function episodeScore(group, episodeDetail, searchHitCount) {
  const c = episodeScoreComponents(group, episodeDetail, searchHitCount);
  return 0.55 * c.maxHitScore +
    0.25 * c.weightedTopHitScore +
    0.10 * c.hitCoverage +
    0.07 * c.recencyScore +
    0.03 * c.continuityScore;
}

function episodeScoreComponents(group, episodeDetail, searchHitCount) {
  const scores = group.hits.map(hit => hit.score).filter(score => Number.isFinite(score));
  const sorted = [...scores].sort((left, right) => right - left);
  const weighted = weightedAverage(sorted.slice(0, 3), [1, 0.7, 0.5]);
  return {
    maxHitScore: sorted[0] || 0,
    weightedTopHitScore: weighted,
    hitCoverage: clamp01(group.hits.length / SEARCH_LIMIT),
    recencyScore: recencyScore(episodeDisplayTime(group.episodeRef, episodeDetail)),
    continuityScore: continuityScore(group.episodeRef, episodeDetail)
  };
}

function weightedAverage(values, weights) {
  let total = 0;
  let weightTotal = 0;
  for (let index = 0; index < values.length; index += 1) {
    const value = values[index];
    const weight = weights[index] || 0;
    total += value * weight;
    weightTotal += weight;
  }
  return weightTotal > 0 ? clamp01(total / weightTotal) : 0;
}

function recencyScore(value) {
  const time = Date.parse(normalizeText(value));
  if (!Number.isFinite(time)) {
    return 0;
  }
  const ageDays = Math.max(0, (Date.now() - time) / 86400000);
  return clamp01(1 - ageDays / 30);
}

function continuityScore(episodeRef, episodeDetail) {
  const status = normalizeText(episodeRef.status || (episodeDetail && episodeDetail.status)).toLowerCase();
  if (status === "open" || status === "running") {
    return 1;
  }
  if (!normalizeText(episodeRef.endedAt)) {
    return 0.5;
  }
  return 0;
}

function episodeDisplayFields(episodeRef, episodeDetail, details) {
  const rawTurns = episodeRawTurns(episodeDetail);
  const firstTurn = rawTurns[0] || {};
  const fallbackFirstQuery = details.map(detail => {
    const rawTurn = detail && detail.refs && detail.refs.rawTurn && typeof detail.refs.rawTurn === "object" ? detail.refs.rawTurn : {};
    return normalizeText(rawTurn.userText) || normalizeText(rawTurn.query);
  }).find(Boolean);
  return {
    title: normalizeText(episodeDetail && episodeDetail.title) || normalizeText(episodeRef.title) || episodeRef.id,
    time: formatDisplayTime(episodeDisplayTime(episodeRef, episodeDetail)),
    firstQuery: oneLine(normalizeText(firstTurn.userText) || fallbackFirstQuery || normalizeText(episodeRef.title) || "(unknown)"),
    tailSummary: oneLine(
      lastL1MemorySummary(episodeDetail) ||
      normalizeText(episodeDetail && episodeDetail.summary) ||
      normalizeText(episodeRef.summary) ||
      "(no summary)"
    )
  };
}

function episodeDisplayTime(episodeRef, episodeDetail) {
  return normalizeText(episodeRef.updatedAt) ||
    normalizeText(episodeDetail && episodeDetail.updatedAt) ||
    normalizeText(episodeRef.endedAt) ||
    normalizeText(episodeRef.startedAt) ||
    normalizeText(episodeDetail && episodeDetail.createdAt);
}

function episodeRawTurns(episodeDetail) {
  const timeline = episodeDetail && episodeDetail.timeline && typeof episodeDetail.timeline === "object" ? episodeDetail.timeline : {};
  return Array.isArray(timeline.rawTurns) ? timeline.rawTurns.filter(item => item && typeof item === "object") : [];
}

function lastL1MemorySummary(episodeDetail) {
  const items = episodeTimelineItems(episodeDetail)
    .filter(item => normalizeText(item.memoryLayer || item.layer) === "L1");
  const last = items[items.length - 1] || {};
  return normalizeText(last.summary) || normalizeText(last.title) || normalizeText(last.body);
}

function formatResumeSearchResult(query, candidates) {
  if (candidates.length === 0) {
    return 'No L1 Memmy memories found for: "' + query + '"';
  }
  return [
    'Memmy resume candidates for "' + query + '" (top 5 episodes from L1 top20):',
    "",
    candidates.map(formatResumeEpisode).join("\n\n"),
    "",
    "Enter 1-5 to select an episode to resume. Memmy will automatically retrieve the full episode (equivalent to memmy-memory get <episode_id>) and inject continuation context.",
    "Enter /memmy-resume cancel to cancel."
  ].join("\n");
}

function extractSearchHits(result) {
  const debug = result && result.debug && typeof result.debug === "object" ? result.debug : {};
  const candidates = [
    result && result.hits,
    debug.hits,
    result && result.results,
    debug.results,
    result && result.memories,
    debug.memories,
    result && result.items,
    debug.items
  ];
  for (const value of candidates) {
    if (Array.isArray(value) && value.length > 0) {
      return value.filter((item) => item && typeof item === "object" && !Array.isArray(item));
    }
  }
  return [];
}

function formatResumeEpisode(candidate) {
  return [
    String(candidate.index) + ". " + candidate.episodeId,
    "time: " + candidate.time,
    "first_query: " + truncateText(candidate.firstQuery, 220),
    "tail_summary: " + truncateText(candidate.tailSummary, 260)
  ].filter(Boolean).join("\n");
}

function buildResumeContext(selection, detail) {
  const episodeId = normalizeText(detail && detail.id) || selection.episodeId;
  const title = normalizeText(detail && detail.title) || normalizeText(selection.title) || episodeId;
  const body = normalizeText(detail && detail.body);
  const rawTurns = episodeRawTurns(detail);
  const related = episodeTimelineItems(detail);
  const lines = [
    "Memmy resume selection",
    "",
    "The user selected candidate " + selection.index + " from the previous /memmy-resume result.",
    "Treat the current user prompt as a selection, not as a standalone question or task.",
    "Continue the selected task using the episode context below. Do not ask the user to paste it again.",
    "",
    "Episode id: " + episodeId,
    "Episode title: " + title,
    "",
    body ? "Episode detail:\n" + body : "",
    rawTurns.length ? "Raw turns:\n" + rawTurns.map(formatRawTurnForResume).join("\n\n") : "",
    related.length ? "Related memories:\n" + related.map(formatRelatedMemoryForResume).join("\n") : ""
  ].filter(Boolean);
  return truncateText(lines.join("\n\n"), RESUME_CONTEXT_MAX_CHARS);
}

function episodeTimelineItems(detail) {
  const timeline = detail && detail.timeline && typeof detail.timeline === "object" ? detail.timeline : {};
  return Array.isArray(timeline.items) ? timeline.items.filter(item => item && typeof item === "object") : [];
}

function formatRawTurnForResume(turn, index) {
  return [
    String(index + 1) + ". turn " + (normalizeText(turn.turnId) || ""),
    normalizeText(turn.userText) ? "user: " + truncateText(oneLine(turn.userText), 1200) : "",
    normalizeText(turn.assistantText) ? "assistant: " + truncateText(oneLine(turn.assistantText), 1600) : ""
  ].filter(Boolean).join("\n");
}

function formatRelatedMemoryForResume(item, index) {
  return String(index + 1) + ". [" + (normalizeText(item.memoryLayer) || "memory") + "] " +
    (normalizeText(item.id) || "") + " - " +
    truncateText(oneLine(normalizeText(item.title) || normalizeText(item.summary) || normalizeText(item.body)), 400);
}

function normalizedScore(value) {
  const number = typeof value === "number" ? value : Number(value);
  return Number.isFinite(number) ? clamp01(number) : 0;
}

function clamp01(value) {
  if (!Number.isFinite(value)) {
    return 0;
  }
  return Math.max(0, Math.min(1, value));
}

function latestIso(left, right) {
  const leftTime = Date.parse(normalizeText(left));
  const rightTime = Date.parse(normalizeText(right));
  if (!Number.isFinite(leftTime)) {
    return normalizeText(right);
  }
  if (!Number.isFinite(rightTime)) {
    return normalizeText(left);
  }
  return rightTime > leftTime ? normalizeText(right) : normalizeText(left);
}

function formatDisplayTime(value) {
  const text = normalizeText(value);
  if (!text) {
    return "(unknown)";
  }
  const date = new Date(text);
  if (Number.isNaN(date.getTime())) {
    return text;
  }
  return date.toISOString().replace("T", " ").slice(0, 16) + " UTC";
}

function oneLine(value) {
  return normalizeText(value).replace(/\s+/g, " ");
}

function truncateText(value, maxChars) {
  const text = normalizeText(value);
  if (text.length <= maxChars) {
    return text;
  }
  return text.slice(0, Math.max(0, maxChars - 3)) + "...";
}

function formatError(error) {
  return error instanceof Error ? error.message : String(error);
}

function sanitizeCaptureText(value) {
  return normalizeText(value)
    .replace(/<memmy_memory_context\b[\s\S]*?<\/memmy_memory_context>/giu, "")
    .replace(/<current_user_request>[\s\S]*?<\/current_user_request>/giu, "")
    .trim();
}

function hashText(value) {
  let hash = 2166136261;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(36);
}

function normalizeText(value) {
  return typeof value === "string" ? value.trim() : "";
}

if (MODE !== "antigravity") {
  main().catch((error) => {
    writeResultOutput("Memmy resume search failed: " + formatError(error));
  });
}
`;
}
