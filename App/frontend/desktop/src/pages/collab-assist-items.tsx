/**
 * The list of things to do in an assist request: the first 3 are shown by default and the rest collapse into a "show
 * N more" row, with the count and a human-readable size on the right.
 *
 * <p>With the body allowed up to 4000 characters per item and line breaks preserved, one request can get long;
 * the convention is to show the first three, which carry enough context, and expand on demand. Expansion is not
 * persisted: closing the dialog or opening another request collapses it again.</p>
 */
import { useState } from "react";
import { useTranslation } from "../i18n/use-translation.js";
import { assistTextSize } from "./collab-assist-view.js";
import styles from "./collab-assist-items.module.css";

/** How many items are shown before expanding. */
const PREVIEW_ITEMS = 3;

export function AssistItems(props: { items: readonly string[]; showSummary?: boolean }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const { items } = props;
  if (!items.length) return null;
  const hidden = items.length - PREVIEW_ITEMS;
  const shown = open || hidden <= 0 ? items : items.slice(0, PREVIEW_ITEMS);
  return (
    <>
      <ol className={styles.items}>
        {shown.map((item, index) => <li key={`${index}-${item.slice(0, 24)}`}>{item}</li>)}
      </ol>
      {(hidden > 0 || props.showSummary !== false) && (
        <div className={styles.meta}>
          {hidden > 0 ? (
            <button type="button" className={styles.toggle} onClick={() => setOpen((value) => !value)}>
              {open
                ? t("collab.assist.collapse")
                : t("collab.assist.itemsMore", { count: String(hidden) })}
            </button>
          ) : <span />}
          {props.showSummary !== false && (
            <span className={styles.size}>
              {t("collab.assist.itemsSummary", { count: String(items.length), size: assistTextSize(items.join("\n")) })}
            </span>
          )}
        </div>
      )}
    </>
  );
}
