/**
 * 草稿里的共享选择。在已共享的项目里新建任务默认共享给成员，用户可在发送前关掉。草稿在发出第一条消息之前
 * 还没有会话 id，本机后端无从记录，所以先记在这里：会话建立时由 `handOffDraftShare` 把这张草稿的选择交给
 * 新会话，再走与已有任务相同的接口。
 *
 * <p>默认只在草稿上生效。已有任务没有记录时一律按「不共享」处理（本机后端的规则），不会因为这里的默认值
 * 被改成共享；由系统新建的任务（例如「添加 Agent 支持」）不经过 `handOffDraftShare`，同样不共享。</p>
 */
import type { CollabClient, CollabTaskSharing } from "../api/collab-client.js";

/** 已共享项目里的新建任务默认共享给成员。 */
const DRAFT_SHARE_DEFAULT = true;

/** 草稿上的选择，键是草稿的 scope key（`draft-<n>`）。关掉也要记，否则会落回默认值。 */
const draftIntents = new Map<string, boolean>();

/** Let the composer and its switch wait for the same automatic share. */
const pendingShares = new Map<string, Promise<CollabTaskSharing | null>>();

/** 这张草稿当前是否共享：没动过开关时取默认值。 */
export function draftShareIntent(draftScopeKey: string): boolean {
  return draftIntents.get(draftScopeKey) ?? DRAFT_SHARE_DEFAULT;
}

/** 记下用户在草稿上的选择。 */
export function setDraftShareIntent(draftScopeKey: string, shared: boolean): void {
  draftIntents.set(draftScopeKey, shared);
}

/**
 * 取出并清除这张草稿的选择：会话已建立，之后由本机记录说了算。草稿不在已共享的项目里时，
 * 输入框旁没有开关，一律不共享。
 */
export function takeDraftShareIntent(draftScopeKey: string, inSharedProject: boolean): boolean {
  const shared = draftShareIntent(draftScopeKey);
  draftIntents.delete(draftScopeKey);
  return inSharedProject && shared;
}

export function pendingDraftShare(conversationId: string): Promise<CollabTaskSharing | null> | undefined {
  return pendingShares.get(conversationId);
}

/**
 * 新会话建立时调用：按草稿的选择决定是否共享，需要共享就写入本机记录。草稿不在已共享的项目里、
 * 没有协作客户端、或用户在草稿里关掉了开关时什么都不做，返回 null。
 * Returns the saved sharing state, including whether the backend queued an upload.
 */
export function handOffDraftShare(input: {
  collab: Pick<CollabClient, "setTaskSharing" | "taskSharing"> | null;
  /** 草稿所属项目对应的云端项目 id；本机项目、没有协作时为 null。 */
  onlineProjectId: string | null;
  draftScopeKey: string;
  chatId: string;
}): Promise<CollabTaskSharing | null> | null {
  const { collab, onlineProjectId, draftScopeKey, chatId } = input;
  const inSharedProject = Boolean(onlineProjectId && collab);
  if (!takeDraftShareIntent(draftScopeKey, inSharedProject) || !onlineProjectId || !collab) return null;
  // A request can fail after the backend has saved the setting. Read it back before showing an error.
  const pending = collab.setTaskSharing(onlineProjectId, chatId, true)
    .catch(() => collab.taskSharing(onlineProjectId, chatId))
    .catch(() => null)
    .finally(() => {
      if (pendingShares.get(chatId) === pending) pendingShares.delete(chatId);
    });
  pendingShares.set(chatId, pending);
  return pending;
}

/** Test seam: drops every recorded choice. */
export function resetShareIntents(): void {
  draftIntents.clear();
  pendingShares.clear();
}
