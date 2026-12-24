/** Product version, not Darwin kernel version (the two have different minors). */
export function usesSideDiveFullControl(version = process.getSystemVersion?.()): boolean {
  return /^27\.3(?:\.\d+)?$/.test(version ?? '');
}
