export function relativeAge(value: string | null, now = new Date()): string {
  if (!value) return "等待更新";
  const seconds = Math.max(0, Math.floor((now.getTime() - new Date(value).getTime()) / 1_000));
  if (seconds < 45) return "刚刚";
  if (seconds < 3_600) return `${Math.floor(seconds / 60)}分钟前`;
  if (seconds < 86_400) return `${Math.floor(seconds / 3_600)}小时前`;
  return `${Math.floor(seconds / 86_400)}天前`;
}

export function scheduledRefreshLabel(lastReportedAt: string | null, intervalHours = 12, now = new Date()): { label: string; overdue: boolean } {
  if (!lastReportedAt) return { label: "等待首次刷新", overdue: true };
  const last = new Date(lastReportedAt).getTime();
  const elapsedMs = Math.max(0, now.getTime() - last);
  const intervalMs = intervalHours * 3_600_000;
  if (elapsedMs <= intervalMs) {
    const remainingHours = Math.max(1, Math.ceil((intervalMs - elapsedMs) / 3_600_000));
    return { label: `${relativeAge(lastReportedAt, now)}刷新 · 下次约${remainingHours}小时`, overdue: false };
  }
  const overdueHours = Math.max(1, Math.floor((elapsedMs - intervalMs) / 3_600_000));
  return { label: `更新延迟${overdueHours}小时`, overdue: true };
}

/**
 * The 国家用电 card's recency line, which states two different facts and only
 * lets the first one turn red:
 *
 * - whether the integration is still refreshing on schedule: the newest write
 *   of ANY state_grid entity we read, the balance included -- HA rewrites the
 *   balance on every refresh, because its balance_date carries the query time;
 * - which day the daily usage reaches: 国网 publishes a day's usage one to
 *   several days late, and the daily/monthly entities are only rewritten when
 *   it does.
 *
 * Measuring the first by the daily/monthly entities alone is what put
 * "更新延迟30小时" on the card on 2026-09-28, while the integration had in
 * fact refreshed without error 7 hours earlier -- 国网 simply had not yet
 * published 9月26日.
 *
 * `label` carries both facts ("3小时前刷新 · 数据截至10月7日"); `refreshLabel`
 * is the first half alone. The home card's top-right badge shows only
 * `refreshLabel` (the user saw the full label overflow it, and the 数据截至
 * half repeats the card's own first stat), while `label` stays as it was.
 */
export function gridRefreshLabel(
  refreshedAt: readonly (string | null)[],
  dataThrough: string | null,
  intervalHours = 12,
  now = new Date(),
): { label: string; refreshLabel: string; overdue: boolean } {
  let newest: string | null = null;
  for (const value of refreshedAt) {
    if (value !== null && (newest === null || new Date(value).getTime() > new Date(newest).getTime())) newest = value;
  }
  const refresh = scheduledRefreshLabel(newest, intervalHours, now);
  const refreshPart = refresh.overdue ? refresh.label : `${relativeAge(newest, now)}刷新`;
  const match = dataThrough ? /^\d{4}-(\d{2})-(\d{2})$/.exec(dataThrough) : null;
  if (!match) return { label: refreshPart, refreshLabel: refreshPart, overdue: refresh.overdue };
  return { label: `${refreshPart} · 数据截至${Number(match[1])}月${Number(match[2])}日`, refreshLabel: refreshPart, overdue: refresh.overdue };
}

export function formatShanghaiTime(value: string | null): string {
  if (!value) return "暂无";
  return new Intl.DateTimeFormat("zh-CN", { dateStyle: "medium", timeStyle: "medium", timeZone: "Asia/Shanghai" }).format(new Date(value));
}

// ---------------------------------------------------------------------------
// Shared 上午/下午 clock vocabulary.
//
// Every surface that prints a wall-clock time to a household member now goes
// through these three functions, so the power chart's axis, the power
// extremes' timestamps and the weather detail's hourly sections cannot drift
// into three different renderings of the same instant. `hourCycle: "h23"` is
// deliberate: with plain `hour12: false` some ICU builds return hour "24" for
// midnight, which would print 下午12时 for 00:00.
const SHANGHAI_PARTS = new Intl.DateTimeFormat("en-US", {
  timeZone: "Asia/Shanghai",
  hourCycle: "h23",
  year: "numeric",
  month: "numeric",
  day: "numeric",
  hour: "numeric",
  minute: "numeric",
});

function shanghaiParts(value: string | number | Date): { year: number; month: number; day: number; hour: number; minute: number } {
  const parts = SHANGHAI_PARTS.formatToParts(new Date(value));
  const read = (type: string): number => Number(parts.find((part) => part.type === type)?.value ?? "0");
  return { year: read("year"), month: read("month"), day: read("day"), hour: read("hour"), minute: read("minute") };
}

function meridiemClock(hour: number): { meridiem: string; twelve: number } {
  return { meridiem: hour < 12 ? "上午" : "下午", twelve: hour % 12 === 0 ? 12 : hour % 12 };
}

/** "上午9时" / "下午2时" — hour resolution only, no date, no minutes. */
export function shanghaiHourLabel(value: string | number | Date): string {
  const { meridiem, twelve } = meridiemClock(shanghaiParts(value).hour);
  return `${meridiem}${twelve}时`;
}

/** "下午2:35" — no date. */
export function shanghaiClockLabel(value: string | number | Date): string {
  const { hour, minute } = shanghaiParts(value);
  const { meridiem, twelve } = meridiemClock(hour);
  return `${meridiem}${twelve}:${String(minute).padStart(2, "0")}`;
}

/** "9月2日 下午2:35" — for readouts that must still identify the day. */
export function shanghaiShortDateTimeLabel(value: string | number | Date): string {
  const { month, day } = shanghaiParts(value);
  return `${month}月${day}日 ${shanghaiClockLabel(value)}`;
}
