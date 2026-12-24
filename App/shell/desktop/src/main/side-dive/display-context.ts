import type { DisplayTurn, PictureReading } from "./display-journal.js";
import type { Conversation, Request } from "./model-protocol.js";

export const displayBasis = ["view", "open_app", "move", "click", "drag", "key", "hotkey",
  "scroll", "type", "mark", "clear", "canvas"] as const;

// Transport budgets apply to redundant evidence, never to the user's
// words, outstanding requirements, a selected page or a current image.
const inlineHistoryBytes = 4_096;
const inlineActiveBytes = 6_144;
const indexBytes = 2_048;
const detailBytes = 24_000;
const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

export function observationIDs(turn: Pick<DisplayTurn, "before" | "views" | "delivered">) {
  const ids = new Set<number>();
  if (turn.before != null) ids.add(turn.before);
  for (const { after } of turn.delivered) if (after != null) ids.add(after);
  for (const { id } of turn.views ?? []) ids.add(id);
  return [...ids].sort((a, b) => a - b);
}

export const sections = ["screen", "request", "observations", "delivered", "written"] as const;
export interface HistoryQuery {
  messageID?: number;
  taskID?: number;
  text?: string;
  from?: number;
  section?: typeof sections[number];
}
export interface HistoryPage {
  messageID?: number;
  speaker?: Conversation["speaker"];
  section?: HistoryQuery["section"];
  from?: number;
  items?: readonly (string | DisplayTurn["delivered"][number])[];
  taskID?: number;
  text?: string;
  readings: readonly PictureReading[];
  next?: number;
  // An unfinished read is not a negative search result. A later request
  // can repeat this query, or recall an original image immediately.
  pending?: number;
  pendingFrom?: number;
}

export interface ReadingIndex {
  taskID: number;
  ready: number[];
  pending: number[];
  empty: number[];
  unavailable: number[];
}

// Compute coverage after selecting the actual transmission window. An
// omitted OCR result can be fetched by its original ID, even if its image
// has since been evicted. These are facts about the automatic projection,
// independent of any page the model explicitly requested.
export function screenIndex(r: Request, readings: Request["displayReadings"]) {
  if (!r.readingIndex?.length || r.displayRecall) return;
  const included = new Set(readings?.map(row => row.id));
  const current = r.displayReview?.currentReading;
  if (current && r.displayReview?.proposal.op !== "history") included.add(current.id);
  const range = (ids: number[]) => ids.length ? { count: ids.length, from: ids[0], last: ids.at(-1) } : undefined;
  const index = r.readingIndex.flatMap(({ taskID, ready, pending, empty, unavailable }) => {
    const omitted = ready.filter(id => !included.has(id));
    if (!omitted.length && !pending.length && !empty.length && !unavailable.length) return [];
    return [{ taskID, frames: ready.length + pending.length + empty.length + unavailable.length,
      readable: ready.length, omitted: range(omitted), pending: range(pending),
      empty: range(empty), unavailable: range(unavailable) }];
  });
  if (index.length) return index;
}

// A task owns a fixed chronological view of the dialogue that preceded it.
// Local history restored after restart has no submission ID. Device events
// are represented separately by the journal, never as user instructions.
export function priorDialogue(conversation: Request["conversation"], id?: string) {
  return conversation.filter(row => row.speaker !== "device" && (!id || row.submissionID !== id));
}

// Stateless steering, planning and review share one bounded view. Local
// submission IDs identify the owner but do not belong in model context.
export function chatDialogue(previous: readonly Conversation[]) {
  return dialogueWindow(previous.map(({ speaker, message }) => ({ speaker, message })), false);
}

// Preserve short exchanges in full. When the window fills, show both ends
// of long messages and let the model read the original at a stable index.
export function dialogueWindow(rows: readonly Conversation[], deferred: boolean) {
  const input = rows.map((row, i) => deferred && row.speaker === "assistant" ?
    { speaker: row.speaker, replyAvailable: true as const, messageID: i + 1 } : row);
  if (bytes(input) <= inlineHistoryBytes) return input;
  const allowance = Math.max(1, Math.floor((inlineHistoryBytes - 2) / rows.length) - 1);
  return input.map((row, i) => {
    if (!("message" in row) || bytes(row) <= allowance) return row;
    const { speaker, message } = row;
    const messageID = i + 1;
    const full = { speaker, messageID, message };
    if (bytes(full) <= allowance) return full;
    // Do not allocate an array per code point of a potentially long reply.
    const left = Array.from(message.slice(0, allowance));
    const right = Array.from(message.slice(-allowance));
    let length = Math.min(Math.floor(message.length / 2), Math.floor(allowance / 2));
    const result = { speaker, messageID, excerpt: true as const, message: "…" };
    while (length > 0) {
      const text = left.slice(0, length).join("") + "…" + right.slice(-length).join("");
      if (bytes({ ...result, message: text }) <= allowance) return { ...result, message: text };
      length = Math.floor(length / 2);
    }
    return result;
  });
}

// Literal pages use 1-based Unicode code point offsets. The next offset
// is explicit so even escaped text and surrogate pairs round trip intact.
function literalPage(text: string, page: HistoryPage, budget = detailBytes): HistoryPage | undefined {
  const from = page.from ?? 1;
  if (!Number.isSafeInteger(from) || from < 1) return;
  if (from === 1 && bytes(text) <= budget) return { ...page, items: [text] };
  let offset = 0, used = 2, value = "";
  for (const ch of text) {
    if (++offset < from) continue;
    used += bytes(ch) - 2;
    if (used > budget) return { ...page, items: [value], next: offset };
    value += ch;
  }
  if (value) return { ...page, items: [value] };
}

// Share the realtime envelope with the active request. If an otherwise
// valid turn outgrows it on lookup, send fewer records and resume at the
// first omitted record. Never split a receipt, an image or an OCR frame.
export function displayText(data: object, rules: string, page?: HistoryPage) {
  const full = JSON.stringify(data);
  if (!page) return full;
  // Reserve the wrapper, media descriptors and an optional next cursor.
  const excess = Buffer.byteLength(full) + bytes(rules) + 1_024 - 280_000;
  if (excess <= 0) return full;
  const { items, readings, from = 1 } = page;
  const literal = items?.[0];
  if (page.messageID || page.section === "request") {
    if (typeof literal !== "string") return full;
    const budget = bytes(literal) - excess;
    if (budget < 8) return full;
    const part = literalPage(literal, { readings: [] }, budget);
    if (!part?.next) return full;
    return JSON.stringify({ ...data, historyPage: { ...page, items: part.items, next: from + part.next - 1 } });
  }
  const rows = items ?? readings;
  let count = rows.length, freed = 0;
  while (count > 1 && freed < excess) freed += 1 + bytes(rows[--count]);
  if (count === rows.length) return full;
  const kept = items ? { items: items.slice(0, count), next: from + count }
    : { readings: readings.slice(0, count), next: readings[count].id };
  return JSON.stringify({ ...data, historyPage: { ...page, ...kept } });
}

export function dialoguePage(rows: readonly Conversation[], query: HistoryQuery): HistoryPage | undefined {
  const { messageID, from = 1 } = query;
  if (!messageID || !Number.isSafeInteger(messageID) || query.section || query.taskID || query.text) return;
  const row = rows[messageID - 1];
  if (!row || row.speaker === "device") return;
  return literalPage(row.message, { messageID, speaker: row.speaker, from, readings: [] });
}

// Detail cursors are one-based within a task section. A delivered input
// may be larger than the preferred page. Do not split a single item.
export function detailPage(turn: DisplayTurn, query: HistoryQuery, written?: readonly string[]): HistoryPage | undefined {
  const { section, from = 1 } = query;
  if (!section || section === "screen" || query.text || !Number.isSafeInteger(from) || from < 1) return;
  if (section === "request") return literalPage(turn.request, { taskID: turn.taskID, section, from, readings: [] });
  const items = section === "written" ? written : turn[section];
  if (!items || (from > 1 && from > items.length)) return;
  const values: (string | DisplayTurn["delivered"][number])[] = [];
  const page: HistoryPage = { taskID: turn.taskID, section, from, readings: [], items: values };
  let size = 0;
  for (let i = from - 1; i < items.length; i++) {
    const item = items[i];
    size += bytes(item);
    if (size > detailBytes && values.length) return { ...page, next: i + 1 };
    values.push(item);
  }
  return page;
}

// Expose the extent and exact ends of a long series. The underlying
// records remain available through read_history, including middle items.
export function series<T>(items: readonly T[], section: HistoryQuery["section"], budget = inlineActiveBytes) {
  if (!items.length || bytes(items) <= budget) return items;
  const last = items.at(-1)!;
  if (bytes(items[0]) + bytes(last) > budget)
    return { section, count: items.length, last: bytes(last) <= budget ? last : undefined };
  return { section, count: items.length, first: items[0], last };
}

export function taskIndex(turn: DisplayTurn) {
  const { request, outcome, taskID } = turn;
  if (bytes(request) <= indexBytes) return { request, outcome, taskID };
  const head = Array.from(request.slice(0, 401)).slice(0, 200).join("");
  const tail = Array.from(request.slice(-401)).slice(-200).join("");
  return { taskID, outcome, request: head + "…" + tail,
    fullRequest: { section: "request" } };
}

// The model can ask for a turn even when none of its text fits in the
// initial packet. Index by task and receipt, not words in the request.
// The exact observations stay in the session journal.
function indexTurn(turn: DisplayTurn, index: number) {
  const { operations, observations, delivered } = turn;
  const visits = delivered.flatMap(row => row.targetLabel && row.after != null
    ? [[row.after, row.targetLabel] as const] : []);
  const frames = observationIDs(turn);
  return { ...taskIndex(turn), taskID: turn.taskID ?? index + 1, operations,
    observations: series(observations, "observations", indexBytes),
    frames: series(frames, "screen", indexBytes),
    ...(visits.length && { visits: series(visits, "delivered", indexBytes) }) };
}

// The aggregate index is a window too. Many individually small entries
// must not force the next request to retransmit every note and visit.
// Retain the request's exact ends, stable task ID and section extents.
export function compactTasks(turns: readonly DisplayTurn[]) {
  const names = dialogueWindow(turns.map(turn => ({ speaker: "user" as const, message: turn.request })), false);
  return turns.map((turn, i) => {
    const name = names[i];
    const frames = observationIDs(turn);
    return { taskID: turn.taskID ?? i + 1, outcome: turn.outcome,
      request: "message" in name ? name.message : "",
      ...("excerpt" in name && { fullRequest: { section: "request" } }),
      ...(frames.length && { frames: { count: frames.length, first: frames[0], last: frames.at(-1) } }),
      ...(turn.delivered.length && { deliveries: turn.delivered.length }),
      ...(turn.observations.length && { notes: turn.observations.length }) };
  });
}

function taskWindow(turns: readonly DisplayTurn[], lightweight: boolean) {
  if (lightweight) return compactTasks(turns);
  const details = turns.map(indexTurn);
  return bytes(details) <= inlineActiveBytes ? details : compactTasks(turns);
}

export function displayContext(r: Request, continuing: boolean, showReplies = false) {
  const turns = r.displayTurns;
  const live = r.displayObservations;
  const all = r.displayReadings;
  const active = new Set(live ? observationIDs(live) : []);
  const earlier = all?.filter(row => !active.has(row.id));
  const historical = r.displayReview?.proposal.op === "history";
  const wording = historical && (showReplies || !!r.historyPage?.messageID);
  const indexed = !!turns?.length && (continuing || wording || r.evidenceSource === "live" ||
    !!r.historyPage || bytes([turns, earlier]) > inlineHistoryBytes);
  const history = continuing ? undefined : indexed && turns ? taskWindow(turns, wording) : turns;
  if (wording) return { history, indexed, readings: undefined, current: undefined };
  const recalled = r.displayRecall && new Set(r.displayRecall.map(frame => frame.id));
  let readings = recalled && (indexed || r.evidenceSource === "history") ? all?.filter(row => recalled.has(row.id)) :
    historical ? r.historyPage ? undefined : earlier :
    indexed || continuing ? all?.filter(row => active.has(row.id)) : all;
  let current = live;
  if (live && !r.displayReview && !recalled) {
    // A continuation is valid only after this provider has acknowledged
    // the preceding submission. Fresh wires receive a new checkpoint.
    if (continuing) {
      const last = [...active].at(-1);
      readings = readings?.filter(row => row.id === last);
      current = { before: live.before, delivered: live.delivered.slice(-1), views: live.views?.slice(-1) };
    } else if (readings?.length && bytes(readings) > inlineActiveBytes) {
      // Preserve whole frames. Keep the starting view and the most recent
      // changes. The active task has its own stable ID for additional reads.
      const initial = readings.find(row => row.id === live.before);
      const tail: PictureReading[] = [];
      let used = initial ? bytes(initial) : 0;
      for (const row of readings.slice().reverse()) {
        if (row === initial) continue;
        used += bytes(row);
        if (tail.length && used > inlineActiveBytes) break;
        tail.unshift(row);
      }
      readings = initial ? [initial, ...tail] : tail;
    }
  }
  if (current && !continuing && bytes(current) > inlineActiveBytes) {
    const { before, delivered, views } = current;
    return { history, readings: readings?.length ? readings : undefined,
      current: { before, delivered: delivered.slice(-8), views: views?.slice(-4),
        frames: series([...active], "screen"), totalDelivered: delivered.length }, indexed };
  }
  return { history, readings: readings?.length ? readings : undefined, current, indexed };
}
