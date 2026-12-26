const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const MONTH_PATTERN = /^\d{4}-\d{2}$/;

export function assertShanghaiDate(value: string): string {
  if (!DATE_PATTERN.test(value)) {
    throw new Error(`Expected Asia/Shanghai calendar date, received ${value}`);
  }
  const [year, month, day] = value.split("-").map(Number);
  const parsed = new Date(Date.UTC(year, month - 1, day));
  if (
    Number.isNaN(parsed.getTime()) ||
    parsed.getUTCFullYear() !== year ||
    parsed.getUTCMonth() !== month - 1 ||
    parsed.getUTCDate() !== day
  ) {
    throw new Error(`Invalid Asia/Shanghai calendar date: ${value}`);
  }
  return value;
}

export function assertShanghaiMonth(value: string): string {
  if (!MONTH_PATTERN.test(value)) {
    throw new Error(`Expected Asia/Shanghai calendar month, received ${value}`);
  }
  const month = Number(value.slice(5, 7));
  if (month < 1 || month > 12) {
    throw new Error(`Invalid Asia/Shanghai calendar month: ${value}`);
  }
  return value;
}

export function asIsoTimestamp(value: string): string {
  const timestamp = new Date(value);
  if (Number.isNaN(timestamp.getTime())) {
    throw new Error(`Invalid source timestamp: ${value}`);
  }
  return timestamp.toISOString();
}

export function nowIso(clock: () => Date = () => new Date()): string {
  return clock().toISOString();
}

/**
 * Shifts an Asia/Shanghai calendar date by whole days. Pure string-in,
 * string-out arithmetic on a UTC-anchored cursor, so it never re-interprets
 * the date in the runtime's local timezone. Lives here beside the other date
 * primitives rather than in a presentation module: the forecast service, the
 * forecast card assembly and the rolling calendar window all need it, and
 * only one of those is presentation.
 */
export function addShanghaiDays(date: string, delta: number): string {
  const cursor = new Date(`${date}T00:00:00.000Z`);
  cursor.setUTCDate(cursor.getUTCDate() + delta);
  return cursor.toISOString().slice(0, 10);
}

export function shanghaiDateForInstant(instant: Date): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(instant);
  const byType = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  return `${byType.year}-${byType.month}-${byType.day}`;
}
