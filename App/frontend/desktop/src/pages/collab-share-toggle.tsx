/**
 * 任务级的共享开关：协作项目里一条 Memmy 任务是否对成员可见。只在已共享的项目里出现。
 *
 * <p>新建任务（草稿）默认开启，用户可在发送前关掉；选择先记在本机，发送第一条消息后由 home-page 交给新会话。
 * 已有任务直接读写本机接口，没有记录时按未共享显示，状态以本项目自己的 links 文件为准，所以换一台设备
 * 或换个成员看到的都是各自的选择。</p>
 */
import { Cloud, CloudOff } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import type { CollabClient } from "../api/collab-client.js";
import {
  draftShareIntent,
  pendingDraftShare,
  setDraftShareIntent
} from "../app/collab-share-intent.js";
import { Tooltip } from "../components/tooltip.js";
import { useTranslation } from "../i18n/use-translation.js";

export type CollabShareToggleProps = {
  collab: CollabClient | null;
  /** 云端项目 id。 */
  projectId: string;
  /** 当前会话 id；草稿为 null，此时只在发送后生效。 */
  conversationId: string | null;
  /** 草稿的 scope key，用来记住发送前的选择。 */
  draftScopeKey: string;
  /** 保存失败时通知页面；文案由页面按语言取。 */
  onError: () => void;
  onShared?: () => void;
};

export function CollabShareToggle(props: CollabShareToggleProps) {
  const { t } = useTranslation();
  const { collab, projectId, conversationId, draftScopeKey, onError, onShared } = props;
  const [shared, setShared] = useState(() => (conversationId ? Boolean(pendingDraftShare(conversationId)) : draftShareIntent(draftScopeKey)));
  const [loaded, setLoaded] = useState(false);
  const [saving, setSaving] = useState(false);

  // 草稿显示自己的选择（默认开启）；已有任务读一次本机记录。刚发完第一条消息时，草稿交过来的「共享」
  // 可能还没写进本机记录，先按它显示。
  useEffect(() => {
    if (!conversationId) {
      setShared(draftShareIntent(draftScopeKey));
      setLoaded(true);
      return;
    }
    const pending = pendingDraftShare(conversationId);
    setShared(Boolean(pending));
    setLoaded(false);
    if (!collab) return;
    let cancelled = false;
    const sharing = pending ?? collab.taskSharing(projectId, conversationId).catch(() => null);
    void sharing.then((state) => {
      if (cancelled) return;
      setShared(state?.shareMode !== undefined || state?.shared === true);
      setLoaded(true);
    });
    return () => {
      cancelled = true;
    };
  }, [collab, conversationId, draftScopeKey, projectId]);

  const toggle = useCallback(async () => {
    if (saving || (conversationId && !loaded)) return;
    const next = !shared;
    if (!conversationId) {
      setDraftShareIntent(draftScopeKey, next);
      setShared(next);
      return;
    }
    if (!collab) return;
    setSaving(true);
    setShared(next);
    try {
      const state = await collab.setTaskSharing(projectId, conversationId, next);
      setShared(state.shareMode !== undefined || state.shared === true);
      if (state.shareMode !== undefined || state.shared) onShared?.();
    } catch {
      setShared(!next);
      onError();
    } finally {
      setSaving(false);
    }
  }, [collab, conversationId, draftScopeKey, loaded, onError, onShared, projectId, saving, shared]);

  // 草稿还没有共享任何内容，所以不写「已共享」，开关的开合由图标颜色表示。
  const label = shared && conversationId ? t("collab.share.shared") : t("collab.share.label");

  // 图标本身说不清这个云是什么意思：悬停给一句解释，告诉人改动会同步给项目成员。
  return (
    <Tooltip content={t("collab.share.hintProject")}>
      <button
        type="button"
        role="switch"
        aria-checked={shared}
        aria-label={label}
        disabled={saving || (Boolean(conversationId) && !loaded)}
        onClick={() => void toggle()}
        className={`composer-share-chip${shared ? " composer-share-chip--on" : ""}`}
      >
        {shared ? <Cloud size={14} strokeWidth={1.9} aria-hidden="true" /> : <CloudOff size={14} strokeWidth={1.9} aria-hidden="true" />}
      </button>
    </Tooltip>
  );
}
