import { useId } from "react";
import "./agent-subagent-icon.css";

/** The shared tool row's icon slot; the row animates icon and text together while active. */
export function AgentSubagentIcon({ active }: { active: boolean }) {
  const id = useId();
  return <svg viewBox="0 0 24 24" aria-hidden="true"
    className={`agent-activity-timeline-item__icon agent-subagent-icon${active ? " agent-subagent-icon--busy" : ""}`}>
    <defs>
      <linearGradient id={`${id}-violet`} x1="8" y1="2" x2="20" y2="18" gradientUnits="userSpaceOnUse">
        <stop stopColor="#a08bfa" /><stop offset="1" stopColor="#6382ed" />
      </linearGradient>
      <linearGradient id={`${id}-coral`} x1="2" y1="6" x2="14" y2="21" gradientUnits="userSpaceOnUse">
        <stop stopColor="#ffc078" /><stop offset="1" stopColor="#f18d80" />
      </linearGradient>
      <linearGradient id={`${id}-mint`} x1="9" y1="9" x2="21" y2="22" gradientUnits="userSpaceOnUse">
        <stop stopColor="#71daca" /><stop offset="1" stopColor="#35aaa8" />
      </linearGradient>
    </defs>
    <rect x="8" y="2" width="12" height="16" rx="3" fill={`url(#${id}-violet)`} transform="rotate(9 14 10)" />
    <rect x="2" y="6" width="12" height="15" rx="3" fill={`url(#${id}-coral)`} transform="rotate(-12 8 13.5)" />
    <g transform="rotate(8 15 15.5)">
      <rect x="9" y="9" width="12" height="13" rx="3" fill={`url(#${id}-mint)`} />
      <path d="M12 13h6M12 16h4" fill="none" stroke="white" strokeOpacity="0.85" strokeWidth="1.5" strokeLinecap="round" />
    </g>
  </svg>;
}
