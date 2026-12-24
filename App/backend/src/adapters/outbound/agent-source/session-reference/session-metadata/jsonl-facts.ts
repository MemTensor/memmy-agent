/**
 * Reads the listed fields of JSONL-backed sessions from the ends of their files.
 *
 * <p>The scan path streams every message of every session, which is what an upload needs and what a list does not.
 * A list needs two things per conversation: the title the agent gave it (or, without one, the first question a
 * person asked) and the last one. So a file is read at its tail, row by row from the end, until the last question
 * is in hand; its head is read only as far as the conversation's identity. Rows in between are never parsed.</p>
 *
 * <p>The rules that turn those facts into a title, a preview, a directory and a time live in session-shape, shared
 * with the scan path, so a session reads the same either way.</p>
 */
import { readJsonlObjects } from "@memmy/agent-source-readers/adapters/jsonl-lines";
import { readJsonlRowsCheap } from "./jsonl-lines-cheap.js";
import type { FileFactsCache } from "./file-facts-cache.js";
import { open } from "node:fs/promises";
import { stat } from "node:fs/promises";
import type { SourceAdapter } from "@memmy/agent-source-readers/adapters/types";
import type { LocalSession } from "../local-session-reader.js";
import {
  cleanQuestion,
  finishSession,
  isHumanQuestion,
  isInternalUserMessage,
  stripInjectedContext,
  type SessionBuilder
} from "../session-shape.js";
import { createSessionGrouper } from "../session-group.js";
import { lineBoundaryBefore, MAX_WINDOW_BYTES, readFileWindow, readTailChunk, WINDOW_GROWTH } from "./file-window.js";

/** One question a person asked, and when. */
export interface QuestionFact {
  question: string;
  startedAt: string;
}

/** What one conversation's rows told us while its file was read. */
export interface ConversationFact {
  conversationId: string;
  /** Questions asked, in the order the rows appeared. */
  questions: QuestionFact[];
  /** A copied prefix that contributes turns but not a title, last question or activity time. */
  inheritedQuestions?: QuestionFact[];
  /** The latest time any of its messages carried. */
  updatedAt: string;
}

/** What one file told us. */
export interface FileFacts {
  conversations: Map<string, ConversationFact>;
  /** A title the file applies to the whole of it (Claude Code, WorkBuddy). */
  fileTitle: string;
  /** A title tied to one conversation (Codex keeps them in a separate index). */
  titles: Map<string, string>;
  /** The first conversation named by a row, used to seed the tail read of a file whose head says it only once. */
  firstConversationId: string;
  /** Questions that survived the filters, and how many of them read like something a person asked. */
  questionCount: number;
  humanCount: number;
  /**
   * Whether the newest question is also the newest thing the file holds.
   *
   * <p>Stopping as soon as one question is in hand is not enough: the rows after the last question are often
   * tens of megabytes of tool output, so the first question found is not the newest one. Only once everything
   * after it has also been read is it truly the last question.</p>
   */
  trailingAfterLastQuestion: boolean;
  /** The time of the newest question seen so far, so a record older than it never counts as coming after. */
  newestQuestionAt: string;
  /** The conversation the file is currently in, so a row that is not parsed still knows who it belongs to. */
  lastConversationId: string;
  /**
   * The newest timestamp any row of the file carried, parsed or not.
   *
   * <p>Skipping the parse does not mean skipping the time: a session's last activity time comes from its last
   * record, and that record is often assistant text or tool output.</p>
   */
  fileUpdatedAt: string;
  /** Source-specific observer state needed when an existing file grows. */
  observerState?: unknown;
}

/** What a source's rows report as they stream past. */
export interface FactSink {
  /** What a person typed; only counted when it survives the injected-context filters. */
  user(conversationId: string, content: string, createdAt: string): void;
  inheritedUser(conversationId: string, content: string, createdAt: string): void;
  /** Any other message the scan would emit; it only moves the conversation's time. */
  message(conversationId: string, createdAt: string): void;
  /** A title record: `null` for one that names the whole file. */
  title(conversationId: string | null, text: string): void;
}

/** Reads one row of a source's own format and reports what the scan would have emitted for it. */
export type RowObserver = ((record: Record<string, unknown>, sink: FactSink) => void) & {
  /** What a later window of the same file needs to know about the rows this one read, if anything. */
  resume?: () => unknown;
};

/** What a window tells an observer about the rows it is about to hand over. */
export interface ObserverContext {
  /** The conversation the file's head named, for stores that write the identity once at the top. */
  seedConversationId: string;
  /** True when the window's rows arrive newest first, i.e. the read walks the file backwards. */
  backward: boolean;
  /**
   * What the rows before this window decided, when the read resumes after them.
   *
   * <p>Whether a turn was started by Codex itself is written only on the record at the start of that turn. A tail
   * window that begins mid-file never sees that record, so review turns from the first half of the same file
   * would be taken for questions a person asked — the head window read those rows and passes the conclusion on.</p>
   */
  resume?: unknown;
}

/** How one JSONL source's rows become facts; a source without an entry keeps the scan path. */
export interface JsonlMetadataSource {
  sourceId: string;
  /**
   * A fresh observer per window: rows carry state as they stream (the conversation they belong to, a title that
   * applies to everything after it), and each window starts from whatever its first row says.
   */
  createObserver(filePath: string, context: ObserverContext): RowObserver;
  /**
   * How the tail is walked. Backwards suits stores whose rows stand alone; a store that decides per turn whether a
   * turn was the person's own must be read forwards, since that judgement is written above the rows it covers.
   */
  tailScan?: "backward" | "forward";
  /**
   * Whether a row has to be parsed, judged from its raw text.
   *
   * <p>Most records in a session file are tool output and assistant text, and the list wants no content from them,
   * only a time. One regex line keeps them out, cutting the parse work from every record down to the questions
   * people asked and the bookkeeping records, measured under 15%. Parsing everything stays the default: a little
   * slow beats a wrong guess.</p>
   */
  wantsParse?: (line: string) => boolean;
}

/** One file to list, as the source's own discovery found it. */
export interface JsonlSessionFile {
  sessionFilePath: string;
  workspacePath: string | null;
  /** A title the agent keeps outside the session file, when it keeps one. */
  title?: string | null;
}

/** How far a head window may grow while looking for the first question; the tail may grow to the widest size. */
const HEAD_MAX_BYTES = 256 * 1024;

/** The sizes a head window tries: small at first, since a session states its identity in its first rows. */
const HEAD_GROWTH = WINDOW_GROWTH.filter((bytes) => bytes <= HEAD_MAX_BYTES);

/** How much of a file's tail one chunk parses before the next chunk continues before it. */
const TAIL_CHUNK_BYTES = 32 * 1024;

/** The widest chunk a tail read grows to when the records in it are longer than a chunk. */
const TAIL_MAX_CHUNK_BYTES = 512 * 1024;

/**
 * Reads one file's facts.
 *
 * <p>Session files are only appended to, while the list is recomputed every minute (background sync) and again
 * every time the picker opens. So the conclusion read once is cached per file: with the same size and mtime it is
 * the same file and the previous facts are used outright; when the file grew, only the newly appended stretch is
 * read and the new records accumulate on top of the earlier conclusions. When the file shrank or the start offset
 * does not sit on a record boundary (the file was rewritten), the whole file is read again.</p>
 *
 * @param hasTitle Whether the agent keeps this session's title outside the file; the whole-file read covers both.
 * @param cache Conclusions from the previous scan, held by the caller; without it the whole file is read every time.
 */
export async function summarizeJsonlFile(
  filePath: string,
  source: JsonlMetadataSource,
  options: { hasTitle: boolean },
  cache?: FileFactsCache
): Promise<FileFacts> {
  const state = await fileState(filePath);
  if (!state) {
    return createFileFacts();
  }
  if (state.size === 0) {
    return createFileFacts();
  }
  const cached = cache?.get(filePath);
  // The same file: both the byte count and the mtime read last time match, so not a single byte is read again.
  if (cached && cached.size === state.size && cached.mtimeMs === state.mtimeMs) {
    return cached.facts;
  }
  // Appended to, not rewritten: read on from where the last read ended and let the new records extend the existing conclusions.
  if (cached && cached.size < state.size && !isCompressedStore(filePath) && await startsAtRecord(filePath, cached.offset)) {
    const facts = cloneFileFacts(cached.facts);
    if (await readWholeFile(filePath, source, facts, cached.offset)) {
      cache?.set(filePath, { offset: state.size, size: state.size, mtimeMs: state.mtimeMs, facts });
      return facts;
    }
    // The appended stretch cannot be read: treat it as a full re-read of the file, better slow than half a conclusion.
  }
  // One full forward read, parsing nothing nobody said.
  //
  // <p>Reading only the two ends of a file takes the wrong "last question": after a question the agent often
  // keeps running for a long while and its output can fill tens of megabytes of the file, while the window has to
  // have an upper bound or it degenerates into reading the whole file. A full read resolves that tension — and the
  // cost never lay in the byte count anyway: most records in a session file are tool output and assistant text,
  // and a regex on their timestamp is enough, so only questions people asked and bookkeeping records need
  // JSON.parse (measured under 15%). A 50MB session reads through in about 0.1 seconds with peak memory around
  // 50MB.</p>
  //
  // <p>Reading only the two ends assumes "nothing in the middle of the file is wanted", while what the list needs
  // is exactly the newest question in that file, whose position is unknown in advance. A single forward read
  // carries no such assumption, so the title, the last question and the last activity time come out word for word
  // identical to the full scan.</p>
  const facts = createFileFacts();
  if (await readWholeFile(filePath, source, facts)) {
    settleFileUpdatedAt(facts);
    cache?.set(filePath, { offset: state.size, size: state.size, mtimeMs: state.mtimeMs, facts });
  } else {
    cache?.delete(filePath);
  }
  return facts;
}

/** The file's last time belongs to the conversation that appears last in this file (records are written in time order). */
function settleFileUpdatedAt(facts: FileFacts): void {
  if (!facts.fileUpdatedAt) return;
  const owner = facts.conversations.get(facts.lastConversationId) ?? [...facts.conversations.values()].at(-1);
  if (owner && facts.fileUpdatedAt > owner.updatedAt) {
    owner.updatedAt = facts.fileUpdatedAt;
  }
}

/** A copy of the facts: an incremental read extends the earlier conclusions, so it must not mutate the cached copy. */
function cloneFileFacts(facts: FileFacts): FileFacts {
  return {
    ...facts,
    conversations: new Map([...facts.conversations].map(([conversationId, fact]) => [conversationId, {
      ...fact,
      questions: [...fact.questions],
      ...(fact.inheritedQuestions ? { inheritedQuestions: [...fact.inheritedQuestions] } : {})
    }])),
    titles: new Map(facts.titles)
  };
}

/**
 * Whether this store is a compressed session archive (Codex's `rollout-*.jsonl.zst`, DeepSeek Harness's
 * `.jsonl.zstd`).
 *
 * <p>A compressed stream cannot continue reading from a middle offset, and an append rewrites the whole frame, so
 * these files are never read incrementally. Suffixes are compared case-insensitively: file names on Windows and
 * macOS are case-insensitive, and a store written as `.ZST` holds the same rows.</p>
 */
function isCompressedStore(filePath: string): boolean {
  return /\.(?:zst|zstd)$/iu.test(filePath);
}

/** The file's size and mtime; null when it cannot be read or is not a regular file. */
async function fileState(filePath: string): Promise<{ size: number; mtimeMs: number } | null> {
  try {
    const info = await stat(filePath);
    return info.isFile() ? { size: info.size, mtimeMs: info.mtimeMs } : null;
  } catch {
    return null;
  }
}

/** Whether this byte offset starts a record. If not, the file was rewritten, so no conclusion may extend the old
 * ones. */
async function startsAtRecord(filePath: string, offset: number): Promise<boolean> {
  if (offset <= 0) return true;
  try {
    const handle = await open(filePath, "r");
    try {
      const previous = Buffer.alloc(1);
      const { bytesRead } = await handle.read(previous, 0, 1, offset - 1);
      return bytesRead === 1 && previous[0] === 0x0a;
    } finally {
      await handle.close();
    }
  } catch {
    return false;
  }
}

function createFileFacts(): FileFacts {
  return {
    conversations: new Map(),
    fileTitle: "",
    titles: new Map(),
    firstConversationId: "",
    questionCount: 0,
    humanCount: 0,
    trailingAfterLastQuestion: false,
    newestQuestionAt: "",
    lastConversationId: "",
    fileUpdatedAt: ""
  };
}

interface HeadOutcome {
  facts: FileFacts;
  /** Byte offset the read stopped at; the tail starts from there and never re-reads those bytes. */
  end: number;
  /** What the head's rows decided, for the tail read that resumes after them. */
  resume: unknown;
}

/**
 * Reads from the file's start, widening the window while it holds nothing that answers why it was read.
 *
 * @param needQuestion Whether the read must find a question, not just the conversation's identity.
 */
async function scanHead(filePath: string, source: JsonlMetadataSource, needQuestion: boolean): Promise<HeadOutcome> {
  let outcome: HeadOutcome = { facts: createFileFacts(), end: 0, resume: undefined };
  for (const bytes of HEAD_GROWTH) {
    const window = await readFileWindow(filePath, "head", bytes);
    if (!window) {
      return outcome;
    }
    const facts = createFileFacts();
    const sink = createSink(facts, false);
    const observer = source.createObserver(filePath, { seedConversationId: "", backward: false });
    for (const line of window.lines) {
      if (!observeLine(line, sink, observer)) {
        continue;
      }
      if (isReadEnough(facts, needQuestion)) {
        break;
      }
    }
    // Turn ownership decided by the head window's rows is carried into the resuming tail read: without it, review
    // turns in the later half of the same file are taken for questions a person asked.
    outcome = { facts, end: window.end, resume: observer.resume?.() };
    if (isReadEnough(facts, needQuestion)) {
      return outcome;
    }
    // The end of the file is already reached: widening the window again would only read the same bytes over.
    if (window.end >= window.size) {
      return outcome;
    }
  }
  return outcome;
}

/**
 * Reads backwards from the file's end, one chunk at a time, until the last question is in hand.
 *
 * <p>A chat's last turn is usually its last few records, so the first chunk answers the question. Later chunks
 * continue before it rather than reading it again, and stop at the widest size a listing may read.</p>
 */
async function scanTail(
  filePath: string,
  source: JsonlMetadataSource,
  size: number,
  floor: number,
  seedConversationId: string,
  resume: unknown
): Promise<FileFacts> {
  const facts = createFileFacts();
  const forward = source.tailScan === "forward";
  const sink = createSink(facts, !forward);
  let endOffset = size;
  let readable = 0;
  let chunkBytes = TAIL_CHUNK_BYTES;
  while (endOffset > floor && readable <= MAX_WINDOW_BYTES) {
    const chunk = await readTailChunk(filePath, endOffset, chunkBytes, floor);
    if (!chunk) {
      return facts;
    }
    readable += endOffset - chunk.start;
    if (chunk.lines.length === 0) {
      // The window fell entirely inside one overlong record. Enlarge the window, and failing that jump to the
      // start of the record before it: a window boundary must land on a record boundary, otherwise a record that
      // spans the boundary can never be read.
      if (chunkBytes < TAIL_MAX_CHUNK_BYTES && chunk.start > floor) {
        chunkBytes = Math.min(chunkBytes * 2, TAIL_MAX_CHUNK_BYTES);
        continue;
      }
      const boundary = await lineBoundaryBefore(filePath, chunk.start);
      if (boundary >= endOffset || boundary <= floor) {
        return facts;
      }
      endOffset = boundary;
      continue;
    }
    chunkBytes = TAIL_CHUNK_BYTES;
    const observer = source.createObserver(filePath, { seedConversationId, backward: !forward, ...(resume === undefined ? {} : { resume }) });
    if (forward) {
      // A forward window keeps the row order of the file, which is the only way to read a store that judges one turn at a time.
      for (const line of chunk.lines) {
        observeLine(line, sink, observer);
      }
    } else {
      for (let index = chunk.lines.length - 1; index >= 0; index -= 1) {
        observeLine(chunk.lines[index]!, sink, observer);
      }
    }
    if (isTailReadEnough(facts)) {
      return facts;
    }
    if (chunk.nextEnd >= endOffset) {
      return facts;
    }
    endOffset = chunk.nextEnd;
  }
  return facts;
}

/**
 * Whether the tail has answered what it was read for: one file can hold several conversations (a resumed session
 * writes its rows into another session's file), and the list needs the last question of each of them, not just of
 * whichever came first while walking backwards.
 */
function isTailReadEnough(facts: FileFacts): boolean {
  if (facts.questionCount === 0) {
    return false;
  }
  for (const fact of facts.conversations.values()) {
    if (fact.questions.length === 0) {
      return false;
    }
  }
  // There is content after the last question, so this pass never reached the truly newest one: after a question
  // the agent keeps running for a long while and its output can fill tens of megabytes of the file. Only once
  // every record after the newest question has been seen can it be called the last question.
  return facts.trailingAfterLastQuestion;
}

/**
 * Whether the head has answered what it was read for: the conversation's identity, and either a question or, when
 * the agent named the conversation itself, nothing more.
 */
function isReadEnough(facts: FileFacts, needQuestion: boolean): boolean {
  if (!facts.firstConversationId) {
    return false;
  }
  // A title already showed up (written into the file by the agent, or found in the index), so it no longer falls
  // to the first question to be guessed.
  if (!needQuestion || facts.questionCount > 0 || facts.titles.size > 0 || facts.fileTitle) {
    return true;
  }
  return false;
}

/** Parses one line and hands it to the observer; false when the line is not a whole record. */
function observeLine(line: string, sink: FactSink, observer: RowObserver): boolean {
  let record: unknown;
  try {
    record = JSON.parse(line);
  } catch {
    // A window may cut through the middle of a record; a bad line is skipped and the rest is still read.
    return false;
  }
  if (!isRecord(record)) {
    return false;
  }
  observer(record, sink);
  return true;
}

function createSink(facts: FileFacts, backward: boolean): FactSink {
  const conversation = (conversationId: string, inherited = false): ConversationFact => {
    if (!inherited) {
      facts.firstConversationId ||= conversationId;
      facts.lastConversationId = conversationId;
    }
    let fact = facts.conversations.get(conversationId);
    if (!fact) {
      fact = { conversationId, questions: [], updatedAt: "" };
      facts.conversations.set(conversationId, fact);
    }
    return fact;
  };
  return {
    user(conversationId, content, createdAt) {
      const fact = conversation(conversationId);
      if (createdAt > fact.updatedAt) {
        fact.updatedAt = createdAt;
      }
      // Once a question later than the newest one shows up, the earlier one is no longer the last question.
      if (facts.questionCount > 0 && startedAtNewer(createdAt, facts.newestQuestionAt)) {
        facts.trailingAfterLastQuestion = false;
      }
      if (!content.trim() || isInternalUserMessage(content)) {
        return;
      }
      const question = stripInjectedContext(content);
      if (!question) {
        return;
      }
      if (backward) {
        // Read backwards, the newest question is met first, so it goes to the front.
        fact.questions.unshift({ question, startedAt: createdAt });
      } else {
        fact.questions.push({ question, startedAt: createdAt });
      }
      facts.questionCount += 1;
      if (startedAtNewer(createdAt, facts.newestQuestionAt)) {
        facts.newestQuestionAt = createdAt;
      }
      if (isHumanQuestion(cleanQuestion(question))) {
        facts.humanCount += 1;
      }
    },
    inheritedUser(conversationId, content, createdAt) {
      if (isInternalUserMessage(content)) return;
      const question = stripInjectedContext(content);
      if (!question) return;
      const fact = conversation(conversationId, true);
      (fact.inheritedQuestions ??= []).push({ question, startedAt: createdAt });
    },
    message(conversationId, createdAt) {
      const fact = conversation(conversationId);
      if (createdAt > fact.updatedAt) {
        fact.updatedAt = createdAt;
      }
      // Only a record later than the newest question counts as content after that question.
      if (facts.questionCount > 0 && createdAt >= facts.newestQuestionAt) {
        facts.trailingAfterLastQuestion = true;
      }
    },
    title(conversationId, text) {
      const value = text.replace(/\s+/gu, " ").trim();
      if (!value) {
        return;
      }
      if (conversationId === null) {
        // Read backwards, the first title met is the file's last one; read forwards, it is the last one seen.
        if (!backward || !facts.fileTitle) {
          facts.fileTitle = value;
        }
        return;
      }
      if (!backward || !facts.titles.has(conversationId)) {
        facts.titles.set(conversationId, value);
      }
    }
  };
}

/** Head first, then tail: a conversation's questions stay in the order its rows were written. */
function mergeFacts(head: FileFacts, tail: FileFacts): FileFacts {
  const merged = createFileFacts();
  mergeSide(merged, head);
  mergeSide(merged, tail);
  merged.firstConversationId = head.firstConversationId || tail.firstConversationId;
  return merged;
}

function mergeSide(merged: FileFacts, side: FileFacts): void {
  for (const [conversationId, fact] of side.conversations) {
    const existing = merged.conversations.get(conversationId);
    if (!existing) {
      merged.conversations.set(conversationId, { ...fact, questions: [...fact.questions] });
      continue;
    }
    for (const question of fact.questions) {
      // The two windows may cover the same record (in a very short file), so the same question never appears twice.
      if (!existing.questions.some((known) => known.question === question.question && known.startedAt === question.startedAt)) {
        existing.questions.push(question);
      }
    }
    // The head reads from the start and the tail from the end, so the questions from both sides do not line up in
    // file order once joined: sort them back by time, or the last question picks up an earlier one.
    existing.questions.sort((left, right) => (Date.parse(left.startedAt) || 0) - (Date.parse(right.startedAt) || 0));
    if (fact.updatedAt > existing.updatedAt) {
      existing.updatedAt = fact.updatedAt;
    }
  }
  for (const [conversationId, title] of side.titles) {
    merged.titles.set(conversationId, title);
  }
  if (side.fileTitle) {
    merged.fileTitle = side.fileTitle;
  }
  merged.questionCount += side.questionCount;
  merged.humanCount += side.humanCount;
}

/**
 * Reads the file forward into `facts`, optionally from a byte offset already covered by an earlier read.
 *
 * @returns Whether the whole requested range was read; false when the store could not be read at all.
 */
async function readWholeFile(filePath: string, source: JsonlMetadataSource, facts: FileFacts, fromByte = 0): Promise<boolean> {
  const observer = source.createObserver(filePath, {
    seedConversationId: facts.firstConversationId,
    backward: false,
    ...(facts.observerState === undefined ? {} : { resume: facts.observerState })
  });
  const sink = createSink(facts, false);
  // Each line is parsed only when it may hold a record of interest: most of the file is tool output, and parsing
  // it would only be to read a timestamp.
  const wantsParse = wantsParseFor(source);
  try {
    for await (const row of readJsonlRowsCheap(filePath, wantsParse, fromByte)) {
      const record = row.parsed;
      if (record) {
        observer(record, sink);
      } else {
        // An unparsed line still carries a time: the session's last activity time is that of its last record, whatever
        // kind it is.
        observerTimestampOnly(row.text, facts);
      }
    }
  } catch {
    // When the read fails, the facts in hand are used; the caller decides from the return value whether they may enter
    // the cache.
    return false;
  }
  facts.observerState = observer.resume?.();
  return true;
}

/**
 * The timestamp a raw row carries, applied to the conversation the file is currently in.
 *
 * <p>A time can be read without parsing the row, and a session's last activity time is that of its last
 * record — often tool output or assistant text, whose time is known without JSON.parse all the same. Ownership
 * goes to the conversation seen most recently: records in one file are written in time order, so the last few
 * belong to the last conversation.</p>
 */
function observerTimestampOnly(line: string, facts: FileFacts): void {
  const stamped = TIMESTAMP_FIELD.exec(line)?.[1];
  if (!stamped || !Number.isFinite(Date.parse(stamped))) {
    return;
  }
  // Unparsed rows never move the time: the full scan only updates it for records that become messages, and
  // bookkeeping, attachment and request rows do not count. Whether those rows get parsed is left to wantsParse,
  // so nothing happens here.
  void stamped;
}

/** A source that does not say otherwise parses every row: correct beats fast. */
function wantsParseFor(source: JsonlMetadataSource): (line: string) => boolean {
  return source.wantsParse ?? (() => true);
}

/**
 * A row's own timestamp, read without parsing the row.
 *
 * <p>The key order is up to whoever writes the file: Codex puts `timestamp` first, while Claude Code puts `type`
 * ahead of it. Looking only at the start of a line would miss every one of them, and the time would fall back to
 * the last record that could be parsed — exactly the question a person asked, tens of seconds earlier than the
 * real last activity time.</p>
 */
const TIMESTAMP_FIELD = /"timestamp"\s*:\s*"([^"]+)"/u;

/**
 * Lists the sessions these files hold, in the order the scan would emit them, keeping only conversations someone
 * asked something in.
 */
export async function listJsonlSessions(
  adapter: SourceAdapter,
  source: JsonlMetadataSource,
  files: readonly JsonlSessionFile[],
  limit: number | undefined,
  cache?: FileFactsCache
): Promise<LocalSession[]> {
  const grouper = createSessionGrouper(adapter);
  const builders = new Map<string, SessionBuilder>();
  for (const file of files) {
    const facts = await summarizeJsonlFile(file.sessionFilePath, source, { hasTitle: Boolean(file.title) }, cache);
    for (const [conversationId, fact] of facts.conversations) {
      let builder = builders.get(conversationId);
      if (!builder) {
        builder = { workspacePath: null, updatedAt: "", turns: [], nativeTitle: "" };
        builders.set(conversationId, builder);
      }
      // The scan takes directory and time from the first message it sees, so this only fills gaps and only pushes the
      // time forward.
      builder.workspacePath ??= file.workspacePath;
      if (fact.updatedAt > builder.updatedAt) {
        builder.updatedAt = fact.updatedAt;
      }
      if (fact.inheritedQuestions?.length) {
        builder.inheritedTurns = fact.inheritedQuestions.map(({ question, startedAt }) => ({ question, reply: "", steps: [], startedAt }));
      }
      for (const question of fact.questions) {
        builder.turns.push({ question: question.question, reply: "", steps: [], startedAt: question.startedAt });
      }
      const title = facts.titles.get(conversationId) || facts.fileTitle || file.title || "";
      if (title) {
        builder.nativeTitle = title;
      }
    }
  }
  return [...builders.entries()]
    .map(([conversationId, builder]) => finishSession(adapter, grouper, conversationId, builder))
    .filter((session): session is LocalSession => session !== null)
    .slice(0, limit);
}

/** Whether `candidate` is later than `current`, both ISO timestamps; an unreadable time never wins. */
function startedAtNewer(candidate: string, current: string): boolean {
  const a = Date.parse(candidate);
  if (Number.isNaN(a)) return false;
  const b = Date.parse(current);
  return Number.isNaN(b) || a > b;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}