import "./loading-placeholder.css";

/** Neutral space for an initial read; never implies an empty or stopped state. */
export function LoadingPlaceholder(props: { label: string; rows?: number; compact?: boolean }) {
  return (
    <div
      className={`loading-placeholder${props.compact ? " loading-placeholder--compact" : ""}`}
      role="status"
      aria-label={props.label}
      aria-busy="true"
    >
      <div className="loading-placeholder__rows" aria-hidden="true">
        {Array.from({ length: props.rows ?? 3 }, (_, index) => (
          <div className="loading-placeholder__row" key={index}>
            <span /><span />
          </div>
        ))}
      </div>
    </div>
  );
}
