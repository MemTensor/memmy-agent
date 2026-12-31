export function formatMessageTimestamp(date: Date, timeZone: string): string {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23"
  }).formatToParts(date);
  const part = (type: Intl.DateTimeFormatPartTypes) => parts.find((item) => item.type === type)?.value ?? "";
  return `${part("year")}/${Number(part("month"))}/${Number(part("day"))} ${part("hour")}:${part("minute")}`;
}

export function getSystemTimeZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone;
}

// Use the offset at the scheduled instant, not today's offset (DST).
export function formatLocalTimestamp(date: Date, timeZone: string): string {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone, timeZoneName: "longOffset", hourCycle: "h23",
    year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit"
  }).formatToParts(date);
  const read = (key: Intl.DateTimeFormatPartTypes) => parts.find(part => part.type === key)!.value;
  const offset = read("timeZoneName").replace(/^GMT/, "") || "+00:00";
  const day = `${read("year").padStart(4, "0")}-${read("month")}-${read("day")}`;
  const time = `${read("hour")}:${read("minute")}:${read("second")}`;
  return `${day}T${time}.${String(date.getUTCMilliseconds()).padStart(3, "0")}${offset}`;
}
