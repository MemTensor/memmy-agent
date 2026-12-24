import { z } from "zod";
import type { RealtimeConnection } from "../model-platform/managed-model.js";
import { sideDiveDiagnostic, sideDiveErrorFields } from "./diagnostics.js";
import { RealtimeSession } from "../model-platform/realtime-session.js";
import type { RealtimeSettings } from "../model-platform/realtime-protocol.js";
import { evidenceChoice, historyIndex, readDecision, sourceFields, sourceInstructions,
  submitDecision, type PriorTasks, type SpokenRequest } from "./voice-interpretation.js";

export const assistantFacts = "当前助手名为 Memmy。已知能力包括在用户许可下查看屏幕、接受语音指令、" +
  "操作键盘和鼠标、响应用户改口、查看实际结果。";

const singleInput = z.enum(["move", "click", "drag", "scroll", "key", "hotkey", "open_app", "type"]);
const recipient = z.enum(["assistant", "other", "none"]);
const scope = z.object({
  // This tag only denotes the user's request. It never chooses a workflow.
  kind: z.literal("direct").default("direct"),
  recipient,
  singleInput: singleInput.optional(),
  visualCondition: z.string().trim().min(1).optional(),
  menuTitles: z.array(z.string().trim().min(1).max(160)).max(12).optional().catch(undefined),
}).strict();
export const readScope = (value: unknown) => scope.safeParse(value).data;
type Scope = z.infer<typeof scope>;
type Source = ReturnType<typeof evidenceChoice>;
export interface ScopeReader {
  classify(request: SpokenRequest, signal: AbortSignal): Promise<Scope | undefined>;
  withHistory?(request: SpokenRequest, prior: PriorTasks, signal: AbortSignal): Promise<{ scope?: Scope; source?: Source }>;
  warmScope?(life: AbortSignal): void;
}

export function createScopeReader(connection: RealtimeConnection): ScopeReader {
  const brief = {
    instructions: "根据完整口述、修订和引语判断用户目前在向谁提出请求。只调用 brief，不执行操作。" +
      "recipient 为 assistant 表示向助手提出要求，other 表示明确让别人执行，none 表示没有有效请求。" +
      "只有给助手的整个请求明确只需要一次无条件输入时才提供 singleInput。不确定则省略。" +
      "用户对可见结果还有条件时用 visualCondition 摘录原话，不臆造条件。" +
      "如需核对系统菜单，可以用 menuTitles 提出要查询的命令名称。不要提供快捷键。",
    tools: [{ name: "brief", description: "Read the request without planning or authorizing operations.",
      parameters: { type: "object", required: ["recipient"], properties: {
        recipient: { type: "string", enum: recipient.options },
        visualCondition: { type: "string" },
        singleInput: { type: "string", enum: singleInput.options },
        menuTitles: { type: "array", maxItems: 12, items: { type: "string", maxLength: 160 } },
      } } }],
  };
  // An empty connection belongs to one live observation. No speech or
  // image is sent until the independent task reader has its own request.
  let standby: { wire: RealtimeSession; detach(): void } | undefined;
  const warmScope = (life: AbortSignal) => {
    if (standby || life.aborted || !connection.current()) return;
    let wire: RealtimeSession;
    try { wire = new RealtimeSession(connection, brief); } catch { return; }
    const detach = () => {
      life.removeEventListener("abort", release);
      if (standby?.wire === wire) standby = undefined;
    };
    const release = () => { detach(); wire.close(); };
    standby = { wire, detach };
    life.addEventListener("abort", release, { once: true });
    void wire.ready.catch(release);
  };
  const classify: ScopeReader["classify"] = async (request, signal) => {
    signal.throwIfAborted();
    const ready = standby;
    ready?.detach();
    const response = ready && !ready.wire.closed
      ? await submitDecision(ready.wire, signal, brief, request)
      : await readDecision(connection, signal, brief, request);
    return readScope(response);
  };
  // A committed request can ask both read-only questions on one socket.
  // Never change the tool on a speculative voice connection or send it
  // any history. A prepared single-request reading stays reusable.
  const tool = brief.tools[0];
  const combined: RealtimeSettings = {
    instructions: brief.instructions + "只按本次请求判断 recipient、singleInput 和结果条件。" +
      "另用 source 指出所需资料来源。" + sourceInstructions,
    tools: [{ ...tool, parameters: { ...tool.parameters, required: ["recipient", "source"],
      properties: { ...tool.parameters.properties, ...sourceFields } } }],
  };
  const withHistory: NonNullable<ScopeReader["withHistory"]> = async (request, prior, signal) => {
    const ready = standby;
    ready?.detach();
    ready?.wire.close();
    const response = await readDecision(connection, signal, combined, { ...request, history: historyIndex(prior) });
    if (!response || typeof response !== "object" || Array.isArray(response)) return {};
    const { source, taskID, ...rest } = response as Record<string, unknown>;
    return { scope: readScope(rest), source: evidenceChoice({ source, taskID }, prior) };
  };
  return { classify, warmScope, withHistory };
}

// A preview only reads the pending request. It cannot cause input.
export function prepareScope(classify: ScopeReader["classify"], words: string, life: AbortSignal,
    waitForHandoff = false) {
  const controller = new AbortController();
  const signal = AbortSignal.any([life, controller.signal]);
  // Share one decision with the picture and the task. Once a separate
  // read has begun it cannot be overruled by a later microphone hint.
  let waiting = true;
  let choose!: (scope?: Scope) => void;
  const source = new Promise<Scope | undefined>(resolve => { choose = resolve; });
  const start = (pointer?: "move" | "click" | "drag") => {
    if (!waiting) return;
    waiting = false;
    choose(pointer ? { kind: "direct", recipient: "assistant", singleInput: pointer } : undefined);
  };
  const abort = () => start();
  if (!waitForHandoff || signal.aborted) start();
  else signal.addEventListener("abort", abort, { once: true });
  const scope = source.then(value => {
    signal.removeEventListener("abort", abort);
    return signal.aborted ? undefined : value ?? classify({ instruction: words }, signal);
  }).then(value => signal.aborted ? undefined : value, () => undefined);
  return { words, scope, start, get waiting() { return waiting && !signal.aborted; },
    cancel: () => { controller.abort(); start(); } };
}
export type ScopePreview = ReturnType<typeof prepareScope>;

// One read per version. A revision retires earlier evidence immediately,
// including when the old reader is still waiting for a network response.
export class TaskBrief {
  private scope?: Scope;
  private pending?: AbortController;
  private version?: string;
  private intended?: Promise<Scope["recipient"] | undefined>;
  private selection?: Promise<Source>;
  get evidenceSource() { return this.selection; }
  get recipient() { return this.intended; }
  get visualCondition() { return this.scope?.visualCondition; }
  get menuTitles() { return this.scope?.menuTitles; }
  get verifyAfter() {
    return this.scope?.recipient === "assistant" && !this.visualCondition ? this.scope.singleInput : undefined;
  }

  constructor(private readonly reader: ScopeReader, private readonly lifetime: AbortSignal,
    private readonly submissionID: string, private preview?: ScopePreview) {}

  update(request: SpokenRequest, prior?: PriorTasks) {
    if (this.lifetime.aborted) return;
    const { instruction, precedingSpeech, voiceTranscript, audioReading } = request;
    const version = JSON.stringify([instruction, precedingSpeech, voiceTranscript, audioReading, request.amendmentReadings]);
    if (version === this.version) return;
    this.version = version;
    this.pending?.abort();
    this.scope = undefined;
    this.pending = new AbortController();
    const signal = AbortSignal.any([this.lifetime, this.pending.signal]);
    const start = performance.now();
    const preview = this.preview;
    this.preview = undefined;
    const match = preview && preview.words === instruction && !precedingSpeech?.length &&
      (!voiceTranscript || voiceTranscript === instruction) && (!audioReading || audioReading === instruction);
    if (preview && !match) preview.cancel();
    this.selection = undefined;
    const combined = !match && prior?.length && this.reader.withHistory
      ? this.reader.withHistory(request, prior, signal) : undefined;
    let choice: Source;
    const read = async () => {
      const candidate = match ? await preview.scope : undefined;
      if (signal.aborted) return;
      const joint = combined && await combined;
      const result = joint ? joint.scope : candidate ?? await this.reader.classify(request, signal);
      if (signal.aborted) return;
      choice = joint?.source;
      this.scope = result;
      sideDiveDiagnostic("session.work_kind", {
        work: result?.kind, recipient: result?.recipient, singleInput: this.verifyAfter,
        prepared: !!candidate, elapsedMs: Math.round(performance.now() - start),
      }, this.submissionID);
      return result?.recipient;
    };
    this.intended = new Promise(resolve => {
      const abort = () => { preview?.cancel(); resolve(undefined); };
      signal.addEventListener("abort", abort, { once: true });
      void read().then(resolve, error => {
        if (!signal.aborted) sideDiveDiagnostic("session.scope.failed", sideDiveErrorFields(error), this.submissionID);
        resolve(undefined);
      }).finally(() => signal.removeEventListener("abort", abort));
    });
    // The same cancellation barrier releases both readers even if a
    // provider never settles an abandoned request.
    if (combined) this.selection = this.intended.then(() => signal.aborted ? undefined : choice);
  }
}
