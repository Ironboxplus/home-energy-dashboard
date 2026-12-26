import "server-only";

import {
  clearEventIndexRows,
  createEventIndex,
  earliestIndexedStartMs,
  mergeEventRows,
  needsHeadRefresh,
  needsOlderRows,
  pageReachesKnownRows,
  selectEventRows,
  trimEventIndex,
  type EventIndex,
  type IndexedEventRow,
} from "@/domain/camera/agent-dvr-event-index";
import { dotNetTicksFromUnixMillis, unixMillisFromDotNetTicks } from "@/domain/camera/dotnet-ticks";
import { AgentDvrClient, toEventRowMs, type AgentDvrEventRowMs } from "@/server/agent-dvr/client";
import { getServerEnvironment, readAgentDvrCredentials } from "@/server/env";
import { logSafe } from "@/server/observability/logger";

/**
 * One in-process index of Agent DVR `/q/getEvents` rows per (base URL, object
 * id), shared by the recordings route (timeline AND calendar days) and the
 * data-session signal route's scope builder. Agent DVR ignores any range and
 * returns ~2,000 rows per page over a slow tunnel, so reading it once and
 * serving later windows from memory is the whole point; the pure rules
 * (staleness, coverage, memory bound) live in domain/camera/agent-dvr-event-index.ts.
 *
 * Behaviour:
 *  - Cold: pages newest-first until the requested lower bound is covered.
 *  - Warm, window settled (ended > 2 min before the last head read): memory only.
 *  - Warm, window touches "now": the head is re-read at most every 20 s,
 *    stopping as soon as a page overlaps rows already held.
 *  - Older window than held: only the missing older pages are fetched.
 *  - Concurrent callers share ONE in-flight fill per index (promise dedupe);
 *    a caller whose needs exceed it re-evaluates afterwards.
 *  - Upstream failure with the span already covered: serve the cached rows
 *    (logged, outcome "degraded"); otherwise the original error propagates.
 */

// Same two constants camera-recording-timeline.ts uses for its own (uncached)
// pager, duplicated rather than imported because that module imports this one.
const CAMERA_OBJECT_TYPE_ID = 2;
const MAX_AGENT_DVR_EVENTS_PAGES = 25;
// The head cursor sits an hour past "now" so clock skew between hosts cannot hide the newest rows.
const HEAD_CURSOR_SLACK_MS = 60 * 60_000;
const MAX_ENSURE_ATTEMPTS = 8;

interface IndexEntry {
  readonly index: EventIndex;
  inflight: Promise<void> | null;
}

const holderKey = "__homeAgentDvrEventIndexes";

function indexEntry(key: string): IndexEntry {
  const holder = globalThis as typeof globalThis & { [holderKey]?: Map<string, IndexEntry> };
  const entries = (holder[holderKey] ??= new Map<string, IndexEntry>());
  let entry = entries.get(key);
  if (!entry) {
    entry = { index: createEventIndex(), inflight: null };
    entries.set(key, entry);
  }
  return entry;
}

function createClient(): AgentDvrClient {
  const environment = getServerEnvironment();
  return new AgentDvrClient(environment.AGENT_DVR_BASE_URL!, readAgentDvrCredentials(environment), environment.AGENT_DVR_TIMEOUT_MS, environment.AGENT_DVR_EVENTS_TIMEOUT_MS);
}

class PageLimitError extends Error {}

function pageLimitError(objectId: number): Error {
  return new PageLimitError(
    `Agent DVR /q/getEvents pagination exceeded ${MAX_AGENT_DVR_EVENTS_PAGES} pages for object ${objectId} without covering the requested range -- refusing to guess at what the remainder would have said`,
  );
}

async function fetchPage(client: AgentDvrClient, objectId: number, cursor: bigint): Promise<{ rows: IndexedEventRow[]; minTicks: bigint } | null> {
  const page = await client.getEvents(objectId, CAMERA_OBJECT_TYPE_ID, cursor);
  if (page.length === 0) return null;
  let minTicks = page[0]!.createdTicks;
  const rows = page.map((row) => {
    if (row.createdTicks < minTicks) minTicks = row.createdTicks;
    return { ticks: row.createdTicks, row: toEventRowMs(row) };
  });
  return { rows, minTicks };
}

async function fill(index: EventIndex, objectId: number, lowerBoundMs: number, refreshHead: boolean): Promise<void> {
  const client = createClient();
  const startedAtMs = Date.now();
  let pages = 0;
  const nextPage = (cursor: bigint) => {
    if (pages >= MAX_AGENT_DVR_EVENTS_PAGES) throw pageLimitError(objectId);
    pages += 1;
    return fetchPage(client, objectId, cursor);
  };

  if (refreshHead) {
    // Cold = never completed a head read. Cold rows (a partial earlier attempt)
    // are contiguous from the head, so they are merged as they arrive; warm
    // refreshes are buffered and merged only once they reach rows we hold, so a
    // failure can never leave a hole between old and new.
    const cold = index.headFetchedAtMs === null;
    const newestBefore = index.newestTicks;
    const buffered: IndexedEventRow[] = [];
    let cursor = dotNetTicksFromUnixMillis(startedAtMs + HEAD_CURSOR_SLACK_MS);
    let sawEmptyPage = false;
    for (;;) {
      let page: Awaited<ReturnType<typeof fetchPage>>;
      try {
        page = await nextPage(cursor);
      } catch (error) {
        if (cold || !(error instanceof PageLimitError)) throw error;
        // Warm refresh that never reached known rows (> 25 pages of new events):
        // the old span is no longer provably contiguous with the new rows, so
        // start over from what was just read rather than failing forever.
        clearEventIndexRows(index);
        break;
      }
      if (page === null) { sawEmptyPage = true; break; }
      if (page.minTicks >= cursor) {
        logSafe({ event: "agent_dvr.get_events_no_forward_progress", component: "agent_dvr", outcome: "degraded" });
        break;
      }
      if (cold) mergeEventRows(index, page.rows);
      else buffered.push(...page.rows);
      if (!cold && pageReachesKnownRows(page.minTicks, newestBefore)) break;
      if (cold && unixMillisFromDotNetTicks(page.minTicks) < lowerBoundMs) break;
      cursor = page.minTicks;
    }
    mergeEventRows(index, buffered);
    // An empty page on a contiguous walk from the head is the true start of history.
    if (sawEmptyPage && cold) index.exhausted = true;
    index.headFetchedAtMs = startedAtMs;
  }

  while (needsOlderRows(index, lowerBoundMs)) {
    if (index.oldestTicks === null) { index.exhausted = true; break; }
    const cursor = index.oldestTicks;
    const page = await nextPage(cursor);
    if (page === null) { index.exhausted = true; break; }
    if (page.minTicks >= cursor) {
      logSafe({ event: "agent_dvr.get_events_no_forward_progress", component: "agent_dvr", outcome: "degraded" });
      index.exhausted = true; // cannot go further back; stop instead of re-requesting the same page
      break;
    }
    mergeEventRows(index, page.rows);
  }
}

export interface AgentDvrEventWindow {
  /** Rows starting within [lowerBoundMs, upperBoundMs], unsorted, `filename` included. */
  readonly rows: AgentDvrEventRowMs[];
  /** Earliest row start held by the index (>= the old per-request value), null when empty. */
  readonly earliestStartMs: number | null;
}

/**
 * Event rows for one device whose start lies in [lowerBoundMs, upperBoundMs],
 * served from the shared index, fetching only what the index lacks.
 */
export async function readAgentDvrEventWindow(objectId: number, lowerBoundMs: number, upperBoundMs: number): Promise<AgentDvrEventWindow> {
  const environment = getServerEnvironment();
  const entry = indexEntry(`${environment.AGENT_DVR_BASE_URL ?? ""}#${objectId}`);
  const { index } = entry;

  const dropped = trimEventIndex(index, Date.now());
  if (dropped > 0) logSafe({ event: "agent_dvr.event_index_trimmed", component: "agent_dvr", outcome: "success" });

  for (let attempt = 0; attempt < MAX_ENSURE_ATTEMPTS; attempt += 1) {
    const headStale = needsHeadRefresh(index.headFetchedAtMs, Date.now(), upperBoundMs);
    const olderNeeded = needsOlderRows(index, lowerBoundMs);
    if (!headStale && !olderNeeded) break;
    try {
      const running = entry.inflight ?? (entry.inflight = fill(index, objectId, lowerBoundMs, headStale || index.headFetchedAtMs === null).finally(() => { entry.inflight = null; }));
      await running;
    } catch (error) {
      if (index.headFetchedAtMs !== null && !olderNeeded) {
        logSafe({ event: "agent_dvr.event_index_serving_stale", component: "agent_dvr", outcome: "degraded", safe_error_code: "upstream_unavailable" });
        break;
      }
      throw error;
    }
  }

  return { rows: selectEventRows(index, lowerBoundMs, upperBoundMs), earliestStartMs: earliestIndexedStartMs(index) };
}
