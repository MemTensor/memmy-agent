export function isStructuredProjectMemoryId(id: string): boolean {
  return /^(?:topic|decision|experience|timeline)_.+$/u.test(id);
}

export function isLocalMemoryId(id: string): boolean {
  return /^(?:trace|span|policy|world|skill|observation|mem(?:ory)?|raw|episode|user[_-]memory)[_/-]/u.test(id);
}
