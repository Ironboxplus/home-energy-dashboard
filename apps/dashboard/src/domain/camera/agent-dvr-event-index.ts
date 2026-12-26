import { unixMillisFromDotNetTicks } from "@/domain/camera/dotnet-ticks";
import type { AgentDvrEventRowMs } from "@/server/agent-dvr/client";

/**
 * Pure state + decisions behind the in-process Agent DVR event index
 * (server/services/agent-dvr-event-index.ts owns the I/O and the singleton).
 *
 * The index is ONE contiguous run of event rows, newest-first from the last
 * time the head was read, back to `oldestTicks`. "Contiguous" is the invariant
 * every decision below leans on: a head refresh only stops once a page reaches
 * rows already held (or the index was empty), and an older fetch always
 * continues from `oldestTicks`, so there are never holes inside the span.
 *
 * Memory bound (see trimEventIndex): at most MAX_INDEXED_ROWS rows AND nothing
 * older than MAX_INDEX_AGE_MS. A row is ~100 bytes of fields plus a Map entry
 * and a bigint, so the 200k ceiling is a few tens of MB at the very worst; at
 * the measured ~11 events/hr it is years of history, so in practice the age
 * limit binds first.
 */

export const SETTLED_AFTER_MS = 2 * 60_000;
export const HEAD_REFRESH_AFTER_MS = 20_000;
export const MAX_INDEXED_ROWS = 200_000;
export const MAX_INDEX_AGE_MS = 400 * 24 * 60 * 60_000;

export interface IndexedEventRow {
  readonly ticks: bigint;
  readonly row: AgentDvrEventRowMs;
}

export interface EventIndex {
  readonly rows: Map<string, IndexedEventRow>;
  /** Largest / smallest `c` ticks held; null while empty. */
  newestTicks: bigint | null;
  oldestTicks: bigint | null;
  /** When the head (newest page) was last read successfully; null = never. */
  headFetchedAtMs: number | null;
  /** True once an empty page proved `oldestTicks` is the true start of history. */
  exhausted: boolean;
}

export function createEventIndex(): EventIndex {
  return { rows: new Map(), newestTicks: null, oldestTicks: null, headFetchedAtMs: null, exhausted: false };
}

/** Merges rows keyed by ticks: the same row arriving twice overwrites itself (an open segment's duration grows). */
export function mergeEventRows(index: EventIndex, rows: readonly IndexedEventRow[]): void {
  for (const entry of rows) {
    index.rows.set(entry.ticks.toString(), entry);
    if (index.newestTicks === null || entry.ticks > index.newestTicks) index.newestTicks = entry.ticks;
    if (index.oldestTicks === null || entry.ticks < index.oldestTicks) index.oldestTicks = entry.ticks;
  }
}

export function clearEventIndexRows(index: EventIndex): void {
  index.rows.clear();
  index.newestTicks = null;
  index.oldestTicks = null;
  index.exhausted = false;
}

/**
 * Whether the newest part needs re-reading for a request whose window ends at
 * `requestEndMs`. A window that ended more than SETTLED_AFTER_MS before the
 * head was last read only holds closed recordings and never goes stale;
 * anything newer is refreshed once older than HEAD_REFRESH_AFTER_MS.
 */
export function needsHeadRefresh(headFetchedAtMs: number | null, nowMs: number, requestEndMs: number): boolean {
  if (headFetchedAtMs === null) return true;
  if (requestEndMs <= headFetchedAtMs - SETTLED_AFTER_MS) return false;
  return nowMs - headFetchedAtMs > HEAD_REFRESH_AFTER_MS;
}

/** Whether older pages must still be fetched to cover `lowerBoundMs` (same stop rule the uncached pager used). */
export function needsOlderRows(index: EventIndex, lowerBoundMs: number): boolean {
  if (index.exhausted) return false;
  if (index.oldestTicks === null) return true;
  return unixMillisFromDotNetTicks(index.oldestTicks) >= lowerBoundMs;
}

/** A head-refresh page that reaches rows we already hold closes the gap between old and new. */
export function pageReachesKnownRows(pageMinTicks: bigint, newestKnownTicks: bigint | null): boolean {
  return newestKnownTicks !== null && pageMinTicks <= newestKnownTicks;
}

/** Rows whose start lies in [lowerBoundMs, upperBoundMs], unsorted. */
export function selectEventRows(index: EventIndex, lowerBoundMs: number, upperBoundMs: number): AgentDvrEventRowMs[] {
  const selected: AgentDvrEventRowMs[] = [];
  for (const { row } of index.rows.values()) {
    if (row.startMs >= lowerBoundMs && row.startMs <= upperBoundMs) selected.push(row);
  }
  return selected;
}

/** Earliest row start held, or null when empty. */
export function earliestIndexedStartMs(index: EventIndex): number | null {
  return index.oldestTicks === null ? null : unixMillisFromDotNetTicks(index.oldestTicks);
}

/**
 * Applies the memory bound by dropping the OLDEST rows. Returns how many were
 * dropped. Dropping makes the index no longer reach the true start of history,
 * so `exhausted` is cleared and a later older request refetches from the new
 * `oldestTicks`.
 */
export function trimEventIndex(index: EventIndex, nowMs: number, maxRows: number = MAX_INDEXED_ROWS, maxAgeMs: number = MAX_INDEX_AGE_MS): number {
  const before = index.rows.size;
  const cutoffMs = nowMs - maxAgeMs;
  // Cheap common case: within both bounds, so no scan per request.
  if (before <= maxRows && (index.oldestTicks === null || unixMillisFromDotNetTicks(index.oldestTicks) >= cutoffMs)) return 0;
  let kept = [...index.rows.values()].filter((entry) => entry.row.startMs >= cutoffMs);
  if (kept.length > maxRows) {
    kept.sort((a, b) => (a.ticks < b.ticks ? 1 : a.ticks > b.ticks ? -1 : 0));
    kept = kept.slice(0, maxRows);
  }
  const dropped = before - kept.length;
  if (dropped === 0) return 0;
  const headFetchedAtMs = index.headFetchedAtMs;
  clearEventIndexRows(index);
  mergeEventRows(index, kept);
  index.headFetchedAtMs = headFetchedAtMs;
  return dropped;
}
