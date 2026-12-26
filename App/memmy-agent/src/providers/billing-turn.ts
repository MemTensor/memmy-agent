import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import type { InboundMessage } from "../core/runtime-messages/events.js";

export type BillingTurn = { id: string; query: string };
export const billingScope = new AsyncLocalStorage<{ turn?: BillingTurn }>();

export function inboundBillingTurn(message: InboundMessage, sessionKey: string, turnId?: string): BillingTurn | undefined {
  if (message.role !== "user" || message.internal || message.channel === "system"
      || message.metadata?.injectedEvent || message.metadata?.automatedCreditUsage
      || sessionKey === "heartbeat" || sessionKey.startsWith("cron:")) return undefined;
  const messageId = message.metadata?.client_request_id ?? message.metadata?.message_id ?? turnId ?? randomUUID();
  const id = createHash("sha256").update(JSON.stringify([sessionKey, messageId])).digest("hex");
  return { id, query: message.content };
}

// Only user messages captured at ingress carry this marker. Never infer a query from model prompts.
export function savedBillingTurn(message?: Record<string, any>): BillingTurn | undefined {
  if (message?.role !== "user" || typeof message.billing_query_id !== "string" || typeof message.content !== "string") return undefined;
  return { id: message.billing_query_id, query: message.content };
}

export function findSavedBillingTurn(messages: Record<string, any>[] | undefined, id: unknown): BillingTurn | undefined {
  if (typeof id !== "string") return undefined;
  return savedBillingTurn(messages?.find(message => message.role === "user" && message.billing_query_id === id));
}
