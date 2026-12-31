/** Capture has stopped after it was running. Saving may still fail. */
export type TeachRecordingFinishSource = 'control' | 'limit' | 'interruption' | 'conversation';
export type TeachRecordingFinished = { id: string; conversationId: string; state: 'finalizing' | 'ready' | 'failed';
  endReason: string | null; eventCount: number | null; source: TeachRecordingFinishSource };

export const TEACH_RECORDING_FINISHED_EVENT = 'memmy:teach-recording-finished';
const STORAGE_KEY = 'memmy:teach-recording-finish-queue:v1';
// Pending messages are never silently expired or evicted. A full storage area
// leaves the native finish unacknowledged, so it can retry when storage recovers.
const MAX_DELIVERED = 500;
const uuid = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;

export type PendingTeachRecordingFinish = TeachRecordingFinished & {
  prompt: string; queuedAt: number;
};
type Ledger = { pending: PendingTeachRecordingFinish[]; delivered: Array<{ id: string; at: number }> };
let fallback: Ledger = { pending: [], delivered: [] };
const inFlight = new Set<string>();
const keyOf = (id: string) => id.toLowerCase();
const normalizeConversationId = (id: string) => id.replace(/^websocket:/, '');

function validPending(value: unknown): value is PendingTeachRecordingFinish {
  if (!value || typeof value !== 'object') return false;
  const item = value as Partial<PendingTeachRecordingFinish>;
  return typeof item.id === 'string' && uuid.test(item.id)
    && typeof item.conversationId === 'string' && item.conversationId.length > 0 && item.conversationId.length <= 500
    && typeof item.prompt === 'string' && item.prompt.length > 0 && item.prompt.length <= 300
    && typeof item.queuedAt === 'number' && Number.isFinite(item.queuedAt)
    && (item.state === 'finalizing' || item.state === 'ready' || item.state === 'failed')
    && (item.source === 'control' || item.source === 'limit' || item.source === 'interruption');
}

function readLedger(): Ledger {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw) as Partial<Ledger>;
    if (!Array.isArray(parsed.pending) || !Array.isArray(parsed.delivered)) return fallback;
    const persisted: Ledger = { pending: parsed.pending.filter(validPending), delivered: parsed.delivered.filter(item =>
      item && typeof item.id === 'string' && uuid.test(item.id)
      && typeof item.at === 'number' && Number.isFinite(item.at)) };
    // A quota/write failure must not make an in-memory pending item vanish when
    // the next read of the older persisted value succeeds.
    const delivered = new Map([...persisted.delivered, ...fallback.delivered].map(item => [keyOf(item.id), item]));
    const pending = new Map([...persisted.pending, ...fallback.pending].map(item => [keyOf(item.id), item]));
    return { pending: [...pending].filter(([key]) => !delivered.has(key)).map(([, item]) => item),
      delivered: [...delivered.values()] };
  } catch { return fallback; }
}

function saveLedger(ledger: Ledger): boolean {
  const next = { pending: ledger.pending,
    delivered: ledger.delivered.slice(-MAX_DELIVERED) };
  fallback = next;
  try { window.localStorage.setItem(STORAGE_KEY, JSON.stringify(next)); return true; }
  catch { return false; }
}

/** Store before emitting: the source conversation may be on another route. */
export function dispatchTeachRecordingFinished(
  detail: TeachRecordingFinished,
  prompt: string
): boolean {
  if (detail.source === 'conversation' || detail.endReason === 'start_failed') return false;
  const item = { ...detail, conversationId: normalizeConversationId(detail.conversationId), prompt,
    queuedAt: Date.now() };
  if (!validPending(item)) return false;
  const ledger = readLedger(), key = keyOf(item.id);
  if (ledger.delivered.some(record => keyOf(record.id) === key)) return true;
  if (ledger.pending.some(record => keyOf(record.id) === key)) return saveLedger(ledger);
  ledger.pending.push(item);
  const durable = saveLedger(ledger);
  window.dispatchEvent(new CustomEvent(TEACH_RECORDING_FINISHED_EVENT, { detail: item }));
  return durable;
}

/** The oldest pending finish for the original conversation on this device. */
export function pendingTeachRecordingFinish(conversationId: string): PendingTeachRecordingFinish | null {
  return readLedger().pending.find(item => item.conversationId === normalizeConversationId(conversationId)) ?? null;
}

/** Keep the pending item until the Agent server acknowledges the same UUID request. */
export async function deliverTeachRecordingFinish(
  item: PendingTeachRecordingFinish,
  onPrompt: (text: string, clientRequestId: string) => Promise<boolean>
): Promise<boolean> {
  const key = keyOf(item.id);
  if (inFlight.has(key)) return false;
  inFlight.add(key);
  try {
    const accepted = await onPrompt(item.prompt, item.id);
    if (!accepted) return false;
    const ledger = readLedger();
    ledger.pending = ledger.pending.filter(candidate => keyOf(candidate.id) !== key);
    if (!ledger.delivered.some(candidate => keyOf(candidate.id) === key))
      ledger.delivered.push({ id: item.id, at: Date.now() });
    saveLedger(ledger);
    return true;
  } catch { return false; }
  finally { inFlight.delete(key); }
}

/** Test isolation for the module ledger and browser storage. */
export function resetTeachRecordingFinishQueueForTests(): void {
  fallback = { pending: [], delivered: [] };
  inFlight.clear();
  try { window.localStorage.removeItem(STORAGE_KEY); } catch { /* No storage in this environment. */ }
}
