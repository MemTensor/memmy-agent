/**
 * Text and scripts attached to an assist request: one file per line, with a read-only preview on the right.
 *
 * <p>Name, type icon and preview only: attachments take text and scripts, and what matters is seeing what
 * is about to run. File size, purpose badges and description paragraphs are extra load, so they stay out.</p>
 */
import { useState } from "react";
import { FileCode2, FileText } from "lucide-react";
import type { AssistRequest } from "../api/collab-client.js";
import { useTranslation } from "../i18n/use-translation.js";
import styles from "./collab-assist-attachments.module.css";

/** Preview limit for an attachment body: longer content shows only the first part, with a truncation note. */
const PREVIEW_CHARS = 4_000;
/**
 * Mirrors the backend: these extensions are marked executable once written to disk. The icon uses it to split scripts
 * from text.
 */
const SCRIPT_EXTENSIONS = new Set([".sh", ".bash", ".zsh", ".py", ".js", ".mjs", ".cjs", ".rb"]);

export function AssistAttachments(props: {
  attachments: NonNullable<AssistRequest["attachments"]>;
}) {
  const { t } = useTranslation();
  const [previewing, setPreviewing] = useState<string | null>(null);
  const { attachments } = props;
  if (!attachments.length) return null;
  return (
    <div className={styles.list} data-collab-assist-attachments="">
      {attachments.map((attachment) => {
        const script = SCRIPT_EXTENSIONS.has(extensionOf(attachment.name));
        const content = attachment.content ?? "";
        const open = previewing === attachment.name;
        const Icon = script ? FileCode2 : FileText;
        return (
          <div key={attachment.name} className={styles.row}>
            <div className={styles.head}>
              <Icon size={14} aria-hidden="true" className={styles.icon} />
              <span className={styles.name}>{attachment.name}</span>
              <button
                type="button"
                className={styles.preview}
                aria-expanded={open}
                onClick={() => setPreviewing(open ? null : attachment.name)}
              >
                {open ? t("collab.assist.attachment.hidePreview") : t("collab.assist.attachment.preview")}
              </button>
            </div>
            {open ? (
              <div className={styles.previewBody}>
                <pre className={styles.pre}>{previewOf(content)}</pre>
                {content.length > PREVIEW_CHARS ? (
                  <span className={styles.truncated}>{t("collab.assist.attachment.truncated")}</span>
                ) : null}
              </div>
            ) : null}
          </div>
        );
      })}
    </div>
  );
}

/** Preview body: truncated past the limit, and the UI adds its own "truncated" line. */
function previewOf(content: string): string {
  return content.length > PREVIEW_CHARS ? content.slice(0, PREVIEW_CHARS) : content;
}

/** Lowercase extension including the dot: both the type icon and the badge are chosen from it. */
function extensionOf(name: string): string {
  const at = name.lastIndexOf(".");
  return at > 0 ? name.slice(at).toLowerCase() : "";
}