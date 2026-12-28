/**
 * Timezone helpers. Everything the spa reasons about is local wall time in
 * `cfg.tz`; Google Calendar works with UTC instants.
 */

const MINUTE = 60_000;

/** Offset of `tz` from UTC at a given instant, in minutes (America/Bogota = -300). */
export function tzOffsetMinutes(instant: number, tz: string): number {
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    hour12: false,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
  const parts = Object.fromEntries(
    formatter.formatToParts(new Date(instant)).map((p) => [p.type, p.value]),
  ) as Record<string, string>;
  const hour = Number(parts.hour === "24" ? "0" : parts.hour);
  const asUtc = Date.UTC(
    Number(parts.year),
    Number(parts.month) - 1,
    Number(parts.day),
    hour,
    Number(parts.minute),
    Number(parts.second),
  );
  return Math.round((asUtc - instant) / MINUTE);
}

/** Converts a local wall time in `tz` to the UTC instant it denotes. */
export function zonedTimeToUtc(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  tz: string,
): Date {
  const naive = Date.UTC(year, month - 1, day, hour, minute);
  let instant = naive;
  for (let i = 0; i < 3; i++) {
    instant = naive - tzOffsetMinutes(instant, tz) * MINUTE;
  }
  return new Date(instant);
}

/** Local calendar date `YYYY-MM-DD` of an instant in `tz`. */
export function localDate(instant: number, tz: string): string {
  const d = new Date(instant + tzOffsetMinutes(instant, tz) * MINUTE);
  return d.toISOString().slice(0, 10);
}

/** Local wall time `HH:mm` of an instant in `tz`. */
export function localTime(instant: number, tz: string): string {
  const d = new Date(instant + tzOffsetMinutes(instant, tz) * MINUTE);
  return d.toISOString().slice(11, 16);
}

/** Local weekday of a `YYYY-MM-DD` date (0 = Sunday). */
export function weekdayOfDate(date: string): number {
  const [y, m, d] = date.split("-").map(Number) as [number, number, number];
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay();
}

/** Adds days to a `YYYY-MM-DD` date string. */
export function addDays(date: string, days: number): string {
  const [y, m, d] = date.split("-").map(Number) as [number, number, number];
  const next = new Date(Date.UTC(y, m - 1, d + days));
  return next.toISOString().slice(0, 10);
}

/** UTC instant of a local date + minutes-from-midnight in `tz`. */
export function localToInstant(date: string, minutesFromMidnight: number, tz: string): number {
  const [y, m, d] = date.split("-").map(Number) as [number, number, number];
  return zonedTimeToUtc(
    y,
    m,
    d,
    Math.floor(minutesFromMidnight / 60),
    minutesFromMidnight % 60,
    tz,
  ).getTime();
}

/** Validates a `YYYY-MM-DD` string as a real calendar date. */
export function isIsoDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [y, m, d] = value.split("-").map(Number) as [number, number, number];
  const date = new Date(Date.UTC(y, m - 1, d));
  return (
    date.getUTCFullYear() === y && date.getUTCMonth() === m - 1 && date.getUTCDate() === d
  );
}

/** Validates a `HH:mm` string. */
export function isIsoTime(value: string): boolean {
  return /^([01]\d|2[0-3]):[0-5]\d$/.test(value);
}
