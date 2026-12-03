/** Active plugin runtime sessions and capability execution. */
import {
  CapabilityCallSchema,
  CapabilityEventSchema,
  type CapabilityCall,
  type CapabilityEvent
} from "@memmy/local-api-contracts";
import { Ajv } from "ajv";
import addFormats, { type FormatsPlugin } from "ajv-formats";
import { PluginAdapterRegistry } from "./registry.js";
import type { PluginAdapter, PluginRuntimeHost, PluginRuntimeRecord, PluginSession } from "./types.js";

const ajv = new Ajv({ allErrors: true, strict: false, addUsedSchema: false });
(addFormats as unknown as FormatsPlugin)(ajv);

interface ActivePlugin {
  plugin: PluginRuntimeRecord;
  adapter: PluginAdapter;
  session: PluginSession;
  calls: Map<string, ActiveCall>;
}

interface ActiveCall {
  call: CapabilityCall;
  interactions: Map<string, Record<string, unknown> | undefined>;
  cancelRequested: boolean;
}

export function createPluginRuntimeHost(registry: PluginAdapterRegistry): PluginRuntimeHost {
  const active = new Map<string, ActivePlugin>();
  const activating = new Map<string, { promise: Promise<void>; controller: AbortController }>();

  return {
    isBusy(pluginId) { return (active.get(pluginId)?.calls.size ?? 0) > 0; },
    supports(adapterId) {
      return registry.has(adapterId);
    },

    async activate(plugin, secrets) {
      if (active.has(plugin.id)) return;
      const previous = activating.get(plugin.id); if (previous) return previous.promise;
      const controller = new AbortController();
      const promise = Promise.resolve().then(async () => {
        controller.signal.throwIfAborted();
        const adapter = registry.get(plugin.manifest.runtime.adapter);
        adapter.validate(plugin.manifest.runtime, plugin.rootPath);
        const session = await adapter.activate({
          plugin,
          config: plugin.config,
          secrets,
          rootPath: plugin.rootPath,
          signal: controller.signal
        });
        if (session.pluginId !== plugin.id) {
          await adapter.deactivate(session).catch(() => undefined);
          throw new Error(`Plugin adapter activated a session for ${session.pluginId}`);
        }
        if (controller.signal.aborted) {
          await adapter.deactivate(session).catch(() => undefined);
          controller.signal.throwIfAborted();
        }
        active.set(plugin.id, { plugin, adapter, session, calls: new Map() });
      });
      activating.set(plugin.id, { promise, controller });
      try { await promise; }
      finally { if (activating.get(plugin.id)?.controller === controller) activating.delete(plugin.id); }
    },

    async *invoke(rawCall) {
      const call = CapabilityCallSchema.parse(rawCall);
      const current = active.get(call.pluginId);
      if (!current) {
        yield runtimeError("plugin_unavailable", `Plugin is not active: ${call.pluginId}`);
        return;
      }
      const capability = current.plugin.manifest.capabilities.find((candidate) => candidate.id === call.capabilityId);
      if (!capability) {
        yield runtimeError("plugin_unavailable", `Capability not found: ${call.capabilityId}`);
        return;
      }

      const inputError = validateValue(capability.inputSchema, call.input);
      if (inputError) {
        yield runtimeError("plugin_invalid", `Invalid capability input: ${inputError}`);
        return;
      }

      const activeCall: ActiveCall = { call, interactions: new Map(), cancelRequested: false };
      current.calls.set(call.callId, activeCall);
      let terminal = false;
      let iterator: AsyncIterator<CapabilityEvent> | undefined;
      try {
        await applyCapabilityControl(current, capability.control, call);
        iterator = current.adapter.invoke(current.session, call)[Symbol.asyncIterator]();
        for (;;) {
          const item = await nextBeforeDeadline(iterator, call.deadline, () =>
            current.adapter.cancel?.(current.session, call.callId)
          );
          if (item.done) break;
          const event = CapabilityEventSchema.parse(item.value);
          if (Buffer.byteLength(JSON.stringify(event)) > 10 * 1024 * 1024) {
            throw new Error("Plugin event exceeded size limit");
          }
          if (event.type === "interaction") {
            const pending = current.calls.get(call.callId)!.interactions;
            if (pending.has(event.request.interactionId)) {
              throw new Error(`Duplicate plugin interaction: ${event.request.interactionId}`);
            }
            pending.set(event.request.interactionId, event.request.responseSchema);
          }
          if (event.type === "result") {
            const outputError = validateValue(capability.outputSchema, event.output);
            if (outputError) {
              yield runtimeError("plugin_runtime_error", `Invalid capability output: ${outputError}`);
              terminal = true;
              break;
            }
            terminal = true;
          } else if (event.type === "error") {
            terminal = true;
          }
          yield event;
          if (terminal) break;
        }
        if (!terminal) yield activeCall.cancelRequested
          ? runtimeError("plugin_cancelled", "Plugin call was cancelled")
          : runtimeError("plugin_runtime_error", "Plugin ended without a result or error");
      } catch (error) {
        yield activeCall.cancelRequested
          ? runtimeError("plugin_cancelled", "Plugin call was cancelled")
          : runtimeError(
              (error as { code?: unknown })?.code === "plugin_no_progress" ? "plugin_no_progress" : isTimeout(error) ? "plugin_timeout" : "plugin_runtime_error",
              error instanceof Error ? error.message : String(error),
              call.pluginId === "literature-review" && typeof asRecord(call.input).taskId === "string"
                ? { taskId: asRecord(call.input).taskId as string, runId: call.callId } : undefined
            );
      } finally {
        current.calls.delete(call.callId);
        // Breaking after a terminal event must still run the adapter's cleanup.
        // An outstanding next() on a faulty adapter must not delay timeout delivery.
        if (terminal) await iterator?.return?.();
        else void iterator?.return?.().catch(() => undefined);
      }
    },

    async cancel(pluginId, callId) {
      const current = active.get(pluginId);
      if (!current) return;
      await cancelActiveCall(current, callId);
    },

    async respond(pluginId, callId, interactionId, response) {
      const current = active.get(pluginId);
      const pending = current?.calls.get(callId)?.interactions;
      if (!current || !pending?.has(interactionId)) {
        throw Object.assign(new Error("Plugin interaction is not pending"), { code: "plugin_interaction_invalid" });
      }
      if (!current.adapter.respond) {
        throw Object.assign(new Error("Plugin adapter does not support interactions"), { code: "plugin_interaction_invalid" });
      }
      const schema = pending.get(interactionId);
      if (schema) {
        const error = validateValue(schema, response);
        if (error) throw Object.assign(new Error(`Invalid plugin interaction response: ${error}`), {
          code: "plugin_interaction_invalid"
        });
      }
      await current.adapter.respond(current.session, callId, interactionId, response);
      pending.delete(interactionId);
    },

    async deactivate(pluginId) {
      const starting = activating.get(pluginId);
      if (starting) { starting.controller.abort(); await starting.promise.catch(() => undefined); }
      const current = active.get(pluginId);
      if (!current) return;
      active.delete(pluginId);
      await Promise.all([...current.calls.keys()].map((callId) => cancelActiveCall(current, callId)));
      await current.adapter.deactivate(current.session);
    }
  };
}

async function applyCapabilityControl(
  current: ActivePlugin,
  control: PluginRuntimeRecord["manifest"]["capabilities"][number]["control"],
  call: CapabilityCall
): Promise<void> {
  if (control?.action !== "cancel") return;
  const input = asRecord(call.input);
  const scope = input[control.scopeInput];
  if (scope === "task") {
    const taskId = input[control.taskIdInput];
    if (typeof taskId !== "string" || !taskId) return;
    const targets = [...current.calls.values()]
      .filter((candidate) => candidate.call.callId !== call.callId)
      .filter((candidate) => asRecord(candidate.call.input)[control.taskIdInput] === taskId)
      .map((candidate) => candidate.call.callId);
    await Promise.all(targets.map((target) => cancelActiveCall(current, target)));
    return;
  }
  const target = input[control.runIdInput];
  if (typeof target === "string" && target && target !== call.callId) {
    const requestedTaskId = input[control.taskIdInput];
    const targetCall = current.calls.get(target)?.call;
    const targetTaskId = targetCall ? asRecord(targetCall.input)[control.taskIdInput] : undefined;
    if (typeof requestedTaskId === "string" && requestedTaskId && targetTaskId === requestedTaskId) {
      await cancelActiveCall(current, target);
    }
  }
}

async function cancelActiveCall(current: ActivePlugin, callId: string): Promise<boolean> {
  const target = current.calls.get(callId);
  if (!target) return false;
  target.cancelRequested = true;
  await current.adapter.cancel?.(current.session, callId);
  return true;
}

function validateValue(schema: Record<string, unknown>, value: unknown): string | null {
  const validate = ajv.compile(schema);
  return validate(value) ? null : (validate.errors?.[0]?.message ?? "schema validation failed");
}

async function nextBeforeDeadline<T>(
  iterator: AsyncIterator<T>,
  deadline: string | undefined,
  cancel: () => Promise<void> | undefined
): Promise<IteratorResult<T>> {
  if (!deadline) return iterator.next();
  const remaining = Date.parse(deadline) - Date.now();
  if (remaining <= 0) {
    await cancel();
    throw timeoutError();
  }
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      iterator.next(),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          void Promise.resolve(cancel()).finally(() => reject(timeoutError()));
        }, Math.min(remaining, 2_147_483_647));
      })
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function timeoutError(): Error {
  return Object.assign(new Error("Plugin call timed out"), { code: "plugin_timeout" });
}

function isTimeout(error: unknown): boolean {
  return (error as { code?: unknown })?.code === "plugin_timeout";
}

function runtimeError(code: string, message: string, recovery?: { taskId: string; runId: string }): CapabilityEvent {
  return { type: "error", code, message, retryable: code === "plugin_timeout" || code === "plugin_runtime_error", ...(recovery ? { recovery } : {}) };
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}
