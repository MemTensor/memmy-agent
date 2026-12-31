import { ArrowDown } from "lucide-react";
import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "../i18n/use-translation.js";
import styles from "./collab-page.module.css";

export function CollabConversationBody({ children, className, scrollToCitation }: {
  children: ReactNode;
  className?: string;
  scrollToCitation?: () => void;
}) {
  const { t } = useTranslation();
  const viewportRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const followingBottom = useRef(false);
  const [showJump, setShowJump] = useState(false);

  useLayoutEffect(() => {
    const viewport = viewportRef.current;
    const content = contentRef.current;
    if (!viewport || !content) return;

    const bottomOffset = () => viewport.scrollHeight - viewport.clientHeight;
    const hasMoreBelow = (bottom: number) => viewport.scrollTop < bottom - 4;
    let measuredBottom = bottomOffset();

    const handleResize = () => {
      measuredBottom = bottomOffset();
      if (followingBottom.current) viewport.scrollTop = measuredBottom;
      setShowJump(hasMoreBelow(measuredBottom));
    };

    const handleScroll = () => {
      const bottom = bottomOffset();
      const hasMore = hasMoreBelow(bottom);
      // Deferred replies can change the scroll position before ResizeObserver runs.
      if (hasMore && bottom === measuredBottom) followingBottom.current = false;
      setShowJump(hasMore);
    };

    handleResize();
    viewport.addEventListener("scroll", handleScroll);
    const observer = new ResizeObserver(handleResize);
    observer.observe(viewport);
    observer.observe(content);
    return () => {
      viewport.removeEventListener("scroll", handleScroll);
      observer.disconnect();
    };
  }, []);

  useLayoutEffect(() => {
    if (!scrollToCitation) return;
    followingBottom.current = false;
    scrollToCitation();
  }, [scrollToCitation]);

  function jumpToBottom() {
    const viewport = viewportRef.current;
    if (!viewport) return;
    followingBottom.current = true;
    viewport.focus({ preventScroll: true });
    viewport.scrollTop = viewport.scrollHeight - viewport.clientHeight;
    setShowJump(false);
  }

  const jumpLabel = t("collab.reader.jumpToBottom");
  return (
    <div className={styles.readerConversation}>
      <div ref={viewportRef} className={className ? `${styles.readerBody} ${className}` : styles.readerBody} tabIndex={-1}>
        <div ref={contentRef} className={styles.readerConversationContent}>{children}</div>
      </div>
      {showJump ? (
        <button type="button" className="agent-scroll-to-bottom-fab" aria-label={jumpLabel} title={jumpLabel} onClick={jumpToBottom}>
          <ArrowDown size={16} aria-hidden="true" />
        </button>
      ) : null}
    </div>
  );
}
