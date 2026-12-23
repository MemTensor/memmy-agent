import { useId } from "react";

export function SideDiveMark({ className = "sd-mark" }: { className?: string }) {
  const prefix = "sd" + useId().replace(/[^a-zA-Z0-9_-]/g, "");
  return (
    <svg className={className} aria-hidden="true" viewBox="0 0 100 100">
      <defs>
        <linearGradient id={prefix + "-mint"} x1="0.2" y1="0.05" x2="0.78" y2="1">
          <stop stopColor="#63d7be" />
          <stop offset=".59" stopColor="#22a58e" />
          <stop offset="1" stopColor="#087563" />
        </linearGradient>
        <linearGradient id={prefix + "-orange"} x1="0.2" y1="0.05" x2="0.78" y2="1">
          <stop stopColor="#ffbf6d" />
          <stop offset=".59" stopColor="#ff8b3c" />
          <stop offset="1" stopColor="#ec652d" />
        </linearGradient>
        <linearGradient id={prefix + "-green"} x1="0.2" y1="0.05" x2="0.78" y2="1">
          <stop stopColor="#178c79" />
          <stop offset=".59" stopColor="#086857" />
          <stop offset="1" stopColor="#064f47" />
        </linearGradient>
      </defs>
      <g transform="rotate(21 50 50)">
        <rect x="7" y="39" width="13" height="27" rx="6.5" fill={"url(#" + prefix + "-orange)"} />
        <rect x="25" y="17" width="14" height="69" rx="7" fill={"url(#" + prefix + "-green)"} />
        <rect x="44" y="5" width="14" height="86" rx="7" fill={"url(#" + prefix + "-mint)"} />
        <rect x="63" y="21" width="14" height="54" rx="7" fill={"url(#" + prefix + "-green)"} />
        <rect x="82" y="32" width="12" height="27" rx="6" fill={"url(#" + prefix + "-mint)"} />
      </g>
    </svg>
  );
}

export function SideDiveNav({ size = 16 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 100 100" aria-hidden="true">
      <g transform="rotate(21 50 50)">
        <path
          d="M11 46V59M30 27V79M50 12V87M70 28V69M89 39V55"
          fill="none"
          stroke="currentColor"
          strokeWidth="11"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </g>
    </svg>
  );
}
