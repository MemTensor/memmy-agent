/** Take one hit from each list before the second hit from any list. */
export function interleave<T>(lists: T[][]): T[] {
  return lists.flatMap(list => list.map((item, rank) => ({ item, rank })))
    .sort((a, b) => a.rank - b.rank).map(({ item }) => item);
}

/** Preserve each space's ranking and the order in which spaces first appeared. */
export function interleaveProjectHits<T extends Record<string, unknown>>(items: T[]): T[] {
  const projects = new Map<unknown, T[]>();
  for (const item of items) {
    const hits = projects.get(item.project_id);
    if (hits) hits.push(item);
    else projects.set(item.project_id, [item]);
  }
  return projects.size > 1 ? interleave([...projects.values()]) : items;
}
