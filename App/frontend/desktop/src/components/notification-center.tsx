/** App-wide notification center with a queue for each screen corner. */
import { createContext, useCallback, useContext, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import type { LucideIcon } from "lucide-react";
import { useTranslation } from "../i18n/use-translation.js";
import { NotificationToast, type NotificationVariant } from "./notification-toast.js";

/** Max notifications visible at once; extras wait in the queue until a slot frees. */
export const NOTIFICATION_STACK_MAX_VISIBLE = 3;
export type NotificationPlacement = "top-right" | "bottom-left";

export interface NotificationInput {
  variant?: NotificationVariant;
  placement?: NotificationPlacement;
  title: string;
  body?: ReactNode;
  /** Optional emphasized value shown as the hero line, e.g. a credited token amount. */
  emphasis?: string;
  /** Optional icon override; defaults to the variant icon. */
  icon?: LucideIcon;
  /** Optional inline action link; clicking it runs onAction, then dismisses the notification. */
  actionLabel?: string;
  onAction?: () => void;
  /** Side effect to run when this notification is dismissed (e.g. refresh balance). */
  onClose?: () => void;
  /** Auto-dismiss after this many ms on screen (timer starts when the card becomes visible). */
  autoDismissMs?: number;
}

interface NotificationItem extends NotificationInput {
  id: string;
}

export interface NotificationCenterValue {
  /** Enqueues a notification and returns its id. */
  notify(input: NotificationInput): string;
  /** Dismisses a notification by id (runs its onClose). */
  dismiss(id: string): void;
}

const NotificationCenterContext = createContext<NotificationCenterValue | null>(null);

let notificationSeq = 0;

function nextNotificationId(): string {
  notificationSeq += 1;
  return `notification-${notificationSeq}-${Date.now()}`;
}

/** Provides notify/dismiss and renders independently queued notification stacks. */
export function NotificationCenterProvider(props: { children: ReactNode }) {
  const { t } = useTranslation();
  const [items, setItems] = useState<NotificationItem[]>([]);
  const closeCallbacksRef = useRef(new Map<string, (() => void) | undefined>());

  const dismiss = useCallback((id: string) => {
    if (!closeCallbacksRef.current.has(id)) {
      return;
    }
    const onClose = closeCallbacksRef.current.get(id);
    closeCallbacksRef.current.delete(id);
    setItems((current) => current.filter((item) => item.id !== id));
    onClose?.();
  }, []);

  const notify = useCallback((input: NotificationInput) => {
    const id = nextNotificationId();
    closeCallbacksRef.current.set(id, input.onClose);
    setItems((current) => [...current, { ...input, id }]);
    return id;
  }, []);

  const value = useMemo<NotificationCenterValue>(() => ({ notify, dismiss }), [notify, dismiss]);

  // Keep FIFO order within each corner so unrelated notices do not delay one another.
  const placements: NotificationPlacement[] = ["top-right", "bottom-left"];
  const stacks = typeof document === "undefined" ? null : placements.map((placement) => {
    const visible = items.filter((item) => (item.placement ?? "top-right") === placement)
      .slice(0, NOTIFICATION_STACK_MAX_VISIBLE);
    return visible.length === 0 ? null : createPortal(
        <div className={`memmy-notification-stack memmy-notification-stack--${placement}`} role="region" aria-label={t("notifications.regionLabel")}>
          {[...visible].reverse().map((item) => (
            <NotificationToast
              key={item.id}
              variant={item.variant}
              title={item.title}
              body={item.body}
              emphasis={item.emphasis}
              icon={item.icon}
              actionLabel={item.actionLabel}
              onAction={item.onAction ? () => {
                item.onAction?.();
                dismiss(item.id);
              } : undefined}
              onDismiss={() => dismiss(item.id)}
              autoDismissMs={item.autoDismissMs}
            />
          ))}
        </div>,
        document.body,
        placement
      );
  });

  return (
    <NotificationCenterContext.Provider value={value}>
      {props.children}
      {stacks}
    </NotificationCenterContext.Provider>
  );
}

/** Access the notification center; throws outside the provider. */
export function useNotificationCenter(): NotificationCenterValue {
  const value = useContext(NotificationCenterContext);
  if (!value) {
    throw new Error("useNotificationCenter must be used within NotificationCenterProvider");
  }
  return value;
}

/** 可选版本：不在 Provider 里时返回 null，测试或独立渲染的页面不必为此包一层。 */
export function useOptionalNotificationCenter(): NotificationCenterValue | null {
  return useContext(NotificationCenterContext);
}
