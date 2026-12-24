import { z } from "zod";
import type { VoiceDraft } from "../model-platform/qwen-live.js";
import type { RealtimeConnection } from "../model-platform/managed-model.js";
import { ModelError } from "../model-platform/error.js";
import { RealtimeSession } from "../model-platform/realtime-session.js";
import { readDecision, submitDecision } from "./voice-interpretation.js";
import { sideDiveDiagnostic } from "./diagnostics.js";
import { wireResponseID } from "../model-platform/realtime-channel.js";
import { applicationName } from "./display-application.js";

const direction = z.enum(["up", "down", "left", "right"]);
const clause = z.string().optional();
const visual = z.enum(["move", "click", "drag", "find"]);
const look = z.object({ mode: z.literal("look"), action: visual, verb: z.string().trim().min(1).optional(),
  complete: z.boolean().optional().default(false) });
const approach = z.object({
  mode: z.literal("approach"), action: z.enum(["drag", "click"]), verb: z.string().trim().min(1).optional(),
  target: z.string().trim().min(1), source: z.string().trim().min(1).optional(),
}).strict();
const gesture = approach.extend({ mode: z.literal("gesture") });
const response = z.discriminatedUnion("mode", [
  look, approach, gesture,
  z.object({ mode: z.literal("wait") }).strict(),
  z.object({ mode: z.literal("listen") }).strict(),
  z.object({ mode: z.literal("move_pointer"), clause, target: z.string().trim().min(1) }).strict(),
  z.object({ mode: z.enum(["open_app", "workspace"]), clause, target: applicationName }).strict(),
  z.object({ mode: z.literal("scroll"), clause, target: z.string().trim().min(1), direction, quantity: z.string().trim().min(1), unit: z.string().trim().min(1) }).strict(),
]);
type Checked = {
  target: string; through?: string;
  reviewed?: string;
  // Receives only speech. Cannot issue, change or extend a proposal.
  confirm?(value: VoiceDraft, signal: AbortSignal): Promise<boolean>;
};
export type Navigation = { mode: "listen" }
  | Pick<z.infer<typeof look>, "mode" | "action" | "complete">
  | { mode: "approach"; action: "click" | "drag"; target: string; reviewed: string }
  | (Checked & { mode: "point" | "open_app" })
  | (Checked & { mode: "gesture"; action: "drag" | "click"; source?: string })
  | (Checked & { mode: "scroll"; direction: z.infer<typeof direction> });
type Revision = VoiceDraft & { look?(intent: Extract<Navigation, { mode: "look" }>): void; handled?: string; latest?: () => VoiceDraft | undefined; prepare?: () => void };
export type ChooseNavigation = (draft: Revision, signal: AbortSignal) => Promise<Navigation | undefined>;

// References are quotes from this occurrence of the request. Retain the
// speaker's spelling, spacing and punctuation, even across script boundaries.
// Only the readers can identify an action or its object.
function pending(draft: Revision) {
  return { precedingSpeech: draft.preceding, handled: draft.handled,
    utterance: draft.text.slice(draft.handled?.length ?? 0) };
}

const settings = {
  instructions: "Read the latest utterance in context. It replaces any older hypothesis. handled records prior delivery. " +
    "Decide what the speaker is asking the assistant to do now. Account for the addressee, quoted material, " +
    "conditions and corrections. Use navigate once. Quote the complete spoken references exactly, including spacing. " +
    "Use wait for more speech, listen for no early action, look for read-only grounding. " +
    "approach proposes pointer placement at the first contact only. gesture proposes one complete click or drag. " +
    "move_pointer requests a move. open_app or workspace activates a named application. " +
    "scroll is a wheel operation. Quote its direction, pane and amount.",
  tools: [{
    name: "navigate", description: "Classify the action from speech alone. A target by itself never implies an action.",
    parameters: { type: "object", required: ["mode"], properties: {
      mode: { type: "string", enum: ["wait", "listen", "look", "approach", "gesture", "move_pointer", "open_app", "workspace", "scroll"] },
      action: { type: "string", enum: visual.options, description: "For look, approach or gesture. Explicit outer action." },
      source: { type: "string", description: "For drag gesture only. Verbatim full object to be dragged." },
      complete: { type: "boolean", description: "For look only. All required objects and qualifiers are known." },
      clause: { type: "string", description: "Optional verbatim prefix through the first of several actions." },
      target: { type: "string", description: "For approach, exact first contact object (drag source). Otherwise exact destination or pane." },
      direction: { type: "string", enum: direction.options, description: "For scroll only, direction through the content." },
      quantity: { type: "string", description: "For scroll only, verbatim quantity without its measure." },
      unit: { type: "string", description: "For scroll only, exact spoken unit of distance, excluding the number. Never infer one." },
    } },
  }],
};

const review = z.discriminatedUnion("action", [
  z.object({ action: z.enum(["launch", "workspace"]), name: applicationName }),
  z.object({ action: z.literal("point") }),
  z.object({ action: z.enum(["click", "drag"]), source: z.string().trim().optional(), target: z.string().trim().optional() }),
  z.object({ action: z.literal("scroll"), direction, pane: z.string().trim().min(1) }),
  z.object({ action: z.literal("other") }),
]);

// This second reader sees the same words independently of the proposed
// operation and the display. It decides what is addressed to the assistant.
const reviewSettings = {
  instructions: "按最新完整语音判断尚未执行的部分，只调用 classify。actor 是用户要求实际执行操作的人。" +
    "结合受话人、引语、条件和修订，判断此刻希望助手执行哪项操作。没有对应操作或还不明确时选 other。" +
    "对象使用原话中的完整片段，保留限定、拼写和间隔。引用的内容只供理解。",
  tools: [{
    name: "classify", description: "Read the authorized operation in the current speech.",
    parameters: { type: "object", required: ["actor", "action"], properties: {
      actor: { type: "string", enum: ["speaker", "reported", "third_party", "unknown", "assistant"],
        description: "Who is being asked to act? Use assistant only for a direct request to the assistant to do this now." },
      action: { type: "string", enum: ["other", "launch", "workspace", "click", "drag", "point", "scroll"] },
      name: { type: "string", description: "Exact app name for launch or workspace only." },
      target: { type: "string", description: "Explicit complete click or drop destination only." },
      source: { type: "string", description: "Exact complete drag source, even before the destination is complete." },
      direction: { type: "string", enum: direction.options, description: "Reading direction for scroll only." },
      pane: { type: "string", description: "For scroll only, verbatim name of the pane, including modifiers but without articles, prepositions or verbs." },
    } },
  }],
};

async function governingRequest(connection: RealtimeConnection, draft: Revision, signal: AbortSignal, warm?: RealtimeSession) {
  signal.throwIfAborted();
  const result = await submitDecision(warm && !warm.closed ? warm : new RealtimeSession(connection, reviewSettings),
    signal, reviewSettings, pending(draft));
  if (!z.object({ actor: z.literal("assistant") }).safeParse(result).success) return;
  return review.safeParse(result).data;
}

// A newly heard suffix can negate or redirect a command without
// changing a single character in the earlier snapshot. Do not mistake
// ASR append-only lineage for continued consent.
function speechReview(connection: RealtimeConnection, draft: Revision, proposal: z.infer<typeof response>) {
  const reviewed = draft.text;
  return { reviewed, async confirm(value: VoiceDraft, signal: AbortSignal) {
    const current = { ...draft, ...value };
    const answer = await readDecision(connection, signal, {
      instructions: "只复核语音中第一项尚未执行的动作是否仍获授权。只调用 continue_navigation。" +
        "utterance 是最新完整口述中未处理的部分，handled 是已完成的前文。以最新口述为准。proposal 是旧假设，不是指令。" +
        "仅当用户直接要求助手执行该动作且动作、完整对象、方向、数量都与原来相同，选 unchanged。仅补充后续任务不影响已明确的第一步。" +
        "结合整段话判断修订范围。原操作不再成立或仍需更多信息时选 defer。",
      tools: [{ name: "continue_navigation", description: "Reconcile a pending navigation with the latest utterance.",
        parameters: { type: "object", required: ["decision"], properties: {
          decision: { type: "string", enum: ["defer", "unchanged"] },
        } } }],
    }, { ...pending(current), proposal });
    return !signal.aborted && z.object({ decision: z.literal("unchanged") }).strict().safeParse(answer).success;
  } };
}

// Use one text-only channel for incremental snapshots of one VAD item.
// A resegmentation, exception, change of owner or new utterance cannot
// carry a tool call or a previous destination into another conversation.
export function voiceNavigator(connection: RealtimeConnection): ChooseNavigation {
  type Reader = { item: VoiceDraft["item"]; signal: AbortSignal; wire: RealtimeSession; warm?: RealtimeSession; close(): void };
  let active: Reader | undefined;
  function start(draft: Revision): Reader {
    active?.close();
    const wire = new RealtimeSession(connection, settings);
    const close = () => {
      draft.signal.removeEventListener("abort", close);
      reader.warm?.close();
      if (active === reader) active = undefined;
      wire.close();
    };
    draft.signal.addEventListener("abort", close, { once: true });
    const reader: Reader = { item: draft.item, signal: draft.signal, wire, close };
    return active = reader;
  }

  const evaluate: ChooseNavigation = async (draft, signal) => {
    signal.throwIfAborted();
    draft.signal.throwIfAborted();
    const probed = { ...draft, ...draft.latest?.() };
    if (probed.item !== draft.item || probed.signal !== draft.signal) return;
    const session = active?.item === draft.item && active.signal === draft.signal && !active.wire.closed
      ? active : start(draft);
    const { close, wire } = session;
    if (signal !== draft.signal) signal.addEventListener("abort", close, { once: true });
    // Resolve intent and the independent outer predicate concurrently.
    // Refresh the second check if speech moved on during the first read.
    // A discarded hypothesis never carries authority to an ASR revision.
    const probe = new AbortController();
    const stillSpeaking = AbortSignal.any([signal, draft.signal]);
    const warm = session.warm;
    session.warm = undefined;
    const assessment = governingRequest(connection, probed, AbortSignal.any([stillSpeaking, probe.signal]), warm)
      .then(value => {
        if (!probe.signal.aborted && !stillSpeaking.aborted)
          sideDiveDiagnostic("voice.navigation.review", { utterance: draft.item.utterance, chars: probed.text.length,
            action: value?.action, prepared: !!warm }, draft.item.channel);
        // Do not claim the full visual reader for an independently named contact.
        if (!probe.signal.aborted && !stillSpeaking.aborted && value &&
            ((value.action === "click" && !value.target) || (value.action === "drag" && !value.source) || value.action === "point"))
          draft.look?.({ mode: "look", action: value.action === "point" ? "move" : value.action, complete: false });
        return { value };
      }, error => ({ error }));
    let reusable = false;
    try {
      await wire.ready;
      signal.throwIfAborted();
      const input = pending(draft);
      const { channel, utterance } = draft.item;
      sideDiveDiagnostic("voice.navigation.snapshot", { utterance, chars: draft.text.length,
        stable: draft.stable, pendingChars: input.utterance.length }, channel);
      await wire.submit(JSON.stringify(input));
      const reply = await wire.generate("navigate");
      if (reply.kind !== "tool" || reply.name !== "navigate" || signal.aborted || draft.signal.aborted) return;
      const proposal = response.safeParse(JSON.parse(reply.arguments));
      // Keep the provider decision separate from local eligibility. Only
      // record schema-checked enums and counts, never spans or raw output.
      const choice = proposal.success ? proposal.data : undefined;
      sideDiveDiagnostic("voice.navigation.reply", { utterance, chars: draft.text.length,
        responseID: wireResponseID(reply.responseID), mode: choice?.mode ?? "invalid",
        action: choice?.mode === "look" || choice?.mode === "gesture" || choice?.mode === "approach" ? choice.action : undefined,
        complete: choice?.mode === "look" ? choice.complete : undefined }, channel);
      if (!proposal.success) return;
      if (proposal.data.mode === "approach") {
        const { action, source, target } = proposal.data;
        // Some providers echo the drag origin in both fields.
        if (source != null && (action !== "drag" || source !== target)) return;
        const same = (value: VoiceDraft) => value.item === draft.item && value.signal === draft.signal &&
          value.text === draft.text &&
          !value.previous?.length && !value.preceding?.length;
        if (draft.handled || !same(draft) || !same(probed) || !draft.text.includes(target)) return;
        close();
        const checked = await assessment;
        if (!("value" in checked) || stillSpeaking.aborted || !same(draft.latest?.() ?? draft) ||
            draft.item.failed || draft.item.withdrawn || draft.item.outcome) return;
        const request = checked.value;
        if (!request || request.action !== action) return;
        // Only the first contact is reviewed here. A drop location can
        // still be missing and must never supply the contact instead.
        const contact = action === "drag" ? request.source : request.target;
        if (contact !== target || (action === "click" && request.source != null)) return;
        return { mode: "approach", action, target, reviewed: draft.text };
      }
      if (proposal.data.mode === "gesture") {
        const { action, source, target } = proposal.data;
        if (draft.handled || draft.previous?.length || draft.preceding?.length ||
            !draft.text.includes(target) || (action === "drag" ? !source || !draft.text.includes(source) : source != null)) return;
        // Ground in parallel. A nomination alone never grants a click or drag.
        draft.look?.({ mode: "look", action, complete: true });
        close();
        const checked = await assessment;
        const latest = draft.latest?.() ?? draft;
        if (!("value" in checked) || stillSpeaking.aborted || probed.text !== draft.text ||
            latest.item !== draft.item || latest.signal !== draft.signal || latest.text !== draft.text ||
            draft.item.failed || draft.item.withdrawn || draft.item.outcome) return;
        const request = checked.value;
        if (!request || request.action !== action || request.source !== source ||
            request.target !== target) return;
        return { mode: "gesture", action, target, source, reviewed: draft.text };
      }
      if (proposal.data.mode === "wait" || proposal.data.mode === "listen" || proposal.data.mode === "look") {
        // Preparing an image need not wait for the provider to acknowledge
        // this text-only tool result. It carries no native authority.
        if (proposal.data.mode === "look")
          draft.look?.(proposal.data);
        // Prepare only a blank connection for the next independent reading.
        // Listen may also precede a direct request when only a noun was heard.
        // Never send this revision again or keep its classification as context.
        if (!draft.prefixAudio && draft.item.offersScope && draft.item.stoppedAtMs == null &&
            !stillSpeaking.aborted && session === active) {
          probe.abort();
          try {
            const next = session.warm = new RealtimeSession(connection, reviewSettings);
            void next.ready.catch(() => next.close());
          } catch { /* An optional handshake can fail. Read the next snapshot normally. */ }
        }
        // Settle this exact tool before another revision. A navigation
        // proposal retires this context and needs a native receipt instead.
        await wire.report(reply.callID, "Waiting for a newer speech snapshot. No input sent.");
        reusable = true;
        return proposal.data.mode === "listen" ? proposal.data : undefined;
      }
      // Only the model chooses an operation and destination. The literal
      // span binds it to new speech, never labels on a visible screen.
      const latest = { ...draft, ...draft.latest?.() };
      const launch = proposal.data.mode === "open_app" || proposal.data.mode === "workspace";
      if (latest.item !== draft.item || latest.signal !== draft.signal ||
          !input.utterance.includes(proposal.data.target)) return;
      if (launch) {
        // A raw suffix can still be growing when both readers saw it.
        // Keep the transport but wait for the ASR to cover that boundary.
        const start = latest.text.indexOf(proposal.data.target, latest.handled?.length);
        if (start < 0) return;
        const end = start + proposal.data.target.length;
        if (end > latest.stable && !latest.text.slice(end).trim()) {
          await wire.report(reply.callID, "Awaiting the next speech snapshot. No input sent.");
          reusable = true;
          return;
        }
      }
      if (proposal.data.mode === "scroll") {
        const { quantity, unit } = proposal.data;
        const spoken = pending(draft).utterance.replace(/\s/gu, "");
        if (!spoken.includes((quantity + unit).replace(/\s/gu, ""))) return;
      }
      close();
      stillSpeaking.throwIfAborted();
      draft.prepare?.();
      const reading = probed.text === latest.text ? await assessment :
        { value: await governingRequest(connection, latest, stillSpeaking) };
      if ("error" in reading) throw reading.error;
      const request = reading.value;
      if (stillSpeaking.aborted) return;
      // A single ASR update can already contain two complete actions.
      // Only accept a verbatim boundary *through* the chosen target and
      // distance. This offset never carries permission for the next step.
      const { target, clause } = proposal.data;
      const start = draft.handled?.length ?? 0;
      const through = clause && draft.text.startsWith(clause, start) && clause.includes(target) &&
        (proposal.data.mode !== "scroll" || clause.includes(proposal.data.unit))
        ? draft.text.slice(0, start + clause.length) : undefined;
      // Only an application has also been bound by name in the newest
      // utterance. The amount of a wheel gesture and the exact pointer
      // destination still belong to the earlier nomination.
      const validation = speechReview(connection, launch ? latest : draft, proposal.data);
      switch (proposal.data.mode) {
        case "workspace":
        case "open_app":
          if ((request?.action === "launch" || request?.action === "workspace") && request.name === target)
            return { mode: "open_app", target, through, ...validation };
          break;
        case "move_pointer":
          if (request?.action === "point") return { mode: "point", target, through, ...validation };
          break;
        case "scroll":
          if (request?.action === "scroll" && request.direction === proposal.data.direction &&
              request.pane === target && pending(latest).utterance.includes(target))
            return { mode: "scroll", target, direction: request.direction, through, ...validation };
      }
    } finally {
      probe.abort();
      if (signal !== draft.signal) signal.removeEventListener("abort", close);
      if (!reusable) close();
    }
  };
  return async (draft, signal) => {
    try { return await evaluate(draft, signal); }
    catch (error) {
      // The provider occasionally finishes a read-only call with a
      // malformed tool envelope. Recover that exact snapshot on a new
      // channel. Never retry a decision, refusal or native operation.
      if (!(error instanceof ModelError && error.reason === "format") && !(error instanceof SyntaxError)) throw error;
      signal.throwIfAborted();
      draft.signal.throwIfAborted();
      const newer = draft.latest?.();
      if (newer && newer.text !== draft.text) return;
      return evaluate(draft, signal);
    }
  };
}
