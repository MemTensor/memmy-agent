import type { LucideIcon } from "lucide-react";
import { Activity, AudioLines, BookOpen, Disc, FileText, Mic, Presentation, Scale, Sparkles, Workflow } from "lucide-react";

/**
 * Icon names a plugin may declare on its command contributions
 * (`commands[].icon`). This is a presentation whitelist, not an open
 * icon-font lookup: an unknown name falls back to the category icon instead
 * of rendering nothing.
 */
const declaredPluginIcons: Record<string, LucideIcon> = {
  "disc": Disc,
  "file-text": FileText,
  "book-open": BookOpen,
  "scale": Scale,
  "activity": Activity,
  "sparkles": Sparkles,
  "mic": Mic,
  "audio-lines": AudioLines,
  "workflow": Workflow,
  "presentation": Presentation
};

/** Resolve a plugin-declared icon name; unknown or empty names return undefined. */
export function resolvePluginIcon(name: string | undefined): LucideIcon | undefined {
  if (!name) return undefined;
  return declaredPluginIcons[name.trim().toLocaleLowerCase()];
}
