/** Resolve a local path within a document tree, without walking above its root. */
export function resolveRelativePath(currentPath: string | undefined, href: string): string | null {
  if (!href || href.startsWith("/") || href.startsWith("\\") || /^[a-z][a-z\d+.-]*:/i.test(href)) return null;
  const base = (currentPath ?? "").replace(/\\/g, "/").split("/").slice(0, -1);
  for (const part of href.replace(/\\/g, "/").split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (!base.length) return null;
      base.pop();
    } else {
      base.push(part);
    }
  }
  return base.join("/") || null;
}
