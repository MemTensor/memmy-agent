/** OpenCode Memmy plugin templates. */

/** Renders the self-contained OpenCode plugin installed into the global plugin directory. */
export function renderMemmyOpencodePlugin(): string {
  return String.raw`import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  opencodeTool as tool,
  opencodeToolJsonSchema,
  closeRuntimeSession,
  completeSourceTurn,
  loadRuntimeL3,
  notifyRuntimeBoundary,
  openRuntimeSession,
  readOpencodeHookSourceTurn,
  readOpencodeCompactionBoundary,
  resolveOpencodeAgent,
  startRuntimeTurn
} from "./memmy-workspace-bridge.mjs";

const SOURCE = "opencode";
const CONFIG_URL = new URL("./memmy-memory-config.json", import.meta.url);
const DEFAULT_MEMMY_CONFIG_PATH = join(homedir(), ".memmy", "config.yaml");
const FETCH_TIMEOUT_MS = 45000;
const SEARCH_LIMIT = 20;
const DISPLAY_LIMIT = 5;
const RESUME_STATE_TTL_MS = 10 * 60 * 1000;
const RESUME_CONTEXT_MAX_CHARS = 24000;
const TOOL_OUTPUT_MAX_CHARS = 12000;
const PLUGIN_REVISION = "opencode-v2-3";

// A single default export prevents V1 from registering the same plugin twice.
// The schema helper is bundled in our bridge; neither host needs the other SDK.
export default {
  id: "memmy-memory",
  async server(input) {
    const resolveAgent = input.resolveAgent || (input.client && input.client.session && (async (sessionID) => {
      const response = await input.client.session.get({ path: { id: sessionID } });
      const session = response && response.data || response || {};
      const agents = !session.agent && input.client.agent && await input.client.agent.list();
      return resolveOpencodeAgent(session.agent, undefined, agents && agents.data || agents);
    }));
    const hooks = await createMemmyHooks({ ...input, resolveAgent });
    console.error("Memmy plugin loaded: revision=" + PLUGIN_REVISION + ", entry=v1");
    return hooks;
  },
  async setup(ctx) {
    const resolveAgent = async (sessionID, knownSession) => {
      const session = knownSession || await ctx.session.get({ sessionID });
      return resolveOpencodeAgent(session.agent, undefined, session.agent ? undefined : await ctx.agent.list());
    };
    const getSessionDirectory = async (sessionID) => {
      const session = await ctx.session.get({ sessionID });
      return session.location?.directory || session.directory || ctx.location.directory;
    };
    const hooks = await createMemmyHooks({ directory: ctx.location.directory, getSessionDirectory, resolveAgent, modelContextL3: true });
    const controller = new AbortController();
    const registrations = [];
    let events;
    let cleanupPromise;
    const cleanup = () => cleanupPromise || (cleanupPromise = (async () => {
      controller.abort();
      await Promise.allSettled(registrations.map((registration) => registration.dispose()));
      await events;
      await hooks.dispose();
    })());
    try {
      registrations.push(await ctx.tool.transform((editor) => {
        for (const [name, definition] of Object.entries(hooks.tool)) {
          editor.add({
            name,
            description: definition.description,
            input: opencodeToolJsonSchema(definition.args),
            async execute(input, context) {
              return { content: await definition.execute(input, context) };
            }
          });
        }
      }));
      registrations.push(await ctx.session.hook("prompt", async (event) => {
        if (controller.signal.aborted) return;
        try {
          const parts = [{ type: "text", text: event.prompt.text }];
          // Agent selection lives on the V2 session, not on SessionPrompt.
          const session = await ctx.session.get({ sessionID: event.sessionID });
          if (session.parentID) return;
          await hooks["chat.message"](
            { sessionID: event.sessionID, messageID: event.messageID, agent: await resolveAgent(event.sessionID, session) },
            { message: { id: event.messageID }, parts }
          );
          event.prompt.text = extractUserText(parts);
        } catch (error) {
          console.warn("Memmy prompt recall skipped: " + formatError(error));
        }
      }));
      registrations.push(await ctx.session.hook("context", async (event) => {
        if (controller.signal.aborted) return;
        try {
          const session = await ctx.session.get({ sessionID: event.sessionID });
          if (session.parentID) return;
          const context = await hooks.l3Context(event.sessionID, event.agent);
          // Context hooks receive a fresh model request, not a persisted user
          // message. Inject one current L3 block even after automatic compaction.
          if (context && !event.system.some(part => part.text === context)) event.system.push({ type: "text", text: context });
        } catch (error) { console.warn("Memmy L3 context skipped: " + formatError(error)); }
      }));
      registrations.push(await ctx.command.transform((editor) => editor.add({
        name: "memmy-resume",
        description: "Search and resume a previous Memmy episode",
        async execute({ sessionID, prompt, delivery }) {
          await ctx.session.prompt({ ...prompt, sessionID, delivery,
            text: "MEMMY_RESUME_COMMAND_ARGUMENTS: " + prompt.text + "\nMEMMY_RESUME_COMMAND_END" });
        }
      })));
      events = (async () => {
        try {
          for await (const event of ctx.event.subscribe({ signal: controller.signal })) {
            if (controller.signal.aborted) break;
            const properties = event.data || {};
            if (properties.parentID) continue;
            // V2 terminal events contain a session ID, not a user message ID.
            // The pending native messages and durable DB boundaries select the turns.
            const terminal = ["session.execution.succeeded", "session.execution.failed", "session.execution.interrupted"].includes(event.type);
            // Shutdown preserves V2's execution claim: it is not a completed turn.
            if (event.type === "session.execution.interrupted" && properties.reason === "shutdown") continue;
            if (!terminal && !["session.compaction.ended", "session.deleted"].includes(event.type)) continue;
            try {
              await hooks.event({ event: { type: terminal ? "session.idle" : event.type === "session.compaction.ended" ? "session.compacted" : event.type, properties } });
            } catch (error) {
              console.warn("Memmy event failed: " + formatError(error));
            }
          }
        } catch (error) {
          if (!controller.signal.aborted) console.warn("Memmy event subscription failed: " + formatError(error));
        }
      })();
      console.error("Memmy plugin loaded: revision=" + PLUGIN_REVISION + ", entry=v2");
      return cleanup;
    } catch (error) {
      await cleanup();
      throw error;
    }
  }
};

const createMemmyHooks = async ({ client, directory, worktree, getSessionDirectory, resolveAgent, modelContextL3 = false }) => {
  const sessionCache = new Map();
  const l3States = new Map();
  const sessionAgents = new Map();
  const pendingTurns = new Map();
  const pendingResumeSelections = new Map();
  const latestRequests = new Map();
  const captureJobs = new Set();
  const captureStop = new AbortController();

  function log(level, message, extra = {}) {
    try {
      const request = client && client.app && typeof client.app.log === "function"
        ? client.app.log({
            body: {
              service: "memmy-memory",
              level,
              message,
              extra
            }
          })
        : null;
      if (request && typeof request.catch === "function") {
        void request.catch(() => undefined);
      }
    } catch {
      // Logging must never interrupt an OpenCode turn.
    }
  }

  async function closeSession(sessionID) {
    for (const [key, session] of sessionCache) {
      if (!key.startsWith(sessionID + ":")) continue;
      sessionCache.delete(key);
      await Promise.resolve(session).then(closeRuntimeSession).catch(() => undefined);
    }
    l3States.delete(sessionID);
    sessionAgents.delete(sessionID);
    pendingResumeSelections.delete(sessionID);
    latestRequests.delete(sessionID);
  }

  async function ensureSession(memmy, externalSessionId, agent) {
    const profileId = resolveOpencodeAgent(agent);
    const cacheKey = externalSessionId + ":" + profileId;
    const cached = sessionCache.get(cacheKey);
    if (cached) {
      return cached;
    }
    const open = async () => {
      const launchFolder = getSessionDirectory
        ? await getSessionDirectory(externalSessionId).catch(() => null)
        : directory || worktree;
      return openRuntimeSession({
        configUrl: CONFIG_URL,
        source: SOURCE,
        adapterId: "memmy-opencode-plugin",
        profileId,
        sessionKey: "opencode-memory-" + externalSessionId,
        workspaceRoot: worktree || directory || null,
        launchFolder: launchFolder || null,
        transition: "allow_legacy_rollover"
      });
    };
    const opening = open().then((opened) => {
      if (!opened) throw new Error("Memmy session unavailable");
      return opened;
    }).catch((error) => { sessionCache.delete(cacheKey); throw error; });
    sessionCache.set(cacheKey, opening);
    return opening;
  }

  async function searchSessionId(memmy, externalSessionId, agent) {
    const sessionID = normalizeText(externalSessionId);
    if (!sessionID) return undefined;
    const profile = agent || sessionAgents.get(sessionID) || (resolveAgent && await resolveAgent(sessionID));
    return (await ensureSession(memmy, sessionID, profile)).sessionId;
  }

  async function l3Context(sessionID, agent) {
    const profile = resolveOpencodeAgent(agent || sessionAgents.get(sessionID));
    sessionAgents.set(sessionID, profile);
    let state = l3States.get(sessionID);
    if (!state) { state = { initialized: false, context: "", boundary: "", job: Promise.resolve() }; l3States.set(sessionID, state); }
    // Serialize initialization and compaction refresh per native session.
    const job = state.job.catch(() => undefined).then(async () => {
      const runtime = await ensureSession(null, sessionID, profile);
      const boundary = await readOpencodeCompactionBoundary(sessionID).catch(() => null);
      const changed = boundary && boundary !== state.boundary;
      if (!state.initialized || changed) {
        if (changed && state.initialized && state.notifiedBoundary !== boundary) {
          await notifyRuntimeBoundary(runtime, "token_compaction");
          state.notifiedBoundary = boundary;
        }
        const loaded = await loadRuntimeL3(runtime);
        state.context = loaded.additionalContext || "";
        state.initialized = true;
        state.pendingInjection = true;
        if (boundary !== null) state.boundary = boundary;
      }
      return state.context;
    });
    state.job = job;
    return job;
  }

  async function beginTurn(input, output, query, selectedContext = "") {
    const cleanQuery = sanitizeUserText(query);
    if (!cleanQuery) {
      return;
    }

    latestRequests.set(input.sessionID, cleanQuery);
    let recalledContext = "";
    try {
      const memmy = await createMemmyClient();
      input = { ...input, agent: resolveOpencodeAgent(input.agent, output && output.message && output.message.agent) };
      sessionAgents.set(input.sessionID, input.agent);
      const runtimeSession = await ensureSession(memmy, input.sessionID, input.agent);
      if (!modelContextL3) {
        try {
          const context = await l3Context(input.sessionID, input.agent);
          const state = l3States.get(input.sessionID);
          if (state.pendingInjection) {
            selectedContext = [selectedContext, context].filter(Boolean).join("\n\n");
            state.pendingInjection = false;
          }
        } catch (error) {
          log("warn", "Memmy L3 initialization deferred", { error: formatError(error), sessionID: input.sessionID });
        }
      }
      const sessionId = runtimeSession.sessionId;
      const requestedTurnId = normalizeText(input.messageID) || normalizeText(output && output.message && output.message.id);
      const turn = await startRuntimeTurn(
        runtimeSession,
        requestedTurnId || "opencode-turn-" + hashText([sessionId, cleanQuery, String(Date.now())].join("\u0000")),
        cleanQuery
      );
      const turnId = normalizeText(turn && turn.turnId) || requestedTurnId || "opencode-fallback-" + hashText([
        sessionId,
        input.sessionID,
        cleanQuery
      ].join("\u0000"));
      // A new prompt must not replace a previous native user message. Retry older
      // persisted turns even when the host missed an earlier completion event.
      queueTurnCompletion(input.sessionID);
      const key = JSON.stringify([input.sessionID, requestedTurnId || turnId]);
      if (!pendingTurns.has(key)) pendingTurns.set(key, {
        externalSessionId: input.sessionID,
        sessionId,
        turnId,
        episodeId: normalizeText(turn && turn.episodeId) || undefined,
        sourceMemoryIds: Array.isArray(turn && turn.sourceMemoryIds) ? turn.sourceMemoryIds : undefined,
        query: cleanQuery,
        userMessageId: normalizeText(output && output.message && output.message.id) || requestedTurnId,
        profileId: input.agent,
        answerParts: new Map(),
        toolCalls: [],
        toolResults: [],
        status: "succeeded",
        error: ""
      });
      recalledContext = normalizeText(turn && turn.injectedContext && turn.injectedContext.markdown);
    } catch (error) {
      log("warn", "Memmy recall failed", { error: formatError(error), sessionID: input.sessionID });
    }

    const context = [
      selectedContext ? "Selected episode context:\n" + selectedContext : "",
      recalledContext ? "Additional relevant memory:\n" + recalledContext : ""
    ].filter(Boolean).join("\n\n");
    if (context) {
      replaceUserTextParts(
        output.parts,
        renderMemmyContextPacket(context, selectedContext ? "resume" : "turn_start", cleanQuery)
      );
    }
  }

  function latestPendingTurn(sessionID) {
    let latest;
    for (const pending of pendingTurns.values()) {
      if (pending.externalSessionId === sessionID) latest = pending;
    }
    return latest;
  }

  function queueTurnCompletion(sessionID) {
    for (const [key, pending] of pendingTurns) {
      if (pending.externalSessionId !== sessionID || pending.capturing) continue;
      pending.capturing = true;
      const job = completeTurn(pending)
        .then((done) => { if (done) pendingTurns.delete(key); })
        .catch((error) => {
          log("warn", "Memmy turn capture failed", { error: formatError(error), sessionID });
        })
        .finally(() => {
          pending.capturing = false;
          captureJobs.delete(job);
        });
      captureJobs.add(job);
    }
  }

  function waitForCaptureRead(ms) {
    if (captureStop.signal.aborted) return Promise.resolve();
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        captureStop.signal.removeEventListener("abort", done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      captureStop.signal.addEventListener("abort", done, { once: true });
    });
  }

  // Event delivery can precede the database projection. Retry briefly without
  // blocking prompts or the event subscription; retain unresolved records for the
  // next terminal event / prompt / cleanup and leave durable recovery to scanning.
  async function completeTurn(pending) {
    const conversationId = normalizeText(pending.externalSessionId);
    const turnId = normalizeText(pending.userMessageId);
    if (!conversationId || !turnId) {
      log("warn", "Memmy turn capture skipped", { reason: "identity_unresolved", sessionID: pending.externalSessionId });
      return true;
    }
    let parsed;
    for (const wait of [0, 50, 100, 200, 400, 800, 1600]) {
      if (wait && captureStop.signal.aborted) break;
      if (wait) await waitForCaptureRead(wait);
      parsed = await readOpencodeHookSourceTurn({ conversationId, turnId });
      if (parsed.turn) break;
      if (!["source_store_unavailable", "turn_incomplete", "turn_content_incomplete", "identity_unresolved"].includes(parsed.reason)) break;
    }
    if (!parsed.turn) {
      log("warn", "Memmy turn capture deferred", { reason: parsed.reason || "identity_unresolved", sessionID: conversationId, turnId });
      return false;
    }
    // Preserve the Memory scope check. If execution selected another agent,
    // resolve its scoped session instead of reusing the old agent's session ID.
    const captureSession = parsed.turn.profileId === pending.profileId
      ? pending.sessionId : (await ensureSession(null, conversationId, parsed.turn.profileId)).sessionId;
    const result = await completeSourceTurn({
      configUrl: CONFIG_URL,
      turn: parsed.turn,
      recallTurnId: normalizeText(pending.turnId) || undefined,
      sessionId: normalizeText(captureSession) || undefined,
      sourceMemoryIds: pending.sourceMemoryIds,
      profileId: parsed.turn.profileId,
      adapterId: "memmy-opencode-plugin"
    });
    const status = normalizeText(result && result.status);
    if (status === "stored" || status === "existing" || status === "rejected") return true;
    log("warn", "Memmy turn capture failed", { reason: normalizeText(result && result.reason) || status || "unexpected_response", sessionID: conversationId, turnId });
    return false;
  }

  async function handleResumeSearch(sessionID, query, parts, agent) {
    if (!query) {
      replaceUserTextParts(parts, renderCommandResult("Usage: /memmy-resume <query>"));
      return;
    }
    if (query === "cancel") {
      pendingResumeSelections.delete(sessionID);
      replaceUserTextParts(parts, renderCommandResult("Memmy resume selection cancelled."));
      return;
    }

    try {
      const memmy = await createMemmyClient();
      const sessionId = await searchSessionId(memmy, sessionID, agent);
      const result = await memmy.post("/api/v1/memory/search", {
        sessionId,
        query,
        layers: ["L1"],
        limit: SEARCH_LIMIT,
        verbose: true,
        source: SOURCE
      });
      const candidates = await buildEpisodeCandidates(memmy, result);
      pendingResumeSelections.set(sessionID, {
        createdAt: Date.now(),
        candidates
      });
      replaceUserTextParts(parts, renderCommandResult(formatResumeSearchResult(query, candidates)));
    } catch (error) {
      replaceUserTextParts(parts, renderCommandResult("Memmy resume search failed: " + formatError(error)));
    }
  }

  async function handleResumeSelection(input, output, selection) {
    const selected = resolveResumeSelection(pendingResumeSelections.get(input.sessionID), selection);
    if (!selected) {
      replaceUserTextParts(
        output.parts,
        renderCommandResult("No active Memmy resume selection. Run /memmy-resume <query> first.")
      );
      return;
    }

    try {
      const memmy = await createMemmyClient();
      const detail = await memmy.get("/api/v1/memory/" + encodeURIComponent(selected.episodeId));
      pendingResumeSelections.delete(input.sessionID);
      const context = buildResumeContext(selected, detail);
      const title = normalizeText(detail && detail.title) || normalizeText(selected.title) || selected.episodeId;
      await beginTurn(input, output, "Continue Memmy episode " + selected.episodeId + ": " + title, context);
    } catch (error) {
      replaceUserTextParts(partsFromOutput(output), renderCommandResult("Memmy resume selection failed: " + formatError(error)));
    }
  }

  return {
    l3Context,
    tool: {
      memmy_memory_search: tool({
        description: "Search Memmy local memory for relevant facts, preferences, decisions, procedures, and prior tasks.",
        args: {
          query: tool.schema.string(),
          layers: tool.schema.array(tool.schema.enum(["L1", "L2", "L3", "Skill"])).optional()
        },
        async execute(args, context) {
          const memmy = await createMemmyClient();
          const sessionId = await searchSessionId(memmy, context.sessionID, context.agent);
          const result = await memmy.post("/api/v1/memory/search", {
            sessionId,
            query: normalizeText(args.query),
            layers: Array.isArray(args.layers) ? args.layers : undefined,
            verbose: true,
            source: SOURCE
          });
          return renderMemmyContextPacket(
            formatSearchResult(result),
            "tool_search",
            latestRequests.get(context.sessionID) || normalizeText(args.query)
          );
        }
      }),
      memmy_memory_get: tool({
        description: "Read one Memmy memory detail by id.",
        args: {
          id: tool.schema.string()
        },
        async execute(args, context) {
          const id = normalizeText(args.id);
          if (!id) {
            throw new Error("Missing required parameter: id");
          }
          const memmy = await createMemmyClient();
          const result = await memmy.get("/api/v1/memory/" + encodeURIComponent(id));
          return renderMemmyContextPacket(
            formatMemoryDetail(result),
            "tool_get",
            latestRequests.get(context.sessionID) || "Read Memmy memory " + id
          );
        }
      }),
      memmy_memory_add: tool({
        description: "Write an important durable fact, preference, decision, reusable procedure, or unresolved follow-up into Memmy.",
        args: {
          content: tool.schema.string(),
          title: tool.schema.string().optional(),
          tags: tool.schema.array(tool.schema.string()).optional(),
          layer: tool.schema.enum(["L1", "L2", "L3", "Skill"]).optional()
        },
        async execute(args, context) {
          const content = sanitizeCaptureText(args.content);
          if (!content) {
            throw new Error("Missing required parameter: content");
          }
          const memmy = await createMemmyClient();
          const sessionId = (await ensureSession(memmy, context.sessionID, context.agent || sessionAgents.get(context.sessionID) || (resolveAgent && await resolveAgent(context.sessionID)))).sessionId;
          const result = await memmy.post("/api/v1/memory/add", {
            content,
            title: normalizeText(args.title) || undefined,
            tags: Array.isArray(args.tags) ? args.tags.filter((item) => typeof item === "string") : undefined,
            layer: normalizeText(args.layer) || "L1",
            source: SOURCE,
            sessionId
          });
          return "Stored Memmy memory " + normalizeText(result && result.id) + ": " +
            (normalizeText(result && result.summary) || content);
        }
      })
    },

    "chat.message": async (input, output) => {
      const rawPrompt = extractUserText(output.parts);
      const commandArguments = parseResumeCommandArguments(rawPrompt);
      const selection = parseResumeSelection(commandArguments === null ? rawPrompt : commandArguments);
      const hasPendingSelection = Boolean(resolveResumeSelection(pendingResumeSelections.get(input.sessionID), selection));
      if (selection && (commandArguments !== null || hasPendingSelection)) {
        await handleResumeSelection(input, output, selection);
        return;
      }
      if (commandArguments !== null) {
        await handleResumeSearch(input.sessionID, normalizeText(commandArguments), output.parts, input.agent);
        return;
      }
      await beginTurn(input, output, rawPrompt);
    },

    "tool.execute.before": async (input, output) => {
      if (isMemmyTool(input.tool)) {
        return;
      }
      const pending = latestPendingTurn(input.sessionID);
      if (!pending) {
        return;
      }
      const call = {
        id: input.callID,
        name: input.tool
      };
      const args = cloneJsonValue(output && output.args);
      if (args !== undefined) {
        call.arguments = args;
      }
      pending.toolCalls.push(call);
    },

    "tool.execute.after": async (input, output) => {
      if (isMemmyTool(input.tool)) {
        return;
      }
      const pending = latestPendingTurn(input.sessionID);
      if (!pending) {
        return;
      }
      const text = truncateText(sanitizeCaptureText(toDisplayText(output && output.output)), TOOL_OUTPUT_MAX_CHARS);
      pending.toolResults.push({
        tool_call_id: input.callID,
        content: text,
        output: text
      });
    },

    "experimental.text.complete": async (input, output) => {
      const pending = latestPendingTurn(input.sessionID);
      if (!pending || normalizeText(input.messageID) === normalizeText(pending.userMessageId)) {
        return;
      }
      pending.answerParts.set(input.partID, normalizeText(output.text));
    },

    event: async ({ event }) => {
      const properties = event && event.properties && typeof event.properties === "object" ? event.properties : {};
      if (event && event.type === "session.compacted") {
        const sessionID = normalizeText(properties.sessionID || properties.id);
        const agent = sessionAgents.get(sessionID) || (resolveAgent && await resolveAgent(sessionID));
        if (agent) await l3Context(sessionID, agent);
        return;
      }
      if (event && event.type === "session.deleted") {
        const sessionID = normalizeText(properties.sessionID || properties.id);
        queueTurnCompletion(sessionID);
        await closeSession(sessionID);
        return;
      }
      if (event && event.type === "message.part.updated") {
        const part = properties.part && typeof properties.part === "object" ? properties.part : {};
        const pending = latestPendingTurn(normalizeText(part.sessionID));
        if (
          pending &&
          part.type === "text" &&
          normalizeText(part.messageID) !== normalizeText(pending.userMessageId)
        ) {
          pending.answerParts.set(normalizeText(part.id) || "text", normalizeText(part.text));
        }
        return;
      }
      // An interrupted turn is not dropped here: the database decides whether it produced
      // usable text or a finished tool, and the scan can still fill it in later.
      if (event && event.type === "session.error") {
        const pending = latestPendingTurn(normalizeText(properties.sessionID));
        if (pending) {
          pending.status = "failed";
          pending.error = errorText(properties.error);
        }
        return;
      }
      if (event && (event.type === "session.idle" || (event.type === "session.status" && properties.status?.type === "idle"))) {
        queueTurnCompletion(normalizeText(properties.sessionID));
      }
    },

    dispose: async () => {
      // Host shutdown has a short cleanup budget. Wake retries for one last read;
      // never wait through the whole projection backoff while the host is exiting.
      captureStop.abort();
      for (const sessionID of new Set([...pendingTurns.values()].map((pending) => pending.externalSessionId))) {
        queueTurnCompletion(sessionID);
      }
      await Promise.allSettled([...captureJobs]);
      await Promise.allSettled([...l3States.values()].map(state => state.job));
      await Promise.allSettled([...sessionCache.values()].map((session) => Promise.resolve(session).then(closeRuntimeSession)));
      pendingTurns.clear();
      sessionCache.clear();
      l3States.clear();
      sessionAgents.clear();
      pendingResumeSelections.clear();
      latestRequests.clear();
      console.error("Memmy plugin disposed: revision=" + PLUGIN_REVISION);
    }
  };
};

function partsFromOutput(output) {
  return output && Array.isArray(output.parts) ? output.parts : [];
}

function isCancellationError(error) {
  const text = errorText(error).toLowerCase();
  return text.includes("cancelled") || text.includes("canceled") || text.includes("aborted");
}

function extractUserText(parts) {
  if (!Array.isArray(parts)) {
    return "";
  }
  return parts
    .filter((part) => part && part.type === "text" && part.synthetic !== true)
    .map((part) => normalizeText(part.text))
    .filter(Boolean)
    .join("\n")
    .trim();
}

function replaceUserTextParts(parts, text) {
  if (!Array.isArray(parts)) {
    return;
  }
  const indexes = [];
  for (let index = 0; index < parts.length; index += 1) {
    const part = parts[index];
    if (part && part.type === "text" && part.synthetic !== true) {
      indexes.push(index);
    }
  }
  if (indexes.length === 0) {
    return;
  }
  parts[indexes[0]].text = text;
  for (let index = indexes.length - 1; index > 0; index -= 1) {
    parts.splice(indexes[index], 1);
  }
}

function parseResumeCommandArguments(value) {
  const text = normalizeText(value);
  const sentinel = text.match(/MEMMY_RESUME_COMMAND_ARGUMENTS:\s*([\s\S]*?)\s*MEMMY_RESUME_COMMAND_END/u);
  if (sentinel) {
    return normalizeText(sentinel[1]);
  }
  if (text === "/memmy-resume" || text === "memmy-resume") {
    return "";
  }
  const direct = text.match(/^\/?memmy-resume\s+([\s\S]+)$/u);
  return direct ? normalizeText(direct[1]) : null;
}

function parseResumeSelection(value) {
  const text = normalizeText(value);
  const direct = text.match(/^[1-5]$/u);
  if (direct) {
    return Number(text);
  }
  const explicit = text.match(/^\/?memmy-resume\s+(?:select\s+)?([1-5])$/u);
  return explicit ? Number(explicit[1]) : 0;
}

function resolveResumeSelection(state, selection) {
  if (!state || !Array.isArray(state.candidates) || Date.now() - Number(state.createdAt) > RESUME_STATE_TTL_MS) {
    return null;
  }
  const candidate = state.candidates.find((item) => item && Number(item.index) === selection);
  const episodeId = normalizeText(candidate && candidate.episodeId);
  return episodeId ? { ...candidate, episodeId } : null;
}

function renderCommandResult(value) {
  return [
    "This is a Memmy command result. Reply with exactly the content inside <memmy_command_result> and nothing else.",
    "",
    "<memmy_command_result>",
    normalizeText(value),
    "</memmy_command_result>"
  ].join("\n");
}

function renderMemmyContextPacket(markdown, source, currentUserRequest) {
  return [
    "<memmy_memory_context source=\"" + escapeXmlAttribute(source) + "\">",
    normalizeText(markdown) || "No relevant Memmy memories found.",
    "</memmy_memory_context>",
    "",
    "<current_user_request>",
    sanitizeUserText(currentUserRequest),
    "</current_user_request>"
  ].join("\n");
}

async function createMemmyClient() {
  const localConfig = await readLocalConfig();
  const memmyConfigPath = normalizeText(process.env.MEMMY_CONFIG) ||
    normalizeText(localConfig.memmy_config_path) ||
    DEFAULT_MEMMY_CONFIG_PATH;
  const runtimeConfig = await readMemmyConfig(memmyConfigPath).catch(() => ({}));
  const baseUrl = normalizeText(runtimeConfig.endpoint || localConfig.endpoint || "http://127.0.0.1:18960").replace(/\/+$/u, "");
  const token = normalizeText(runtimeConfig.token || localConfig.token);
  if (!baseUrl) {
    throw new Error("Invalid Memmy config at " + memmyConfigPath);
  }

  return {
    async get(path) {
      const headers = token ? { authorization: "Bearer " + token } : {};
      const response = await fetchWithTimeout(new URL(path, baseUrl), { method: "GET", headers }, FETCH_TIMEOUT_MS);
      return parseResponse(response);
    },
    async post(path, body, timeoutMs = FETCH_TIMEOUT_MS) {
      const headers = { "content-type": "application/json" };
      if (token) {
        headers.authorization = "Bearer " + token;
      }
      const payload = body && typeof body === "object" && !Array.isArray(body) ? { ...body, source: SOURCE } : { source: SOURCE };
      const response = await fetchWithTimeout(new URL(path, baseUrl), {
        method: "POST",
        headers,
        body: JSON.stringify(payload)
      }, timeoutMs);
      return parseResponse(response);
    }
  };
}

async function readLocalConfig() {
  try {
    const parsed = JSON.parse(await readFile(CONFIG_URL, "utf8"));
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
  const text = normalizeText(value);
  if (!text) {
    return "";
  }
  if ((text.startsWith("\"") && text.endsWith("\"")) || (text.startsWith("'") && text.endsWith("'"))) {
    try {
      return JSON.parse(text);
    } catch {
      return text.slice(1, -1);
    }
  }
  return text;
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
  let data = {};
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = { raw: text };
    }
  }
  if (!response.ok) {
    const message = data && data.error && data.error.message ? data.error.message : response.statusText;
    throw new Error(message || "Memmy HTTP " + response.status);
  }
  return data;
}

async function buildEpisodeCandidates(memmy, result) {
  const hits = extractSearchHits(result).slice(0, SEARCH_LIMIT);
  const enriched = (await Promise.all(hits.map(async (hit, index) => {
    const memoryId = normalizeText(hit.id) || normalizeText(hit.memoryId) || normalizeText(hit.refId);
    if (!memoryId) {
      return null;
    }
    const detail = await memmy.get("/api/v1/memory/" + encodeURIComponent(memoryId)).catch(() => null);
    const episodeRef = episodeRefFromDetail(detail, hit, memoryId);
    if (!episodeRef.id) {
      return null;
    }
    return {
      rank: index + 1,
      score: normalizedScore(hit.score) || normalizedScore(hit.similarity),
      detail,
      episodeRef
    };
  }))).filter(Boolean);

  const groups = new Map();
  for (const item of enriched) {
    const current = groups.get(item.episodeRef.id) || {
      episodeId: item.episodeRef.id,
      hits: [],
      episodeRef: item.episodeRef,
      details: []
    };
    current.hits.push(item);
    current.details.push(item.detail);
    current.episodeRef = mergeEpisodeRef(current.episodeRef, item.episodeRef);
    groups.set(item.episodeRef.id, current);
  }

  const candidates = await Promise.all([...groups.values()].map(async (group) => {
    const episodeDetail = await memmy.get("/api/v1/memory/" + encodeURIComponent(group.episodeId)).catch(() => null);
    return {
      ...episodeDisplayFields(group.episodeRef, episodeDetail, group.details),
      episodeId: group.episodeId,
      score: episodeScore(group, episodeDetail)
    };
  }));
  return candidates
    .sort((left, right) => right.score - left.score)
    .slice(0, DISPLAY_LIMIT)
    .map((candidate, index) => ({ ...candidate, index: index + 1 }));
}

function extractSearchHits(result) {
  const debug = result && result.debug && typeof result.debug === "object" ? result.debug : {};
  for (const value of [
    result && result.hits,
    debug.hits,
    result && result.results,
    debug.results,
    result && result.memories,
    debug.memories,
    result && result.items,
    debug.items
  ]) {
    if (Array.isArray(value) && value.length) {
      return value.filter((item) => item && typeof item === "object" && !Array.isArray(item));
    }
  }
  return [];
}

function episodeRefFromDetail(detail, hit, memoryId) {
  const refs = detail && detail.refs && typeof detail.refs === "object" ? detail.refs : {};
  const episode = refs.episode && typeof refs.episode === "object" ? refs.episode : {};
  const directId = memoryId.startsWith("episode_") ? memoryId : "";
  return {
    id: normalizeText(episode.id) || normalizeText(detail && detail.episodeId) || normalizeText(hit && hit.episodeId) || directId,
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

function episodeScore(group, episodeDetail) {
  const scores = group.hits.map((hit) => hit.score).filter(Number.isFinite).sort((left, right) => right - left);
  return 0.55 * (scores[0] || 0) +
    0.25 * weightedAverage(scores.slice(0, 3), [1, 0.7, 0.5]) +
    0.10 * clamp01(group.hits.length / SEARCH_LIMIT) +
    0.07 * recencyScore(episodeDisplayTime(group.episodeRef, episodeDetail)) +
    0.03 * continuityScore(group.episodeRef, episodeDetail);
}

function weightedAverage(values, weights) {
  let total = 0;
  let weightTotal = 0;
  for (let index = 0; index < values.length; index += 1) {
    const weight = weights[index] || 0;
    total += values[index] * weight;
    weightTotal += weight;
  }
  return weightTotal ? clamp01(total / weightTotal) : 0;
}

function recencyScore(value) {
  const time = Date.parse(normalizeText(value));
  if (!Number.isFinite(time)) {
    return 0;
  }
  return clamp01(1 - Math.max(0, (Date.now() - time) / 86400000) / 30);
}

function continuityScore(episodeRef, episodeDetail) {
  const status = normalizeText(episodeRef.status || (episodeDetail && episodeDetail.status)).toLowerCase();
  if (status === "open" || status === "running") {
    return 1;
  }
  return normalizeText(episodeRef.endedAt) ? 0 : 0.5;
}

function episodeDisplayFields(episodeRef, episodeDetail, details) {
  const rawTurns = episodeRawTurns(episodeDetail);
  const firstTurn = rawTurns[0] || {};
  const fallbackFirstQuery = details.map((detail) => {
    const rawTurn = detail && detail.refs && detail.refs.rawTurn && typeof detail.refs.rawTurn === "object"
      ? detail.refs.rawTurn
      : {};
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

function episodeRawTurns(detail) {
  const timeline = detail && detail.timeline && typeof detail.timeline === "object" ? detail.timeline : {};
  return Array.isArray(timeline.rawTurns) ? timeline.rawTurns.filter((item) => item && typeof item === "object") : [];
}

function episodeTimelineItems(detail) {
  const timeline = detail && detail.timeline && typeof detail.timeline === "object" ? detail.timeline : {};
  return Array.isArray(timeline.items) ? timeline.items.filter((item) => item && typeof item === "object") : [];
}

function lastL1MemorySummary(detail) {
  const items = episodeTimelineItems(detail).filter((item) => normalizeText(item.memoryLayer || item.layer) === "L1");
  const last = items[items.length - 1] || {};
  return normalizeText(last.summary) || normalizeText(last.title) || normalizeText(last.body);
}

function formatResumeSearchResult(query, candidates) {
  if (!candidates.length) {
    return "No L1 Memmy memories found for: \"" + query + "\"";
  }
  return [
    "Memmy resume candidates for \"" + query + "\" (top 5 episodes from L1 top20):",
    "",
    candidates.map(formatResumeEpisode).join("\n\n"),
    "",
    "Enter 1-5 to select an episode to resume. Memmy will automatically retrieve the full episode and inject continuation context.",
    "Enter /memmy-resume cancel to cancel."
  ].join("\n");
}

function formatResumeEpisode(candidate) {
  return [
    String(candidate.index) + ". " + candidate.episodeId,
    "time: " + candidate.time,
    "first_query: " + truncateText(candidate.firstQuery, 220),
    "tail_summary: " + truncateText(candidate.tailSummary, 260)
  ].join("\n");
}

function buildResumeContext(selection, detail) {
  const episodeId = normalizeText(detail && detail.id) || selection.episodeId;
  const title = normalizeText(detail && detail.title) || normalizeText(selection.title) || episodeId;
  const body = normalizeText(detail && detail.body);
  const rawTurns = episodeRawTurns(detail);
  const related = episodeTimelineItems(detail);
  return truncateText([
    "Memmy resume selection",
    "",
    "The user selected candidate " + selection.index + " from the previous /memmy-resume result.",
    "Continue the selected task using the episode context below. Do not ask the user to paste it again.",
    "",
    "Episode id: " + episodeId,
    "Episode title: " + title,
    body ? "Episode detail:\n" + body : "",
    rawTurns.length ? "Raw turns:\n" + rawTurns.map(formatRawTurnForResume).join("\n\n") : "",
    related.length ? "Related memories:\n" + related.map(formatRelatedMemoryForResume).join("\n") : ""
  ].filter(Boolean).join("\n\n"), RESUME_CONTEXT_MAX_CHARS);
}

function formatRawTurnForResume(turn, index) {
  return [
    String(index + 1) + ". turn " + normalizeText(turn.turnId),
    normalizeText(turn.userText) ? "user: " + truncateText(oneLine(turn.userText), 1200) : "",
    normalizeText(turn.assistantText) ? "assistant: " + truncateText(oneLine(turn.assistantText), 1600) : ""
  ].filter(Boolean).join("\n");
}

function formatRelatedMemoryForResume(item, index) {
  return String(index + 1) + ". [" + (normalizeText(item.memoryLayer) || "memory") + "] " +
    normalizeText(item.id) + " - " +
    truncateText(oneLine(normalizeText(item.title) || normalizeText(item.summary) || normalizeText(item.body)), 400);
}

function formatSearchResult(result) {
  const hits = extractSearchHits(result).slice(0, 10);
  if (!hits.length) {
    const context = typeof (result && result.injectedContext) === "string"
      ? result.injectedContext : result && result.injectedContext && result.injectedContext.markdown;
    return truncateText(normalizeText(context), RESUME_CONTEXT_MAX_CHARS) || "No relevant Memmy memories found.";
  }
  return hits.map((hit, index) => {
    const id = normalizeText(hit.id) || normalizeText(hit.memoryId) || normalizeText(hit.refId);
    const layer = normalizeText(hit.memoryLayer || hit.layer) || "memory";
    const title = normalizeText(hit.title) || id || "Memory " + String(index + 1);
    const summary = normalizeText(hit.summary) || normalizeText(hit.body) || normalizeText(hit.content) || normalizeText(hit.snippet);
    return String(index + 1) + ". [" + layer + "] " + title + (id ? " (" + id + ")" : "") +
      (summary ? "\n" + truncateText(summary, 1200) : "");
  }).join("\n\n");
}

function formatMemoryDetail(result) {
  try {
    return truncateText(JSON.stringify(result, null, 2), RESUME_CONTEXT_MAX_CHARS);
  } catch {
    return truncateText(String(result), RESUME_CONTEXT_MAX_CHARS);
  }
}

function isMemmyTool(value) {
  return normalizeText(value).startsWith("memmy_memory_");
}

function cloneJsonValue(value) {
  if (value === undefined) {
    return undefined;
  }
  try {
    return JSON.parse(JSON.stringify(value));
  } catch {
    return toDisplayText(value);
  }
}

function toDisplayText(value) {
  if (typeof value === "string") {
    return value;
  }
  try {
    return JSON.stringify(value);
  } catch {
    return String(value ?? "");
  }
}

function errorText(value) {
  if (typeof value === "string") {
    return value;
  }
  if (value && typeof value === "object") {
    return normalizeText(value.message) || normalizeText(value.name) || toDisplayText(value);
  }
  return "";
}

function sanitizeUserText(value) {
  return normalizeText(value)
    .replace(/<memmy_memory_context\b[^>]*>[\s\S]*?<\/memmy_memory_context>/giu, "")
    .replace(/<current_user_request>([\s\S]*?)<\/current_user_request>/giu, "$1")
    .trim();
}

function sanitizeCaptureText(value) {
  return normalizeText(value)
    .replace(/<memmy_memory_context\b[^>]*>[\s\S]*?<\/memmy_memory_context>/giu, "")
    .replace(/<current_user_request>[\s\S]*?<\/current_user_request>/giu, "")
    .replace(/<memmy_command_result>[\s\S]*?<\/memmy_command_result>/giu, "")
    .trim();
}

function normalizedScore(value) {
  const number = typeof value === "number" ? value : Number(value);
  return Number.isFinite(number) ? clamp01(number) : 0;
}

function clamp01(value) {
  return Number.isFinite(value) ? Math.max(0, Math.min(1, value)) : 0;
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
  return Number.isNaN(date.getTime()) ? text : date.toISOString().replace("T", " ").slice(0, 16) + " UTC";
}

function oneLine(value) {
  return normalizeText(value).replace(/\s+/gu, " ");
}

function truncateText(value, maxChars) {
  const text = normalizeText(value);
  return text.length <= maxChars ? text : text.slice(0, Math.max(0, maxChars - 3)) + "...";
}

function escapeXmlAttribute(value) {
  return normalizeText(value).replace(/&/gu, "&amp;").replace(/"/gu, "&quot;");
}

function formatError(error) {
  return error instanceof Error ? error.message : String(error);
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
`;
}

/** Renders the global OpenCode command that forwards resume arguments to the plugin. */
export function renderMemmyOpencodeResumeCommand(): string {
  return [
    "---",
    "description: Search Memmy L1 episodes and continue a selected task.",
    "---",
    "",
    "MEMMY_RESUME_COMMAND_ARGUMENTS:",
    "$ARGUMENTS",
    "MEMMY_RESUME_COMMAND_END",
    "",
    "The installed Memmy OpenCode plugin handles this command before normal task execution.",
    ""
  ].join("\n");
}
