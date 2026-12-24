import { setTimeout as wait } from "node:timers/promises";
import { ModelError as PlatformModelError } from "../model-platform/error.js";
import type { ManagedChatConnection } from "../model-platform/managed-model.js";
import type { ClipboardBoundary } from "./clipboard.js";
import type { SessionTasks } from "./tasks.js";
import type { SessionVersion } from "./session-context.js";
import { AppEventQueue, type Withdraw } from "./app-events.js";
import type { TypingStream } from "./typing-stream.js";
import { CommandDecoder } from "./stream.js";
import { chunks, IncompleteReply } from "../model-platform/chat-stream.js";
import type { DesktopObservation } from "./desktop-vision.js";
import { sideDiveDiagnostic, sideDiveErrorFields } from "./diagnostics.js";
import { wireResponseID } from "../model-platform/realtime-channel.js";
import type { SideDivePreferences } from "@memmy/desktop-interface";
import type { DisplayCommand, DisplayHistory } from "./display-command.js";
import type { EarlierPicture, FollowUpPicture } from "./temporal.js";
import type { InputObservation, PriorWindow } from "./context.js";
import type { ConfirmedCommand } from "./feedback.js";
import type { Pacing } from "./pacing.js";
import type { WorkSnapshot } from "./work-state.js";
import { planSchema, type Plan, type Step, type View, type Point } from "./contract.js";

export interface Conversation {
  speaker: "user" | "assistant" | "device";
  message: string;
  submissionID?: string;
}
export interface Request {
  instruction: string;
  /** Synchronous, owner-scoped read at the normal serialization boundary. */
  readMemory?(): string | undefined;
  submissionID?: string;
  sessionContext?: SessionVersion;
  screenTransition?: import("./plan-evidence.js").ScreenTransition;
  liveVisual?: Readonly<{ surface: string; generation: number; after?: number }>;
  partialSpeech?: true;
  // A possible boundary shared by successive live transcripts, never a grant.
  speechPrefix?: string;
  // Identity-only capability for a just-confirmed in-flight utterance.
  // It is bound locally and never included in model input.
  speechTransfer?: Readonly<{ signal: AbortSignal }>;
  receiptTransfer?: Readonly<{
    signal: AbortSignal;
    // Private evidence for forwarding a verified receipt and the latest
    // pixels together. Never carried into a prompt or executable plan.
    refresh?: Readonly<{ from: SessionVersion; latest: SessionVersion;
      picture: import("./live-observation.js").LivePicture }>;
  }>;
  reviewedSpeech?: {
    version: number;
    textOnly?: true;
    steps: ReadonlyArray<ReturnType<typeof import("./feedback.js").commandSummary> | Pick<Step, "op">>;
  };
  taskID?: number;
  workState?: WorkSnapshot;
  // Only confirmed user text from a host-linked continuation. No notes,
  // controls, old observations, grants or output from the earlier model.
  earlierRequests?: readonly string[];
  micActive?: boolean;
  taskState?: ReturnType<SessionTasks["snapshot"]>;
  fromVoice?: boolean;
  speechID?: string;
  previousInputPending?: true;
  // A read-only estimate made while a prior physical action was settling.
  // No arguments, text, targets, results or device grants cross this boundary.
  handoffReview?: Readonly<{ version: number; operations: readonly Step["op"][] }>;
  previousActions?: readonly import("./execution-ledger.js").ExecutionEvidence[];
  // The executor has not yet returned a receipt for this action.
  pendingAction?: {
    revision: number;
    sequence: number;
    command: ReturnType<typeof import("./feedback.js").commandSummary>;
  };
  conversation: readonly Conversation[];
  target?: { app: string; name: string };
  view?: View;
  desktop?: DesktopObservation;
  preparedChat?: import("./chat-speech.js").PreparedChat;
  /** Read-only, first observed picture during this confirmed speech turn. */
  speechPicture?: { readonly image: string };
  /** Intermediate read-only states of the current desktop in chronological order. */
  screenChanges?: readonly import("./screen-changes.js").ScreenChange[];
  voiceTranscript?: string;
  /** Fallible interpretation of this exact utterance by the live microphone model. */
  voiceInterpretation?: { singleInput: NonNullable<import("../model-platform/qwen-live.js").VoiceItem["singleInput"]> };
  /** Ordered, verbatim changes to this same execution. */
  taskGuidance?: readonly string[];
  originalRequest?: string;
  amendmentReadings?: readonly import("./voice-steering.js").AmendmentReading[];
  writtenThisTask?: readonly string[];
  openRequirements?: string[];
  // A second acoustic reading of the same speech, possibly spanning the
  // whole request. Do not append it as another instruction.
  audioReading?: string;
  // Exact fragments selected by a read-only model, never a second request.
  speechSpans?: import("./voice-interpretation.js").SpeechExcerpts;
  // A draft may prepare navigation but cannot issue ordinary commands.
  speaking?: { target: string; direction?: "up" | "down" | "left" | "right" };
  precedingSpeech?: import("./diagnostics.js").VoiceEvidence["preceding"];
  shortcuts?: readonly import("./watch.js").ShortcutHint[];
  visibleText?: readonly import("./display-journal.js").VisibleTextBox[];
  controlWords?: ReadonlyMap<number, readonly string[]>;
  displayHistory?: readonly DisplayHistory[];
  displayDialogue?: readonly Conversation[];
  // Set by the committed desktop executor. Neither speculation nor a
  // read-only reviewer owns a command queue.
  displayBatch?: true;
  displayNotes?: { earlier?: readonly string[]; current: readonly string[] };
  displayReceipts?: Record<string, number>;
  displayCanvas?: boolean;
  canvasState?: import("./canvas.js").CanvasState;
  displayTurns?: readonly import("./display-journal.js").DisplayTurn[];
  displayRecall?: readonly import("./display-journal.js").RecalledFrame[];
  directReview?: boolean;
  displayReview?: {
    initial?: import("./display-journal.js").RecalledFrame;
    currentReading?: import("./display-journal.js").PictureReading;
    proposal: Extract<DisplayCommand, { op: "done" | "ask" }> | { op: "verify" | "history"; text?: never };
  };
  displayReadings?: readonly import("./display-journal.js").PictureReading[];
  readingIndex?: readonly import("./display-context.js").ReadingIndex[];
  historyPage?: import("./display-context.js").HistoryPage;
  editorContinuity?: "unchanged" | "changed" | "unavailable";
  evidenceSource?: "live" | "history";
  displayObservations?: Pick<import("./display-journal.js").DisplayTurn, "before" | "delivered" | "views">;
  captureTime?: number;
  omitFrameTime?: boolean;
  mousePosition?: Point;
  feedback?: string;
  clipboard?: ClipboardBoundary;
  pacing?: Pacing;
  recentCommands?: readonly ConfirmedCommand[];
  preceding?: InputObservation;
  previousWindows?: readonly PriorWindow[];
  preferences: SideDivePreferences;
  en: boolean;
  guideOnly: boolean;
  pixels?: boolean;
  earlier?: EarlierPicture[];
  liveHistory?: EarlierPicture[];
  // Preserve the submission and receipt history, invalidate prior pixels.
  freshVisual?: true;
  // Independent check of the current picture, document status and
  // delivered operation kinds. No previous answer, labels or control IDs.
  verifyResult?: true;
  typing?: TypingStream;
  allowTextSettlement?: boolean;
  later?: FollowUpPicture;
}
export type StreamItem = {
  nativeIdle?: { listening: boolean };
  nativeView?: DesktopObservation;
  responseID?: string;
  displayCommand?: DisplayCommand;
  displayRemainder?: readonly DisplayCommand[];
  plan?: Plan;
  // Advisory only. The executor consumes plan, never speechProposal.
  speechProposal?: Plan;
  typing?: true;
  commandID?: string;
  groupIDs?: string[];
  tokens?: number;
  cancelled?: true;
  hangup?: true;
};
export type Planner = (request: Request, signal: AbortSignal, withdraw?: Withdraw) => AsyncIterable<StreamItem>;
// The review tool's choices must match the evidence actually provided.
// Only a review with deferred replies can request the missing wording.
export type ReviewSource = "observations" | "lookup" | "dialogue";
export type LocalTurn = {
  freshVisual?: true;
  desktopOverview?: true;
  displayPlanner?: true;
  historicalPictures?: true;
  displayReview?: ReviewSource;
  guideOnly?: true;
  speechID?: string;
  submissionID: string;
  // Trusted transport metadata. Never derived from an assistant message.
  allowAssistantText?: true;
  continuation?: (receiptRttSeconds?: number) => unknown[];
  later?: FollowUpPicture;
};
export interface LocalModel {
  stream(
    messages: unknown[],
    fast: boolean,
    signal: AbortSignal,
    turn?: LocalTurn,
  ): AsyncIterable<{ text: string; tokens?: number; responseID?: string }>;
}
export type ModelConnection = ManagedChatConnection | LocalModel;
export type Connect = () => Promise<ModelConnection | undefined>;
type CommandFault =
  | "replyLimit" | "replyTool" | "replyControl" | "replyDelimiter"
  | "boundary" | "json" | "operation" | "responseID" | "unfinished";

// A plain post-input reply is never parsed as a command. Keep the
// delimiter checks identical for streaming and whole-message providers.
export function replyFault(prose: string): CommandFault | undefined {
  if (prose.length > 2000) return "replyLimit";
  if (/DSML|computer\./iu.test(prose)) return "replyTool";
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/u.test(prose)) return "replyControl";
  if (/[<>{}\x60\[\]]/u.test(prose)) return "replyDelimiter";
}

// Only a read-only display exchange can establish this
// boundary. The provider may have begun generation, but it did not
// return a single proposal to the planner. Generic disconnects do not
// carry this evidence and must not acquire the same retry semantics.
export class InterruptedDisplayRead extends PlatformModelError {
  constructor(reason: "connection" | "timeout") { super(reason); }
}

// A refused empty handshake has not carried the request. Neither a
// generic "not started" failure nor a mid-generation throttle proves this.
export class ThrottledHandshake extends PlatformModelError {
  constructor() { super("throttled", true); }
}

// Restrict a new HTTP decision to a known transient transport error.
// Provider rejections, malformed envelopes and interrupted generations
// that already offered a proposal are not safe retry signals.
function lostTransport(error: unknown, readingBody: boolean) {
  if (!(error instanceof Error) || error instanceof PlatformModelError) return false;
  const cause = error.cause instanceof Error ? error.cause : error;
  // Electron's bundled Undici may leave the parser code undefined when
  // a peer closes a chunked response mid-body. Match only premature EOF,
  // after successful headers, never a general HTTP parsing failure.
  if (readingBody && error instanceof TypeError && cause.name === "HTTPParserError")
    return ("code" in cause && cause.code === "HPE_INVALID_EOF_STATE") || cause.message.endsWith("(Invalid EOF state)");
  return "code" in cause && typeof cause.code === "string" && [
    "ECONNRESET", "ECONNREFUSED", "ETIMEDOUT", "EPIPE", "ENETDOWN", "ENETUNREACH",
    "EHOSTUNREACH", "EAI_AGAIN", "UND_ERR_SOCKET", "UND_ERR_CONNECT_TIMEOUT",
    "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT",
  ].includes(cause.code);
}

export const ModelError = PlatformModelError;
export type ModelError = PlatformModelError & {
  // Local audit only. Never copy a response, parser exception or fragment.
  readonly commandFormat?: Readonly<{
    kind: CommandFault; previous?: CommandFault; resultContext: boolean; packet: boolean;
    corrected: boolean; terminalSeen: boolean;
  }>;
};

function separateCircleText(plan: Plan) {
  for (const s of plan.steps) if (s.op === "mark" && s.kind === "ring") delete s.label;
  return plan;
}

export function parsePlan(text: string): Plan {
  try {
    const body = text
      .trim()
      .replace(/^```(?:json)?\s*/i, "")
      .replace(/\s*```$/, "");
    const data = JSON.parse(body);
    if (typeof data?.type === "string" && data.type.startsWith("computer.")) {
      return new AppEventQueue().command(data);
    }
    if (!data || typeof data !== "object") throw Error();
    if (!("op" in data)) return separateCircleText(planSchema.parse(data));
    const { status, remember, progress, ...op } = data;
    // A caption is presentation metadata. It is never the click target,
    // the name shown in a review or an authorization to perform the click.
    if (op.op === "click" && typeof op.label === "string" && op.label.length <= 360) delete op.label;
    return separateCircleText(planSchema.parse({ status, remember, progress, steps: [op] }));
  } catch {
    throw new ModelError("format");
  }
}

// Only complete assistant messages are accepted here. A bare answer to a
// delivered result is neither success nor permission to issue another input.
function terminalItem(text: string) {
  if (text.trim().length > 40000) return; // Same per-record ceiling as CommandDecoder.
  try {
    const value = JSON.parse(text);
    if (value?.type === "computer.stop" || value?.type === "computer.hangup" ||
        value?.type === "computer.confirm.cancel" || value?.op === "cancelConfirmation") return "stop";
    if (value?.op !== "done" && value?.op !== "ask") return;
    if (Object.keys(value).some(key => key !== "op" && key !== "text")) return;
    if (Object.hasOwn(value, "text") && typeof value.text !== "string") return;
    if (value.text?.trim()) return value.op === "ask" ? "question" : "answer";
    return value.op === "ask" ? "missingQuestion" : "missingAnswer";
  } catch { /* Normal command decoding still handles nonterminal records. */ }
}

function answerCorrection(question: boolean) {
  const content = "Your last reply lacked text. Use the latest observation to verify the result. " +
    "A receipt proves only delivery. No more computer input. Respond once in the user's language. " +
    (question ? "Ask your missing question. " : 'For a verified outcome use {"op":"done","text":"brief observed result"}. ') +
    'If clarification is needed, use {"op":"ask","text":"question"}.';
  // A repair is a new text turn on the same authenticated conversation.
  // It cannot replay the original microphone, pictures, or input commands.
  return [
    { role: "system", content },
    { role: "user", content: question ? "Ask the missing question." : "Report only the verified result or ask a question." },
  ];
}

// The desktop and drawing protocols share one authenticated, cancellable
// transport. Each consumer validates its own closed command vocabulary.
export async function* commandStream<T>(options: {
  connect: Connect;
  signal: AbortSignal;
  preparedChat?: Request["preparedChat"];
  messages(corrected: boolean, recovery?: "stateless"): unknown[];
  localTurn?: {
    guideOnly?: true;
    speechID?: string;
    freshVisual?: true;
    desktopOverview?: true;
    displayPlanner?: true;
    historicalPictures?: true;
    displayReview?: ReviewSource;
    submissionID: string;
    allowAssistantText?: true;
    later?: FollowUpPicture;
    continuation?(corrected: boolean, model: LocalModel, receiptRttSeconds?: number): unknown[];
    delivered?(model: LocalModel): void;
  };
  fast: boolean;
  parse(record: string, transport: "http" | "realtime"): { plan?: T; end: boolean };
  complete?(): boolean;
  allowCorrection?(): boolean;
  assistantText?(text: string): T;
  maxRecords?: number;
}): AsyncGenerator<{ plan?: T; tokens?: number; responseID?: string }> {
  const { connect, signal } = options;
  const trace = options.localTurn?.submissionID;
  let attempt = 0;
  let corrected = false,
    emitted = false;
  let repair: { model: LocalModel; question: boolean } | undefined;
  let throttled: LocalModel | undefined;
  let previousFault: CommandFault | undefined;
  const deadline = AbortSignal.timeout(55_000);
  const active = AbortSignal.any([signal, deadline]);
  for (;;) {
    signal.throwIfAborted();
    attempt++;
    const startedAt = performance.now();
    let auth: ModelConnection | undefined;
    try {
      auth = throttled ?? await connect();
      throttled = undefined;
    } catch (error) {
      sideDiveDiagnostic("planner.model.connect.failure", { attempt, ...sideDiveErrorFields(error) }, trace);
      throw error;
    }
    signal.throwIfAborted();
    if (!auth) {
      sideDiveDiagnostic("planner.model.connect.failure", { attempt, reason: "authorization" }, trace);
      throw new ModelError("authorization", true);
    }
    if (repair && auth !== repair.model) throw new ModelError("connection");
    const transport = "stream" in auth ? "realtime" : "http";
    let packets = 0, httpRead = false, readingBody = false;
    try {
      let stopped = false, completed = false, retained = false;
      const malformed = (kind: CommandFault) => {
        const error = new ModelError("format");
        sideDiveDiagnostic("planner.model.format", { attempt, transport, fault: kind, corrected, packets, emitted }, trace);
        if (!("stream" in auth)) {
          Object.defineProperty(error, "commandFormat", { value: Object.freeze({
            kind, ...(previousFault ? { previous: previousFault } : {}),
            resultContext: !!options.assistantText, packet: emitted, corrected, terminalSeen: completed,
          }) });
          previousFault = kind;
        }
        return error;
      };
      let missing: typeof repair, answer: string | undefined;
      let parts: AsyncIterable<{ text: string; tokens?: number; responseID?: unknown }>;
      if ("stream" in auth) {
        const turn = options.localTurn;
        const payload = options.messages(corrected);
        sideDiveDiagnostic("planner.model.send", {
          attempt, transport, corrected, messageCount: payload.length, fromSpeech: !!turn?.speechID,
          desktopOverview: !!turn?.desktopOverview,
        }, trace);
        parts = auth.stream(
          payload,
          options.fast,
          active,
          turn
            ? {
                submissionID: turn.submissionID,
                ...((corrected ? turn.displayPlanner : turn.freshVisual) ? { freshVisual: true } : {}),
                ...(turn.displayPlanner ? { displayPlanner: true } : {}),
                ...(turn.displayPlanner && turn.historicalPictures ? { historicalPictures: true } : {}),
                ...(turn.displayReview ? { displayReview: turn.displayReview } : {}),
                ...(turn.desktopOverview && (!corrected || turn.displayPlanner) ? { desktopOverview: true } : {}),
                ...(turn.guideOnly && !corrected ? { guideOnly: true } : {}),
                ...(turn.speechID && !corrected ? { speechID: turn.speechID } : {}),
                ...(turn.later ? { later: turn.later } : {}),
                ...(turn.allowAssistantText && options.assistantText && !corrected ? { allowAssistantText: true } : {}),
                continuation: turn.continuation && ((receiptRttSeconds) => {
                  // Pipe calls this only on the same uncompacted submission.
                  retained = true;
                  return repair ? answerCorrection(repair.question) : turn.continuation!(corrected, auth, receiptRttSeconds);
                }),
              }
            : undefined,
        );
      } else {
        // A late picture requires a retained local turn. Reconnecting to a
        // stateless endpoint here would silently drop part of the evidence.
        if (options.localTurn?.later) throw new ModelError("connection", true);
        const payload = options.messages(corrected, "stateless");
        sideDiveDiagnostic("planner.model.send", { attempt, transport, corrected, messageCount: payload.length }, trace);
        // Desktop proposals have exactly one JSON envelope, including
        // batches. Other streams can contain prose or multiple objects.
        const format = options.localTurn?.displayPlanner && !options.assistantText ? "json_object" : undefined;
        httpRead = true;
        const pending = attempt === 1 && format ? options.preparedChat?.(auth, payload, options.fast, active) : undefined;
        const response = await (pending ?? (auth.forSubmission?.(trace) ?? auth).completions(payload, options.fast, active, format));
        readingBody = response.ok;
        parts = chunks(response, active, (end) => {
          completed = true;
          if (end === "stop") stopped = true;
        });
      }
      const parser = new CommandDecoder(options.maxRecords);
      let ended = false;
      let prose: string | undefined;
      let received = false;
      let responseID: string | undefined;
      for await (const part of parts) {
        active.throwIfAborted();
        if (++packets === 1) {
          sideDiveDiagnostic("planner.model.response", {
            attempt, transport, elapsedMs: Math.round(performance.now() - startedAt),
          }, trace);
        }
        if (part.tokens && Number.isSafeInteger(part.tokens) && part.tokens > 0) yield { tokens: part.tokens };
        if (ended) continue;
        if (part.responseID != null) {
          const id = part.responseID;
          if (typeof id !== "string" || !/^[!-~]{1,256}$/.test(id) || (responseID && id !== responseID))
            throw malformed("responseID");
          if (!responseID) {
            const nonce = wireResponseID(id);
            if (nonce) sideDiveDiagnostic("planner.model.response.id", { attempt, transport, responseID: nonce }, trace);
          }
          responseID = id;
        }
        if (!part.text) continue;
        if (missing || repair) {
          if (!part.text.trim()) continue;
          const kind = terminalItem(part.text);
          if (kind !== "stop") {
            if (missing || answer || (kind !== "question" && (kind !== "answer" || repair?.question)))
              throw new ModelError("format");
            answer = part.text;
            continue; // A repair must be exactly one reply on a clean turn.
          }
        } else if (retained && !received && !emitted && !corrected && responseID && options.assistantText &&
                   !options.localTurn?.later && "stream" in auth && options.allowCorrection?.() !== false) {
          const kind = terminalItem(part.text);
          if (kind === "missingAnswer" || kind === "missingQuestion") {
            // Consume the existing single correction budget. Returning early
            // here would close the pipe before turn/completed and discard the
            // observation the model has already received.
            corrected = true;
            missing = { model: auth, question: kind === "missingQuestion" };
            continue;
          }
        }
        if (options.assistantText && !("stream" in auth) && !part.text.trim() && !received) continue;
        if (
          options.assistantText &&
          !("stream" in auth) &&
          (prose != null || (!received && !part.text.trimStart().startsWith("{")))
        ) {
          prose = (prose ?? "") + part.text;
          const fault = replyFault(prose);
          if (fault) throw malformed(fault);
          continue;
        }
        received = true;
        let parsing = false;
        try {
          for (const record of parser.push(part.text)) {
            parsing = true;
            const { plan, end } = options.parse(record, transport);
            parsing = false;
            if (plan === undefined) continue;
            ended = end;
            emitted = true;
            yield responseID ? { plan, responseID } : { plan };
            if (ended) break;
          }
        } catch (error) {
          throw malformed(!parsing ? "boundary" : error instanceof SyntaxError ? "json" : "operation");
        }
      }
      // A partial response can close its pipe before turn/completed. Only a
      // drained local turn can advance the cursor used by a retained thread.
      active.throwIfAborted();
      if ("stream" in auth) options.localTurn?.delivered?.(auth);
      else if (!completed) throw new ModelError("connection");
      sideDiveDiagnostic("planner.model.drained", {
        attempt, transport, packets, emitted, ended, elapsedMs: Math.round(performance.now() - startedAt),
      }, trace);
      if (!ended && missing) {
        repair = missing;
        continue;
      }
      if (!ended && repair) {
        if (!answer) throw new ModelError("format");
        const { plan, end } = options.parse(answer, transport);
        if (!end || plan === undefined || options.complete?.() === false) throw new ModelError("format");
        yield responseID ? { plan, responseID } : { plan };
        return;
      }
      if (prose != null && options.assistantText && stopped && !received && !emitted && prose.trim()) {
        active.throwIfAborted();
        yield { plan: options.assistantText(prose.trim()) };
        return;
      }
      if (!ended && (!parser.complete || options.complete?.() === false || !emitted))
        throw malformed("unfinished");
      return;
    } catch (error) {
      sideDiveDiagnostic("planner.model.failure", {
        attempt, transport, packets, emitted, timedOut: deadline.aborted, cancelled: signal.aborted,
        incomplete: error instanceof IncompleteReply, ...sideDiveErrorFields(error),
      }, trace);
      signal.throwIfAborted();
      if (httpRead && options.localTurn?.displayPlanner && !emitted &&
          (deadline.aborted || lostTransport(error, readingBody))) {
        throw new InterruptedDisplayRead(deadline.aborted ? "timeout" : "connection");
      }
      if (deadline.aborted) throw new ModelError("timeout");
      // A stateless read can wait for admission before sending any content.
      // Keep its model, owner's cancellation and original deadline. Live
      // input, retained submissions and decisions already sent never retry.
      if (error instanceof ThrottledHandshake && !options.localTurn && !packets && !emitted && "stream" in auth) {
        const delayMs = Math.min(8000, 1000 * 2 ** Math.min(3, attempt - 1));
        sideDiveDiagnostic("planner.model.wait", { attempt, transport, delayMs, reason: error.reason }, trace);
        try { await wait(delayMs, undefined, { signal: active }); }
        catch { signal.throwIfAborted(); throw new ModelError("timeout"); }
        throttled = auth;
        continue;
      }
      // Provider termination is never a request to correct the JSON. Once
      // a command has been offered, even a format recovery could replay it.
      if (error instanceof IncompleteReply) throw new ModelError(emitted ? "connection" : "format");
      if (
        error instanceof ModelError &&
        error.reason === "format" &&
        (!corrected || options.localTurn?.displayPlanner) &&
        !emitted &&
        options.allowCorrection?.() !== false
      ) {
        // A malformed display command never entered the device queue.
        // Repair it against the same evidence on a fresh transport. Keep
        // the original cancellation and transport deadline, including
        // during backoff. Neither is a budget on the number of actions.
        if (corrected) {
          try { await wait(Math.min(4000, 200 * (attempt - 1)), undefined, { signal: active }); }
          catch { signal.throwIfAborted(); throw new ModelError("timeout"); }
        }
        corrected = true;
        continue; // No side effects are possible before validation succeeds.
      }
      throw error instanceof ModelError ? error : new ModelError("connection");
    }
  }
}
