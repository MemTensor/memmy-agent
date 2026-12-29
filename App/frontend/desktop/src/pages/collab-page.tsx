import { ArrowUpRight, BookOpen, ChevronDown, ChevronRight, ChevronsDownUp, ChevronsUpDown, Folder, Layers, LifeBuoy, Link2, Loader2, ListChecks, MoreHorizontal, PanelRight, PanelRightClose, Plug, Plus, Search, Settings, Trash2, UserPlus, Users, X } from "lucide-react";
import { memo, useCallback, useDeferredValue, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties, type ReactNode } from "react";
import { createPortal } from "react-dom";
import {
  cachedMembersSchema,
  cachedTaskPageSchema,
  createHttpCollabClient,
  DEFAULT_SESSIONS_PER_MEMBER,
  type AddedAgent,
  type AssistThread,
  type CollabAgentAccessView,
  type CollabClient,
  type CollabInstructionsHandover,
  type CollabKnowledgeView,
  type CollabLinks,
  type CollabProject,
  type CollabProjectSession,
  type CollabProjectTask,
  type CollabSessionPage,
  type CollabSessionTurn,
  type CollabSyncProgress,
  type CollabSyncResult,
  type LocalAgentSession,
  type LocalSessionGroup
} from "../api/collab-client.js";
import { boardCache, lostProjectAccess, type BoardCache } from "../app/collab-board-cache.js";
import { syncLinkedProjectMemory } from "../api/project-memory-links.js";
import {
  addCollabProject,
  consumeTaskPickerRequest,
  dismissCollabNotice,
  getCollabProjectsSnapshot,
  loadCollabProjects,
  markCollabProjectBound,
  removeCollabProject,
  replaceCollabProject,
  requestTaskPicker,
  selectCollabProject,
  sharedProjectFor,
  subscribeCollabProjects
} from "../app/collab-projects-store.js";
import {
  dispatchDemoGuide,
  getDemoGuideState,
  subscribeDemoGuide
} from "../app/collab-demo-guide-store.js";
import {
  consumeDemoGuideInvite,
  demoGuideInvitePending,
  subscribeDemoGuideInvite
} from "../app/collab-demo-guide-invite.js";
import { requestAssistAuthorization, requestAssistInboxRefresh } from "../app/collab-assist-refresh.js";
import type { MemmyAgentProject } from "../api/memmy-agent-client.js";
import { openAgentTaskInChat } from "../app/open-agent-task.js";
import { Memmy } from "../components/mascot/memmy.js";
import { CollabAgentChips } from "./collab-agent-chips.js";
import { sessionKeyToChatId } from "../api/memmy-agent-client.js";
import { agentActions, appActions } from "../state/app-actions.js";
import { agentChatScopeKey, shouldCreateNewAgentDraft } from "../state/agent-composer-state.js";
import type { AgentTaskView, ComposerMention } from "../state/agent-chat-slice.js";
import { useOptionalAppState, type AppStateContextValue } from "../state/app-state.js";
import { ApiRequestError } from "../api/http.js";
import { ProjectKnowledgeDialog } from "./collab-knowledge-dialog.js";
import {
  readProjectInstructions,
  saveProjectInstructions,
  type ProjectInstructions
} from "../api/projects-client.js";
import { useOptionalAgentRuntimeBridge } from "../app/agent-runtime-bridge.js";
import { formatWorkspacePath } from "../app/workspace-path.js";
import { useApiClients } from "../app/providers.js";
import { Button } from "../components/button.js";
import { ConfirmDialog } from "../components/confirm-dialog.js";
import { Modal } from "../components/modal.js";
import type { MessageKey, MessageValues } from "../i18n/messages.js";
import { useTranslation } from "../i18n/use-translation.js";
import { isComposingKeyboardEvent } from "../utils/keyboard.js";
import { AgentMessageContent, isLikelyExpensiveAgentMarkdown } from "./agent-message-content.js";
import { readableSummary, visibleQuestion, visibleReply } from "./collab-board-text.js";
import { agentSourceDisplayName, agentSourceLogoUrl } from "./agent-source-logos.js";
import { collabEnabledFor } from "../app/collab-mode.js";
import { CollabAgentConnectDialog } from "./collab-agent-connect-dialog.js";
import { buildCollabAgentConnectPrompt, resolveCollabConnectProjectId } from "./collab-agent-connect-prompt.js";
import { writePendingFirstEncounterTaskLaunch } from "./first-encounter-task-launch.js";
import { AppFrame } from "./app-frame.js";
import { memberColor } from "./collab-member-color.js";
import { MEMBER_REQUESTS_POLL_MS, ProjectMembersDialog } from "./collab-members-dialog.js";
import styles from "./collab-page.module.css";
import { CollabOverview } from "./collab-overview.js";
import overviewStyles from "./collab-overview.module.css";
import { consumeAssistFocus, getAssistFocus, subscribeAssistFocus } from "../app/collab-assist-focus.js";
import { CollabAssistConversation } from "./collab-assist-conversation.js";
import { CollabConversationBody } from "./collab-conversation-body.js";
import { READER_PANEL_WIDTH_STORAGE_KEY, useReaderPanelWidth } from "./collab-reader-resize.js";
import { CollabAssistProjectSettings } from "./collab-assist-settings.js";
import { InfoHint } from "./collab-info-hint.js";
import { CollabProjectGuide } from "./collab-project-guide.js";
import { assistAgentName, assistIsOpen, assistStatusKey } from "./collab-assist-view.js";

export { memberColor };

/** How long a one-off notice stays (for example after the sharing scope is saved): the copy is short and the time is enough to read it. */
const TOAST_MS = 3_000;
/**
 * How many rows each member section shows at first.
 * A section keeps at most the number of tasks that member shared (the cloud caps it, 100 by default); five is only
 * a start, so first see clearly who is doing what, then expand the section when needed.
 */
const MEMBER_GROUP_ROWS = 5;
/** How many more rows one section loads per click, from that member's own next page. */
const MEMBER_GROUP_STEP = 10;
/**
 * Members carried by the first window. The board pages by member, not by task: fifty members with five rows each
 * are at most 250 summaries, where the old list pulled every task of the project (500 of them) in one request.
 */
const MEMBER_WINDOW_ROWS = 50;
/** How many more members one "show other members' tasks" click loads, again five rows each. */
const MEMBER_WINDOW_STEP = 10;
/**
 * Past this many loaded members the poll keeps re-reading the first window only.
 * Otherwise expanding towards hundreds of members would make every five seconds fetch the whole board again, which
 * is the cost this paging was meant to remove.
 */
const POLLED_MEMBER_LIMIT = 100;
/**
 * Number of turns the reader panel renders synchronously on its first screen; later turns are placeholders first and expand when scrolled near.
 * The same reasoning as the immediate render count on the chat page: the turns inside the panel's height must have content right away.
 */
const READER_IMMEDIATE_TURNS = 4;
/** Start delay and increment for revealing the following turns: they land in idle slots so work in progress is not disturbed. */
const READER_DEFERRED_REVEAL_START_MS = 120;
const READER_DEFERRED_REVEAL_STEP_MS = 80;
/** How long the one-off notice at the top of the board stays. */
const BOARD_NOTICE_MS = 6_000;
/**
 * When the board is narrower than this, project settings no longer take a column.
 * Matches `@container collab-board (max-width: 859px)` in collab-page.module.css.
 */
const NARROW_BOARD_PX = 860;

/** The upload counter comes from the local backend. The cloud list can be refreshed less often. */
const PROGRESS_POLL_MS = 400;
const UPLOADING_LIST_POLL_MS = 1_200;
/** Refresh interval while the board is open: when another member links a session it shows without changing any filter. */
const BOARD_POLL_MS = 5_000;
const MAX_PROJECT_NAME_CHARS = 20;
const MAX_LOCAL_SESSIONS = 500;
const EMPTY_LINKS: CollabLinks = { groups: [], sessions: [] };
/** Empty value before instructions have been set, shared by the board and the dialog. */
const EMPTY_PROJECT_INSTRUCTIONS: ProjectInstructions = {
  text: "",
  origin: null,
  cloudProjectId: null,
  updatedAt: null
};
/**
 * The board is grouped by member: one section for you and one for each other member. Task rows no longer carry a nickname, since every row in a section belongs to the same member.
 * Nickname rather than userId is the key, the same convention as avatar color (`memberColor`): one name has the same color in a section header and in the @ menu.
 */
interface MemberGroup {
  /** `me`, `member:<account id>`, or `member-name:<nickname>` for old responses without an account id. */
  key: string;
  /** Name written in the section header; it is not an identity. */
  name: string;
  mine: boolean;
  userId: string | null;
  /** An ID-less task cannot be assigned to one of several members with the same nickname. */
  nameIsAmbiguous?: boolean;
  sessions: CollabProjectSession[];
  /** Most recent activity of this section: members are ordered by it when the board first opens. */
  latestAt: string;
}

/** Descending by recency: the cloud does not guarantee an order, so each section sorts once itself. */
function byRecentActivity(left: CollabProjectSession, right: CollabProjectSession): number {
  return (right.lastActiveAt ?? "").localeCompare(left.lastActiveAt ?? "");
}

/** A member on the board: one entry from the project member list. Someone invited who has not shared any task still gets a section, so sections cannot be derived from tasks alone. */
interface BoardMember {
  userId: string;
  name: string;
  mine: boolean;
  /** Fallback for backends whose session responses do not yet carry assist receivers. */
  acceptAssist: boolean;
}

/** Keep the old array while the member list is unchanged, so the board does not redraw on every poll. */
function sameMembers(left: readonly BoardMember[], right: readonly BoardMember[]): boolean {
  return left.length === right.length
    && left.every((member, index) => member.userId === right[index]?.userId && member.name === right[index]?.name
      && member.mine === right[index]?.mine && member.acceptAssist === right[index]?.acceptAssist);
}

/** Group by account ID and add empty sections only for members in the loaded window. */
function groupByMember(
  sessions: readonly CollabProjectSession[],
  roster: readonly BoardMember[],
  visibleMembers: readonly BoardMember[]
): MemberGroup[] {
  const rosterById = new Map(roster.map((member) => [member.userId, member]));
  const myMember = roster.find((member) => member.mine);
  const idsByName = new Map<string, string | null>();
  function remember(name: string, id: string) {
    const previous = idsByName.get(name);
    if (previous !== id) idsByName.set(name, previous === undefined ? id : null);
  }
  // Only old sessions lack an ID. Resolve their nickname only when all known accounts with that name agree.
  for (const member of roster) if (!member.mine) remember(member.name, member.userId);
  for (const session of sessions) {
    if (!session.mine && session.memberId) remember(session.memberName || "", session.memberId);
  }

  const groups = new Map<string, MemberGroup>();
  for (const session of sessions) {
    const name = session.memberName || "";
    const legacyId = idsByName.get(name);
    const userId = session.mine ? myMember?.userId ?? session.memberId ?? null : session.memberId || legacyId || null;
    const key = session.mine ? "me" : userId ? `member:${userId}` : `member-name:${name}`;
    const group = groups.get(key);
    if (group) {
      group.sessions.push(session);
      if (group.mine && !group.userId) group.userId = userId;
    } else {
      groups.set(key, {
        key, name, mine: session.mine, userId,
        nameIsAmbiguous: userId === null && legacyId === null,
        sessions: [session], latestAt: ""
      });
    }
  }
  for (const member of visibleMembers) {
    const key = member.mine ? "me" : `member:${member.userId}`;
    if (!groups.has(key)) {
      groups.set(key, { key, name: member.name, mine: member.mine, userId: member.userId, sessions: [], latestAt: "" });
    }
  }
  for (const group of groups.values()) {
    group.sessions.sort(byRecentActivity);
    const latest = group.sessions[0];
    if (!latest) continue;
    const member = group.userId ? rosterById.get(group.userId) : undefined;
    group.name = member?.name || latest.memberName || "";
    group.latestAt = latest.lastActiveAt ?? "";
  }
  return [...groups.values()];
}

type AssistReceivers = NonNullable<CollabProject["assistReceivers"]>;

function assistReceiverForGroup(
  group: MemberGroup,
  sessionReceivers: AssistReceivers | undefined,
  roster: readonly BoardMember[],
  projectReceivers: AssistReceivers | undefined
): AssistReceivers[number] | null {
  if (group.mine || group.nameIsAmbiguous) return null;
  // A session response is authoritative, including an empty array. Consult the roster only on older backends.
  if (sessionReceivers === undefined && group.userId) {
    const member = roster.find((member) => member.userId === group.userId);
    if (member?.acceptAssist !== undefined) return member.acceptAssist ? member : null;
  }
  const receivers = sessionReceivers ?? projectReceivers ?? [];
  if (group.userId) return receivers.find((member) => !member.mine && member.userId === group.userId) ?? null;
  if (!group.name) return null;
  const matches = receivers.filter((member) => !member.mine && member.name === group.name);
  return matches.length === 1 ? matches[0]! : null;
}

/**
 * The board has a single list: the tasks a project shares. Assist does not open a place of its own on the board; requests start on member section headers and history lives in project settings.
 */

/** Keep the original array while the content is unchanged, so the board need not redraw on every 5 second poll. */
function sameAssistThreads(left: readonly AssistThread[], right: readonly AssistThread[]): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

const NO_ASSIST_THREADS: AssistThread[] = [];
const NO_ASSIST_LIMIT: { maxThreads: number | null; prunedAt: string | null } = { maxThreads: null, prunedAt: null };

/** Assists that were never executed: every request was denied, withdrawn or expired, so only a request row remains. */
export function assistNeverRan(thread: AssistThread): boolean {
  return thread.requests.length > 0
    && thread.requests.every((request) => request.status === "rejected" || request.status === "cancelled" || request.status === "expired");
}

/** Assists waiting on you: you are the executor, the latest request is waiting for your confirmation, or is waiting for a grant while none is in effect. */
export function assistWaitsForMe(thread: AssistThread): boolean {
  if (!thread.executor.mine) return false;
  if (thread.status === "confirm") return true;
  return thread.status === "pending" && !thread.requests[0]?.autoRun;
}

/** One task row: assist is no longer listed on the board, so only tasks remain here. */
type BoardRow = { kind: "session"; at: string; session: CollabProjectSession };

/** How an agent organizes its sessions, which names the groups in the picker. */
export type GroupingKind = "directory" | "project" | "workspace" | "workbuddy";

export function groupingKind(sourceId: string): GroupingKind {
  if (sourceId === "codex") return "project";
  if (sourceId === "cursor") return "workspace";
  if (sourceId === "workbuddy") return "workbuddy";
  return "directory";
}

/** The name the person typed. Built-in agents keep their product name; an internal id is never shown. */
export function pickerAgentName(agent: { sourceId: string; name: string }): string {
  const typed = agent.name.trim();
  const known = agentSourceDisplayName(agent.sourceId);
  if (typed && known === agent.sourceId.trim()) return typed;
  return known || typed;
}

/** A group in the picker with the sessions of it that match the search. */
export interface SessionGroupView {
  group: LocalSessionGroup;
  sessions: LocalAgentSession[];
}

/**
 * One agent's sessions in its groups, the most recently active group first, plus those outside every group.
 * A search keeps sessions matching every keyword, and every session of a group whose name matches.
 */
export function groupAgentSessions(sessions: readonly LocalAgentSession[], sourceId: string, query: string): { groups: SessionGroupView[]; ungrouped: LocalAgentSession[] } {
  const keywords = query.toLowerCase().split(/\s+/u).filter(Boolean);
  const matches = (value: string) => keywords.every((keyword) => value.toLowerCase().includes(keyword));
  const groups = new Map<string, SessionGroupView>();
  const ungrouped: LocalAgentSession[] = [];
  const ordered = sessions
    .filter((session) => session.sourceId === sourceId)
    .sort((left, right) => Date.parse(right.updatedAt || "0") - Date.parse(left.updatedAt || "0"));
  for (const session of ordered) {
    const hit = matches(`${session.title}\n${session.lastQuestion}`);
    if (!session.group) {
      if (hit) ungrouped.push(session);
      continue;
    }
    if (!hit && !matches(session.group.label)) continue;
    const view = groups.get(session.group.id) ?? { group: session.group, sessions: [] };
    view.sessions.push(session);
    groups.set(session.group.id, view);
  }
  return { groups: [...groups.values()], ungrouped };
}

function findGroupLink(links: CollabLinks, sourceId: string, groupId: string) {
  return links.groups.find((link) => link.sourceId === sourceId && link.groupId === groupId);
}

/** Whether the picker shows a session as checked: covered by its whole group and not excluded, or linked on its own. */
export function isSessionChecked(links: CollabLinks, session: LocalAgentSession): boolean {
  const group = session.group ? findGroupLink(links, session.sourceId, session.group.id) : undefined;
  if (group && !group.excluded.includes(session.conversationId)) return true;
  return links.sessions.some((link) => localSessionKey(link) === localSessionKey(session));
}

/** A linked whole group with exclusions is mixed; independent session selections are mixed too. */
export function groupCheckState(links: CollabLinks, sourceId: string, view: SessionGroupView): "checked" | "mixed" | "unchecked" {
  const group = findGroupLink(links, sourceId, view.group.id);
  if (group) return group.excluded.length ? "mixed" : "checked";
  return view.sessions.some((session) => isSessionChecked(links, session)) ? "mixed" : "unchecked";
}

/** Individual links survive a move out of a linked group. Unchecking the entire group clears its visible members. */
export function toggleGroupLink(links: CollabLinks, sourceId: string, view: SessionGroupView): CollabLinks {
  const group = findGroupLink(links, sourceId, view.group.id);
  if (group?.excluded.length) {
    // A mixed checkbox selects the entire group on click, just like a partially selected group of sessions.
    return { ...links, groups: links.groups.map((link) => link === group ? { ...link, excluded: [] } : link) };
  }
  if (group) {
    const inGroup = new Set(view.sessions.map(localSessionKey));
    const sessions = links.sessions.filter((link) => !inGroup.has(localSessionKey(link)));
    return { groups: links.groups.filter((link) => !(link.sourceId === sourceId && link.groupId === view.group.id)), sessions };
  }
  return { ...links, groups: [...links.groups, { sourceId, groupId: view.group.id, excluded: [] }] };
}

/** Inside a linked group a session is excluded or included again; elsewhere it is linked on its own. */
export function toggleSessionLink(links: CollabLinks, session: LocalAgentSession): CollabLinks {
  const group = session.group ? findGroupLink(links, session.sourceId, session.group.id) : undefined;
  const key = localSessionKey(session);
  if (group) {
    const excluded = group.excluded.filter((id) => id !== session.conversationId);
    if (isSessionChecked(links, session)) excluded.push(session.conversationId);
    return {
      sessions: links.sessions.filter(link => localSessionKey(link) !== key),
      groups: links.groups.map((link) => (link === group ? { ...group, excluded } : link))
    };
  }
  const linked = links.sessions.some((link) => localSessionKey(link) === key);
  return {
    ...links,
    sessions: linked
      ? links.sessions.filter((link) => localSessionKey(link) !== key)
      : [...links.sessions, { sourceId: session.sourceId, conversationId: session.conversationId }]
  };
}

function linksEqual(left: CollabLinks, right: CollabLinks): boolean {
  const canonical = (links: CollabLinks) => JSON.stringify({
    groups: links.groups.map(({ sourceId, groupId, excluded }) => [sourceId, groupId, [...excluded].sort()] as const)
      .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))),
    sessions: links.sessions.map(({ sourceId, conversationId }) => [sourceId, conversationId] as const)
      .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)))
  });
  return canonical(left) === canonical(right);
}

export function agentHasLinks(links: CollabLinks, sourceId: string): boolean {
  return links.groups.some((link) => link.sourceId === sourceId) || links.sessions.some((link) => link.sourceId === sourceId);
}

/** Month/day hour:minute, or empty when the time is unknown. */
export function formatSessionTime(value: string | null): string {
  if (!value) return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  const pad = (number: number) => String(number).padStart(2, "0");
  return `${date.getMonth() + 1}/${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** The buckets the task list splits its rows into, newest first. */
export type TaskDayGroup = "today" | "yesterday" | "week" | "earlier";

const DAY_MS = 86_400_000;

/** Midnight of the day the moment falls on, in this computer's time zone. */
function startOfLocalDay(moment: Date): number {
  return new Date(moment.getFullYear(), moment.getMonth(), moment.getDate()).getTime();
}

/** Monday of the week the moment falls in: "this week" starts there, as the list calls it. */
function startOfLocalWeek(moment: Date): number {
  const start = new Date(moment.getFullYear(), moment.getMonth(), moment.getDate());
  start.setDate(start.getDate() - ((start.getDay() + 6) % 7));
  return start.getTime();
}

/** Which day the row belongs to: today, yesterday, earlier this week, or older. */
export function taskDayGroup(value: string | null, now: Date = new Date()): TaskDayGroup {
  const time = value ? Date.parse(value) : NaN;
  // A row with no usable time is grouped last rather than at the top, where it would look newest.
  if (!Number.isFinite(time)) return "earlier";
  const days = Math.round((startOfLocalDay(now) - startOfLocalDay(new Date(time))) / DAY_MS);
  if (days <= 0) return "today";
  if (days === 1) return "yesterday";
  return time >= startOfLocalWeek(now) ? "week" : "earlier";
}

/** What a row shows on the right of its title: the hour today, the day before yesterday, the date after that. */
export type TaskStamp =
  | { kind: "time"; text: string }
  | { kind: "yesterday" }
  | { kind: "date"; month: number; day: number };

export function taskStamp(value: string | null, now: Date = new Date()): TaskStamp | null {
  if (!value) return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  const group = taskDayGroup(value, now);
  if (group === "today") {
    const pad = (number: number) => String(number).padStart(2, "0");
    return { kind: "time", text: `${pad(date.getHours())}:${pad(date.getMinutes())}` };
  }
  if (group === "yesterday") return { kind: "yesterday" };
  return { kind: "date", month: date.getMonth() + 1, day: date.getDate() };
}

/** The stamp in the current language: 14:32, yesterday, or 26 October. */
export function stampLabel(stamp: TaskStamp | null, t: (key: MessageKey, values?: MessageValues) => string): string {
  if (!stamp) return "";
  if (stamp.kind === "time") return stamp.text;
  if (stamp.kind === "yesterday") return t("collab.sessions.stamp.yesterday");
  return t("collab.sessions.stamp.date", { month: stamp.month, day: stamp.day });
}

/** Key that identifies a local session across agents. */
export function localSessionKey(session: { sourceId: string; conversationId: string }): string {
  return `${session.sourceId}\u0000${session.conversationId}`;
}

/** The fields the session row actually uses: when they are equal nothing changes on screen. */
function sessionSignature(session: CollabProjectSession): string {
  return [
    session.id,
    session.title,
    session.lastQuestion,
    session.memberName,
    session.memberId ?? "",
    session.mine ? "1" : "0",
    session.source,
    String(session.turnCount),
    session.lastActiveAt ?? "",
    session.conversationId ?? "",
    session.link,
    session.shareText
  ].join("\u0000");
}

/**
 * The cloud returns a new object every time and writing it back would make the board redraw for nothing. When the content matches, the return value tells the caller not to write.
 * Only the fields actually used on screen are compared, which is enough and cheaper than comparing whole JSON strings.
 */
function sameSessionPage(current: CollabSessionPage | null, next: CollabSessionPage): boolean {
  if (!current || current.project.id !== next.project.id || current.total !== next.total
    || current.membersTotal !== next.membersTotal
    || current.sessionsPerMember !== next.sessionsPerMember) return false;
  // A receiver can change without any task or count changing. Missing and empty have different meanings.
  const before = current.project.assistReceivers;
  const after = next.project.assistReceivers;
  if (before !== after && (!before || !after || before.length !== after.length
    || before.some((member, index) => member.userId !== after[index]?.userId
      || member.name !== after[index]?.name || member.mine !== after[index]?.mine))) return false;
  // The first five rows can stay the same while older tasks arrive and change the member's total.
  const currentCounts = Object.entries(current.memberCounts ?? {});
  const nextCounts = next.memberCounts ?? {};
  if (currentCounts.length !== Object.keys(nextCounts).length
    || currentCounts.some(([memberId, count]) => nextCounts[memberId] !== count)) return false;
  if (current.sessions.length !== next.sessions.length) return false;
  for (let index = 0; index < current.sessions.length; index += 1) {
    const left = current.sessions[index];
    const right = next.sessions[index];
    if (!left || !right || sessionSignature(left) !== sessionSignature(right)) return false;
  }
  return true;
}

function cachedPage(cache: BoardCache | undefined, project: CollabProject | null): CollabSessionPage | null {
  if (!cache || !project) return null;
  if (cache.page) return cache.page;
  const saved = cache.read("tasks", (raw) => cachedTaskPageSchema.parse(raw));
  if (!saved || saved.sessions.some((row) => row.projectId !== project.id)) return null;
  return { ...saved, project };
}

function savePage(cache: BoardCache, page: CollabSessionPage) {
  if (cache.controller.signal.aborted || sameSessionPage(cache.page ?? null, page)) return;
  cache.page = page;
  if (!cache.persistent) return;
  // Keep task cards only, never project instructions, search results, or conversation turns.
  const { project: _project, sessions, ...counts } = page;
  cache.write("tasks", { ...counts, sessions: sessions.map((row) => ({
    ...row, lastQuestion: readableSummary(row.lastQuestion).slice(0, 240)
  })) });
}

/** Upload progress works the same way: when the four numbers are unchanged the progress bar need not be redrawn. */
function sameSyncProgress(current: CollabSyncProgress | null, next: CollabSyncProgress | null): boolean {
  if (current === next) return true;
  if (!current || !next) return false;
  return current.running === next.running
    && current.total === next.total
    && current.completed === next.completed
    && current.failed === next.failed;
}

/**
 * Rows arriving from several windows (first window, extra member windows, a section's own rows), deduplicated by id.
 * The first occurrence wins, so the freshest read of a task is kept instead of the copy a poll already had.
 */
function mergeLoadedSessions(windows: readonly (readonly CollabProjectSession[])[]): CollabProjectSession[] {
  const byId = new Map<string, CollabProjectSession>();
  for (const window of windows) for (const session of window) if (!byId.has(session.id)) byId.set(session.id, session);
  return [...byId.values()];
}

/**
 * How many members the poll re-reads: everything loaded so far, until that would exceed {@link POLLED_MEMBER_LIMIT}.
 * Past that the poll settles for the first window, so expanding towards hundreds of members does not turn every
 * five seconds into a full board read.
 */
function polledMembers(loaded: number): number {
  return loaded > 0 && loaded <= POLLED_MEMBER_LIMIT ? loaded : MEMBER_WINDOW_ROWS;
}

/** Empty value constant: the wrapper reads global state every time, and a freshly built empty array would drop the memo. */
const NO_PROJECTS: MemmyAgentProject[] = [];
const NO_TASKS: AgentTaskView[] = [];
const NO_SESSIONS: CollabProjectSession[] = [];
/** Rows and counts of the member windows loaded beyond the first one; how many that is lives in `loadedMembers`. */
interface ExtraMembers {
  sessions: CollabProjectSession[];
  counts: Record<string, number>;
}
const EMPTY_EXTRA_MEMBERS: ExtraMembers = { sessions: [], counts: {} };
interface SessionDeletion {
  ids: ReadonlySet<string>;
  memberTotal: number | null;
}
/** Empty list before any other Agent is linked: a constant empty array that does not drop the board's memo. */
const NO_ADDED_AGENTS: AddedAgent[] = [];

/**
 * The page entry: reads the two lists from app state and hands them to the board.
 * The board uses only these two pieces of data. Every change in the rest of the global state (message stream, connection state, UI switches) replaces the context
 * value, so the board that does the real work is memoized: while a task streams in the background it must not redraw for every event.
 */
export function CollabPage() {
  // The board uses only these two pieces of data. Every change in the rest of the global state (message stream, connection state, UI switches) replaces the context
  // value, so the board that does the real work must be memoized: while a task streams in the background it must not redraw for every event.
  const appState = useOptionalAppState();
  const projects = appState?.state.agent.projects ?? NO_PROJECTS;
  const tasks = appState?.state.agent.tasks ?? NO_TASKS;
  /** API Key mode has no cloud account: the board shows only local projects and tasks, does not read the shared list, and shows no members or sharing entry. */
  const collabEnabled = collabEnabledFor(appState?.state.bootstrap?.app.userMode)
    && (!appState?.state.account || !!appState.state.account.userId);
  const account = appState?.state.account?.userId ?? "";
  // The dispatch reference is stable, so passing it down as a prop does not drop the memo.
  const dispatch = appState?.dispatch ?? null;
  // The latest agent state is read through a ref: putting it in the dependencies would replace the callback every time and make the board redraw with every streaming output in the background.
  const agentRef = useRef(appState?.state.agent ?? null);
  agentRef.current = appState?.state.agent ?? null;
  /**
   * Continue a task: open a new task under the same project and carry the continued task into it as a reference.
   * The steps match the "+" in the sidebar (create the draft, set the project goal, switch to the chat page), only with an extra reference fragment;
   * the reference reuses the same storage as @ references, so once it lands it is a removable reference and the user states what to continue.
   */
  const onContinueTask = useCallback((projectId: string, mention: ComposerMention | null) => {
    const agent = agentRef.current;
    if (!dispatch || !agent) return;
    const createsDraft = shouldCreateNewAgentDraft(agent);
    const nextRequestId = createsDraft ? agent.newChatRequestId + 1 : agent.newChatRequestId;
    const scopeKey = agentChatScopeKey(null, nextRequestId);
    if (createsDraft) {
      dispatch(agentActions.newChatRequested());
    } else if (!agent.blankDraftActive) {
      dispatch(agentActions.blankDraftReopened());
    }
    dispatch(agentActions.draftTargetUpdated(scopeKey, { kind: "project", projectId }));
    if (mention) {
      const existing = agent.composerMentionsByScope[scopeKey] ?? [];
      if (!existing.some((item) => item.id === mention.id)) {
        dispatch(agentActions.composerMentionsUpdated(scopeKey, [...existing, mention]));
      }
    }
    dispatch(appActions.navigate("/main"));
  }, [dispatch]);
  /**
   * Ask a member to assist: the same draft path as "continue task", only with an assist target added.
   * Clicking the avatar means "ask her this time", so no confirmation page sits in between; the chip at the bottom left of the composer can be removed, and removing it falls back to Memmy itself.
   */
  const onAskMember = useCallback((projectId: string, member: { userId: string; name: string; projectName: string }) => {
    const agent = agentRef.current;
    if (!dispatch || !agent) return;
    const createsDraft = shouldCreateNewAgentDraft(agent);
    const nextRequestId = createsDraft ? agent.newChatRequestId + 1 : agent.newChatRequestId;
    const scopeKey = agentChatScopeKey(null, nextRequestId);
    if (createsDraft) {
      dispatch(agentActions.newChatRequested());
    } else if (!agent.blankDraftActive) {
      dispatch(agentActions.blankDraftReopened());
    }
    dispatch(agentActions.draftTargetUpdated(scopeKey, { kind: "project", projectId }));
    dispatch(agentActions.assistTargetUpdated(scopeKey, member));
    dispatch(appActions.navigate("/main"));
  }, [dispatch]);
  return (
    <CollabBoard
      key={account}
      account={account}
      dispatch={dispatch}
      projects={projects}
      tasks={tasks}
      collabEnabled={collabEnabled}
      onContinueTask={onContinueTask}
      onAskMember={onAskMember}
    />
  );
}

/**
 * The board of one project: its header and the session list. A project is local; when its sharing switch is on,
 * the sessions come from the cloud and the list also carries members and references.
 */
const CollabBoard = memo(function CollabBoard(props: {
  account: string;
  dispatch: AppStateContextValue["dispatch"] | null;
  projects: MemmyAgentProject[];
  tasks: AgentTaskView[];
  /** False in API Key mode: this machine has no collaboration projects, so the board works with local projects only. */
  collabEnabled: boolean;
  /** Open a new task under a project and carry the reference; an empty reference makes it an ordinary "create task in this project". */
  onContinueTask: (projectId: string, mention: ComposerMention | null) => void;
  /** Ask a member to assist: open a new task and carry this member into the composer as the assist target. */
  onAskMember: (projectId: string, member: { userId: string; name: string; projectName: string }) => void;
}) {
  const { dispatch, projects, tasks, collabEnabled, onContinueTask, onAskMember } = props;
  const { clients } = useApiClients();
  const { t } = useTranslation();
  const collab = useMemo(() => (clients ? createHttpCollabClient(clients.runtimeConfig) : null), [clients]);
  const snapshot = useSyncExternalStore(subscribeCollabProjects, getCollabProjectsSnapshot, getCollabProjectsSnapshot);
  /** Guide: the demo is pinned on this project right now, so the project name, the reader panel and project settings all give way to it. */
  const demoGuide = useSyncExternalStore(subscribeDemoGuide, getDemoGuideState, getDemoGuideState);
  const demoInvitePending = useSyncExternalStore(subscribeDemoGuideInvite, demoGuideInvitePending, demoGuideInvitePending);
  // The board belongs to a project on this computer. Sharing only adds a cloud record to it.
  const project = projects.find((candidate) => candidate.id === snapshot.selectedId)
    ?? projects[0]
    ?? null;
  useEffect(() => {
    // A reload, or a project opened from a link, has no selection yet: the first project keeps the board usable.
    if (project && snapshot.selectedId !== project.id) selectCollabProject(project.id);
  }, [project, snapshot.selectedId]);
  // In local mode the shared list is not loaded: even if the record of a previous sign-in is still in memory, it is ignored here.
  const shared = collabEnabled ? sharedProjectFor(snapshot.projects, project?.id) : null;
  const sharedId = shared?.id ?? null;
  const cache = sharedId ? boardCache(props.account, sharedId) : undefined;
  const [page, setPage] = useState<CollabSessionPage | null>(null);
  /**
   * How many tasks each member can share within one project, sent down by the cloud with the list (`collab.limits.sessions-per-member`, 100 by default).
   * The page does not hardcode the number: after a quota change in Nacos the selection hint and the upload cut follow immediately, and an older backend without the field uses the default.
   */
  const sessionsPerMember = page?.sessionsPerMember ?? DEFAULT_SESSIONS_PER_MEMBER;
  /**
   * How many rows each section shows beyond the default {@link MEMBER_GROUP_ROWS}, adding {@link MEMBER_GROUP_STEP} per click.
   * `collapsedGroups` collapses a whole section down to its header. Both are keyed by section key and cleared when the project changes.
   */
  const [revealedRows, setRevealedRows] = useState<Map<string, number>>(new Map());
  const [collapsedGroups, setCollapsedGroups] = useState<Set<string>>(new Set());
  /**
   * The member windows loaded beyond the first one.
   * "Show other members' tasks" appends one small window at a time instead of re-reading the whole board: the point
   * of paging by member is that opening the board never pulls every task of the project.
   */
  const [extraMembers, setExtraMembers] = useState<ExtraMembers>(EMPTY_EXTRA_MEMBERS);
  /**
   * Members carried so far, first window included: the next "show other members" click starts here, and comparing
   * it against the project's member total decides whether that footer exists at all.
   * Its own state rather than a sum of `page` and `extraMembers`, so a poll that carries a smaller window does not
   * make the board forget how far it was expanded.
   */
  const [loadedMembers, setLoadedMembers] = useState(0);
  /** The poll reads the latest count through a ref: putting it in the timer dependencies would restart it on every expand. */
  const loadedMembersRef = useRef(0);
  loadedMembersRef.current = loadedMembers;
  /** Sections loading their next rows, so a second click does not send the same page twice. */
  const [loadingSections, setLoadingSections] = useState<Set<string>>(new Set());
  /** The next member window is on its way: the footer button waits for it instead of sending the same request twice. */
  const [loadingMembers, setLoadingMembers] = useState(false);
  /** Rows loaded per section beyond the first five. */
  const [sectionRows, setSectionRows] = useState<CollabProjectSession[]>(NO_SESSIONS);
  /**
   * Section order: you always come first, the rest follow the order of first appearance.
   * The 5 second poll must not reorder them, otherwise the section being read is pushed away as soon as another member uploads. Recomputed when the project changes.
   */
  const groupOrderRef = useRef<{ scope: string | null; order: Map<string, number> }>({ scope: null, order: new Map() });
  /**
   * Which project's task list is currently shown. The search term and the expanded sections belong to it.
   */
  const [query, setQuery] = useState("");

  const [searchDraft, setSearchDraft] = useState("");
  const [reading, setReading] = useState<{ session: CollabProjectSession; turns: CollabSessionTurn[] } | null>(null);
  /**
   * Assist inside the project: one row per investigation, visible only to the requester and the executor (the cloud filters by the person).
   * When the executor picked an external Agent, or when the requester opens it, the details expand on the right; assists run by Memmy go straight into that task.
   */
  const [assistThreads, setAssistThreads] = useState<AssistThread[]>(NO_ASSIST_THREADS);
  /** Project quota notice: when earlier assists were dropped for exceeding the quota within the last 30 days, the assist history in project settings says so. */
  const [assistLimit, setAssistLimit] = useState<{ maxThreads: number | null; prunedAt: string | null }>(NO_ASSIST_LIMIT);
  /** The assist history dialog in project settings: it lists the assists of this project I took part in, and clicking one opens the details on the right. */
  const [assistRecordsOpen, setAssistRecordsOpen] = useState(false);
  const [assistDetailId, setAssistDetailId] = useState<string | null>(null);
  const assistFocus = useSyncExternalStore(subscribeAssistFocus, getAssistFocus, getAssistFocus);
  const [readingId, setReadingId] = useState<string | null>(null);
  const [pickOpen, setPickOpen] = useState(false);
  /**
   * The grant for "use collaboration projects in other Agents": it only happens in place inside "link sessions", and without it that dialog shows the authorization explanation first.
   */
  const [agentAccess, setAgentAccess] = useState<CollabAgentAccessView | null>(null);
  /** Choosing which of the project's own Memmy sessions members may read. */
  const [taskPickerOpen, setTaskPickerOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  /** Project settings on the right of the board: instructions and other project settings are viewed and edited here, unrelated to the sidebar. */
  const [configOpen, setConfigOpen] = useState(true);
  /** After the user collapses or expands it manually it no longer opens and closes with the width. Cleared when the project changes. */
  const configTouchedRef = useRef(false);
  const pageRef = useRef<HTMLDivElement>(null);
  const boardScrollRef = useRef<HTMLDivElement>(null);
  /** Project instructions the board currently shows: local projects read a local file, collaboration projects use the content from the cloud list. */
  const [instructions, setInstructions] = useState<ProjectInstructions>(EMPTY_PROJECT_INSTRUCTIONS);
  const [instructionsOpen, setInstructionsOpen] = useState(false);
  /** Knowledge bases linked to the project: they only affect retrieval in this project. Any member can link one; unlinking is limited to the member who added it, or the owner and admins. */
  const [knowledge, setKnowledge] = useState<CollabKnowledgeView | null>(null);
  const [knowledgeOpen, setKnowledgeOpen] = useState(false);
  /** "Invite" in the header and "project members" in the sidebar menu open the same dialog. */
  const [membersOpen, setMembersOpen] = useState(false);
  /** Number of pending join requests: polled even when the dialog is closed, so a badge appears on the invite entry as soon as someone applies. */
  const [pendingRequests, setPendingRequests] = useState(0);
  /**
   * The project member list: sections are derived not only from tasks but also filled from this list, so someone who joined with no tasks yet still gets a section.
   * Read in the same request as the pending count, so no extra endpoint is called.
   */
  const [boardMembers, setBoardMembers] = useState<readonly BoardMember[]>([]);
  const [deleting, setDeleting] = useState<CollabProjectSession | null>(null);
  /** The assist to delete in the assist view: deleting only removes it from your own list, the other side still sees it. */
  const [deletingAssist, setDeletingAssist] = useState<AssistThread | null>(null);
  /** Delete selected: enter selection mode, check your own tasks and remove them in one go. */
  const [selecting, setSelecting] = useState(false);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [confirmBulkDelete, setConfirmBulkDelete] = useState(false);
  const [sessionDeletions, setSessionDeletions] = useState<ReadonlyMap<string, SessionDeletion>>(new Map());
  const [removedSessionIds, setRemovedSessionIds] = useState<ReadonlySet<string>>(new Set());
  /** Responses requested before a deletion settled may still contain rows and counts from before the deletion. */
  const sessionListRevision = useRef(0);
  // A poll or a post-upload refresh can finish before the initial list.
  const listSequence = useRef(0);
  const lastApplied = useRef(0);
  const [openMenuId, setOpenMenuId] = useState<string | null>(null);
  /** Upload progress of a queued association; the list grows while it runs. */
  const [progress, setProgress] = useState<CollabSyncProgress | null>(null);
  /** Bumped when an association is queued, so polling starts without waiting for a filter or page change. */
  const [pollKey, setPollKey] = useState(0);
  /** Projects whose tasks were already uploaded for this opening, so filters do not re-upload them. */
  const syncedProjectRef = useRef<Set<string>>(new Set());
  const [toast, setToast] = useState<string | null>(null);
  const toastTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  /**
   * Linked Agents: the cloud stores only the generated source id (added-qoder-...), so the name has to be read from local files.
   * Task records carry no name, so this turns "whose task" into a person name rather than an id when reading someone else's task.
   */
  const [addedAgents, setAddedAgents] = useState<AddedAgent[]>(NO_ADDED_AGENTS);
  useEffect(() => {
    if (!collab || !collabEnabled) {
      setAddedAgents(NO_ADDED_AGENTS);
      return;
    }
    let cancelled = false;
    void collab.listAddedAgents()
      .then((agents) => {
        if (!cancelled) setAddedAgents(agents.length ? agents : NO_ADDED_AGENTS);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [collab, collabEnabled]);
  const addedAgentNames = useMemo(
    () => new Map(addedAgents.map((agent) => [agent.sourceId, agent.name])),
    [addedAgents]
  );
  const resolveAgentName = useCallback(
    (sourceId: string) => addedAgentNames.get(sourceId) ?? agentSourceDisplayName(sourceId),
    [addedAgentNames]
  );

  const showToast = useCallback((message: string) => {
    setToast(message);
    if (toastTimer.current) clearTimeout(toastTimer.current);
    toastTimer.current = setTimeout(() => setToast(null), TOAST_MS);
  }, []);

  /**
   * Write back one page of the list. Polling, manual refresh and re-reading after an upload all go through here: when the content matches what is on screen the original object is kept,
   * so React bails out of rendering midway and the shared store is not touched either (otherwise the sidebar would redraw as well).
   */
  const applyPage = useCallback((next: CollabSessionPage, sequence: number) => {
    if (!cache || cache.controller.signal.aborted || next.project.id !== sharedId) return;
    if (sequence <= lastApplied.current) return;
    lastApplied.current = sequence;
    if (!query) savePage(cache, next);
    setPage((current) => (sameSessionPage(current, next) ? current : next));
    // A bounded poll can reread the first window after more members have already been loaded.
    const membersLoaded = next.membersLoaded;
    if (typeof membersLoaded === "number") setLoadedMembers((current) => Math.max(current, membersLoaded));
    replaceCollabProject(next.project);
  }, [cache, sharedId, query]);

  const checkAccess = useCallback((cause: unknown) => {
    if (cache && !cache.controller.signal.aborted && sharedId && lostProjectAccess(cause)) {
      removeCollabProject(sharedId);
    }
  }, [cache, sharedId]);

  useEffect(() => {
    if (collab && collabEnabled) void loadCollabProjects(collab);
  }, [collab, collabEnabled]);

  // "Invite colleagues" clicked in the closing dialog: open the member dialog, which is the existing invite entry of the project.
  useEffect(() => {
    if (!demoInvitePending) return;
    consumeDemoGuideInvite();
    setMembersOpen(true);
  }, [demoInvitePending]);

  // A one-off notice (such as the cloud being unavailable at creation) disappears after a few seconds and needs no manual dismissal.
  const notice = snapshot.notice;
  useEffect(() => {
    if (notice === null) return;
    const timer = setTimeout(() => dismissCollabNotice(), BOARD_NOTICE_MS);
    return () => clearTimeout(timer);
  }, [notice]);

  const sessionDeletion = sharedId ? sessionDeletions.get(sharedId) : undefined;
  const sessionViewRef = useRef({ sharedId, query });
  sessionViewRef.current = { sharedId, query };
  // Restrict the authoritative receiver list to the session response for the currently selected project.
  const sessionReceivers = page?.project.id === sharedId ? page?.project.assistReceivers : undefined;
  const projectId = project?.id ?? null;
  /** Whether the demo is pinned on this project: if so, the grant prompt, the in-place notice and leaving the guide all take their own path. */
  const demoActive = demoGuide.status === "active" && projectId !== null && demoGuide.localProjectId === projectId;
  /**
   * The demo still holds the UI of this project: it is running, or it just finished and the completion dialog is still open.
   * The grant prompt waits until it is fully over, either after "done" is clicked or after the "invite colleagues" dialog closes.
   */
  const demoOwnsProject = demoGuide.status !== "ended" && projectId !== null && demoGuide.localProjectId === projectId;
  const demoMemberName = demoGuide.memberName;
  /** The guide is currently on the "link sessions" stop: the dialog opens, and shows the authorization explanation first when there is no grant. */
  const demoPickPhase = demoActive && demoGuide.phase === "tour-associate-pick";

  /** Read the grant state once: the board uses it to decide whether "linked tasks" lists tasks or shows the authorization explanation. */
  const refreshAgentAccess = useCallback(async () => {
    if (!collab || !collabEnabled) return;
    // Older backends and test doubles lack this endpoint: when it cannot be read, treat it as granted and keep the behavior of the previous version.
    try {
      const view = await collab.getAgentAccess();
      if (view) setAgentAccess(view);
    } catch {
      // When the ungranted state cannot be read, nothing is blocked, so one failing endpoint does not stall the whole board.
    }
  }, [collab, collabEnabled]);

  useEffect(() => {
    void refreshAgentAccess();
  }, [refreshAgentAccess, sharedId]);

  /**
   * Read the grant state again before opening "link sessions": after authorization became the only entry, people who granted it in settings and came back
   * should not be stopped by that explanation again.
   */
  useEffect(() => {
    if (pickOpen) void refreshAgentAccess();
  }, [pickOpen, refreshAgentAccess]);

  /**
   * Granting in place inside "link sessions": refresh the state right after installation and the dialog re-reads the list itself.
   *
   * When a single Agent cannot be installed only a notice appears (the previous result page saying "installed in N Agents" is gone),
   * and details and retry remain under "settings, preferences, collaboration projects".
   */
  const grantAccessInPlace = useCallback(async (): Promise<boolean> => {
    if (!collab) return false;
    try {
      const result = await collab.setAgentAccess(true);
      setAgentAccess(result.view);
      const failed = result.results.filter((item) => !item.ok);
      if (failed.length) {
        showToast(t("collab.pick.gatePartial", { names: failed.map((item) => item.name).join("、") }));
      }
      return result.view.granted;
    } catch {
      return false;
    }
  }, [collab, showToast, t]);

  /**
   * Granting on the "link sessions" stop of the guide: started from the board in place, the same set as "authorize and view" in the dialog.
   *
   * Once granted the guide is told to start scanning; on failure the guide steps back to the curtain and reports the reason, and the card offers "try again" and "skip this stop".
   * `granting` means "currently running": it is not sent twice before it finishes.
   */
  const demoGranting = demoPickPhase && demoGuide.scan.status === "granting";
  const demoGrantRunRef = useRef(false);
  useEffect(() => {
    if (!demoGranting || demoGrantRunRef.current) return;
    demoGrantRunRef.current = true;
    void (async () => {
      const granted = await grantAccessInPlace();
      dispatchDemoGuide(granted
        ? { type: "grant-settled" }
        : { type: "grant-failed", reason: t("collab.demo.scan.grantFailed") });
      demoGrantRunRef.current = false;
    })();
  }, [demoGranting, grantAccessInPlace, t]);

  // A wide board expands settings by default and collapses them when too narrow. Once the user collapsed or expanded them manually, that choice wins.
  useLayoutEffect(() => {
    configTouchedRef.current = false;
    const page = pageRef.current;
    if (!page) return;
    const apply = (width: number) => {
      if (width <= 0 || configTouchedRef.current) return;
      const open = width >= NARROW_BOARD_PX;
      setConfigOpen((current) => (current === open ? current : open));
    };
    apply(page.getBoundingClientRect().width);
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver((entries) => {
      apply(entries[0]?.contentRect.width ?? 0);
    });
    observer.observe(page);
    return () => observer.disconnect();
  }, [projectId]);

  function chooseConfig(open: boolean) {
    configTouchedRef.current = true;
    setConfigOpen(open);
  }

  // A project that just started sharing asks which of its own sessions go to the cloud.
  useEffect(() => {
    if (!projectId || snapshot.taskPickerFor !== projectId) return;
    consumeTaskPickerRequest();
    setSettingsOpen(false);
    setTaskPickerOpen(true);
  }, [projectId, snapshot.taskPickerFor]);

  /**
   * Project instructions are maintained by the owner and admins; a project that exists only on this machine has no other members, so the person on this machine is the owner.
   * Instructions of a collaboration project come from the cloud, injection is done by the collaboration side's own hook, and the board only displays and saves them.
   */
  const canEditInstructions = !shared || shared.role === "owner" || shared.role === "admin";
  const instructionsDirectory = project?.rootPath ?? null;
  const runtimeConfig = clients?.runtimeConfig ?? null;
  const boardTabsId = useId();
  const [overviewProjectId, setOverviewProjectId] = useState<string | null>(null);
  const hasOverview = Boolean(shared && runtimeConfig && !demoOwnsProject);
  const showingOverview = hasOverview && overviewProjectId === sharedId;
  useEffect(() => { setOverviewProjectId(null); }, [sharedId, demoOwnsProject]);
  const tabsRef = useRef<HTMLDivElement>(null);
  const tabIndicatorRef = useRef<HTMLSpanElement>(null);
  // The indicator follows the selected tab. It measures the tab box rather than assuming a width, so it stays right when the labels or the board width change.
  useLayoutEffect(() => {
    const list = tabsRef.current;
    const indicator = tabIndicatorRef.current;
    if (!list || !indicator) return;
    const place = () => {
      const selected = list.querySelector<HTMLElement>("[role='tab'][aria-selected='true']");
      if (!selected) return;
      // The label sits inside 2px of padding on each side: the line matches the text, not the button box.
      indicator.style.width = `${Math.max(0, selected.offsetWidth - 4)}px`;
      indicator.style.transform = `translateX(${selected.offsetLeft + 2}px)`;
    };
    place();
    if (typeof ResizeObserver !== "function") return;
    const observer = new ResizeObserver(place);
    observer.observe(list);
    return () => observer.disconnect();
  }, [hasOverview, showingOverview]);
  /** Instructions from the cloud list: the authoritative content of a collaboration project. */
  const sharedInstructions = shared?.instructions ?? "";
  const runtimeBaseUrl = runtimeConfig?.baseUrl ?? null;

  // A collaboration project does not read local project instructions: that is another store keyed by folder, and reading it would pick up someone else's instructions or a stale local mirror.
  // A local project keeps reading its local file. All of these are primitive dependencies, since a client object may be new on every render.
  useEffect(() => {
    if (sharedId) {
      setInstructions({ ...EMPTY_PROJECT_INSTRUCTIONS, text: sharedInstructions, cloudProjectId: sharedId });
      return;
    }
    if (!instructionsDirectory || !runtimeBaseUrl || !runtimeConfig) {
      setInstructions(EMPTY_PROJECT_INSTRUCTIONS);
      return;
    }
    let cancelled = false;
    void readProjectInstructions(runtimeConfig, instructionsDirectory)
      .then((view) => {
        if (!cancelled) setInstructions(view);
      })
      .catch(() => {
        if (!cancelled) setInstructions(EMPTY_PROJECT_INSTRUCTIONS);
      });
    return () => {
      cancelled = true;
    };
    // Depend on the stable address instead of the client object's per-render identity.
  }, [instructionsDirectory, runtimeBaseUrl, sharedId, sharedInstructions]);

  /**
   * Save instructions: a collaboration project writes to the cloud (permissions are decided there as well) and the backend caches the content in a file of its own;
   * a project that exists only on this machine writes its local file. The save takes effect for tasks started afterwards.
   */
  async function saveInstructions(text: string): Promise<void> {
    if (sharedId && collab) {
      const updated = await collab.setInstructions(sharedId, text);
      replaceCollabProject(updated);
      setInstructions({ ...EMPTY_PROJECT_INSTRUCTIONS, text: updated.instructions, cloudProjectId: updated.id });
      return;
    }
    if (!instructionsDirectory) return;
    if (!runtimeConfig?.baseUrl) throw new Error(t("collab.instructions.saveFailed"));
    const saved = await saveProjectInstructions(runtimeConfig, instructionsDirectory, text);
    setInstructions(saved);
  }

  /**
   * Read the linked knowledge bases once when project settings open. When the cloud does not implement this set of endpoints (an older version) it shows "none linked",
   * which does not affect instructions or the rest of the board.
   */
  useEffect(() => {
    if (!configOpen || !sharedId || !collab) {
      setKnowledge(null);
      return;
    }
    let cancelled = false;
    void collab.knowledge(sharedId)
      .then((view) => {
        if (!cancelled) setKnowledge(view);
      })
      .catch(() => {
        if (!cancelled) setKnowledge(null);
      });
    return () => {
      cancelled = true;
    };
  }, [configOpen, sharedId, collab]);

  /** Link a knowledge base: once added, the Agents of all members in this project can retrieve from it. */
  async function addKnowledge(baseId: string): Promise<void> {
    if (!sharedId || !collab) return;
    const view = await collab.addKnowledge(sharedId, baseId);
    setKnowledge(view);
  }

  /** Unlink: permissions are decided by the cloud, and the reason is shown when it is refused. */
  async function removeKnowledge(baseId: string): Promise<void> {
    if (!sharedId || !collab) return;
    setKnowledge(await collab.removeKnowledge(sharedId, baseId));
  }

  // Restore before paint on project changes and when leaving search. A refresh never clears a visible page.
  useLayoutEffect(() => {
    if (query) {
      setPage((current) => current?.project.id === sharedId ? current : null);
      return;
    }
    const restored = cachedPage(cache, shared);
    if (restored && cache) cache.page = restored;
    setPage(restored);
  }, [cache, sharedId, query]);

  // Read the first member window: fifty members with five rows each. Paging is by member, so opening the board never
  // pulls every task of the project; more members and more rows are asked for on demand.
  useEffect(() => {
    if (!collab || !sharedId) {
      setPage(null);
      return;
    }
    let cancelled = false;
    const load = async () => {
      try {
        // The list is read first: waiting for an upload that may be queued behind other work is what made the
        // board sit on "loading". The upload starts in parallel and the next poll picks up what it adds. It runs
        // once per board opening and only for this project, so a search never re-uploads.
        if (!syncedProjectRef.current.has(sharedId)) {
          syncedProjectRef.current.add(sharedId);
          void collab.syncSessions({ tasksOnly: true, projectId: sharedId })
            .then(() => refreshAfterUploadRef.current())
            .catch(() => undefined);
        }
        const revision = sessionListRevision.current;
        const sequence = ++listSequence.current;
        const result = await collab.listSessions(sharedId, {
          ...(query ? { query } : { members: MEMBER_WINDOW_ROWS, perMember: MEMBER_GROUP_ROWS })
        });
        if (cancelled || revision !== sessionListRevision.current) return;
        applyPage(result, sequence);
      } catch (cause) {
        if (!cancelled) {
          checkAccess(cause);
          showToast(messageOf(cause));
        }
      }
    };
    void load();
    return () => {
      cancelled = true;
    };
  }, [applyPage, collab, sharedId, query, showToast, checkAccess]);

  /**
   * Called once the background upload of this project's own tasks finishes, so a task finished moments ago shows
   * up without the board having waited for it.
   */
  const refreshAfterUploadRef = useRef<() => void>(() => undefined);

  /** Re-reads the list without blanking it, so rows arrive instead of the board flickering. */
  const refreshSessions = useCallback(async (projectId: string) => {
    const view = sessionViewRef.current;
    if (!collab || projectId !== view.sharedId) return;
    const revision = sessionListRevision.current;
    const sequence = ++listSequence.current;
    try {
      const result = await collab.listSessions(projectId, {
        ...(view.query ? { query: view.query } : { members: polledMembers(loadedMembersRef.current), perMember: MEMBER_GROUP_ROWS })
      });
      if (projectId === sessionViewRef.current.sharedId && view.query === sessionViewRef.current.query
        && revision === sessionListRevision.current) applyPage(result, sequence);
    } catch (cause) {
      checkAccess(cause);
    }
  }, [applyPage, collab, checkAccess]);
  refreshAfterUploadRef.current = () => { if (sharedId) void refreshSessions(sharedId); };

  const previousOverview = useRef<string | null>(null);
  useEffect(() => {
    if (sharedId && previousOverview.current === sharedId && !showingOverview) void refreshSessions(sharedId);
    previousOverview.current = showingOverview ? sharedId : null;
  }, [sharedId, showingOverview, refreshSessions]);

  // The local progress counter can advance while a cloud list request is still loading.
  useEffect(() => {
    if (!collab || !sharedId) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let checkingProgress = false;
    let uploading = false;
    let listRequest = 0;
    let listLoading = false;
    let lastListRead = Date.now();

    const readList = async () => {
      const request = ++listRequest;
      const revision = sessionListRevision.current;
      const sequence = ++listSequence.current;
      listLoading = true;
      lastListRead = Date.now();
      try {
        const result = await collab.listSessions(sharedId, {
          ...(query ? { query } : { members: polledMembers(loadedMembersRef.current), perMember: MEMBER_GROUP_ROWS })
        });
        if (!cancelled && request === listRequest && revision === sessionListRevision.current) applyPage(result, sequence);
      } catch (cause) {
        if (!cancelled) checkAccess(cause);
      } finally {
        if (request === listRequest) listLoading = false;
      }
    };

    const updateProgress = (next: CollabSyncProgress) => {
      setProgress((current) => (sameSyncProgress(current, next) ? current : next));
    };

    const tick = async (refreshList = false) => {
      if (cancelled || checkingProgress) return;
      if (timer) clearTimeout(timer);
      checkingProgress = true;
      try {
        if (document.hidden) return;
        const next = await collab.getSyncProgress(sharedId).catch(() => null);
        if (cancelled) return;
        const finished = uploading && next?.running === false;
        uploading = next?.running ?? uploading;
        if (finished) {
          // Supersede any list started before the upload ended, and keep the bar until the final read settles.
          if (next.total > 0) updateProgress({ ...next, running: true });
          await readList();
          if (!cancelled) updateProgress(next);
        } else {
          if (next) updateProgress(next);
          const listInterval = uploading ? UPLOADING_LIST_POLL_MS : BOARD_POLL_MS;
          if (refreshList || (!listLoading && Date.now() - lastListRead >= listInterval)) void readList();
        }
      } finally {
        checkingProgress = false;
        if (!cancelled) timer = setTimeout(() => void tick(), uploading ? PROGRESS_POLL_MS : BOARD_POLL_MS);
      }
    };

    const refreshNow = () => { if (!document.hidden) void tick(true); };
    document.addEventListener("visibilitychange", refreshNow);
    void tick();

    return () => {
      cancelled = true;
      document.removeEventListener("visibilitychange", refreshNow);
      if (timer) clearTimeout(timer);
    };
  }, [applyPage, collab, sharedId, query, pollKey, checkAccess]);

  // Start counting badges from scratch when the project changes, without carrying the pending count and members of the previous project over.
  useLayoutEffect(() => {
    setPendingRequests(0);
    setBoardMembers(cache?.members ?? cache?.read("members", (raw) => cachedMembersSchema.parse(raw)) ?? []);
    // Another project starts from the first window again: the extra members, per-section rows and expansion state
    // all belong to the board that was open before.
    setExtraMembers(EMPTY_EXTRA_MEMBERS);
    setLoadedMembers(cache?.page?.membersLoaded ?? 0);
    setLoadingMembers(false);
    setSectionRows(NO_SESSIONS);
    setLoadingSections(new Set());
    setRevealedRows(new Map());
    setCollapsedGroups(new Set());
  }, [cache]);

  // A project created before project memory existed has no memory space. Opening its board asks the cloud to build
  // one in the background; nothing on the board waits for it, and a failure stays silent until the next entry.
  useEffect(() => {
    if (!collab || !sharedId) return;
    void collab.ensureMemorySpace?.(sharedId).catch(() => null);
  }, [collab, sharedId]);

  /**
   * Read pending join requests once even while the dialog is closed, so a badge appears on the invite entry as soon as someone applies from outside this machine, without
   * opening the dialog first. While the dialog is open it polls itself and this call gives way.
   */
  useEffect(() => {
    if (!collab || !sharedId || membersOpen) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const tick = async () => {
      if (document.hidden) {
        timer = setTimeout(() => void tick(), MEMBER_REQUESTS_POLL_MS);
        return;
      }
      try {
        const view = await collab.listMembers(sharedId);
        if (cancelled) return;
        setPendingRequests(view.canManage ? view.requests.length : 0);
        // Member list and badge read back in the same request: the board uses them to keep a row for people without tasks.
        if (cache && (!cache.members || !sameMembers(cache.members, view.members))) {
          cache.members = view.members;
          cache.write("members", view.members.map(({ userId, name, mine, acceptAssist }) => ({ userId, name, mine, acceptAssist })));
        }
        setBoardMembers((current) => (sameMembers(current, view.members) ? current : view.members));
        // Owners and admins still poll the join-request badge. Ordinary members only need ongoing roster reads
        // on older backends: current backends include receivers in every project view, including session polls.
        if (!view.canManage && view.project?.assistReceivers !== undefined) return;
      } catch (cause) {
        if (!cancelled) checkAccess(cause);
      }
      if (!cancelled) timer = setTimeout(() => void tick(), MEMBER_REQUESTS_POLL_MS);
    };

    void tick();
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [collab, sharedId, membersOpen, cache, checkAccess]);

  /** Read the assists of the project once; when the content is unchanged nothing is written and the board does not redraw with the poll. */
  const refreshAssists = useCallback(async () => {
    if (!collab || !sharedId) return;
    try {
      const view = await collab.assistThreads(sharedId);
      setAssistThreads((current) => (sameAssistThreads(current, view.threads) ? current : view.threads.length ? view.threads : NO_ASSIST_THREADS));
      setAssistLimit((current) => (current.maxThreads === view.maxThreads && current.prunedAt === view.prunedAt
        ? current
        : { maxThreads: view.maxThreads, prunedAt: view.prunedAt }));
    } catch {
      // The cloud does not have this endpoint yet or is temporarily unavailable: the board shows tasks as usual, only without assist entries.
    }
  }, [collab, sharedId]);

  // Assists poll with the board like tasks: skipped while the window is in the background and read once immediately when it returns.
  useEffect(() => {
    setAssistThreads(NO_ASSIST_THREADS);
    setAssistLimit(NO_ASSIST_LIMIT);
    setAssistRecordsOpen(false);
    setAssistDetailId(null);
    setSelecting(false);
    setSelected(new Set());
    setOpenMenuId(null);
    if (!collab || !sharedId) return;
    void refreshAssists();
    const timer = setInterval(() => {
      if (!document.hidden) void refreshAssists();
    }, BOARD_POLL_MS);
    const refreshNow = () => {
      if (!document.hidden) void refreshAssists();
    };
    document.addEventListener("visibilitychange", refreshNow);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", refreshNow);
    };
  }, [collab, sharedId, refreshAssists]);

  // Arriving from the grant dialog or a notification: expand that assist on the right. Expand once the list is read; when it is not in the list yet, wait for the next round.
  useEffect(() => {
    if (!assistFocus || !sharedId || assistFocus.projectId !== sharedId) return;
    if (!assistThreads.some((thread) => thread.threadId === assistFocus.threadId)) {
      void refreshAssists();
      return;
    }
    consumeAssistFocus();
    // The board only has the task list left, so the assist details are laid over it.
    setAssistDetailId(assistFocus.threadId);
  }, [assistFocus, sharedId, assistThreads, refreshAssists]);

  /**
   * The demo ends on this project (done / exit / leave / heartbeat timeout): re-read tasks and assists immediately instead of waiting for the next poll.
   * Once the demo member leaves, the member count drops back to 1 and their tasks disappear, while the two assists between you must stay in the list.
   */
  const demoOwnedProjectRef = useRef(false);
  useEffect(() => {
    const ended = demoOwnedProjectRef.current && !demoOwnsProject;
    demoOwnedProjectRef.current = demoOwnsProject;
    if (!ended || !sharedId) return;
    void refreshSessions(sharedId);
    void refreshAssists();
  }, [demoOwnsProject, sharedId, refreshSessions, refreshAssists]);

  useEffect(() => () => {
    if (toastTimer.current) clearTimeout(toastTimer.current);
  }, []);

  /**
   * When the tour reaches "link sessions", actually open the link dialog.
   *
   * During the demo the dialog cannot be clicked (the mask covers the whole dialog): this only presents the capability, and nothing is checked or saved.
   * Linking sessions is the only place in the whole guide that needs a grant: without it the dialog only shows the authorization explanation (the curtain),
   * the "authorize and view" button on the card grants in place, and after installation this really scans the local records again.
   */
  const demoPickLocked = demoPickPhase && agentAccess !== null && !agentAccess.granted;
  useEffect(() => {
    // Push it once and only while it has not started: installing, scanning after installation, scanning finished and installation failure (still with a reason) never fall back.
    if (!demoPickLocked) return;
    if (demoGuide.scan.status !== "idle" && demoGuide.scan.status !== "scanning") return;
    dispatchDemoGuide({ type: "scan-locked" });
  }, [demoPickLocked, demoGuide.scan.status]);
  /**
   * Whether the dialog is the one the guide opened.
   *
   * When the guide leaves this step (next, back, skip, exit, heartbeat timeout) the dialog is closed; dialogs the user opened are unaffected.
   * It also opens without a grant: the curtain is exactly what this stop has to show.
   */
  const demoPickShownRef = useRef(false);
  useEffect(() => {
    const wanted = demoPickPhase;
    if (wanted) {
      demoPickShownRef.current = true;
      setPickOpen(true);
      return;
    }
    if (!demoPickShownRef.current) return;
    demoPickShownRef.current = false;
    setPickOpen(false);
  }, [demoPickPhase]);

  /**
   * Every row loaded so far: the first window, the extra member windows, and the rows a section loaded for itself.
   * Deduplicated by id and kept in the cloud's order, so a poll that re-reads the first window does not duplicate
   * what an expanded section already holds.
   */
  const sessions = useMemo(
    () => (page === null ? null : mergeLoadedSessions([page.sessions, extraMembers.sessions, sectionRows])
      .filter((session) => !removedSessionIds.has(session.id) && !sessionDeletion?.ids.has(session.id))),
    [page, extraMembers.sessions, sectionRows, removedSessionIds, sessionDeletion]
  );
  /** Keep counts for extra members, using the latest poll where its window includes them. */
  const memberCounts = useMemo(
    () => (page?.memberCounts === undefined ? extraMembers.counts : { ...extraMembers.counts, ...page.memberCounts }),
    [page, extraMembers.counts]
  );
  const hasMemberWindow = page?.memberCounts !== undefined;
  /**
   * Whether members beyond the loaded windows exist, from the two numbers the cloud sends: members carried so
   * far, and the project's member total.
   * A project with twelve members fills the first window, so the footer never appears; loading the last member
   * makes the two numbers equal and the footer goes away again. An old backend that does not page omits the
   * total, and then nothing is offered.
   */
  const hasMoreMembers = page !== null
    && typeof page.membersTotal === "number"
    && loadedMembers < page.membersTotal;
  const filtering = Boolean(query);

  /**
   * The read-only panel of guide step one has to follow the screen opening and closing.
   *
   * Only clicking a member's task enters `reader`; stepping back to `task-row` must close the panel, otherwise it covers that row
   * while the mask lights up the covered position. Going back from the composer (`compose`) to `reader` reopens the panel:
   * without it the `reader-panel` anchor does not exist and the mask lights up nothing, which looks like the guide disappeared.
   */
  const demoMemberSession = demoActive && demoMemberName && sessions
    ? sessions.find((session) => !session.mine && (session.memberName || "") === demoMemberName) ?? null
    : null;
  /** For which row a read panel has already been opened: a failed read then does not request again on every redraw. */
  const demoReaderAttemptRef = useRef<string | null>(null);
  useEffect(() => {
    if (!demoActive) return;
    if (demoGuide.phase === "reader") {
      if (!demoMemberSession || reading !== null || readingId !== null) return;
      if (demoReaderAttemptRef.current === demoMemberSession.id) return;
      demoReaderAttemptRef.current = demoMemberSession.id;
      void openSession(demoMemberSession);
      return;
    }
    // Leaving this screen: read again on the next visit, and close the panel if it is open.
    demoReaderAttemptRef.current = null;
    if (reading !== null) setReading(null);
  }, [demoActive, demoGuide.phase, demoMemberSession, reading, readingId]);

  /**
   * Nothing matched after a search: one explanation card tells why it is empty and offers the way out inside the sentence.
   * Members are no longer a filter (every person gets a section of their own), so an empty result has a single cause: nothing matched.
   */
  const filterEmpty = useMemo<{ icon: ReactNode; title: string; body: string }>(() => ({
    icon: <Search size={15} />,
    title: t("collab.sessions.filterEmpty.search.title", { query }),
    body: t("collab.sessions.filterEmpty.search.body")
  }), [query, t]);

  /**
   * The two groups of assist history: those with execution content or still running are listed as usual; those never executed (denied, withdrawn, expired) leave only a request row.
   * Used only by the assist history in project settings; the board list is unaffected.
   */
  const assistGroups = useMemo(() => ({
    active: assistThreads.filter((thread) => !assistNeverRan(thread)),
    unrun: assistThreads.filter(assistNeverRan)
  }), [assistThreads]);
  /** Assists waiting on you: you are the executor and the request waits for your grant or confirmation (requests that run automatically under a grant do not count). */
  const waitingAssists = useMemo(() => assistThreads.filter(assistWaitsForMe), [assistThreads]);

  /**
   * Rows in the list: only project tasks. Assists are visible to two people only, and mixing them into a shared task list would give the two different lists,
   * so they do not appear there: requests start on member section headers, history lives in project settings, and requests waiting on you are announced above the list separately.
   */
  const boardRows = useMemo<BoardRow[] | null>(() => {
    if (sessions === null) return null;
    return sessions.map((session) => ({ kind: "session" as const, at: session.lastActiveAt ?? "", session }));
  }, [sessions]);
  const assistDetail = assistDetailId ? assistThreads.find((thread) => thread.threadId === assistDetailId) ?? null : null;
  /** What multi-select can check: your own tasks loaded so far, not only the first window's rows. */
  const selectableIds = useMemo(
    () => (sessions ?? []).filter((session) => session.mine).map((session) => session.id),
    [sessions]
  );
  const allPageSelected = selectableIds.length > 0 && selectableIds.every((id) => selected.has(id));

  /**
   * Requests awaiting a grant open the grant dialog first; other requests open the assist session on the right.
   */
  function openAssist(thread: AssistThread) {
    const latest = thread.requests[0];
    if (latest && thread.status === "pending" && assistWaitsForMe(thread)) {
      void requestAssistAuthorization(latest.id).then((opened) => {
        if (!opened) setAssistDetailId(thread.threadId);
      });
      return;
    }
    setAssistDetailId(thread.threadId);
  }

  /** Whether the originating task is still on this machine: "open the originating task" in the details appears only for tasks that still exist. */
  const sourceTaskAvailable = useCallback(
    (chatId: string) => tasks.some((task) => task.chatId === chatId || (task.sessionKey && sessionKeyToChatId(task.sessionKey) === chatId)),
    [tasks]
  );

  /**
   * Member sections on the board. The order is decided once here: you always come first and the rest follow recent activity.
   * The decided order is kept in a ref so polls during this visit do not reorder it; only newly appearing people are appended. Recomputed when the project changes.
   */
  const memberGroups = useMemo<MemberGroup[]>(() => {
    // The full roster also powers membership controls. Only a loaded task window confirms a member's zero-task state.
    const members = query || sessions === null ? [] : boardMembers.filter((member) =>
      !hasMemberWindow || Object.hasOwn(memberCounts, member.userId));
    const groups = groupByMember(sessions ?? [], boardMembers, members);
    const scope = sharedId ?? project?.id ?? "";
    if (groupOrderRef.current.scope !== scope) {
      groupOrderRef.current = { scope, order: new Map() };
    }
    const order = groupOrderRef.current.order;
    const ranked = [...groups].sort((left, right) => Number(right.mine) - Number(left.mine)
      || right.latestAt.localeCompare(left.latestAt));
    for (const group of ranked) {
      if (!order.has(group.key)) order.set(group.key, order.size);
    }
    // The recorded order only settles the order between other members. "You first" is applied again in the final
    // sort: right after joining, the session window often arrives before the member window, so your own section is a
    // new key then and would otherwise be appended behind everyone already recorded.
    return ranked.sort((left, right) => Number(right.mine) - Number(left.mine)
      || (order.get(left.key) ?? 0) - (order.get(right.key) ?? 0));
  }, [boardMembers, hasMemberWindow, memberCounts, project?.id, query, sessions, sharedId]);

  /** Whether any section on the board has tasks: with none, the toolbar needs no collapse entry. */
  const groupsWithTasks = useMemo(() => memberGroups.some((group) => group.sessions.length > 0), [memberGroups]);
  /**
   * "Collapse all / expand all" in the toolbar: sections that can still be collapsed (they have tasks and are currently expanded).
   * Collapse state is ignored while searching (see renderMemberGroup), so with a search term there is no section to collapse.
   */
  const openGroupKeys = useMemo(
    () => (query
      ? []
      : memberGroups.filter((group) => group.sessions.length > 0 && !collapsedGroups.has(group.key)).map((group) => group.key)),
    [collapsedGroups, memberGroups, query]
  );
  /** All sections with tasks are collapsed: the same button then turns into "expand all", since otherwise it would do nothing. */
  const allGroupsCollapsed = groupsWithTasks && openGroupKeys.length === 0;
  const groupToggleLabel = allGroupsCollapsed ? t("collab.sessions.expandAll") : t("collab.sessions.collapseAll");

  /**
   * With no tasks at all, whether the board should lay out member sections: if others are still in the project it should, because this screen answers "who is here and whom can I ask for assist",
   * and the toolbar already carries the create and link entries, so the body need not repeat them.
   * Before the member list is read back the member count from the cloud is used, and afterwards the list wins, since the count may be from a previous round.
   */
  const boardHasOthers = useMemo(
    () => (boardMembers.length
      ? boardMembers.some((member) => !member.mine)
      : (shared?.memberCount ?? 0) > 1),
    [boardMembers, shared]
  );

  // Only this project's own tasks: nothing leaves the computer until sharing is on and sessions are chosen.
  const localTasks = useMemo(() => {
    if (!projectId) return [];
    return tasks
      .filter((task) => task.projectId === projectId && !task.archived)
      .sort((left, right) => (right.updatedAt ?? "").localeCompare(left.updatedAt ?? ""));
  }, [projectId, tasks]);

  async function openSession(session: CollabProjectSession) {
    if (!collab) return;
    setReadingId(session.id);
    try {
      setReading(await collab.readSessionDetail(session.id));
    } catch (cause) {
      showToast(messageOf(cause));
    } finally {
      setReadingId((current) => current === session.id ? null : current);
    }
  }

  /**
   * Open a task. A task you created with Memmy on this machine goes straight to the session page, since the body is local and there is no point showing a read-only panel first;
   * other people's tasks and tasks from other Agents still read the cloud copy through the read-only panel.
   */
  function openRow(session: CollabProjectSession) {
    const chatId = session.conversationId;
    const task = chatId
      ? tasks.find((candidate) => candidate.sessionKey && sessionKeyToChatId(candidate.sessionKey) === chatId) ?? null
      : null;
    if (task && dispatch) {
      void openAgentTaskInChat({ memmyAgent: clients?.memmyAgent, dispatch, task });
      return;
    }
    void openSession(session);
  }

  /**
   * Copy the link of a task. Copy the whole sentence rather than only the URL: whoever receives it sees at once which task it is, and an Agent can hand the sentence
   * straight to `memmy-project session read` (the command parses the task id after `/api/s/` itself). Opened in a browser the link is a description page
   * for people to read, and the body is not on the web page.
   */
  async function copyLink(session: CollabProjectSession) {
    try {
      await navigator.clipboard.writeText(session.shareText);
      showToast(t("collab.session.linkCopied"));
    } catch {
      showToast(t("collab.session.copyFailed"));
    }
  }

  /**
   * Continue a collaboration task: carry its full text as a reference into a new task under the project.
   * When the reference text cannot be read (network or permissions), fall back to the task link; an Agent can still read it from the link, and creating the task is not blocked.
   */
  async function continueSession(session: CollabProjectSession) {
    // The list only renders when there is a project, but the id is still read here: the project in the closure is not narrowed at this point.
    const localProjectId = project?.id ?? null;
    if (!localProjectId) return;
    let reference = session.shareText;
    try {
      const read = collab ? await collab.readReference(session.shareText || session.link) : null;
      if (read?.text) reference = read.text;
    } catch {
      // Keep the link as the reference and let the creation below proceed as usual.
    }
    onContinueTask(localProjectId, { id: session.id, title: session.title, reference });
  }

  /**
   * Task row. After grouping, rows no longer carry a nickname: every row in a section belongs to the same member, and repeating it adds nothing;
   * the avatar also appears only in the section header. The row title is indented to align with the header nickname, so hierarchy comes from alignment rather than repeated markers.
   */
  function renderSessionRow(session: CollabProjectSession) {
    // The summary of an older record may stop at the Agent's completion notice; when it yields no content it is not shown.
    const summary = readableSummary(session.lastQuestion);
    const menuOpen = openMenuId === session.id;
    // What lights up in the demo is the demo member's row: recognized by the nickname from the cloud, never by a hardcoded account.
    const demoRow = demoActive && !session.mine && (session.memberName || "") === demoMemberName;
    return (
      <li
        key={session.id}
        data-demo-guide={demoRow ? "board-task-row" : undefined}
        className={`${styles.row} ${selecting ? styles.rowSelecting : styles.rowOpenable} ${menuOpen ? styles.rowMenuOpen : ""} ${selected.has(session.id) ? styles.rowSelected : ""}`}
        onClick={() => {
          if (!selecting) {
            openRow(session);
            if (demoRow) dispatchDemoGuide({ type: "task-opened" });
            return;
          }
          // In selection mode clicking the whole row checks it; other people's tasks cannot be checked.
          if (session.mine) toggleSelected(session.id);
        }}
      >
        {/* Multi-select: the checkbox sits in the whitespace at the left of the row and the title does not move (see .rowCheckSlot) */}
        {selecting && session.mine ? (
          <span className={styles.rowCheckSlot}>
            <input
              type="checkbox"
              className={styles.rowCheck}
              checked={selected.has(session.id)}
              aria-label={session.title}
              onClick={(event) => event.stopPropagation()}
              onChange={() => toggleSelected(session.id)}
            />
          </span>
        ) : null}
        <div className={styles.rowText}>
          <span className={styles.rowTitle} data-collab-row-title="">{session.title}</span>
          {summary ? <span className={styles.rowSummary}>{summary}</span> : null}
        </div>
        <span className={styles.meta}>{stampLabel(taskStamp(session.lastActiveAt), t)}</span>
        {selecting ? null : (
          <button
            type="button"
            className={styles.moreButton}
            aria-label={t("collab.session.more")}
            title={t("collab.session.more")}
            aria-expanded={menuOpen}
            onClick={(event) => {
              event.stopPropagation();
              setOpenMenuId(menuOpen ? null : session.id);
            }}
          >
            <MoreHorizontal size={15} aria-hidden="true" />
          </button>
        )}
        {menuOpen ? (
          <>
            {/*
             * The row itself opens the session reader, so every click that belongs to the menu
             * has to stop here, or a menu choice also opens the session behind it.
             */}
            <button
              type="button"
              className={styles.menuScrim}
              aria-label={t("collab.cancel")}
              onClick={(event) => {
                event.stopPropagation();
                setOpenMenuId(null);
              }}
            />
            <div className={styles.menu} role="menu" onClick={(event) => event.stopPropagation()}>
              {/* Any row works, including other people's read-only tasks: read-only restrictions apply to the body, not to opening a new task on your own side */}
              <button type="button" role="menuitem" className={styles.menuItem} onClick={() => { setOpenMenuId(null); void continueSession(session); }}>
                {t("collab.session.continue")}
              </button>
              {/* Every row can be copied: the link lets another Agent read it, and the read-only restriction does not affect copying locally */}
              <button type="button" role="menuitem" className={styles.menuItem} onClick={() => { setOpenMenuId(null); void copyLink(session); }}>
                {t("collab.session.copyLink")}
              </button>
              {session.mine ? (
                <>
                  <div className={styles.menuSeparator} role="separator" />
                  <button type="button" role="menuitem" className={`${styles.menuItem} ${styles.menuItemDanger}`} disabled={!!sessionDeletion} onClick={() => { setOpenMenuId(null); setDeleting(session); }}>
                    {t("collab.session.delete")}
                  </button>
                </>
              ) : null}
            </div>
          </>
        ) : null}
      </li>
    );
  }

  /**
   * The board footer: ten more members per click, five rows each. Hidden while searching, since a search spans the
   * whole project already, and when the cloud says there is nobody further.
   */
  const membersFooter = hasMoreMembers && !query ? (
    <div className={styles.boardMore}>
      <button
        type="button"
        className={styles.groupMore}
        disabled={loadingMembers}
        onClick={() => void revealMoreMembers()}
      >
        {t(loadingMembers ? "collab.sessions.membersLoading" : "collab.sessions.membersMore")}
      </button>
    </div>
  ) : null;

  /**
   * One section per member: the header carries the name and count, the section can be collapsed as a whole and sticks while scrolling.
   * A section shows `MEMBER_GROUP_ROWS` rows by default and ten more per click, asking the cloud for that member's next page;
   * "collapse" on the right returns to the latest five only.
   * Collapse state is ignored while searching: with a match collapsed, a search amounts to no result.
   */
  function renderMemberGroup(group: MemberGroup) {
    const collapsed = !query && collapsedGroups.has(group.key);
    // A few more rows are shown; while searching the whole section is expanded and this limit does not apply.
    const extra = query ? Number.MAX_SAFE_INTEGER : (revealedRows.get(group.key) ?? 0);
    const shown = group.sessions.slice(0, MEMBER_GROUP_ROWS + extra);
    // What remains counts the cloud's total, not only the rows loaded so far: a section says "N more" before those
    // rows were ever fetched.
    const memberTotal = memberTotalOf(group);
    const deletion = group.mine ? sessionDeletion : undefined;
    const total = deletion && deletion.memberTotal !== null
      ? Math.max(0, Math.min(memberTotal ?? deletion.memberTotal, deletion.memberTotal - deletion.ids.size))
      : memberTotal;
    const rest = Math.max(0, (total ?? group.sessions.length) - shown.length);
    const loadingRows = loadingSections.has(group.key);
    const expanded = !query && extra > 0;
    const name = group.name || t("collab.session.you");
    // Someone invited who has not shared a task still gets a section: the header says "no tasks yet" instead of counting "0 tasks".
    const noTasks = (total ?? group.sessions.length) === 0;
    /**
     * Rehearsal row for assist kickoff: drawn as the row looks with the mouse resting on it.
     *
     * This block also stands in for the real condition "she receives requests": the introduction should not leave her out because the other side has it off,
     * so the button does not respond (the mask blocks it) and only shows what it looks like and where it appears.
     */
    /**
     * The "request assist" stop of the tour: this row has to show the button permanently.
     *
     * That button normally appears only on hover, and on this stop people only look and never hover: without showing it, the lit area would be blank
     * and it would be unclear what the stop is about. It is drawn like the hover state, with the hover fill and the button shown, so hovering for real does not make it jump.
     */
    const revealAsk = demoActive && demoGuide.phase === "tour-tabs";
    const listed = assistReceiverForGroup(group, sessionReceivers, boardMembers, shared?.assistReceivers);
    // Preview and this stop of the tour: the button is drawn even when she does not receive requests, but only as appearance, not clickable and not in the tab order,
    // so pressing it cannot create a draft with an invented userId.
    const receiver = listed ?? (revealAsk ? { userId: `intro-${group.key}`, name: group.name, mine: false } : null);
    const askable = listed !== null;
    return (
      <section key={group.key} className={styles.memberGroup} data-collab-member-group={group.key}>
        {/*
         * The whole header row is clickable: it collapses or expands the section. "Request assist" on the right is another action within the row;
         * pressing it does not collapse the section but takes this member into the session page (see `onAskMember`).
         */}
        <div
          role="button"
          tabIndex={0}
          className={`${styles.groupHead} ${revealAsk ? styles.groupHeadPreview : ""}`}
          aria-expanded={!collapsed}
          aria-label={t("collab.sessions.groupToggle", { name })}
          data-collab-member-toggle={group.key}
          onClick={() => toggleGroupCollapsed(group.key)}
          onKeyDown={(event) => {
            // Only the header's own key counts: "request assist" inside is another button, and its Enter must not collapse the section as well.
            if (event.target !== event.currentTarget) return;
            if (event.key !== "Enter" && event.key !== " ") return;
            event.preventDefault();
            toggleGroupCollapsed(group.key);
          }}
        >
          <span
            className={`${styles.avatar} ${styles.avatarSoft} ${styles.groupHeadAvatar}`}
            style={{ "--member": memberColor(name) } as CSSProperties}
            aria-hidden="true"
          >
            {Array.from(name)[0] ?? "?"}
          </span>
          <span className={styles.groupHeadName} data-collab-member-name="">{name}</span>
          {/* The count is the member's total in the project, not the rows loaded so far: a section says "12 tasks"
              while only five of them are on screen. */}
          <span className={styles.groupHeadCount} data-collab-member-count={total ?? group.sessions.length}>
            {query
              ? t("collab.sessions.groupMatches", { count: String(group.sessions.length) })
              : noTasks
                ? t("collab.sessions.groupEmpty")
                : t("collab.sessions.groupCount", { count: String(total ?? group.sessions.length) })}
          </span>
          <span className={styles.grow} />
          {receiver ? (
            <button
              type="button"
              className={styles.groupHeadAsk}
              data-collab-ask-member={receiver.userId}
              data-demo-guide="board-member-ask"
              disabled={!askable}
              tabIndex={askable ? undefined : -1}
              aria-hidden={askable ? undefined : true}
              onClick={(event) => {
                // This interaction is not part of collapsing and must not bubble up to the header.
                event.stopPropagation();
                if (!project) return;
                onAskMember(project.id, {
                  userId: receiver.userId,
                  name: receiver.name,
                  projectName: shared?.name ?? project.name
                });
              }}
            >
              {t("collab.assist.askButton")}
            </button>
          ) : null}
          <ChevronDown
            size={14}
            aria-hidden="true"
            className={`${styles.groupHeadCaret} ${collapsed ? styles.groupHeadCaretShut : ""}`}
          />
        </div>
        {collapsed || noTasks ? null : (
          <>
            <ul className={`${styles.list} ${styles.stream}`}>{shown.map(renderSessionRow)}</ul>
            {rest > 0 || expanded ? (
              <div className={styles.groupFooter}>
                {/* On the left, how much more can still be shown: ten per click, as many as remain, and at the end only the collapse on the right is left. */}
                {rest > 0 ? (
                  <button
                    type="button"
                    className={styles.groupMore}
                    onClick={() => void revealMoreRows(group)}
                    disabled={loadingRows || (group.mine && !!sessionDeletion)}
                  >
                    {t(loadingRows ? "collab.sessions.groupLoading" : "collab.sessions.groupMore", { count: String(rest) })}
                  </button>
                ) : null}
                {/* Collapse is offered only after expanding: collapsing means going back to the latest five rows. */}
                {expanded ? (
                  <button
                    type="button"
                    className={styles.groupCollapse}
                    onClick={() => collapseRows(group.key)}
                  >
                    {t("collab.sessions.groupLess")}
                  </button>
                ) : null}
              </div>
            ) : null}
          </>
        )}
      </section>
    );
  }

  async function confirmDelete() {
    if (!deleting) return;
    const id = deleting.id;
    setDeleting(null);
    await removeBoardSessions([id], true);
  }

  /** Remove one assist from your own list; when the other side has removed it too, the cloud deletes the record. */
  async function confirmDeleteAssist() {
    if (!collab || !sharedId || !deletingAssist) return;
    const thread = deletingAssist;
    setDeletingAssist(null);
    try {
      const result = await collab.hideAssistThread(sharedId, thread.threadId);
      if (assistDetailId === thread.threadId) setAssistDetailId(null);
      showToast(t(result.removed === "deleted" ? "collab.assist.removedDeleted" : "collab.assist.removed"));
      await refreshAssists();
    } catch (cause) {
      showToast(messageOf(cause));
    }
  }

  /** Remove several finished assists from your own list at once; the other side still sees them, and the cloud deletes the record once both sides removed it. */
  async function deleteAssists(threads: readonly AssistThread[]) {
    if (!collab || !sharedId || !threads.length) return;
    let failed = 0;
    for (const thread of threads) {
      try {
        await collab.hideAssistThread(sharedId, thread.threadId);
        if (assistDetailId === thread.threadId) setAssistDetailId(null);
      } catch {
        failed += 1;
      }
    }
    const removed = threads.length - failed;
    showToast(failed
      ? t("collab.assist.bulkDeletePartial", { removed: String(removed), failed: String(failed) })
      : t("collab.assist.bulkDeleted", { count: String(removed) }));
    await refreshAssists();
  }

  /** Selection mode applies only to your own tasks: other people's tasks can only be read, and the cloud limits deletion to your own as well. */
  function toggleSelected(sessionId: string) {
    setSelected((current) => {
      const next = new Set(current);
      if (next.has(sessionId)) next.delete(sessionId);
      else next.add(sessionId);
      return next;
    });
  }

  function selectAllMine() {
    const ids = selectableIds;
    setSelected((current) => (ids.length > 0 && ids.every((id) => current.has(id)) ? new Set() : new Set(ids)));
  }

  async function deleteSelected() {
    const ids = selectableIds.filter((id) => selected.has(id));
    setConfirmBulkDelete(false);
    setSelected(new Set());
    setSelecting(false);
    await removeBoardSessions(ids, false);
  }

  async function removeBoardSessions(ids: readonly string[], single: boolean) {
    if (!collab || !sharedId || !ids.length || sessionDeletion) return;
    const mine = memberGroups.find((group) => group.mine);
    const memberId = mine?.userId;
    const memberTotal = mine ? memberTotalOf(mine) : null;
    setSessionDeletions((current) => new Map(current).set(sharedId, { ids: new Set(ids), memberTotal }));
    try {
      const result = await collab.removeSessions(sharedId, ids);
      if (result.removed.length) {
        sessionListRevision.current += 1;
        const removed = new Set(result.removed);
        const remaining = (rows: CollabProjectSession[]) => rows.filter((row) => !removed.has(row.id));
        setRemovedSessionIds((current) => new Set([...current, ...removed]));
        setSectionRows(remaining);
        setExtraMembers((current) => ({ ...current, sessions: remaining(current.sessions) }));
        const withoutRemoved = (current: CollabSessionPage | null) => {
          if (!current || current.project.id !== sharedId) return current;
          const sessions = remaining(current.sessions);
          const count = memberId ? current.memberCounts?.[memberId] : undefined;
          const memberCounts = memberId && typeof count === "number" && memberTotal !== null
            ? { ...current.memberCounts, [memberId]: Math.max(0, Math.min(count, memberTotal - removed.size)) }
            : current.memberCounts;
          return { ...current, sessions, total: sessions.length, memberCounts };
        };
        setPage(withoutRemoved);
        if (cache) {
          const cleaned = withoutRemoved(cachedPage(cache, shared));
          if (cleaned) savePage(cache, cleaned);
        }
      }
      if (sessionViewRef.current.sharedId === sharedId) {
        if (single) showToast(result.failed[0]?.message ?? t("collab.session.deleted"));
        else showToast(result.failed.length
          ? t("collab.sessions.bulkDeletePartial", { deleted: String(result.removed.length), failed: String(result.failed.length) })
          : t("collab.sessions.bulkDeleted", { count: String(result.removed.length) }));
      }
    } catch (cause) {
      if (sessionViewRef.current.sharedId === sharedId) showToast(messageOf(cause));
    } finally {
      setSessionDeletions((current) => {
        const next = new Map(current);
        next.delete(sharedId);
        return next;
      });
      void refreshSessions(sharedId);
    }
  }

  useEffect(() => {
    // After changing the search term or entering or leaving selection mode, previous checks are no longer valid.
    setSelected(new Set());
  }, [query, selecting]);

  /** That section's task total in the project, from the cloud's per-member counts; null when neither side knows it. */
  function memberTotalOf(group: MemberGroup): number | null {
    const count = group.userId === null ? undefined : memberCounts[group.userId];
    return typeof count === "number" ? count : null;
  }

  /** Show ten more rows of this section, loading that member's next page first when the board does not hold them yet. */
  async function revealMoreRows(group: MemberGroup) {
    const key = group.key;
    const bump = () => setRevealedRows((current) => {
      const next = new Map(current);
      next.set(key, (next.get(key) ?? 0) + MEMBER_GROUP_STEP);
      return next;
    });
    const shown = MEMBER_GROUP_ROWS + (revealedRows.get(key) ?? 0);
    const total = memberTotalOf(group);
    // Already loaded but merely hidden by the row limit, or nothing left on the cloud: just show more, no request.
    if (group.sessions.length > shown || (total !== null && group.sessions.length >= total)) {
      bump();
      return;
    }
    const owner = group.userId;
    // Without an account ID, an old backend's complete list can only be expanded locally.
    if (owner === null || !collab || !sharedId || loadingSections.has(key)) {
      bump();
      return;
    }
    setLoadingSections((current) => new Set(current).add(key));
    try {
      const page = await collab.listSessions(sharedId, {
        memberId: owner,
        offset: group.sessions.length,
        limit: MEMBER_GROUP_STEP
      });
      setSectionRows((current) => mergeLoadedSessions([current, page.sessions]));
      bump();
    } catch (cause) {
      showToast(messageOf(cause));
    } finally {
      setLoadingSections((current) => {
        const next = new Set(current);
        next.delete(key);
        return next;
      });
    }
  }

  /**
   * Load the next window of members: ten more people with five rows each, appended to what the board already holds.
   * Appending rather than re-reading the board is the point of paging by member: opening the board pulls one window,
   * and every further click pulls only what it adds.
   */
  async function revealMoreMembers() {
    if (!collab || !sharedId || loadingMembers) return;
    setLoadingMembers(true);
    try {
      const page = await collab.listSessions(sharedId, {
        offsetMembers: loadedMembers,
        members: MEMBER_WINDOW_STEP,
        perMember: MEMBER_GROUP_ROWS
      });
      if (sessionViewRef.current.sharedId !== sharedId) return;
      setExtraMembers((current) => ({
        sessions: mergeLoadedSessions([current.sessions, page.sessions]),
        counts: { ...current.counts, ...(page.memberCounts ?? {}) }
      }));
      // The cloud reports the members carried by this request, skipped included; a backend that does not send it
      // still advanced by one window.
      const membersLoaded = page.membersLoaded ?? loadedMembers + MEMBER_WINDOW_STEP;
      setLoadedMembers((current) => Math.max(current, membersLoaded));
    } catch (cause) {
      if (sessionViewRef.current.sharedId === sharedId) showToast(messageOf(cause));
    } finally {
      if (sessionViewRef.current.sharedId === sharedId) setLoadingMembers(false);
    }
  }

  /** Collapse within a section: back to the latest five rows, as when the project was first opened. */
  function collapseRows(key: string) {
    setRevealedRows((current) => {
      if (!current.has(key)) return current;
      const next = new Map(current);
      next.delete(key);
      return next;
    });
  }

  /** Collapse or expand a whole section: the header always stays, and after collapsing only the header row is left. */
  function toggleGroupCollapsed(key: string) {
    setCollapsedGroups((current) => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }

  /**
   * Collapse everything from the toolbar: collapse all sections still expanded, or bring them back when everything is already collapsed.
   * Only sections with tasks are touched; a section without tasks has nothing to collapse anyway.
   */
  function toggleAllGroupsCollapsed() {
    setCollapsedGroups((current) => {
      const next = new Set(current);
      if (openGroupKeys.length) {
        for (const key of openGroupKeys) next.add(key);
        return next;
      }
      for (const group of memberGroups) {
        if (group.sessions.length) next.delete(group.key);
      }
      return next;
    });
  }

  /**
   * The board has a single table: tasks. The tab row was removed together with "assist", since a tab with one entry means nothing.
   */

  // Without a project the board has nothing to say: no page-level empty state, just return to the new session page.
  // Wait for the shared list to have a result before deciding, so nothing jumps away at startup before local projects are read.
  useEffect(() => {
    if (project || snapshot.projects === null || !dispatch) return;
    dispatch(appActions.navigate("/main"));
  }, [project, snapshot.projects, dispatch]);

  return (
    <AppFrame title={project?.name ?? t("nav.collab")}>
      <div className={styles.page} ref={pageRef} data-demo-guide="board-main">
        {!project ? (
          // Without a project only the loading slot remains: the effect above takes the person back to the new session page.
          <p className={styles.loading}>{t("collab.loading")}</p>
        ) : (
          <>
            {/* Board and project settings side by side: settings belong to the project and do not scroll with the task list. */}
            <div className={styles.scroller} ref={boardScrollRef}>
              <div className={showingOverview ? `${styles.wrap} ${styles.overviewWrap}` : styles.wrap}>
                {notice !== null ? (
                  <div className={styles.cloudNotice} role="alert">
                    <span>{notice}</span>
                  </div>
                ) : null}
                {/* Only shared projects depend on the cloud; a local project reports no cloud error and waits for sharing to be enabled. */}
                {shared !== null && snapshot.error !== null ? (
                  <div className={styles.cloudNotice} role="status">
                    <span>{t("collab.cloudUnavailable", { message: sentence(snapshot.error) })}</span>
                    <Button size="sm" variant="ghost" onClick={() => collab && void loadCollabProjects(collab)}>
                      {t("collab.retry")}
                    </Button>
                  </div>
                ) : null}
                <header className={styles.boardHeader}>
                  <h1 className={styles.boardName}>{project.name}</h1>
                  <span className={styles.boardScopeGroup}>
                    {/* The "members joined" lit area of the guide covers the member count only. */}
                    <span className={styles.boardScope} data-demo-guide="board-members">
                      {shared
                        ? t("collab.members", { count: String(shared.memberCount) })
                        : t("collab.board.localOnly")}
                    </span>
                    {shared ? <CollabProjectGuide key={shared.id} projectName={shared.name} /> : null}
                  </span>
                  <span className={styles.grow} />
                  {/* Header actions get a full hit area: buttons are only 4px apart, so moving the mouse from settings to "invite" never lands on empty space */}
                  {/* The upper half falls inside the 46px window drag region, so it must be excluded from dragging (see window-drag-region.tsx), otherwise that half cannot be clicked */}
                  {/* The gear sits inside and "invite" at the far right: icon buttons cluster together and the labelled primary entry keeps to the edge */}
                  <span className={styles.boardActions} data-window-drag-exclusion="collab-board-actions">
                    {/* Collapse and expand never appear together: while expanded the entry lives in the panel title bar, and only after collapsing does it return here, as in WorkBuddy */}
                    {configOpen ? null : (
                      <Button
                        size="sm"
                        variant="ghost"
                        className={`${styles.boardAction} ${styles.boardIconAction}`}
                        aria-label={t("collab.config.expand")}
                        title={t("collab.config.expand")}
                        onClick={() => chooseConfig(true)}
                      >
                        <PanelRight size={15} aria-hidden="true" />
                      </Button>
                    )}
                    <Button
                      size="sm"
                      variant="ghost"
                      className={`${styles.boardAction} ${styles.boardIconAction}`}
                      aria-label={t("collab.settings.open")}
                      title={t("collab.settings.open")}
                      data-demo-guide="board-settings"
                      onClick={() => setSettingsOpen(true)}
                    >
                      <Settings size={15} aria-hidden="true" />
                    </Button>
                    {shared ? (
                      <Button
                        size="sm"
                        variant="ghost"
                        className={styles.boardAction}
                        onClick={() => setMembersOpen(true)}
                        // With pending requests the count goes into the accessible name, and the button also carries a badge.
                        aria-label={pendingRequests > 0 ? t("collab.members.pending", { count: String(pendingRequests) }) : undefined}
                        title={pendingRequests > 0 ? t("collab.members.pending", { count: String(pendingRequests) }) : undefined}
                      >
                        <UserPlus size={15} aria-hidden="true" />
                        {t("collab.members.invite")}
                        {pendingRequests > 0 ? (
                          <span className={styles.requestBadge} aria-hidden="true">{pendingRequests}</span>
                        ) : null}
                      </Button>
                    ) : null}
                  </span>
                </header>

                {hasOverview ? <div className={overviewStyles.tabs} ref={tabsRef} role="tablist" aria-label={t("collab.overview.projectContent")}
                  onKeyDown={(event) => {
                    if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
                    event.preventDefault();
                    const overview = event.key === "End" || (event.key !== "Home" && !showingOverview);
                    setOverviewProjectId(overview ? sharedId : null);
                    document.getElementById(`${boardTabsId}-${overview ? "overview" : "tasks"}`)?.focus();
                  }}>
                  <button type="button" role="tab" id={`${boardTabsId}-tasks`} aria-controls={`${boardTabsId}-tasks-panel`}
                    aria-selected={!showingOverview} tabIndex={showingOverview ? -1 : 0} onClick={() => setOverviewProjectId(null)}>
                    {t("collab.tab.tasks")}
                  </button>
                  <button type="button" role="tab" id={`${boardTabsId}-overview`} aria-controls={`${boardTabsId}-overview-panel`}
                    aria-selected={showingOverview} tabIndex={showingOverview ? 0 : -1} onClick={() => setOverviewProjectId(sharedId)}>
                    {t("collab.tab.overview")}
                  </button>
                  <span className={overviewStyles.indicator} ref={tabIndicatorRef} aria-hidden="true" />
                </div> : null}
                {hasOverview && shared && runtimeConfig ? <div className={styles.overviewPanel} role="tabpanel" id={`${boardTabsId}-overview-panel`}
                  aria-labelledby={`${boardTabsId}-overview`} hidden={!showingOverview}>
                  {showingOverview ? <CollabOverview key={shared.id} scrollRef={boardScrollRef} cache={cache} config={runtimeConfig} project={shared} members={boardMembers} /> : null}
                </div> : null}

                {shared ? (
                  <>
                    {/* Task toolbar and list: the board holds only this content, and assist entries live on member section headers */}
                    <div className={styles.tabPanel} role="tabpanel" aria-label={t("collab.tab.tasks")} hidden={showingOverview}
                      id={hasOverview ? `${boardTabsId}-tasks-panel` : undefined}
                      aria-labelledby={hasOverview ? `${boardTabsId}-tasks` : undefined}>
                      <div className={styles.toolbar}>
                        <>
                            {/* Search belongs to browsing and is hidden in selection mode; it stays when a query is already active, otherwise the list would be filtered with no visible reason */}
                            {selecting && !query ? null : (
                              <label className={styles.searchBox}>
                                <Search size={14} aria-hidden="true" className={styles.searchIcon} />
                                <input
                                  value={searchDraft}
                                  placeholder={t("collab.sessions.searchPlaceholder")}
                                  aria-label={t("collab.sessions.searchPlaceholder")}
                                  onChange={(event) => {
                                    const next = event.target.value;
                                    setSearchDraft(next);
                                    // Clearing shows everything again at once; typing waits for a pause.
                                    if (!next.trim()) setQuery("");
                                  }}
                                  onKeyDown={(event) => {
                                    // Pressing Enter to accept an IME candidate must not start a search, otherwise it searches half-composed pinyin.
                                    if (event.key === "Enter" && !isComposingKeyboardEvent(event)) setQuery(searchDraft.trim());
                                    if (event.key === "Escape") {
                                      setSearchDraft("");
                                      setQuery("");
                                    }
                                  }}
                                />
                                {searchDraft && searchDraft !== query ? (
                                  <button type="button" className={styles.searchGo} onClick={() => setQuery(searchDraft.trim())}>
                                    {t("collab.sessions.searchGo")}
                                  </button>
                                ) : null}
                              </label>
                            )}
                            {/*
                             * Members are no longer a filter: every person gets a section of their own, and you are the first section.
                             * So the toolbar keeps only search, and searching means "look through everyone's tasks".
                             */}
                            <span className={styles.grow} />
                        </>
                        {selecting ? (
                          /* Selection mode keeps only this group, and the group does not wrap: otherwise the last "delete" is pushed onto a line of its own */
                          <span className={styles.selectActions}>
                            <span className={styles.selectCount}>
                              {t("collab.sessions.selectedCount", { count: String(selected.size) })}
                            </span>
                            <Button size="sm" variant="ghost" disabled={!selectableIds.length} onClick={selectAllMine}>
                              {t(allPageSelected ? "collab.sessions.deselectAll" : "collab.sessions.selectAll")}
                            </Button>
                            <Button size="sm" variant="ghost" onClick={() => setSelecting(false)}>
                              {t("collab.cancel")}
                            </Button>
                            {/* The destructive action keeps the alert color but uses a text button instead of a red block in the toolbar */}
                            <Button
                              size="sm"
                              variant="ghost"
                              className={styles.dangerGhost}
                              disabled={!selected.size || !!sessionDeletion}
                              onClick={() => setConfirmBulkDelete(true)}
                            >
                              <Trash2 size={14} aria-hidden="true" />
                              {t("collab.session.delete")}
                            </Button>
                          </span>
                        ) : (
                          <>
                            {/* The two text actions sit next to each other: ghosts have no fill, so their own padding is visible whitespace (see .toolbarUtilities) */}
                            {(!query && groupsWithTasks) || selectableIds.length ? (
                              <span className={styles.toolbarUtilities}>
                                {/* Collapse or restore all member sessions at once: with many tasks the headers come first without collapsing section by section */}
                                {query || !groupsWithTasks ? null : (
                                  <Button
                                    size="sm"
                                    variant="ghost"
                                    className={`${styles.iconAction} ${styles.toolbarUtility}`}
                                    aria-label={groupToggleLabel}
                                    title={groupToggleLabel}
                                    data-collab-groups-toggle=""
                                    onClick={toggleAllGroupsCollapsed}
                                  >
                                    {allGroupsCollapsed
                                      ? <ChevronsUpDown size={14} aria-hidden="true" />
                                      : <ChevronsDownUp size={14} aria-hidden="true" />}
                                    <span className={styles.actionLabel}>{groupToggleLabel}</span>
                                  </Button>
                                )}
                                {/* Multi-select applies only to deletable tasks, your own; the entry is hidden when there are none */}
                                {selectableIds.length ? (
                                  <Button
                                    size="sm"
                                    variant="ghost"
                                    className={`${styles.iconAction} ${styles.toolbarUtility}`}
                                    aria-label={t("collab.sessions.select")}
                                    title={t("collab.sessions.select")}
                                    onClick={() => setSelecting(true)}
                                  >
                                    <ListChecks size={14} aria-hidden="true" />
                                    <span className={styles.actionLabel}>{t("collab.sessions.select")}</span>
                                  </Button>
                                ) : null}
                              </span>
                            ) : null}
                            <Button
                              size="sm"
                              variant="primary"
                              data-demo-guide="board-new-task"
                              onClick={() => onContinueTask(project.id, null)}
                            >
                              {t("collab.sessions.empty.task.title")}
                            </Button>
                            <Button
                              size="sm"
                              variant="primary"
                              data-demo-guide="board-associate"
                              onClick={() => setPickOpen(true)}
                            >
                              {t("collab.associate")}
                            </Button>
                          </>
                        )}
                      </div>
                      {sessionDeletion ? (
                        <p className={styles.deleteStatus} role="status">{t("collab.sessions.deleting")}</p>
                      ) : null}

                      {/* Sync progress is about tasks, and the member notice is on this page as well */}
                      {progress?.running ? (() => {
                        // The progress follows the cloud quota and never reports a count that would exceed it.
                        const cappedTotal = Math.min(progress.total, sessionsPerMember);
                        const cappedDone = Math.min(progress.completed, cappedTotal);
                        // Those beyond the quota are still uploading: the bar is full, and a slow pulse says the background work continues.
                        const pending = progress.total > cappedTotal && progress.completed >= cappedTotal;
                        return (
                          <div className={styles.syncStrip} role="status" aria-live="polite">
                            <span className={styles.syncText}>
                              {t("collab.sync.progress", { completed: String(cappedDone), total: String(cappedTotal) })}
                            </span>
                            <span className={styles.syncBar} aria-hidden="true">
                              <span
                                className={`${styles.syncBarFill} ${pending ? styles.syncBarFillPending : ""}`}
                                style={{ transform: `scaleX(${cappedTotal ? cappedDone / cappedTotal : 0})` }}
                              />
                            </span>
                          </div>
                        );
                      })() : null}
                      {/* Assists waiting on you are announced above the task list, so requests are caught while reading tasks. A single one expands directly, several go into history to pick from */}
                      {waitingAssists.length ? (
                        <div className={styles.assistWaiting} role="status" data-collab-assist-waiting="">
                          <span className={styles.assistWaitingIcon} aria-hidden="true"><LifeBuoy size={13} /></span>
                          <span className={styles.assistWaitingText}>
                            {waitingAssists.length === 1
                              ? t("collab.assist.waitingOne", { name: waitingAssists[0]!.requester.name, title: waitingAssists[0]!.title })
                              : t("collab.assist.waitingMany", { count: String(waitingAssists.length) })}
                          </span>
                          <button
                            type="button"
                            className={styles.assistWaitingAction}
                            onClick={() => {
                              if (waitingAssists.length === 1) openAssist(waitingAssists[0]!);
                              else setAssistRecordsOpen(true);
                            }}
                          >
                            {t("collab.assist.waitingAction")}
                          </button>
                        </div>
                      ) : null}
                      {boardRows === null ? (
                        <p className={styles.loading} data-demo-guide="board-list">{t("collab.loading")}</p>
                      ) : boardRows.length === 0 && filtering ? (
                        <div className={styles.filterEmpty} data-collab-filter-empty="search">
                          <span className={styles.guideIcon} aria-hidden="true">{filterEmpty.icon}</span>
                          <div className={styles.guideText}>
                            <b>{filterEmpty.title}</b>
                            <span>{filterEmpty.body}</span>
                          </div>
                        </div>
                      ) : boardRows.length === 0 && boardHasOthers ? (
                        /* No tasks at all while others are still in the project: this screen should answer "who is here and whom can I ask for assist",
                         * and laying out member sections is enough. The toolbar already has "new task" and "link task", so the body does not repeat them.
                         * Before the member list is read back, treat it as loading, so the empty-state copy does not flash before member rows appear. */
                        boardMembers.length === 0 ? (
                          <p className={styles.loading} data-demo-guide="board-list">{t("collab.loading")}</p>
                        ) : (
                          <div className={styles.memberBoard} data-demo-guide="board-list">
                            {memberGroups.map(renderMemberGroup)}
                            {membersFooter}
                          </div>
                        )
                      ) : boardRows.length === 0 ? (
                        /* An empty project keeps a single sentence, with the action embedded in it: no icon and no button.
                         * A local project has nothing to link, so it only talks about creating a task; a project shared with members covers both. */
                        <section
                          className={`${styles.guide} ${styles.guideBare}`}
                          aria-label={shared
                            ? t("collab.sessions.empty.title")
                            : `${t("collab.sessions.empty.lineLead")} ${t("collab.sessions.empty.lineStart")}`}
                          data-demo-guide="board-list"
                        >
                          <p className={styles.guideEmptyLine}>
                            {t("collab.sessions.empty.lineLead")}
                            {" "}
                            <button
                              type="button"
                              className={styles.guideEmptyAction}
                              onClick={() => onContinueTask(project.id, null)}
                            >
                              {t("collab.sessions.empty.lineStart")}
                            </button>
                            {shared ? (
                              <>
                                {" "}
                                {t("collab.sessions.empty.lineJoin")}
                                {" "}
                                <button
                                  type="button"
                                  className={styles.guideEmptyAction}
                                  onClick={() => setPickOpen(true)}
                                >
                                  {t("collab.sessions.empty.lineLink")}
                                </button>
                              </>
                            ) : null}
                          </p>
                        </section>
                      ) : (
                        /* The first step of the tour frames exactly this block: the member sections themselves, without the tab row and toolbar above. */
                        <div className={styles.memberBoard} data-demo-guide="board-list">
                          {memberGroups.map(renderMemberGroup)}
                          {membersFooter}
                        </div>
                      )}
                    </div>
                  </>
                ) : (
                  <LocalProjectSessions
                    tasks={localTasks}
                    onOpenTask={(task) => {
                      if (!dispatch) return;
                      void openAgentTaskInChat({ memmyAgent: clients?.memmyAgent, dispatch, task });
                    }}
                    // A local task has no cloud reference to carry: the new task simply lands in the same project folder and the body is not moved.
                    onContinueTask={() => onContinueTask(project.id, null)}
                  />
                )}
              </div>
            </div>
            {configOpen ? (
              <ProjectConfigPanel
                instructions={instructions}
                canEdit={canEditInstructions}
                knowledge={shared ? knowledge : null}
                knowledgeAvailable={Boolean(shared)}
                onEdit={() => setInstructionsOpen(true)}
                onAddKnowledge={() => setKnowledgeOpen(true)}
                onCollapse={() => chooseConfig(false)}
              />
            ) : null}
            {configOpen ? (
              <button
                type="button"
                className={styles.configScrim}
                aria-label={t("collab.config.collapse")}
                tabIndex={-1}
                onClick={() => chooseConfig(false)}
              />
            ) : null}
          </>
        )}
      </div>

      {/* Overlays mount on the body, like the app's other menus and dialogs, so the sidebar never covers them. */}
      {typeof document === "undefined" ? null : createPortal(<>
      {project ? (
        <ProjectInstructionsDialog
          open={instructionsOpen}
          instructions={instructions}
          canEdit={canEditInstructions}
          onClose={() => setInstructionsOpen(false)}
          onSave={saveInstructions}
          onSaved={() => showToast(t("collab.instructions.saved"))}
          onFailed={(message) => showToast(message || t("collab.instructions.saveFailed"))}
        />
      ) : null}
      {project ? (
        <ProjectKnowledgeDialog
          open={knowledgeOpen}
          knowledge={knowledge}
          config={runtimeConfig}
          onClose={() => setKnowledgeOpen(false)}
          onAdd={addKnowledge}
          onRemove={removeKnowledge}
        />
      ) : null}
      {project ? (
        <ProjectBoardSettingsDialog
          open={settingsOpen}
          project={project}
          shared={shared}
          collab={collab}
          shareAvailable={collabEnabled}
          onClose={() => setSettingsOpen(false)}
          onShared={() => {
            // The board re-reads its own list once sharing exists.
            setSettingsOpen(false);
            setPollKey((key) => key + 1);
          }}
          onUnshared={() => {
            setPage(null);
            setSettingsOpen(false);
            showToast(t("collab.settings.unshared"));
          }}
          onLeft={() => {
            // After leaving the project you are no longer a member: back to the project list, and tasks shared with other members are no longer shown.
            setPage(null);
            setSettingsOpen(false);
            showToast(t("collab.leave.done"));
          }}
          taskCount={localTasks.length}
          assistCount={assistThreads.length}
          onOpenAssistRecords={() => {
            // Collapse settings before opening the history, so two dialogs do not stack.
            setSettingsOpen(false);
            setAssistRecordsOpen(true);
          }}
          demoActive={demoActive}
          onDemoReceivingOn={() => {
            if (!demoActive) return;
            // Demo step three: someone enables receiving assist here, so read the inbox once immediately instead of waiting for the next poll.
            requestAssistInboxRefresh();
          }}
          onPickSessions={() => {
            setSettingsOpen(false);
            setTaskPickerOpen(true);
          }}
          onNotice={showToast}
          onFailed={showToast}
        />
      ) : null}
      {collab && shared ? (
        <ProjectMembersDialog
          open={membersOpen}
          collab={collab}
          projectId={shared.id}
          onClose={() => setMembersOpen(false)}
          onToast={showToast}
          // The member count in the header and the sidebar follows approvals and removals.
          onProjectChanged={replaceCollabProject}
          // After the dialog closes the badge keeps the number read in the dialog, with no extra request.
          onRequestsChange={setPendingRequests}
        />
      ) : null}
      {collab && shared ? (
        <ProjectTaskPickerDialog
          open={taskPickerOpen}
          collab={collab}
          project={shared}
          onClose={() => setTaskPickerOpen(false)}
          onSaved={(result) => {
            setTaskPickerOpen(false);
            if (result.started) {
              setProgress({ running: true, total: result.started, completed: 0, failed: 0 });
              setPollKey((key) => key + 1);
              showToast(t("collab.tasks.queued", { count: String(result.started) }));
            } else {
              showToast(t("collab.tasks.saved"));
            }
            void refreshSessions(shared.id);
          }}
          onFailed={showToast}
        />
      ) : null}
      {collab && shared ? (
        <AssociateSessionsModal
          open={pickOpen}
          collab={collab}
          project={shared}
          sessionsPerMember={sessionsPerMember}
          // Without a grant only the authorization explanation is shown: the dialog does not list tasks from other local Agents itself.
          accessGranted={agentAccess?.granted ?? true}
          accessAgents={agentAccess?.agents}
          onGrantAccess={grantAccessInPlace}
          onClose={() => setPickOpen(false)}
          // While the guide explains this step the dialog is display only: a real scan, nothing checkable, nothing savable, and no close button.
          demoGuide={demoActive && demoGuide.phase === "tour-associate-pick"}
          onDemoScanSettled={(count) => dispatchDemoGuide({ type: "scan-settled", count })}
          onLinked={(result) => {
            // The selection is already saved; the upload continues in the background and the board shows it.
            setPickOpen(false);
            if (result.started) {
              setProgress({ running: true, total: result.started, completed: 0, failed: 0 });
              setPollKey((key) => key + 1);
              // Beyond the cloud quota the real count is not reported: only the most recent entries are kept, and reporting the count would suggest all were kept.
              showToast(result.started > sessionsPerMember
                ? t("collab.pick.queuedCapped", { limit: String(sessionsPerMember) })
                : t("collab.pick.queued", { count: String(result.started) }));
            } else {
              showToast(t("collab.pick.done"));
            }
            void refreshSessions(shared.id);
            if (clients) {
              void syncLinkedProjectMemory(clients.runtimeConfig, shared.id)
                .catch(() => showToast(t("collab.pick.memorySyncFailed")));
            }
          }}
        />
      ) : null}
      <CollabAssistConversation
        thread={assistDetail}
        collab={collab}
        sourceTaskAvailable={sourceTaskAvailable}
        onOpenTask={(chatId) => {
          setAssistDetailId(null);
          if (dispatch) void openAgentTaskInChat({ memmyAgent: clients?.memmyAgent, dispatch, task: { sessionKey: `websocket:${chatId}` } });
        }}
        onChanged={() => void refreshAssists()}
        onRemoved={(removed) => {
          setAssistDetailId(null);
          void refreshAssists();
          showToast(t(removed === "deleted" ? "collab.assist.removedDeleted" : "collab.assist.removed"));
        }}
        onClose={() => setAssistDetailId(null)}
      />
      <SessionReaderPanel
        session={reading}
        loading={readingId !== null}
        resolveAgentName={resolveAgentName}
        onClose={() => setReading(null)}
        onCopy={(session) => void copyLink(session)}
        onContinue={(session) => {
          if (demoActive) {
            dispatchDemoGuide({
              type: "task-continued",
              prefill: t("collab.demo.prefill.task", { name: demoMemberName, next: demoGuide.copy.taskNext })
            });
          }
          void continueSession(session);
        }}
      />
      <ConfirmDialog
        open={confirmBulkDelete}
        title={t("collab.sessions.bulkDeleteTitle")}
        message={t("collab.sessions.bulkDeleteMessage", { count: String(selected.size) })}
        cancelLabel={t("collab.cancel")}
        confirmLabel={t("collab.session.delete")}
        confirmVariant="danger"
        icon={null}
        onCancel={() => setConfirmBulkDelete(false)}
        onConfirm={() => void deleteSelected()}
      />
      <AssistRecordsDialog
        open={assistRecordsOpen}
        threads={assistThreads}
        limit={assistLimit}
        onOpenThread={(thread) => {
          setAssistRecordsOpen(false);
          openAssist(thread);
        }}
        onDelete={(thread) => setDeletingAssist(thread)}
        onDeleteMany={deleteAssists}
        onClose={() => setAssistRecordsOpen(false)}
      />
      <ConfirmDialog
        open={deletingAssist !== null}
        title={t("collab.assist.deleteTitle")}
        message={deletingAssist
          ? t("collab.assist.deleteMessage", {
            title: deletingAssist.title,
            other: deletingAssist.mine ? deletingAssist.executor.name : deletingAssist.requester.name
          })
          : ""}
        cancelLabel={t("collab.cancel")}
        confirmLabel={t("collab.session.delete")}
        confirmVariant="danger"
        icon={null}
        onCancel={() => setDeletingAssist(null)}
        onConfirm={() => void confirmDeleteAssist()}
      />
      <ConfirmDialog
        open={deleting !== null}
        title={t("collab.session.deleteTitle")}
        message={t("collab.session.deleteMessage", { title: deleting?.title ?? "" })}
        cancelLabel={t("collab.cancel")}
        confirmLabel={t("collab.session.delete")}
        confirmVariant="danger"
        icon={null}
        onCancel={() => setDeleting(null)}
        onConfirm={() => void confirmDelete()}
      />
      {toast ? <div className={styles.toast} role="status">{toast}</div> : null}
      </>, document.body)}
    </AppFrame>
  );
});

/**
 * A row in assist history: title and background first, followed by who asked whom, which Agent executes it and the current state.
 * The action and the selection checkbox sit outside the text column.
 *
 * Like the task row, the "..." menu on the right can delete it and multi-select can check it. Deleting only removes it from your own list and the other side still sees it; an unfinished assist
 * cannot be deleted (withdraw or stop it first), has no menu and cannot be checked in multi-select. Without {@code onDelete} no menu appears.
 */
export function AssistBoardRow(props: {
  thread: AssistThread;
  selecting: boolean;
  onOpen: () => void;
  selected?: boolean;
  onToggle?: () => void;
  menuOpen?: boolean;
  onMenu?: (open: boolean) => void;
  onDelete?: () => void;
  /** During the guide demo this row is the lit area of step three. */
  demoAnchor?: boolean;
}) {
  const { t } = useTranslation();
  const { thread } = props;
  const deletable = !assistIsOpen(thread.status) && Boolean(props.onDelete);
  const menuOpen = Boolean(props.menuOpen) && deletable;
  // While still waiting, and when a grant makes it run automatically, the executing Agent is the one named in that grant.
  const plannedAgent = thread.agent ?? thread.requests[0]?.grant?.agent ?? null;
  const agent = plannedAgent ? assistAgentName(plannedAgent, "") : "";
  const status = t(assistStatusKey(thread));
  const meta = [
    t("collab.assist.boardRoute", { requester: thread.requester.name, executor: thread.executor.name }),
    agent,
    thread.attempt > 1 && assistIsOpen(thread.status)
      ? `${t("collab.assist.attemptLabel", { attempt: String(thread.attempt) })} ${status}`
      : status
  ].filter(Boolean).join(" · ");
  const summary = thread.requests[0]?.reason ?? "";
  return (
    <li
      className={`${styles.row} ${props.selecting ? styles.rowSelecting : styles.rowOpenable} ${menuOpen ? styles.rowMenuOpen : ""} ${props.selected ? styles.rowSelected : ""}`}
      data-collab-assist-row=""
      data-demo-guide={props.demoAnchor ? "assist-row" : undefined}
      onClick={() => {
        if (!props.selecting) {
          props.onOpen();
          return;
        }
        // In selection mode clicking the whole row checks it; unfinished ones cannot be checked.
        if (deletable) props.onToggle?.();
      }}
    >
      {props.selecting ? (
        <span className={styles.rowCheckSlot}>
          {deletable ? (
            <input
              type="checkbox"
              className={styles.rowCheck}
              checked={Boolean(props.selected)}
              aria-label={thread.title}
              onClick={(event) => event.stopPropagation()}
              onChange={() => props.onToggle?.()}
            />
          ) : null}
        </span>
      ) : null}
      <div className={styles.rowText}>
        <span className={styles.rowTitle} title={thread.title}>
          <span className={styles.assistTag}>{t("collab.assist.tag")}</span>
          {thread.title}
        </span>
        {summary ? <span className={styles.rowSummary} title={summary}>{summary}</span> : null}
      </div>
      {/* The route, the executing Agent and the state stay on the row's right; the time it last moved is not shown here */}
      <span className={`${styles.meta} ${assistIsOpen(thread.status) ? styles.assistMetaOpen : ""}`} title={meta}>{meta}</span>
      {props.selecting || !deletable ? null : (
        <button
          type="button"
          className={styles.moreButton}
          aria-label={t("collab.session.more")}
          title={t("collab.session.more")}
          aria-expanded={menuOpen}
          onClick={(event) => {
            event.stopPropagation();
            props.onMenu?.(!menuOpen);
          }}
        >
          <MoreHorizontal size={15} aria-hidden="true" />
        </button>
      )}
      {menuOpen ? (
        <>
          <button
            type="button"
            className={styles.menuScrim}
            aria-label={t("collab.cancel")}
            onClick={(event) => {
              event.stopPropagation();
              props.onMenu?.(false);
            }}
          />
          <div className={styles.menu} role="menu" onClick={(event) => event.stopPropagation()}>
            <button
              type="button"
              role="menuitem"
              className={`${styles.menuItem} ${styles.menuItemDanger}`}
              onClick={() => {
                props.onMenu?.(false);
                props.onDelete?.();
              }}
            >
              {t("collab.session.delete")}
            </button>
          </div>
        </>
      ) : null}
    </li>
  );
}

/**
 * The assist history in project settings: the assists of this project I took part in (as requester or executor), visible only to the two sides.
 *
 * The board no longer has an "assist" tab of its own: requests start on member section headers, requests waiting on you are announced above the task list,
 * and this is where history is read. Ordering keeps the previous rule: waiting on you first, finished last;
 * requests that were never executed (denied, withdrawn, expired) are collapsed by default so they take no visual space.
 *
 * The history can grow to dozens of entries, so the toolbar follows the board: search on the left, multi-select on the right, with select all and batch delete in selection mode.
 * The header and toolbar are fixed and only the list scrolls.
 */
export function AssistRecordsDialog(props: {
  open: boolean;
  threads: readonly AssistThread[];
  limit: { maxThreads: number | null; prunedAt: string | null };
  onOpenThread: (thread: AssistThread) => void;
  onDelete: (thread: AssistThread) => void;
  /** Remove several finished assists at once: the caller handles them one by one and reports the result. */
  onDeleteMany?: (threads: readonly AssistThread[]) => Promise<void>;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const [showUnrun, setShowUnrun] = useState(false);
  const [openMenuId, setOpenMenuId] = useState<string | null>(null);
  const [searchDraft, setSearchDraft] = useState("");
  const [query, setQuery] = useState("");
  const [selecting, setSelecting] = useState(false);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [confirmBulkDelete, setConfirmBulkDelete] = useState(false);
  const [bulkDeleting, setBulkDeleting] = useState(false);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const selectAllRef = useRef<HTMLInputElement | null>(null);

  // Closing clears everything: the next open is a complete history without the previous search term and checks.
  useEffect(() => {
    if (props.open) return;
    setShowUnrun(false);
    setSearchDraft("");
    setQuery("");
    setSelecting(false);
    setSelected(new Set());
    setConfirmBulkDelete(false);
  }, [props.open]);

  // After changing the search term or entering or leaving selection mode, previous checks are no longer valid.
  useEffect(() => {
    setSelected(new Set());
  }, [query, selecting]);

  // In selection mode the row menu means nothing and must not overlap the checkbox.
  useEffect(() => {
    if (selecting) setOpenMenuId(null);
  }, [selecting]);

  // The row menu opens downward: when it opens on the row against the bottom of the list, scroll the menu into view first rather than showing only half of it.
  useEffect(() => {
    if (!openMenuId) return undefined;
    const frame = requestAnimationFrame(() => {
      scrollRef.current?.querySelector("[role='menu']")?.scrollIntoView({ block: "nearest" });
    });
    return () => cancelAnimationFrame(frame);
  }, [openMenuId]);

  const recent = (thread: AssistThread) => thread.lastActiveAt ?? thread.createdAt ?? "";
  const rank = (thread: AssistThread) => (assistWaitsForMe(thread) ? 0 : assistIsOpen(thread.status) ? 1 : 2);
  // The same rule as the board search: several words separated by spaces must all match the title, the background, either party's name or the executing Agent.
  const keywords = query.toLowerCase().split(/\s+/u).filter(Boolean);
  const matches = (thread: AssistThread) => {
    if (!keywords.length) return true;
    const haystack = [
      thread.title,
      thread.requests[0]?.reason ?? "",
      thread.requester.name,
      thread.executor.name,
      thread.agent ?? ""
    ].join(" ").toLowerCase();
    return keywords.every((keyword) => haystack.includes(keyword));
  };
  const visible = props.threads.filter(matches);
  const active = visible.filter((thread) => !assistNeverRan(thread));
  const unrun = visible.filter(assistNeverRan);
  // While searching, requests that were never executed are listed too: the search is for that entry, so it should not need expanding first.
  const rows = [
    ...[...active].sort((left, right) => rank(left) - rank(right) || recent(right).localeCompare(recent(left))),
    ...(showUnrun || query ? unrun : [])
  ];
  // Unfinished assists cannot be deleted (withdraw or stop them first), so multi-select and delete only accept finished rows.
  const selectableIds = rows.filter((thread) => !assistIsOpen(thread.status)).map((thread) => thread.threadId);
  const allSelected = selectableIds.length > 0 && selectableIds.every((id) => selected.has(id));
  const chosen = rows.filter((thread) => selected.has(thread.threadId));

  // Checking part of the rows shows the select-all box in the half-state rather than as unchecked.
  useEffect(() => {
    if (selectAllRef.current) selectAllRef.current.indeterminate = selected.size > 0 && !allSelected;
  }, [selected, allSelected]);
  const emptyText = props.threads.length === 0
    ? t("collab.assist.recordsEmpty")
    : query && rows.length === 0 ? t("collab.assist.searchEmpty", { query }) : "";

  function toggleAll() {
    setSelected(allSelected ? new Set() : new Set(selectableIds));
  }

  async function deleteSelected() {
    if (!props.onDeleteMany || !chosen.length) return;
    setConfirmBulkDelete(false);
    setBulkDeleting(true);
    try {
      await props.onDeleteMany(chosen);
    } finally {
      setBulkDeleting(false);
      setSelected(new Set());
      setSelecting(false);
    }
  }

  return (
    <>
      <Modal
        open={props.open}
        title={t("collab.assist.recordsTitle")}
        onClose={props.onClose}
        closeLabel={t("common.close")}
        closeContent={<X size={16} aria-hidden="true" />}
        className={`${styles.createModal} ${styles.simpleCreateModal} ${styles.settingsModal} ${styles.assistRecordsModal}`}
        backdropClassName={styles.backdrop}
        bodyClassName={styles.assistRecordsBody}
      >
        {props.threads.length ? (
          <div className={`${styles.toolbar} ${styles.assistRecordsToolbar}`}>
            {/* Search belongs to browsing and is hidden in selection mode; it stays when a query is already active, otherwise the list would be filtered with no visible reason */}
            {selecting && !query ? null : (
              <label className={styles.searchBox}>
                <Search size={14} aria-hidden="true" className={styles.searchIcon} />
                <input
                  value={searchDraft}
                  placeholder={t("collab.assist.searchPlaceholder")}
                  aria-label={t("collab.assist.searchPlaceholder")}
                  onChange={(event) => {
                    const next = event.target.value;
                    setSearchDraft(next);
                    // Clearing restores everything immediately; typing waits for a pause, and Enter or "search" confirms.
                    if (!next.trim()) setQuery("");
                  }}
                  onKeyDown={(event) => {
                    // Pressing Enter to accept an IME candidate must not start a search, otherwise it searches half-composed pinyin.
                    if (event.key === "Enter" && !isComposingKeyboardEvent(event)) setQuery(searchDraft.trim());
                    if (event.key === "Escape") {
                      setSearchDraft("");
                      setQuery("");
                    }
                  }}
                />
                {searchDraft && searchDraft !== query ? (
                  <button type="button" className={styles.searchGo} onClick={() => setQuery(searchDraft.trim())}>
                    {t("collab.sessions.searchGo")}
                  </button>
                ) : null}
              </label>
            )}
            {selecting ? (
              <span className={styles.selectActions}>
                {/* Select-all sits on the same vertical line as the checkbox of every row below */}
                <input
                  ref={selectAllRef}
                  type="checkbox"
                  className={styles.rowCheck}
                  checked={allSelected}
                  disabled={!selectableIds.length || bulkDeleting}
                  aria-label={t(allSelected ? "collab.sessions.deselectAll" : "collab.sessions.selectAll")}
                  title={t(allSelected ? "collab.sessions.deselectAll" : "collab.sessions.selectAll")}
                  onChange={toggleAll}
                />
                <span className={styles.selectCount}>
                  {t("collab.sessions.selectedCount", { count: String(selected.size) })}
                </span>
                <Button size="sm" variant="ghost" disabled={bulkDeleting} onClick={() => setSelecting(false)}>
                  {t("collab.cancel")}
                </Button>
                {/* The destructive action keeps the alert color but uses a text button instead of a red block in the toolbar */}
                <Button
                  size="sm"
                  variant="ghost"
                  className={styles.dangerGhost}
                  disabled={!selected.size || bulkDeleting}
                  onClick={() => setConfirmBulkDelete(true)}
                >
                  <Trash2 size={14} aria-hidden="true" />
                  {bulkDeleting ? t("collab.sessions.deleting") : t("collab.session.delete")}
                </Button>
              </span>
            ) : selectableIds.length ? (
              <Button
                size="sm"
                variant="ghost"
                className={styles.iconAction}
                aria-label={t("collab.sessions.select")}
                title={t("collab.sessions.select")}
                onClick={() => setSelecting(true)}
              >
                <ListChecks size={14} aria-hidden="true" />
                <span className={styles.actionLabel}>{t("collab.sessions.select")}</span>
              </Button>
            ) : null}
          </div>
        ) : null}
        <div ref={scrollRef} className={`${styles.assistRecordsScroll} ${openMenuId ? styles.assistRecordsScrollMenu : ""}`}>
          {rows.length ? (
            <ul className={`${styles.list} ${styles.stream} ${styles.flatStream} ${styles.assistRecordsList}`} data-collab-assist-records="">
              {rows.map((thread) => (
                <AssistBoardRow
                  key={`assist-${thread.threadId}`}
                  thread={thread}
                  selecting={selecting}
                  selected={selected.has(thread.threadId)}
                  onToggle={() => {
                    setSelected((current) => {
                      const next = new Set(current);
                      if (next.has(thread.threadId)) next.delete(thread.threadId);
                      else next.add(thread.threadId);
                      return next;
                    });
                  }}
                  onOpen={() => props.onOpenThread(thread)}
                  menuOpen={openMenuId === thread.threadId}
                  onMenu={(open) => setOpenMenuId(open ? thread.threadId : null)}
                  onDelete={() => props.onDelete(thread)}
                />
              ))}
            </ul>
          ) : emptyText ? (
            <p className={styles.assistRecordsEmpty}>{emptyText}</p>
          ) : null}
          {unrun.length ? (
            <button
              type="button"
              className={styles.assistFooterToggle}
              aria-expanded={showUnrun}
              onClick={() => setShowUnrun((value) => !value)}
            >
              {showUnrun
                ? t("collab.assist.unrunHide")
                : t("collab.assist.unrunShow", { count: String(unrun.length) })}
            </button>
          ) : null}
          {props.limit.prunedAt ? (
            <p className={styles.assistFooterNote}>
              {props.limit.maxThreads
                ? t("collab.assist.pruned", { max: String(props.limit.maxThreads) })
                : t("collab.assist.prunedShort")}
            </p>
          ) : null}
        </div>
      </Modal>
      <ConfirmDialog
        open={confirmBulkDelete}
        title={t("collab.assist.bulkDeleteTitle")}
        message={t("collab.assist.bulkDeleteMessage", { count: String(chosen.length) })}
        cancelLabel={t("collab.cancel")}
        confirmLabel={t("collab.session.delete")}
        confirmVariant="danger"
        icon={null}
        onCancel={() => setConfirmBulkDelete(false)}
        onConfirm={() => void deleteSelected()}
      />
    </>
  );
}

/**
 * The sessions tab of a project that is not shared: this computer's own tasks for it, nothing more. Sharing is
 * turned on in the project settings, so the list stays a list instead of carrying a reminder.
 */
function LocalProjectSessions(props: {
  tasks: AgentTaskView[];
  onOpenTask: (task: AgentTaskView) => void;
  /** Open a new task under this project: a local task has no cloud reference, so the new task simply lands in the same project. */
  onContinueTask: () => void;
}) {
  const { t } = useTranslation();
  const [openMenuKey, setOpenMenuKey] = useState<string | null>(null);
  return (
    <>
      {props.tasks.length === 0 ? (
        /* The same wording as for a shared project: a single sentence, with "new task" embedded and started when clicked.
         * A local project has nothing to link, so it only talks about creating a task. */
        <section
          className={`${styles.guide} ${styles.guideBare}`}
          aria-label={`${t("collab.sessions.empty.lineLead")} ${t("collab.sessions.empty.lineStart")}`}
        >
          <p className={styles.guideEmptyLine}>
            {t("collab.sessions.empty.lineLead")}
            {" "}
            <button type="button" className={styles.guideEmptyAction} onClick={props.onContinueTask}>
              {t("collab.sessions.empty.lineStart")}
            </button>
          </p>
        </section>
      ) : (
        // A local project has no toolbar, so the list keeps its own gap below the title, otherwise the hover ring of a row sits against the project name.
        <ul className={`${styles.list} ${styles.stream} ${styles.flatStream}`}>
          {props.tasks.map((task) => {
            const menuOpen = openMenuKey === task.sessionKey;
            return (
              <li
                key={task.sessionKey}
                className={`${styles.row} ${styles.rowOpenable} ${menuOpen ? styles.rowMenuOpen : ""}`}
                onClick={() => props.onOpenTask(task)}
              >
                <span className={styles.localIcon} aria-hidden="true"><Folder size={15} /></span>
                <div className={styles.rowText}>
                  <span className={styles.rowTitle}>{task.title}</span>
                  {task.preview ? <span className={styles.rowSummary}>{task.preview}</span> : null}
                </div>
                <span className={styles.meta}>{stampLabel(taskStamp(task.updatedAt), t)}</span>
                <button
                  type="button"
                  className={styles.moreButton}
                  aria-label={t("collab.session.more")}
                  title={t("collab.session.more")}
                  aria-expanded={menuOpen}
                  onClick={(event) => {
                    event.stopPropagation();
                    setOpenMenuKey(menuOpen ? null : task.sessionKey);
                  }}
                >
                  <MoreHorizontal size={15} aria-hidden="true" />
                </button>
                {menuOpen ? (
                  <>
                    <button
                      type="button"
                      className={styles.menuScrim}
                      aria-label={t("collab.cancel")}
                      onClick={(event) => {
                        event.stopPropagation();
                        setOpenMenuKey(null);
                      }}
                    />
                    <div className={styles.menu} role="menu" onClick={(event) => event.stopPropagation()}>
                      <button
                        type="button"
                        role="menuitem"
                        className={styles.menuItem}
                        onClick={() => {
                          setOpenMenuKey(null);
                          props.onContinueTask();
                        }}
                      >
                        {t("collab.session.continue")}
                      </button>
                    </div>
                  </>
                ) : null}
              </li>
            );
          })}
        </ul>
      )}
    </>
  );
}

/**
 * Which of the project's own Memmy sessions go to the cloud. A session that already belongs to the project starts
 * checked, so the dialog also works as a way to take one back out.
 */
export function ProjectTaskPickerDialog(props: {
  open: boolean;
  collab: CollabClient | null;
  project: CollabProject;
  onClose: () => void;
  onSaved: (result: CollabSyncResult) => void;
  onFailed: (message: string) => void;
}) {
  const { t } = useTranslation();
  const [tasks, setTasks] = useState<CollabProjectTask[] | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [shareMode, setShareMode] = useState<"project_info" | "full_task">("full_task");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { collab, open, project } = props;

  useEffect(() => {
    if (!open || !collab) return;
    let cancelled = false;
    setTasks(null);
    setSelected(new Set());
    setError(null);
    collab.projectTaskSettings(project.id)
      .then(({ tasks: listing, defaultTaskMode }) => {
        if (cancelled) return;
        // Archived tasks are already collapsed in the sidebar, so the same set is listed here, while the shared list and project stats still count all tasks.
        const visible = listing.filter((task) => !task.archived);
        setTasks(visible);
        setSelected(new Set(visible.filter((task) => task.included).map((task) => task.conversationId)));
        setShareMode(defaultTaskMode);
      })
      .catch((cause: unknown) => {
        if (!cancelled) setError(messageOf(cause));
      });
    return () => {
      cancelled = true;
    };
  }, [collab, open, project.id]);

  const count = tasks?.length ?? 0;
  const allSelected = count > 0 && selected.size === count;

  function toggle(conversationId: string) {
    setSelected((current) => {
      const next = new Set(current);
      if (next.has(conversationId)) next.delete(conversationId);
      else next.add(conversationId);
      return next;
    });
  }

  async function confirm() {
    if (!collab || busy) return;
    setBusy(true);
    setError(null);
    try {
      props.onSaved(await collab.saveProjectTasks(project.id, [...selected], shareMode));
    } catch (cause) {
      setError(messageOf(cause) || t("collab.pick.failed"));
      props.onFailed(messageOf(cause) || t("collab.pick.failed"));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal
      open={props.open}
      title={t("collab.tasks.title")}
      onClose={props.onClose}
      closeLabel={t("common.close")}
      closeContent={<X size={16} aria-hidden="true" />}
      className={`${styles.pickModal} ${styles.taskPicker}`}
      backdropClassName={styles.backdrop}
      bodyClassName={styles.pickBodyWrap}
      footerClassName={styles.pickFooter}
      footer={(
        <>
          <span className={styles.tasksCount}>{t("collab.tasks.selected", { count: String(selected.size) })}</span>
          <span className={styles.footerButtons}>
            <Button variant="ghost" className={styles.pickFooterButton} onClick={props.onClose}>{t("collab.cancel")}</Button>
            <Button
              variant="primary"
              className={styles.pickFooterButton}
              disabled={busy || tasks === null}
              onClick={() => void confirm()}
            >
              {t("collab.tasks.confirm")}
            </Button>
          </span>
        </>
      )}
    >
      {tasks === null ? (
        <p className={styles.loading}>{error ?? t("collab.loading")}</p>
      ) : (
        <>
          <fieldset className={styles.shareModeField} disabled={busy}>
            <legend>
              {t("collab.tasks.shareModeTitle")}
              <InfoHint placement="inline" label={t("collab.tasks.shareModeHelpLabel")} text={t("collab.tasks.shareModeHint")} />
            </legend>
            <div className={styles.shareModeOptions}>
              <label className={`${styles.shareModeOption} ${shareMode === "project_info" ? styles.shareModeOptionSelected : ""}`}>
                <input type="radio" name="collab-task-share-mode" checked={shareMode === "project_info"} onChange={() => setShareMode("project_info")} />
                <span><b>{t("collab.tasks.projectInfo")}</b><small>{t("collab.tasks.projectInfoHint")}</small></span>
              </label>
              <label className={`${styles.shareModeOption} ${shareMode === "full_task" ? styles.shareModeOptionSelected : ""}`}>
                <input type="radio" name="collab-task-share-mode" checked={shareMode === "full_task"} onChange={() => setShareMode("full_task")} />
                <span><b>{t("collab.tasks.fullTask")}</b><small>{t("collab.tasks.fullTaskHint")}</small></span>
              </label>
            </div>
          </fieldset>
          {tasks.length === 0 ? (
            <p className={styles.tasksEmpty}>{t("collab.tasks.empty")}</p>
          ) : (
            <div className={styles.tasksCard}>
              <label className={styles.tasksAll}>
                <input
                  type="checkbox"
                  disabled={busy}
                  checked={allSelected}
                  onChange={() => setSelected(allSelected ? new Set() : new Set(tasks.map((task) => task.conversationId)))}
                />
                <span>{t("collab.tasks.selectAll")}</span>
              </label>
              <ul className={styles.tasksList}>
                {tasks.map((task) => {
                  const summary = readableSummary(task.lastQuestion);
                  return (
                    <li
                      key={task.conversationId}
                      className={`${styles.row} ${styles.rowOpenable}`}
                      onClick={() => !busy && toggle(task.conversationId)}
                    >
                      <input
                        type="checkbox"
                        className={styles.tasksCheck}
                        disabled={busy}
                        checked={selected.has(task.conversationId)}
                        onChange={() => toggle(task.conversationId)}
                        onClick={(event) => event.stopPropagation()}
                        aria-label={task.title}
                      />
                      <div className={styles.rowText}>
                        <span className={styles.rowTitle}>{task.title}</span>
                        {summary ? <span className={styles.rowSummary}>{summary}</span> : null}
                      </div>
                      <span className={styles.meta}>{formatSessionTime(task.updatedAt)}</span>
                    </li>
                  );
                })}
              </ul>
            </div>
          )}
          {error && <p role="alert">{error}</p>}
        </>
      )}
    </Modal>
  );
}

/** Upper limit for project instructions, matching the cloud and the injection side (10k characters, same as WorkBuddy): the full text is injected, so its length sets the cost per turn. */
const MAX_INSTRUCTION_CHARS = 10_000;

/**
 * Project settings on the right of the board. The settings of a project are viewed here: instructions first, knowledge bases and skills added later;
 * the owner and admins can edit directly, while members are read-only.
 */
function ProjectConfigPanel(props: {
  instructions: ProjectInstructions;
  canEdit: boolean;
  /** Linked knowledge bases; a local project has no cloud settings, so null. */
  knowledge: CollabKnowledgeView | null;
  /** Only collaboration projects can link knowledge bases: a local project has no project scope to speak of. */
  knowledgeAvailable: boolean;
  onEdit: () => void;
  onAddKnowledge: () => void;
  onCollapse: () => void;
}) {
  const { t } = useTranslation();
  const text = props.instructions.text.trim();
  return (
    <aside className={styles.config} aria-label={t("collab.config.title")}>
      <div className={styles.configHead}>
        <b className={styles.configTitle}>{t("collab.config.title")}</b>
        <button
          type="button"
          className={styles.configIcon}
          aria-label={t("collab.config.collapse")}
          title={t("collab.config.collapse")}
          data-window-drag-exclusion="collab-config-collapse"
          onClick={props.onCollapse}
        >
          <PanelRightClose size={15} aria-hidden="true" />
        </button>
      </div>
      <div className={styles.configCards}>
        <section className={styles.configCard}>
          <div className={styles.configCardHead}>
            <span className={styles.configCardTitle}>{t("collab.config.instructions")}</span>
            {props.canEdit ? (
              <button
                type="button"
                className={styles.configIcon}
                aria-label={t("collab.config.instructionsEdit")}
                title={t("collab.config.instructionsEdit")}
                onClick={props.onEdit}
              >
                <Plus size={14} aria-hidden="true" />
              </button>
            ) : null}
          </div>
          <button type="button" className={styles.configCardBody} onClick={props.onEdit}>
            {text ? (
              <span className={styles.configText}>{text}</span>
            ) : (
              <span className={styles.configEmpty}>{t("collab.config.instructionsEmpty")}</span>
            )}
          </button>
        </section>
        {props.knowledgeAvailable ? (
          <section className={styles.configCard}>
            <div className={styles.configCardHead}>
              <span className={styles.configCardTitle}>
                {t("collab.config.knowledge")}
                {props.knowledge?.bases.length ? <span className={styles.configKnowledgeCount}>{props.knowledge.bases.length}</span> : null}
              </span>
              <button
                type="button"
                className={styles.configIcon}
                aria-label={t("collab.config.knowledgeAdd")}
                title={t("collab.config.knowledgeAdd")}
                onClick={props.onAddKnowledge}
              >
                <Plus size={14} aria-hidden="true" />
              </button>
            </div>
            {props.knowledge?.bases.length ? (
              <button type="button" className={styles.configCardBody} onClick={props.onAddKnowledge}>
                <span className={styles.configKnowledgeList}>
                  {props.knowledge.bases.slice(0, 3).map((base) => (
                    <span key={base.id} className={styles.configKnowledgeRow}>
                      <BookOpen size={12} aria-hidden="true" />
                      <span className={styles.configKnowledgeName} title={base.name}>{base.name}</span>
                    </span>
                  ))}
                </span>
              </button>
            ) : (
              <button type="button" className={styles.configCardBody} onClick={props.onAddKnowledge}>
                <span className={styles.configEmpty}>{t("collab.config.knowledgeEmpty")}</span>
              </button>
            )}
          </section>
        ) : null}
      </div>
    </aside>
  );
}

/**
 * Viewing and editing project instructions. The owner and admins save and it applies to tasks started afterwards; members open it read-only.
 */
function ProjectInstructionsDialog(props: {
  open: boolean;
  instructions: ProjectInstructions;
  canEdit: boolean;
  onClose: () => void;
  onSave: (text: string) => Promise<void>;
  onSaved: () => void;
  onFailed: (message: string) => void;
}) {
  const { t } = useTranslation();
  const [draft, setDraft] = useState(props.instructions.text);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** When opened it always starts from the currently effective instructions, and cancelling leaves no draft. */
  useEffect(() => {
    if (!props.open) return;
    setDraft(props.instructions.text);
    setError(null);
  }, [props.open, props.instructions.text]);

  const used = [...draft.trim()].length;
  const tooLong = used > MAX_INSTRUCTION_CHARS;
  const unchanged = draft.trim() === props.instructions.text.trim();
  const editorRef = useRef<HTMLTextAreaElement | null>(null);
  useEffect(() => {
    if (!props.open || !props.canEdit) return;
    editorRef.current?.focus();
  }, [props.open, props.canEdit]);

  async function save() {
    if (saving || tooLong) return;
    setSaving(true);
    setError(null);
    try {
      await props.onSave(draft.trim());
      props.onSaved();
      props.onClose();
    } catch (cause) {
      setError(messageOf(cause) || t("collab.instructions.saveFailed"));
      props.onFailed(messageOf(cause));
    } finally {
      setSaving(false);
    }
  }

  return (
    <Modal
      open={props.open}
      title={t("collab.instructions.title")}
      onClose={props.onClose}
      closeLabel={t("common.close")}
      closeContent={<X size={16} aria-hidden="true" />}
      className={styles.createModal}
      backdropClassName={styles.backdrop}
      footer={(
        <>
          <span />
          <span className={styles.footerButtons}>
            {props.canEdit ? (
              <>
                <Button onClick={props.onClose}>{t("common.cancel")}</Button>
                <Button variant="primary" disabled={saving || tooLong || unchanged} onClick={() => void save()}>
                  {t("collab.instructions.save")}
                </Button>
              </>
            ) : (
              <Button onClick={props.onClose}>{t("collab.instructions.close")}</Button>
            )}
          </span>
        </>
      )}
    >
      <p className={styles.dialogHint}>
        {props.canEdit ? t("collab.instructions.editHint") : t("collab.instructions.readHint")}
      </p>
      {props.canEdit ? (
        <>
          <textarea
            ref={editorRef}
            className={styles.instructionsInput}
            aria-label={t("collab.instructions.title")}
            value={draft}
            maxLength={MAX_INSTRUCTION_CHARS * 2}
            placeholder={t("collab.instructions.placeholder")}
            onChange={(event) => setDraft(event.target.value)}
          />
          <div className={styles.instructionsMeta}>
            <span className={tooLong ? styles.instructionsOver : undefined}>
              {t("collab.instructions.counter", { count: String(used), max: String(MAX_INSTRUCTION_CHARS) })}
            </span>
            {error ? <span className={styles.instructionsError} role="alert">{t("collab.instructions.saveFailed")}</span> : null}
          </div>
        </>
      ) : (
        <div className={styles.instructionsReadonly}>
          {props.instructions.text.trim() || t("collab.instructions.empty")}
        </div>
      )}
    </Modal>
  );
}

/**
 * The board's settings, laid out like Codex's project editor: a small label over one rounded group per topic —
 * the folder, then collaboration (shared sessions or "Turn on collaboration", and assist requests). Each row is an
 * icon and a name with its value, switch or arrow on the right; explanations sit behind a question mark. Stopping
 * sharing (or leaving, for a member) is a soft danger button at the bottom left rather than a switch: it removes
 * the cloud project, which cannot be undone. "Done" on the right closes the dialog; every change applies at once.
 */
export function ProjectBoardSettingsDialog(props: {
  open: boolean;
  project: MemmyAgentProject;
  shared: CollabProject | null;
  collab: CollabClient | null;
  /** API Key mode has no cloud account: this sharing group only explains the reason and offers no toggle. */
  shareAvailable: boolean;
  onClose: () => void;
  onShared: () => void;
  onUnshared: () => void;
  /** This project has been left: the board goes back to the project list, and local projects and tasks are still there. */
  onLeft: () => void;
  onPickSessions: () => void;
  /** How many of the project's own sessions could be shared, which decides whether choosing them is worth a dialog. */
  taskCount: number;
  /** Number of assists I took part in: the settings row reports the count and opening it shows the full history. */
  assistCount: number;
  onOpenAssistRecords: () => void;
  onNotice: (message: string) => void;
  onFailed: (message: string) => void;
  /** During the guide demo: destructive entries such as stop sharing and leave project stay usable, and only the background no longer gets a dark overlay. */
  demoActive?: boolean;
  onDemoReceivingOn?: () => void;
}) {
  const { t } = useTranslation();
  const [busy, setBusy] = useState(false);
  /** Which action is running, so a slow cloud says what it is doing instead of only greying the button. */
  const [action, setAction] = useState<"sharing" | "stopping" | "leaving" | null>(null);
  /** Asking again before the cloud project goes away, since members lose access either way. */
  const [confirm, setConfirm] = useState<"stop" | "leave" | null>(null);
  /** How many of the project's own sessions the cloud holds, shown as the sync row's value. */
  const [taskStats, setTaskStats] = useState<{ synced: number; total: number } | null>(null);
  // The local client is only used for "show in folder"; the preview page provides an empty context itself.
  const { clients } = useApiClients();
  const sharedId = props.shared?.id ?? null;
  const isOwner = props.shared?.role === "owner";

  useEffect(() => {
    if (props.open) setConfirm(null);
  }, [props.open, sharedId]);

  // The sync row says what is already there, so opening the settings reads the project's own sessions once.
  useEffect(() => {
    if (!props.open || !sharedId || !props.collab) {
      setTaskStats(null);
      return;
    }
    let cancelled = false;
    props.collab.listProjectTasks(sharedId)
      .then((tasks) => {
        if (cancelled) return;
        // Count only tasks that are not archived: archived ones are already collapsed in the sidebar and the dialog does not list them,
        // and this ratio has to match the batch shown in the dialog, otherwise it would say "1 / 21" while listing 3.
        const visible = tasks.filter((task) => !task.archived);
        setTaskStats({ synced: visible.filter((task) => task.included).length, total: visible.length });
      })
      .catch(() => {
        if (!cancelled) setTaskStats(null);
      });
    return () => {
      cancelled = true;
    };
  }, [props.open, sharedId, props.collab]);

  async function startSharing() {
    if (!props.collab || busy) return;
    setBusy(true);
    setAction("sharing");
    try {
      // Include the local project: one that is already shared gets the original cloud project back, and no second project of the same name is created.
      const created = await props.collab.createProject(props.project.name, props.project.rootPath, {
        localProjectId: props.project.id
      });
      addCollabProject(created.project);
      // Binding and project creation happen in one request: this only tells the backend the same value again, and a failure does not affect the binding that already exists.
      try {
        await props.collab.bindLocalProject(created.project.id, props.project.id);
      } catch (cause) {
        console.warn(`Project binding failed: ${messageOf(cause)}`);
      }
      // The cloud already has this project, so the local side records it and the UI does not wait for the next list refresh to show "shared".
      markCollabProjectBound(created.project.id, props.project.id);
      props.onShared();
      if (props.taskCount > 0) {
        // The project already has sessions: the person picks which of them members may read.
        requestTaskPicker(props.project.id);
      } else {
        // Nothing to choose yet; new sessions sync from now on.
        props.onNotice(t("collab.settings.sharedNoTasks"));
      }
    } catch (cause) {
      props.onFailed(messageOf(cause) || t("collab.settings.shareFailed"));
    } finally {
      setBusy(false);
      setAction(null);
    }
  }

  async function stopSharing() {
    if (!props.collab || !sharedId || busy) return;
    setBusy(true);
    setAction("stopping");
    try {
      let instructions: CollabInstructionsHandover = "none";
      try {
        instructions = (await props.collab.deleteProject(sharedId))?.instructions ?? "none";
      } catch (cause) {
        // Already gone from the cloud: the state the person asked for already holds, so the local record follows.
        if (!(cause instanceof ApiRequestError && cause.status === 404)) throw cause;
      }
      removeCollabProject(sharedId);
      props.onUnshared();
      // Background and rules stay in the creator's local project: the cloud content overwrites the old local content.
      if (instructions === "saved") props.onNotice(t("collab.settings.instructionsKept"));
    } catch (cause) {
      props.onFailed(messageOf(cause) || t("collab.settings.unshareFailed"));
    } finally {
      setBusy(false);
      setAction(null);
    }
  }

  /** Leaves a project someone else owns: the local project and its tasks stay, as after the owner stops sharing. */
  async function leaveProject() {
    if (!props.collab || !sharedId || busy) return;
    setBusy(true);
    setAction("leaving");
    try {
      try {
        await props.collab.leaveProject(sharedId);
      } catch (cause) {
        // No longer in it: what the person asked for already holds.
        if (!(cause instanceof ApiRequestError && cause.status === 404)) throw cause;
      }
      removeCollabProject(sharedId);
      await loadCollabProjects(props.collab);
      props.onLeft();
    } catch (cause) {
      props.onFailed(messageOf(cause) || t("collab.leave.failed"));
    } finally {
      setBusy(false);
      setAction(null);
    }
  }

  // While loading only a spinner, afterwards "none" or "x / y".
  const sessionsValue = taskStats === null
    ? null
    : taskStats.total === 0
      ? t("collab.settings.sessionsNone")
      : t("collab.settings.sessionsRatio", { synced: String(taskStats.synced), total: String(taskStats.total) });
  const revealProject = clients?.memmyAgent
    ? () => void clients.memmyAgent?.revealProject(props.project.id, { timeoutMs: 15_000 })
    : null;
  const canLeave = Boolean(sharedId) && props.shareAvailable;
  const dangerLabel = isOwner ? t("appFrame.project.stopSharing") : t("appFrame.project.leave");
  const confirmTitle = confirm === "leave" ? t("collab.leave.title") : t("collab.settings.stopTitle");
  const confirmBody = confirm === "leave"
    ? t("collab.leave.message", { name: props.project.name })
    : t("collab.settings.stopMessage");
  // The confirmation block fills the footer; normally the left holds the destructive action (or one in progress) and the right holds "done".
  const footer = confirm ? (
    <section className={styles.settingsConfirm} role="alertdialog" aria-label={confirmTitle}>
      <b>{confirmTitle}</b>
      <p>{confirmBody}</p>
      <div className={styles.settingsConfirmButtons}>
        <Button
          size="sm"
          variant="secondary"
          className={styles.settingsButton}
          disabled={busy}
          onClick={() => setConfirm(null)}
        >
          {t("collab.cancel")}
        </Button>
        {/* Deleting the cloud project and leaving the project are both destructive, drawn as a solid danger button like the sidebar confirmation */}
        <Button
          size="sm"
          variant="danger"
          disabled={busy}
          onClick={() => void (confirm === "leave" ? leaveProject() : stopSharing())}
        >
          {dangerLabel}
        </Button>
      </div>
    </section>
  ) : (
    <>
      {action ? (
        <p className={styles.settingsFooterStatus} role="status">
          {action === "sharing"
            ? t("collab.settings.sharing")
            : action === "stopping" ? t("collab.settings.stopping") : t("collab.settings.leaving")}
        </p>
      ) : canLeave ? (
        <button
          type="button"
          className={styles.settingsDangerSoft}
          disabled={busy}
          onClick={() => setConfirm(isOwner ? "stop" : "leave")}
        >
          {dangerLabel}
        </button>
      ) : <span />}
      <Button variant="primary" className={styles.settingsDoneButton} disabled={busy} onClick={props.onClose}>
        {t("collab.settings.done")}
      </Button>
    </>
  );

  return (
    <Modal
      open={props.open}
      title={t("collab.settings.title")}
      onClose={props.onClose}
      closeLabel={t("common.close")}
      closeContent={<X size={16} aria-hidden="true" />}
      className={`${styles.createModal} ${styles.simpleCreateModal} ${styles.settingsModal}`}
      backdropClassName={props.demoActive ? `${styles.backdrop} ${styles.backdropYield}` : styles.backdrop}
      bodyClassName={styles.settingsBody}
      footer={footer}
      footerClassName={styles.settingsFooter}
    >
      {/* Folder: a single row inside a group showing the last directory name, with the full path in the hover tooltip; clicking the row opens it in the system file manager */}
      <div className={styles.settingsSectionLabel}>{t("collab.settings.folder")}</div>
      <div className={styles.settingsGroup}>
        <button
          type="button"
          className={`${styles.settingsRow} ${styles.settingsRowAction}`}
          title={props.project.rootPath}
          aria-label={`${t("collab.settings.reveal")}：${formatWorkspacePath(props.project.rootPath)}`}
          disabled={!revealProject}
          onClick={() => revealProject?.()}
        >
          <Folder size={16} aria-hidden="true" className={styles.settingsRowIcon} />
          <span className={`${styles.settingsRowLabel} ${styles.settingsRowStrong}`}>{folderNameOf(props.project.rootPath)}</span>
          <ArrowUpRight size={15} aria-hidden="true" className={styles.settingsRowTrail} />
        </button>
      </div>

      {/* Collaboration: settings about members are grouped together, one item per row */}
      <div className={styles.settingsSectionLabel}>{t("collab.settings.sectionCollab")}</div>
      <div className={styles.settingsGroup}>
        {!props.shareAvailable ? (
          // API Key mode has no cloud account: it only states that signing in is required, the reason goes into the question mark, and no toggle is offered.
          <div className={`${styles.settingsRow} ${styles.settingsRowMuted}`}>
            <Users size={16} aria-hidden="true" className={styles.settingsRowIcon} />
            <span className={styles.settingsRowLabel}>{t("collab.create.shareToggle")}</span>
            <span className={styles.settingsRowHint}>
              <InfoHint
                placement="above"
                label={t("collab.create.shareHelpLabel")}
                text={t("collab.settings.shareByokHint")}
              />
            </span>
            <span className={styles.settingsRowValue}>{t("collab.settings.shareNeedsAccount")}</span>
          </div>
        ) : sharedId ? (
          // Shared: reports how many tasks are shared, and clicking the whole row goes to select them. Stopping sharing is not a toggle and sits at the bottom left.
          <button
            type="button"
            className={`${styles.settingsRow} ${styles.settingsRowAction}`}
            onClick={props.onPickSessions}
          >
            <Users size={16} aria-hidden="true" className={styles.settingsRowIcon} />
            <span className={styles.settingsRowLabel}>{t("collab.settings.sessionsRow")}</span>
            {sessionsValue === null ? (
              <span className={styles.settingsRowValue} role="status" aria-label={t("collab.loading")}>
                <Loader2 size={13} aria-hidden="true" className={styles.settingsSpinner} />
              </span>
            ) : (
              <span className={styles.settingsRowValue}>{sessionsValue}</span>
            )}
            <ChevronRight size={15} aria-hidden="true" className={styles.settingsRowTrail} />
          </button>
        ) : (
          // Not shared: the same sentence as "enable project collaboration" in project creation, and clicking anywhere on the row enables it (except the question mark).
          <div
            className={`${styles.settingsRow} ${styles.settingsRowAction}`}
            onClick={() => void startSharing()}
          >
            <Users size={16} aria-hidden="true" className={styles.settingsRowIcon} />
            <span className={styles.settingsRowLabel}>{t("collab.create.shareToggle")}</span>
            <span className={styles.settingsRowHint} onClick={(event) => event.stopPropagation()}>
              <InfoHint placement="above" label={t("collab.create.shareHelpLabel")} text={t("collab.settings.shareOffHint")} />
            </span>
            {/* The switch does not handle the click itself: the click bubbles to the row and fires once, and Space / Enter on the keyboard produce a click as well */}
            <button
              type="button"
              role="switch"
              aria-checked={false}
              aria-label={t("collab.create.shareToggle")}
              disabled={busy || !props.collab}
              className={`${styles.settingsSwitch} ${styles.settingsRowControl}`}
            />
          </div>
        )}

        {/* Member assist: whether you receive assist requests in this project (on by default when joining, and can be turned off at any time),
                and when enabled with time-limited grants they are listed under this row. It appears only in account mode and in shared projects. */}
        {sharedId && props.shareAvailable ? (
          <CollabAssistProjectSettings
            client={props.collab}
            projectId={sharedId}
            // When settings open, draw from the state the list carried instead of reading the cloud again: drawing it wrong first and flipping it shows one flicker.
            initialEnabled={props.shared?.acceptAssist ?? null}
            onEnabledChange={(enabled) => {
              if (enabled) props.onDemoReceivingOn?.();
            }}
          />
        ) : null}

        {/* Assist history: the board no longer has an "assist" tab, so history is read here; visible only to the requester and the executor. */}
        {sharedId && props.shareAvailable ? (
          <button
            type="button"
            className={`${styles.settingsRow} ${styles.settingsRowAction}`}
            data-collab-assist-records-row=""
            onClick={props.onOpenAssistRecords}
          >
            <LifeBuoy size={16} aria-hidden="true" className={styles.settingsRowIcon} />
            <span className={styles.settingsRowLabel}>{t("collab.assist.recordsRow")}</span>
            <span className={styles.settingsRowValue}>{props.assistCount}</span>
            <ChevronRight size={15} aria-hidden="true" className={styles.settingsRowTrail} />
          </button>
        ) : null}
      </div>
    </Modal>
  );
}

/** Show only the last directory name, keeping the full path for the hover tooltip. */
function folderNameOf(path: string): string {
  const parts = path.split(/[\\/]/u).filter(Boolean);
  return parts[parts.length - 1] ?? path;
}

/**
 * A cloud session read as a conversation: the person's question, then the Agent's answer.
 * Tool steps stay in the stored transcript and are not drawn here. Members can read each other's
 * sessions, but only the person who shared one can delete it, which the board's row menu already enforces.
 *
 * It floats on the right of the board rather than opening as a dialog: the list stays visible, so reading
 * someone else's task never loses the place it came from.
 */
function SessionReaderPanel(props: {
  session: { session: CollabProjectSession; turns: CollabSessionTurn[] } | null;
  loading: boolean;
  /** Linked Agents use their local name; built-in Agents use the product name. */
  resolveAgentName: (sourceId: string) => string;
  onClose: () => void;
  /** Copy the link of this task for another Agent to read the full text. */
  onCopy: (session: CollabProjectSession) => void;
  /** Open a new task under the project to continue this one: the same action as "continue task" in the row's "..." menu. */
  onContinue: (session: CollabProjectSession) => void;
}) {
  const { t } = useTranslation();
  const titleId = useId();
  const panelRef = useRef<HTMLElement | null>(null);
  const panelWidth = useReaderPanelWidth(READER_PANEL_WIDTH_STORAGE_KEY, t("collab.reader.resize"));
  const data = props.session;
  const open = data !== null;
  const name = data ? data.session.memberName || (data.session.mine ? t("collab.session.you") : "") : "";
  const agentName = data ? props.resolveAgentName(data.session.source) || "Agent" : "";
  const agentLogo = data ? agentSourceLogoUrl(data.session.source) : undefined;

  // Esc closes the panel and focus moves into it while it is open, so a reader who never touches the mouse still
  // ends up in the task they just opened.
  useEffect(() => {
    if (!open) return;
    function handleKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") props.onClose();
    }
    document.addEventListener("keydown", handleKeyDown);
    panelRef.current?.focus();
    return () => document.removeEventListener("keydown", handleKeyDown);
  }, [open, props.onClose]);

  if (!data) return null;

  const spoken = (data.turns.flatMap((turn) => {
    const question = visibleQuestion(turn.question);
    const reply = visibleReply(turn.reply);
    return question || reply ? [{ question, reply, startedAt: turn.startedAt }] : [];
  })).map((turn, index) => ({ ...turn, number: index + 1 }));
  // A task comes from a single Agent: the name and icon are marked once and the reply body stays clean.
  const firstAgent = spoken.findIndex((turn) => turn.reply);
  const moment = stampLabel(taskStamp(data.session.lastActiveAt), t);
  const when = taskDayGroup(data.session.lastActiveAt) === "today"
    ? `${t("collab.sessions.group.today")} ${moment}`
    : moment;

  return createPortal(
    <div className={styles.readerLayer}>
      {/* The board is not dimmed: only a barely visible haze is laid on, and clicking outside the panel closes it */}
      <button
        type="button"
        className={styles.readerScrim}
        aria-label={t("common.close")}
        tabIndex={-1}
        onClick={props.onClose}
      />
      <aside
        ref={panelRef}
        data-demo-guide="reader-panel"
        className={styles.readerPanel}
        role="dialog"
        aria-modal="false"
        aria-labelledby={titleId}
        data-collab-reader=""
        tabIndex={-1}
        style={panelWidth.style}
      >
        {panelWidth.handle}
        <header className={styles.readerHead}>
          <span
            className={`${styles.avatar} ${styles.avatarSoft} ${styles.readerHeadAvatar}`}
            style={{ "--member": memberColor(name) } as CSSProperties}
            aria-hidden="true"
          >
            {Array.from(name)[0] ?? "?"}
          </span>
          <div className={styles.readerHeadText}>
            <h2 id={titleId} className={styles.readerTitle}>{data.session.title}</h2>
            <div className={styles.readerHeadMeta}>
              <span>{[name, when].filter(Boolean).join(" · ")}</span>
              {data.session.mine ? null : <span className={styles.readerBadge}>{t("collab.reader.readOnly")}</span>}
            </div>
          </div>
          <div className={styles.readerActions}>
            {/* The header of the read-only panel can also continue the work: the entry used to exist only in the row's "..." menu, and reaching the last item should not mean leaving the panel to find it. */}
            <button
              type="button"
              className={styles.readerContinue}
              data-demo-guide="reader-continue"
              onClick={() => props.onContinue(data.session)}
            >
              {t("collab.session.continue")}
            </button>
            <button
              type="button"
              className={styles.readerAction}
              aria-label={t("collab.session.copyLink")}
              title={t("collab.session.copyLink")}
              onClick={() => props.onCopy(data.session)}
            >
              <Link2 size={15} aria-hidden="true" />
            </button>
            <button
              type="button"
              className={styles.readerAction}
              aria-label={t("common.close")}
              title={t("common.close")}
              onClick={props.onClose}
            >
              <X size={16} aria-hidden="true" />
            </button>
          </div>
        </header>
        <CollabConversationBody key={data.session.id}>
          {data.session.trimmed ? (
            <p className={styles.readerTrimmed}>{t("collab.reader.trimmed")}</p>
          ) : null}
          {spoken.length === 0 ? (
            <p className={styles.loading}>{t("collab.reader.empty")}</p>
          ) : spoken.map((turn, index) => {
            // When the panel opens only the first few turns are really on screen: the rest are placeholders at an estimated height and expand near the viewport through AgentMessageContent
            // itself. Otherwise all the Markdown and code blocks of a long task would be computed in one commit and a click would wait hundreds of milliseconds.
            const defer = index >= READER_IMMEDIATE_TURNS && Boolean(turn.reply) && isLikelyExpensiveAgentMarkdown(turn.reply);
            return (
              <article key={`${turn.startedAt}-${turn.number}`} className={styles.readerTurn}>
                {spoken.length > 1 ? (
                  <span className={styles.readerTurnIndex}>{t("collab.reader.turn", { index: String(turn.number) })}</span>
                ) : null}
                {turn.question ? (
                  <div className={styles.readerUser} data-collab-role="user">
                    <p className={styles.readerUserBubble}>{turn.question}</p>
                  </div>
                ) : null}
                {turn.reply ? (
                  <div className={styles.readerAgent} data-collab-role="agent">
                    {turn.number === spoken[firstAgent]?.number ? (
                      <div className={styles.readerAgentHead}>
                        {agentLogo ? (
                          <img className={styles.readerAgentLogo} src={agentLogo} alt="" />
                        ) : (
                          <span className={styles.readerAgentMark} aria-hidden="true">{Array.from(agentName)[0] ?? "A"}</span>
                        )}
                        <span>{agentName}</span>
                      </div>
                    ) : null}
                    <AgentMessageContent
                      content={turn.reply}
                      readOnlyFileReferences
                      deferRender={defer}
                      deferredRevealDelayMs={defer
                        ? READER_DEFERRED_REVEAL_START_MS + (index - READER_IMMEDIATE_TURNS) * READER_DEFERRED_REVEAL_STEP_MS
                        : 0}
                    />
                  </div>
                ) : null}
              </article>
            );
          })}
        </CollabConversationBody>
        <footer className={styles.readerFoot}>{t("collab.reader.hint")}</footer>
      </aside>
    </div>,
    document.body
  );
}

export { visibleQuestion, visibleReply } from "./collab-board-text.js";

/** New project: an online project (default) or a local one, per the prototype. */
export function AssociateSessionsModal(props: {
  open: boolean;
  collab: CollabClient;
  project: CollabProject;
  /** How many tasks each member can share, sent down by the cloud; the default is used when it is absent so tests and older callers need not pass it. */
  sessionsPerMember?: number;
  onClose: () => void;
  onLinked: (result: CollabSyncResult) => void | Promise<void>;
  /** Whether "use collaboration projects in other Agents" has been granted; without it the dialog only shows the authorization explanation and reads no local records. */
  accessGranted?: boolean;
  /** Agents listed in the authorization explanation and those turned off among them: what this screen talks about. */
  accessAgents?: ReadonlyArray<{ sourceId: string; name: string; enabled: boolean; available: boolean }>;
  /** Grant in place inside the dialog: returns true on success and the list appears in the same dialog immediately. */
  onGrantAccess?: () => Promise<boolean>;
  /**
   * Display mode of the guide: it really scans local history sessions, but nothing can be checked and nothing is saved.
   *
   * What the guide explains is "you can pick here later", so the dialog is laid out in full: the mask covers the whole dialog,
   * the buttons and checkboxes inside accept no interaction, and the close button and Esc are removed so nobody is taken out of the guide.
   */
  demoGuide?: boolean;
  /** The scan of display mode has finished (success and failure are both reported): only then does the guide allow "next". */
  onDemoScanSettled?: (count: number) => void;
}) {
  const { t } = useTranslation();
  const appState = useOptionalAppState();
  const [sessions, setSessions] = useState<LocalAgentSession[] | null>(null);
  const [saved, setSaved] = useState<CollabLinks>(EMPTY_LINKS);
  const [links, setLinks] = useState<CollabLinks>(EMPTY_LINKS);
  const [agentId, setAgentId] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirmUnlinkGroup, setConfirmUnlinkGroup] = useState(false);
  const [addAgentOpen, setAddAgentOpen] = useState(false);
  const [granting, setGranting] = useState(false);
  /** Added Agents: used only for the list in the add dialog; Agents the user added do not enter the left list. */
  const [addedAgents, setAddedAgents] = useState<AddedAgent[]>([]);
  const { collab, open, project } = props;
  /** Checking more than this prompts and keeps only the most recently interacted ones; the default matches the cloud. */
  const sessionsPerMember = props.sessionsPerMember ?? DEFAULT_SESSIONS_PER_MEMBER;
  /** Whether "use collaboration projects in other Agents" has been granted: treated as granted when absent, and only pages involving authorization pass it. */
  const accessGranted = props.accessGranted ?? true;
  /** Display mode: scan only, nothing selectable, all interaction removed. */
  const demoGuide = props.demoGuide === true;
  /** The callback is supplied by the board on every render and is put in a ref only so it does not restart the scan. */
  const demoSettledRef = useRef(props.onDemoScanSettled);
  demoSettledRef.current = props.onDemoScanSettled;
  useEffect(() => {
    if (!open || !demoGuide) return undefined;
    // Without a grant only the authorization explanation (the curtain) is shown and local records are not read: they cannot be read anyway, and reading would report "0 sessions" to the guide.
    // Once authorization completes `accessGranted` becomes true, this block runs again and really reads the sessions of every Agent on this machine.
    if (!accessGranted) return undefined;
    // This is a real scan: it does not wait for the previous cache and reads the sessions of every Agent on this machine straight away.
    let cancelled = false;
    setSessions(null);
    setError(null);
    collab.listLocalSessions({ limit: MAX_LOCAL_SESSIONS, fresh: true })
      .then((listing) => {
        if (cancelled) return;
        setSessions(listing.sessions);
        demoSettledRef.current?.(listing.sessions.length);
      })
      .catch((cause: unknown) => {
        if (cancelled) return;
        // A scan that yields nothing still counts as a result: the card says "nothing to link for now" and the person is not stuck here.
        setSessions([]);
        setError(messageOf(cause));
        demoSettledRef.current?.(0);
      });
    return () => {
      cancelled = true;
    };
  }, [accessGranted, collab, demoGuide, open]);
  /** Agents listed in the authorization explanation: only the available ones, and the disabled ones are explained in one sentence. */
  const gateAgents = (props.accessAgents ?? []).filter((agent) => agent.available && agent.enabled);
  const gateDisabledNames = (props.accessAgents ?? []).filter((agent) => agent.available && !agent.enabled).map((agent) => agent.name);
  /** Read the added list once when the add dialog opens and re-read it after a removal; Agents the user added do not enter the left list. */
  const reloadAddedAgents = useCallback(async () => {
    if (!collab) return;
    const agents = await collab.listAddedAgents().catch(() => null);
    if (agents) setAddedAgents(agents);
  }, [collab]);
  useEffect(() => {
    if (!open || !addAgentOpen) return;
    void reloadAddedAgents();
  }, [addAgentOpen, open, reloadAddedAgents]);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setConfirmUnlinkGroup(false);
    setSessions(null);
    setSaved(EMPTY_LINKS);
    setLinks(EMPTY_LINKS);
    setAgentId(null);
    setQuery("");
    setExpanded(new Set());
    setError(null);
    // Display mode scans on its own (see the demoGuide effect above): no cache is read here, otherwise the two results would overwrite each other.
    if (demoGuide) return;
    // Without a grant no local record is read: the dialog holds only the authorization explanation, and this block runs again after granting.
    if (!accessGranted) return;
    // The last scan shows at once; when it is older, the newer list replaces it a few seconds later.
    Promise.all([collab.listLocalSessions({ limit: MAX_LOCAL_SESSIONS }), collab.getLinks(project.id)])
      .then(([listing, current]) => {
        if (cancelled) return;
        setSessions(listing.sessions);
        setSaved(current);
        setLinks(current);
        if (!listing.refreshing) return;
        void collab.listLocalSessions({ limit: MAX_LOCAL_SESSIONS, fresh: true })
          .then((fresh) => {
            if (!cancelled) setSessions(fresh.sessions);
          })
          .catch(() => undefined);
      })
      .catch((cause: unknown) => {
        if (!cancelled) setError(messageOf(cause));
      });
    return () => {
      cancelled = true;
    };
  }, [accessGranted, collab, demoGuide, open, project.id]);

  /** Grant in place: after a successful grant the same dialog lists tasks directly, without closing and clicking again. */
  async function grantAccess() {
    if (granting || !props.onGrantAccess) return;
    setGranting(true);
    setError(null);
    try {
      if (!(await props.onGrantAccess())) setError(t("collab.access.failed"));
    } catch {
      setError(t("collab.access.failed"));
    } finally {
      setGranting(false);
    }
  }

  /**
   * The left side lists only Agents whose tasks Memmy can read. Agents added by the user do not appear: Memmy does not read their records,
   * and their tasks have to be submitted into the project by that Agent, so there is no history to check.
   */
  const agents = useMemo(() => {
    const seen = new Map<string, string>();
    for (const session of sessions ?? []) if (!seen.has(session.sourceId)) seen.set(session.sourceId, session.agentName);
    return [...seen.entries()].map(([sourceId, name]) => ({ sourceId, name }));
  }, [sessions]);

  /**
   * The Agent used by the list lags the navigation bar by one frame: a click shows the selected state at once and the list content follows.
   * The two agree once things settle; only the render priority differs.
   */
  const shownAgentId = useDeferredValue(agentId);
  const activeAgent = agents.find((agent) => agent.sourceId === shownAgentId) ?? agents.find((agent) => agentHasLinks(links, agent.sourceId)) ?? agents[0] ?? null;
  const kind = activeAgent ? groupingKind(activeAgent.sourceId) : "directory";
  const view = useMemo(
    () => (activeAgent ? groupAgentSessions(sessions ?? [], activeAgent.sourceId, query) : { groups: [], ungrouped: [] }),
    [activeAgent, query, sessions]
  );
  // Serializing both selection trees to JSON and sorting on every render is wasteful: when neither changes, the previous result is reused.
  const changed = useMemo(() => !linksEqual(links, saved), [links, saved]);
  /** Number of tasks the current selection would link, used to warn before submitting that the cloud keeps only the latest {sessionsPerMember}. */
  const selectedCount = useMemo(
    () => (sessions ?? []).filter((session) => isSessionChecked(links, session)).length,
    [sessions, links]
  );

  function toggleExpanded(groupId: string) {
    setExpanded((current) => {
      const next = new Set(current);
      if (next.has(groupId)) next.delete(groupId);
      else next.add(groupId);
      return next;
    });
  }

  async function confirm() {
    if (!changed || busy) return;
    setBusy(true);
    setError(null);
    try {
      await props.onLinked(await collab.saveLinks(project.id, links));
    } catch {
      // A multi-task unlink can have succeeded in part; keep the selection so the person can retry.
      setError(t("collab.pick.saveFailedRetry"));
    } finally {
      setBusy(false);
    }
  }

  function requestSave() {
    if (!changed || busy) return;
    // Only removing a previously saved whole group needs confirmation; exclusions of individual sessions do not.
    const removedGroup = saved.groups.some((group) => !findGroupLink(links, group.sourceId, group.groupId));
    if (removedGroup) setConfirmUnlinkGroup(true);
    else void confirm();
  }

  function sessionRow(session: LocalAgentSession, nested: boolean) {
    // Tasks in an archive can be linked like plain ones: the backend decompresses it only when the body is needed.
    const checked = isSessionChecked(links, session);
    const excluded = !checked && Boolean(session.group && findGroupLink(links, session.sourceId, session.group.id));
    const summary = readableSummary(session.lastQuestion);
    return (
      <label
        key={localSessionKey(session)}
        className={`${styles.pickRow} ${nested ? styles.pickRowNested : ""}`}
        title={summary || session.title}
      >
        <input
          type="checkbox"
          checked={checked}
          onChange={() => setLinks((current) => toggleSessionLink(current, session))}
        />
        {/* The title of a linked Agent comes from its own index; when the index lags, fall back to the latest question instead of showing an empty row */}
        <span className={`${styles.pickTitle} ${excluded ? styles.pickTitleExcluded : ""}`} title={summary || session.title}>
          {session.title || summary || t("appFrame.search.untitled")}
        </span>
        <span className={styles.meta}>
          {excluded ? t("collab.pick.excluded") : formatSessionTime(session.updatedAt)}
        </span>
      </label>
    );
  }

  /**
   * The list body is rebuilt only when the data really changes. When switching Agent the selected state of the navigation bar is drawn at once,
   * and the rebuild of the list waits for the next frame (`useDeferredValue`), so a click gets feedback without waiting for this render.
   */
  const pickerList = useMemo(() => (
        <div className={styles.pickList}>
          {sessions === null && !error ? (
            <p className={styles.loading}>{t("collab.pick.loading")}</p>
          ) : !view.groups.length && !view.ungrouped.length ? (
            <p className={styles.loading}>{t("collab.pick.empty")}</p>
          ) : (
            <>
              {view.groups.length ? <p className={styles.pickSection}>{t(`collab.pick.unit.${kind}` as MessageKey)}</p> : null}
              {view.groups.map((item) => {
                const state = groupCheckState(links, activeAgent!.sourceId, item);
                const isOpen = Boolean(query.trim()) || expanded.has(item.group.id);
                const GroupIcon = kind === "directory" ? Folder : Layers;
                return (
                  <div key={item.group.id} className={styles.groupBlock}>
                    <div className={styles.groupRow}>
                      <input
                        type="checkbox"
                        aria-label={item.group.label}
                        checked={state === "checked"}
                        ref={(element) => {
                          if (element) element.indeterminate = state === "mixed";
                        }}
                        onChange={() => setLinks((current) => {
                          // Search narrows visible rows, not the scope of the whole-group operation.
                          const complete = groupAgentSessions(sessions ?? [], activeAgent!.sourceId, "").groups
                            .find((group) => group.group.id === item.group.id) ?? item;
                          return toggleGroupLink(current, activeAgent!.sourceId, complete);
                        })}
                      />
                      <button type="button" className={styles.groupToggle} aria-expanded={isOpen} title={item.group.path ?? item.group.label} onClick={() => toggleExpanded(item.group.id)}>
                        <span className={styles.groupIcon}><GroupIcon size={15} aria-hidden="true" /></span>
                        <span className={styles.groupText}>
                          <span className={styles.groupName}>{item.group.label}</span>
                          {findGroupLink(links, activeAgent!.sourceId, item.group.id) ? <span className={styles.groupHint}>{t("collab.pick.wholeGroup")}</span> : null}
                        </span>
                        {isOpen ? <ChevronDown size={15} aria-hidden="true" /> : <ChevronRight size={15} aria-hidden="true" />}
                      </button>
                    </div>
                    {isOpen ? item.sessions.map((session) => sessionRow(session, true)) : null}
                  </div>
                );
              })}
              {view.ungrouped.length ? <p className={styles.pickSection}>{t(`collab.pick.ungrouped.${kind}` as MessageKey)}</p> : null}
              {view.ungrouped.map((session) => sessionRow(session, false))}
            </>
          )}
        </div>
  ), [error, sessions, view, kind, activeAgent, links, expanded, query, t]);

  return (
    <>
    <Modal
      open={props.open}
      title={t("collab.pick.title")}
      subtitle={t("collab.pick.subtitle", { project: project.name })}
      onClose={busy || confirmUnlinkGroup || demoGuide ? undefined : props.onClose}
      closeLabel={t("common.close")}
      closeContent={<X size={16} aria-hidden="true" />}
      // Display mode narrows the dialog a little so the explanation card fits against its left side and does not cover the session list just scanned.
      className={demoGuide ? `${styles.pickModal} ${styles.pickModalDemo}` : styles.pickModal}
      backdropClassName={demoGuide ? `${styles.backdrop} ${styles.backdropYield}` : styles.backdrop}
      bodyClassName={styles.pickBodyWrap}
      footerClassName={styles.pickFooter}
      demoGuideAnchor={demoGuide ? "associate-pick" : undefined}
      // Display mode has no footer: no buttons and no explanatory text, since the guide card on the left carries the state.
      footer={demoGuide ? undefined : (
        <>
          {error ? <span className={styles.error} role="alert">{error}</span> : <span />}
          <span className={styles.footerButtons}>
            {/* Cancel keeps its frame: same position and same look as in the project creation dialog, not mixed in with the body */}
            <Button variant="secondary" className={styles.pickFooterButton} disabled={busy} onClick={props.onClose}>
              {t("collab.cancel")}
            </Button>
            {/* Without a grant there is no selection to save: the button in this branch is "authorize and continue", and after clicking the body turns into the task list. */}
            {accessGranted ? (
              <Button variant="primary" className={styles.pickFooterButton} disabled={!changed || busy} onClick={requestSave}>
                {busy ? t("collab.pick.saving") : t("collab.pick.save")}
              </Button>
            ) : (
              <Button variant="primary" className={styles.pickFooterButton} disabled={granting} onClick={() => void grantAccess()}>
                {granting ? t("collab.access.installing") : t("collab.pick.gateGrant")}
              </Button>
            )}
          </span>
        </>
      )}
    >
      {!accessGranted ? (
        /* Not granted: the same dialog only shows the authorization explanation, lists no local records and offers no "save". */
        <div className={styles.pickBody} inert={demoGuide ? true : undefined}>
          <div className={styles.gate}>
            <Memmy pose="shield" size={72} className={styles.gateMascot} />
            <h3 className={styles.gateTitle}>{t("collab.pick.gate")}</h3>
            <p className={styles.gateText}>{t("collab.pick.gateHint", { project: project.name })}</p>
            <CollabAgentChips agents={gateAgents} />
            {gateDisabledNames.length ? (
              <p className={styles.gateOff}>{t("collab.pick.gateDisabled", { names: gateDisabledNames.join("、") })}</p>
            ) : null}
            <p className={styles.gateSmall}>{t("collab.pick.gateNote")}</p>
          </div>
        </div>
      ) : (
      <div className={styles.pickBody} inert={demoGuide ? true : undefined}>
        <div className={styles.agentColumn}>
        <nav className={styles.agentList} aria-label="Agent">
          {agents.map((agent) => {
            const logo = agentSourceLogoUrl(agent.sourceId);
            const active = agent.sourceId === (agentId ?? activeAgent?.sourceId);
            return (
              <button
                key={agent.sourceId}
                type="button"
                aria-pressed={active}
                className={`${styles.agentItem} ${active ? styles.agentItemActive : ""}`}
                onClick={() => {
                  setAgentId(agent.sourceId);
                  setQuery("");
                }}
              >
                <span className={styles.agentLogo}>{logo ? <img src={logo} alt="" /> : <span className={styles.agentMark}>{Array.from(agent.name)[0] ?? "A"}</span>}</span>
                <span className={styles.agentText}>
                  <span className={styles.agentName}>{pickerAgentName(agent)}</span>
                  {/* The second line only says what it groups by; whether tasks are linked is shown by the green dot on the right */}
                  <span className={styles.agentHint}>{t(`collab.pick.groupBy.${groupingKind(agent.sourceId)}` as MessageKey)}</span>
                </span>
                {agentHasLinks(links, agent.sourceId) ? <span className={styles.agentDot} aria-hidden="true" /> : null}
              </button>
            );
          })}
        </nav>
          <button type="button" className={styles.addAgent} title={t("collab.pick.addAgentHint")} onClick={() => { setAddAgentOpen(true); }}>
            <span className={styles.addAgentMark} aria-hidden="true"><Plug size={14} /></span>
            {/* The entry takes one line only: the explanation of the second line moves into the hover tooltip because this column is too narrow for two lines */}
            <span className={styles.addAgentLabel}>{t("collab.pick.addAgent")}</span>
          </button>
        </div>
        <section className={styles.pickMain}>
          <label className={styles.search}>
            <Search size={14} aria-hidden="true" />
            <input
              value={query}
              placeholder={activeAgent ? t("collab.pick.searchIn", { agent: pickerAgentName(activeAgent) }) : t("collab.pick.search")}
              aria-label={t("collab.pick.search")}
              onChange={(event) => setQuery(event.target.value)}
            />
          </label>
          {pickerList}
        </section>
      </div>
      )}
    </Modal>
    <ConfirmDialog
      open={props.open && confirmUnlinkGroup}
      title={t("collab.pick.unlinkGroupTitle")}
      message={t("collab.pick.unlinkGroupMessage")}
      cancelLabel={t("collab.cancel")}
      confirmLabel={t("collab.pick.unlinkGroupConfirm")}
      confirmVariant="danger"
      icon={null}
      onCancel={() => setConfirmUnlinkGroup(false)}
      onConfirm={() => {
        setConfirmUnlinkGroup(false);
        void confirm();
      }}
    />
    <CollabAgentConnectDialog
      open={props.open && addAgentOpen}
      projectName={props.project.name}
      added={addedAgents}
      collab={collab}
      onRemoved={() => void reloadAddedAgents()}
      onClose={() => setAddAgentOpen(false)}
      onStart={(name, skillDirectory) => {
        // This step only creates a local task: the skill is installed into the target Agent by that task, and once installed collaboration projects are usable in that Agent.
        if (!appState) return;
        const projectId = resolveCollabConnectProjectId(props.project, appState.state.agent.projects);
        writePendingFirstEncounterTaskLaunch(
          typeof window === "undefined" ? undefined : window.sessionStorage,
          buildCollabAgentConnectPrompt(name, skillDirectory),
          projectId ? { projectId } : {}
        );
        appState.dispatch(agentActions.newChatRequested());
        appState.dispatch(appActions.navigate("/main"));
        setAddAgentOpen(false);
        props.onClose();
      }}
    />
    </>
  );
}

/**
 * A reason placed inside a sentence of its own: the cloud's error text may or may not end with punctuation, and the
 * sentence that follows starts right after it. Without this, "请稍后重试" runs straight into "共享内容…".
 */
function sentence(text: string): string {
  const trimmed = text.trim();
  if (!trimmed) return "";
  return /[。！？.!?]$/u.test(trimmed) ? trimmed : `${trimmed}。`;
}

function messageOf(cause: unknown): string {
  const raw = cause instanceof Error ? cause.message.trim() : String(cause).trim();
  return raw.startsWith("[") || raw.startsWith("{") ? "" : raw;
}
