// Night shading for the fixed 24-hour power chart, and the same day/night
// question the theme fallback (PLAN_UI_FIX_5 §4) asks. Pure date math, no
// I/O -- the sunrise/sunset wall-clock strings arrive already read from
// solar_forecast_daily (see get-dashboard-snapshot.ts / get-solar-forecast.ts),
// this module only converts and clips them.

import { addShanghaiDays } from "@/domain/time";

export type DaylightDay = { date: string; sunrise: string | null; sunset: string | null };

const SHANGHAI_WALL_CLOCK = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/;

/**
 * "2026-09-07T05:52" is solar_forecast_daily's Asia/Shanghai wall clock, not
 * UTC (PLAN_UI_FIX_5 §1) -- unlike `observed_at` it carries no `Z` and no
 * offset. Shanghai has not observed DST since 1991, so the offset is safely a
 * fixed +08:00; there is no tz-database lookup to get wrong. Returns null
 * (never a guess) for anything that is not this exact shape, including a
 * calendar date `Date.UTC` would otherwise silently roll over (month 13, the
 * 32nd of a month).
 */
export function shanghaiWallClockToInstant(value: string): string | null {
  const match = SHANGHAI_WALL_CLOCK.exec(value);
  if (!match) return null;
  const [, yearText, monthText, dayText, hourText, minuteText, secondText] = match;
  const year = Number(yearText);
  const month = Number(monthText);
  const day = Number(dayText);
  const hour = Number(hourText);
  const minute = Number(minuteText);
  const second = Number(secondText ?? "0");
  const utcMs = Date.UTC(year, month - 1, day, hour, minute, second) - 8 * 60 * 60_000;
  const instant = new Date(utcMs);
  if (
    Number.isNaN(instant.getTime()) ||
    // Date.UTC(2026, 12, 1, ...) silently becomes 2027-01-01 instead of
    // failing -- reject anything that did not round-trip to the calendar
    // date it actually named, the same defence domain/time.ts's
    // assertShanghaiDate uses for the plain-date case.
    new Date(Date.UTC(year, month - 1, day)).getUTCMonth() !== month - 1 ||
    new Date(Date.UTC(year, month - 1, day)).getUTCDate() !== day
  ) {
    return null;
  }
  return instant.toISOString();
}

/**
 * Night segments inside [startIso, endIso], for the power chart's markArea.
 *
 * Night is sunset to the next calendar day's sunrise. A boundary missing
 * either edge (today's sunset, or the following day's sunrise) contributes no
 * segment at all -- extrapolating from a neighbouring day would be a guess
 * dressed up as a measurement, and the chart would rather show no shading
 * than a wrong one (PLAN_UI_FIX_5 §2.4). Segments are clipped to the window
 * rather than dropped when they only partly overlap it, which is what lets
 * the window's own leading overnight hours (before its first sunrise) render.
 */
export function nightIntervals(days: readonly DaylightDay[], startIso: string, endIso: string): Array<[string, string]> {
  const byDate = new Map(days.map((day) => [day.date, day]));
  const sortedDates = [...byDate.keys()].sort();
  const segments: Array<[string, string]> = [];
  for (const date of sortedDates) {
    const day = byDate.get(date)!;
    if (!day.sunset) continue;
    const sunsetInstant = shanghaiWallClockToInstant(day.sunset);
    if (!sunsetInstant) continue;
    const nextDay = byDate.get(addShanghaiDays(date, 1));
    if (!nextDay?.sunrise) continue;
    const sunriseInstant = shanghaiWallClockToInstant(nextDay.sunrise);
    if (!sunriseInstant) continue;
    const clippedStart = sunsetInstant < startIso ? startIso : sunsetInstant;
    const clippedEnd = sunriseInstant > endIso ? endIso : sunriseInstant;
    if (clippedStart >= clippedEnd) continue;
    segments.push([clippedStart, clippedEnd]);
  }
  return segments;
}

/**
 * Whether `nowIso` falls at night, given a single day's sunrise/sunset
 * already converted to instants (this function's callers are the theme
 * fallback's "is it currently dark" question, not the chart's multi-day
 * merge above). Missing either instant resolves to `false`, never a guess --
 * PLAN_UI_FIX_5 §4 is explicit that "cannot tell" degrades to the light
 * theme, the least surprising failure for a household that gave no
 * preference and no system signal at all.
 */
export function isNightAtInstant(nowIso: string, sunriseIso: string | null, sunsetIso: string | null): boolean {
  if (!sunriseIso || !sunsetIso) return false;
  return nowIso < sunriseIso || nowIso >= sunsetIso;
}
