// The SideDive worker hosts only the same macOS managed Computer Use session.
import { AsyncLocalStorage } from "node:async_hooks";
import { RequestContext } from "../../../memmy-agent/src/core/agent-runtime/tools/context.js";
import {
  registerComputerUseTurnInterrupt,
  closeNativeSurfacesForTurn,
} from "../../../memmy-agent/src/tools/computer-use/surface-preview.js";
import { createNativeComputerUseRuntime } from "./native-managed.js";
const native = createNativeComputerUseRuntime();
const turnChannel = new AsyncLocalStorage<string>();
const processSend = process.send?.bind(process);
if (processSend)
  process.send = ((message: any, ...args: any[]) =>
    (processSend as any)(
      message?.type === "memmate:desktop-tools:worker:result"
        ? message
        : {
            type: "memmate:desktop-tools:worker:channel",
            turnId: turnChannel.getStore() ?? lastTurn?.scope.turnId,
            message,
          },
      ...args,
    )) as typeof process.send;
let active: { id: string; turnId: string; abort: AbortController } | null = null;
let lastTurn: { scope: any; request: RequestContext; close(): void } | null = null;
let turnCleanup = Promise.resolve();
function send(value: unknown) {
  if (process.connected) process.send?.(value);
}
function mcpResult(value: any) {
  const content = Array.isArray(value)
    ? value
    : typeof value === "string"
      ? [{ type: "text", text: value }]
      : (value?.content ?? [{ type: "text", text: JSON.stringify(value) }]);
  return {
    content: content.map((block: any) => {
      if (block.type === "image_url") {
        const match = /^data:(image\/[^;]+);base64,(.+)$/s.exec(block.image_url?.url ?? "");
        if (match) return { type: "image", mimeType: match[1], data: match[2] };
      }
      return block;
    }),
    ...(value?.isError === true ? { isError: true } : {}),
  };
}
async function finishTurn() {
  if (!lastTurn) return;
  const previous = lastTurn;
  lastTurn = null;
  await turnChannel.run(previous.scope.turnId, async () => {
    await closeNativeSurfacesForTurn(previous.scope);
    previous.close();
    await native.finishTurn(previous.request);
  });
}
async function execute(value: any) {
  await turnCleanup;
  if (active) throw Error("Desktop worker already has an active tool call");
  const abort = new AbortController();
  active = { id: value.id, turnId: value.context.turnId, abort };
  try {
    const scope = {
      sessionKey: value.context.scopeKey,
      channel: "desktop",
      chatId: value.context.sessionId,
      turnId: value.context.turnId,
    };
    const request = new RequestContext({
      ...scope,
      workspace: value.context.workspaceRoot,
      messageId: scope.turnId,
      metadata: {
        turnId: scope.turnId,
        computerUseTurnId: scope.turnId,
        computerUseInteractive: !value.context.unattended,
      },
    });
    if (lastTurn?.scope.turnId !== scope.turnId) {
      await finishTurn();
      lastTurn = {
        scope,
        request,
        close: registerComputerUseTurnInterrupt(scope, async () => {
          active?.abort.abort();
        }),
      };
    }
    if (
      value.operation === "call" &&
      typeof value.name === "string" &&
      value.name.startsWith("mcp_memmate_computer_use_")
    )
      return mcpResult(
        await native.invoke(
          value.name.slice("mcp_memmate_computer_use_".length),
          value.args,
          request,
          abort.signal,
        ),
      );
    throw Error("SideDive requires a native Computer Use operation");
  } finally {
    active = null;
  }
}
process.on("message", (value: any) => {
  if (value?.type === "memmate:desktop-tools:worker:cancel" && value.id === active?.id) {
    active.abort.abort();
    return;
  }
  if (value?.type === "memmate:desktop-tools:worker:end-turn") {
    if (!active && lastTurn?.scope.turnId === value.turnId)
      turnCleanup = turnCleanup.then(finishTurn).catch(() => undefined);
    return;
  }
  if (value?.type !== "memmate:desktop-tools:worker:request") return;
  void turnChannel
    .run(value.context.turnId, () => execute(value))
    .then(
      (result) => send({ type: "memmate:desktop-tools:worker:result", id: value.id, ok: true, result }),
      (error) =>
        send({
          type: "memmate:desktop-tools:worker:result",
          id: value.id,
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        }),
    );
});
let closing = false;
const shutdown = () => {
  if (closing) return;
  closing = true;
  active?.abort.abort();
  void Promise.allSettled([native.close()]).finally(() => process.exit(0));
};
process.on("disconnect", shutdown);
process.once("SIGTERM", shutdown);
