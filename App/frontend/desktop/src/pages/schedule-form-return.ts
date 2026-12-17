import type { EnterpriseScheduleAttachment } from "@memmy/local-api-contracts";
import type { EnterpriseScheduleDraft } from "./enterprise-schedule-model.js";

/** Unsaved schedule form kept while the user binds an IM channel in Settings. */
export const SCHEDULE_FORM_RETURN_KEY = "memmy.scheduleFormReturn";

export interface ScheduleFormReturn {
  owner?: string | null;
  editingVersion?: number | null;
  editingId: string | null;
  draft: EnterpriseScheduleDraft;
}

type FormStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

export function rememberScheduleFormReturn(snapshot: ScheduleFormReturn, storage?: FormStorage): void {
  const target = resolveStorage(storage);
  if (!target) return;
  try {
    target.setItem(SCHEDULE_FORM_RETURN_KEY, JSON.stringify({
      owner: snapshot.owner,
      editingVersion: snapshot.editingVersion,
      editingId: snapshot.editingId,
      draft: snapshot.draft
    }));
  } catch {
    // Settings navigation still proceeds; the form is only lost if storage is unavailable.
  }
}

export function readScheduleFormReturn(storage?: FormStorage, owner: string | null = null): ScheduleFormReturn | null {
  const target = resolveStorage(storage);
  if (!target) return null;
  let raw: string | null;
  try {
    raw = target.getItem(SCHEDULE_FORM_RETURN_KEY);
  } catch {
    return null;
  }
  if (!raw) return null;
  const snapshot = parseScheduleFormReturn(raw);
  if (snapshot && (snapshot.owner ?? null) === owner) return snapshot;
  clearScheduleFormReturn(target);
  return null;
}

export function clearScheduleFormReturn(storage?: FormStorage): void {
  const target = resolveStorage(storage);
  if (!target) return;
  try {
    target.removeItem(SCHEDULE_FORM_RETURN_KEY);
  } catch {
    // A later visit simply finds no draft and opens the schedule list.
  }
}

function resolveStorage(storage?: FormStorage): FormStorage | null {
  if (storage) return storage;
  if (typeof window === "undefined") return null;
  return window.sessionStorage;
}

function parseScheduleFormReturn(raw: string): ScheduleFormReturn | null {
  try {
    const value = JSON.parse(raw) as { owner?: unknown; editingVersion?: unknown; editingId?: unknown; draft?: unknown };
    const draft = draftFromUnknown(value.draft);
    if (!draft) return null;
    if (value.editingId !== null && (typeof value.editingId !== "string" || value.editingId.length === 0)) return null;
    const { owner, editingVersion } = value;
    if (owner !== undefined && !nullableString(owner)) return null;
    if (editingVersion != null && !integerIn(editingVersion, 1, Number.MAX_SAFE_INTEGER)) return null;
    return { owner, editingVersion, editingId: value.editingId, draft };
  } catch {
    return null;
  }
}

function draftFromUnknown(value: unknown): EnterpriseScheduleDraft | null {
  if (!value || typeof value !== "object") return null;
  const draft = value as Record<string, unknown>;
  const frequencyMode = oneOf(draft.frequencyMode, ["period", "interval", "once", "custom"]);
  const period = oneOf(draft.period, ["daily", "weekly", "monthly"]);
  const frequency = oneOf(draft.frequency, ["daily", "weekly", "monthly", "interval", "once", "every", "cron", "at"]);
  const weekdays = numberList(draft.weekdays);
  const attachments = attachmentList(draft.attachments);
  if (!frequencyMode || !period || !frequency || !weekdays || !attachments) return null;
  if (typeof draft.name !== "string" || typeof draft.prompt !== "string") return null;
  if (!nullableString(draft.projectId) || typeof draft.instanceId !== "string" || typeof draft.engineId !== "string") return null;
  if (!nullableString(draft.modelPresetId) || !nullableString(draft.model) || !nullableString(draft.pushChannel)) return null;
  if (typeof draft.time !== "string" || typeof draft.onceDate !== "string" || typeof draft.timeZone !== "string") return null;
  if (typeof draft.activeFrom !== "string" || typeof draft.activeUntil !== "string" || typeof draft.pushIm !== "boolean") return null;
  if (!integerIn(draft.monthDay, 1, 31) || !integerIn(draft.intervalHours, 1, 720)) return null;
  return {
    name: draft.name,
    prompt: draft.prompt,
    projectId: draft.projectId,
    attachments,
    instanceId: draft.instanceId,
    engineId: draft.engineId,
    modelPresetId: draft.modelPresetId,
    model: draft.model,
    frequencyMode,
    period,
    frequency,
    time: draft.time,
    weekdays,
    monthDay: draft.monthDay,
    intervalHours: draft.intervalHours,
    ...(typeof draft.customExpression === "string" ? { customExpression: draft.customExpression } : {}),
    ...(draft.maxRuns === null || typeof draft.maxRuns === "number" && Number.isInteger(draft.maxRuns) && draft.maxRuns > 0 ? { maxRuns: draft.maxRuns as number | null } : {}),
    customFrequency: oneOf(draft.customFrequency, ["every", "cron", "at"]) ?? "every",
    everySeconds: typeof draft.everySeconds === "number" && Number.isFinite(draft.everySeconds) ? draft.everySeconds : 60,
    cronExpression: typeof draft.cronExpression === "string" ? draft.cronExpression : "0 9 * * *",
    at: typeof draft.at === "string" ? draft.at : new Date().toISOString(),
    onceDate: draft.onceDate,
    activeFrom: draft.activeFrom,
    activeUntil: draft.activeUntil,
    timeZone: draft.timeZone,
    pushIm: draft.pushIm,
    pushChannel: draft.pushChannel
  };
}

function oneOf<T extends string>(value: unknown, allowed: readonly T[]): T | null {
  return typeof value === "string" && allowed.includes(value as T) ? value as T : null;
}

function nullableString(value: unknown): value is string | null {
  return value === null || typeof value === "string";
}

function integerIn(value: unknown, minimum: number, maximum: number): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= minimum && value <= maximum;
}

function numberList(value: unknown): number[] | null {
  if (!Array.isArray(value) || !value.every((item) => integerIn(item, 1, 7))) return null;
  return value;
}

function attachmentList(value: unknown): EnterpriseScheduleAttachment[] | null {
  if (!Array.isArray(value)) return null;
  const attachments: EnterpriseScheduleAttachment[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object") return null;
    const attachment = item as Record<string, unknown>;
    if (typeof attachment.reference !== "string" || attachment.reference.length === 0) return null;
    if (typeof attachment.name !== "string" || attachment.name.length === 0) return null;
    if (typeof attachment.mime !== "string" || attachment.mime.length === 0) return null;
    if (typeof attachment.bytes !== "number" || !Number.isInteger(attachment.bytes) || attachment.bytes < 0) return null;
    attachments.push({
      reference: attachment.reference,
      name: attachment.name,
      mime: attachment.mime,
      bytes: attachment.bytes
    });
  }
  return attachments;
}
