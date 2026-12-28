// Calendar context sent to the model stops at day precision. Format without
// a locale or UTC conversion (the latter changes the day near midnight).
export function localDay(date: Date) {
  const pad = (value: number) => String(value).padStart(2, "0");
  return [date.getFullYear(), pad(date.getMonth() + 1), pad(date.getDate())].join("-");
}

export function recordedDay(value: unknown) {
  if (typeof value !== "string" || !/^\d{4}-\d\d-\d\d(?:T[\d:.+Z-]+)?$/.test(value)) return;
  const date = new Date(value.length === 10 ? value + "T12:00:00" : value);
  if (!Number.isFinite(date.getTime())) return;
  return localDay(date);
}
