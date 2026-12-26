import "server-only";

import type { CameraRecordingTimeline } from "@/contracts/camera-recordings";
import { cameraRecordingTimelineSchema } from "@/contracts/camera-recordings";
import { dotNetTicksFromUnixMillis, unixMillisFromDotNetTicks } from "@/domain/camera/dotnet-ticks";
import { AGENT_DVR_DURATION_ROUNDING_MARGIN_MS, computeRecordingGaps, type RecordingInterval } from "@/domain/camera/recording-timeline";
import { AgentDvrClient, toEventRowMs, type AgentDvrEventRowMs } from "@/server/agent-dvr/client";
import { AgentDvrRecordingRepository, type AgentDvrRecordingRow } from "@/server/db/repositories/agent-dvr-recording-repository";
import { getServerEnvironment, readAgentDvrCredentials } from "@/server/env";
import { logSafe } from "@/server/observability/logger";
import { readAgentDvrEventWindow } from "@/server/services/agent-dvr-event-index";

export interface CameraRecordingTimelineQuery {
  readonly objectId: number;
  readonly startMs: number;
  readonly endMs: number;
}

/**
 * The one thing both recording-index sources agree on: a segment's start and
 * duration, plus its alert flags. `AgentDvrRecordingRow` (filename + object id
 * + this) and `CameraRecordingIndexRow` (this, and nothing else -- see that
 * repository's own doc for why) are each structurally assignable to this on
 * their own, so assembleCameraRecordingTimeline below doesn't care which
 * source produced its rows.
 */
interface RecordingSegmentLike {
  readonly startMs: number;
  readonly durationSeconds: number;
  readonly containsAlert: boolean;
  readonly containsAiAlert: boolean;
}

function rawInterval(row: RecordingSegmentLike): RecordingInterval {
  return { start: row.startMs, end: row.startMs + row.durationSeconds * 1_000 };
}

// Widened by the same rounding margin the repository used to WIDEN its
// query bounds, but here to avoid the inverse mistake: reporting a phantom
// gap at a segment boundary that's only an artifact of DurationSeconds
// having been truncated to a whole second (PLAN_CAMERA.md §2.3).
function widenedIntervalForGapDetection(row: RecordingSegmentLike): RecordingInterval {
  const raw = rawInterval(row);
  return { start: raw.start, end: raw.end + AGENT_DVR_DURATION_ROUNDING_MARGIN_MS };
}

/**
 * Builds the validated, public camera recording timeline from rows already
 * read from EITHER source -- the direct fileDB.db3 read or Agent DVR's own
 * `/q/getEvents` HTTP API (PLAN_REF.MD §2). Pure with respect to storage:
 * this is where the two entry points below converge, so the merge/gap/schema
 * logic exists exactly once regardless of which index answered the query.
 */
function assembleCameraRecordingTimeline(
  query: CameraRecordingTimelineQuery,
  rows: readonly RecordingSegmentLike[],
  earliestStartMs: number | null,
): CameraRecordingTimeline {
  const range = { start: query.startMs, end: query.endMs };
  const gaps = computeRecordingGaps(rows.map(widenedIntervalForGapDetection), range);

  const timeline = {
    object_id: query.objectId,
    range: { start: new Date(range.start).toISOString(), end: new Date(range.end).toISOString() },
    segments: rows.map((row) => {
      const interval = rawInterval(row);
      return {
        start: new Date(interval.start).toISOString(),
        end: new Date(interval.end).toISOString(),
        contains_alert: row.containsAlert,
        contains_ai_alert: row.containsAiAlert,
      };
    }),
    gaps: gaps.map((gap) => ({ start: new Date(gap.start).toISOString(), end: new Date(gap.end).toISOString() })),
    indexed_from: earliestStartMs === null ? null : new Date(earliestStartMs).toISOString(),
  };

  // Parsing (not just validating) the assembled object against the public
  // schema keeps this service and the contract from silently drifting apart
  // -- a shape mismatch fails loudly here, at the one place that builds it,
  // rather than downstream in whatever eventually consumes the JSON.
  return cameraRecordingTimelineSchema.parse(timeline);
}

/**
 * Builds the validated, public camera recording timeline for one device
 * over one time range: PLAN_CAMERA.md stage 2, the shared foundation for
 * both the narrative pipeline (③) and playback (④c). Opens and closes its
 * own short-lived connection per call rather than holding one open --
 * `fileDB.db3` is written continuously by Agent DVR itself and this is a
 * low-frequency, request-driven read, not a hot path.
 *
 * Reads `AGENT_DVR_FILEDB_PATH` directly, i.e. requires filesystem access to
 * a file that lives on `.11` -- true for local dev and the e2e harness, never
 * true for the deployed container (PLAN_REF.MD §2.3). See
 * getCameraRecordingTimelineFromAgentDvrEvents for the path that works there.
 */
export async function getCameraRecordingTimeline(
  databasePath: string,
  query: CameraRecordingTimelineQuery,
): Promise<CameraRecordingTimeline> {
  const repository = new AgentDvrRecordingRepository(databasePath);
  let rows: AgentDvrRecordingRow[];
  let earliestStartMs: number | null;
  try {
    rows = repository.listRecordingsOverlapping(query.objectId, query.startMs, query.endMs);
    // Read inside the same short-lived connection as the rows themselves: two
    // connections could straddle a GC pass and answer about two different
    // states of the index, which is precisely the ambiguity indexed_from is
    // here to remove.
    earliestStartMs = repository.earliestRecordingStartMs(query.objectId);
  } finally {
    repository.close();
  }

  return assembleCameraRecordingTimeline(query, rows, earliestStartMs);
}

/**
 * PLAN_CAMERA.md §4: this dashboard has exactly one camera object in scope
 * (id 2, typeId 2 -- objects.xml's other device, id 1, is the microphone).
 * Hardcoded here the same way camera-snapshot.ts hardcodes its own
 * `CAMERA_OBJECT_ID`, for the identical reason: a public `object_id` query
 * param that ever resolved to a device of a DIFFERENT type would need a real
 * oid->ot lookup this feature has never needed to build.
 */
const CAMERA_OBJECT_TYPE_ID = 2;

/**
 * Safety valve on the pagination loop below -- NOT a disguised version of the
 * row-count stop condition team-lead's measurement ruled out (see
 * AgentDvrClient.getEvents's doc). This bounds the number of HTTP requests
 * one query may issue, not rows per request. At the measured production
 * event rate (988 events over ~3.85 days on 2026-09-10, ~11/hr) a full
 * MAX_RANGE_MS week is ~1,850 events -- and the real server returned all 988
 * in ONE page with no cap observed at all. This ceiling only matters if a
 * future Agent DVR build reintroduces the spec's documented 400-per-page cap,
 * in which case it still allows ~10,000 events (25 x 400) before giving up,
 * a >5x margin over that worst-realistic-case week. Exceeding it throws
 * rather than silently returning a partial answer that would render
 * identically to a complete one -- the same rule §2.6 applies everywhere else
 * in this feature.
 */
const MAX_AGENT_DVR_EVENTS_PAGES = 25;

/**
 * Builds an Agent DVR HTTP client from the shared environment exactly the
 * way both getCameraRecordingTimelineFromAgentDvrEvents and
 * services/camera-playback-resolver.ts's Agent-DVR-events playback source
 * need to (same credentials, same base URL, same timeout the snapshot route
 * already uses). readAgentDvrCredentials throws when AGENT_DVR_BASE_URL /
 * AGENT_DVR_CREDENTIALS_FILE aren't configured -- deliberately uncaught here,
 * same as before this was factored out: every caller already turns any error
 * out of this into the same honest "unavailable" answer an unreachable Agent
 * DVR gets, so collapsing "not configured" and "configured but unreachable"
 * into one outcome is correct, not a gap.
 */
export function createAgentDvrClientFromEnvironment(): AgentDvrClient {
  const environment = getServerEnvironment();
  return new AgentDvrClient(environment.AGENT_DVR_BASE_URL!, readAgentDvrCredentials(environment), environment.AGENT_DVR_TIMEOUT_MS, environment.AGENT_DVR_EVENTS_TIMEOUT_MS);
}

/**
 * Pages backward through `/q/getEvents` for one device until `[lowerBoundMs,
 * upperBoundMs]` is fully covered, returning every event row fetched along
 * the way (newest-first paging, but the return value here is unsorted and
 * NOT filtered to the requested window -- callers do both, because each of
 * the two callers below needs a different answer to "which rows, in what
 * order").
 *
 * This is the ONE pagination implementation for this endpoint
 * (PLAN_REF.MD §6.3: "do not write a second copy of it"). It used to live
 * inline in getCameraRecordingTimelineFromAgentDvrEvents; it is exported here
 * instead because services/camera-playback-resolver.ts's Agent-DVR-events
 * playback source needs the exact same cursor/exclusivity/forward-progress
 * logic to resolve a single instant, and `filename` -- which the timeline
 * function strips before returning -- is precisely the field playback cannot
 * do its job without. One walk of the pagination cursor, two different
 * projections of its output; not two walks.
 *
 * Paginates using `enddate` as an EXCLUSIVE cursor -- measured against the
 * real server (team-lead, 2026-09-10, by isolating one pivot row and diffing
 * filtered/unfiltered counts): `enddate=X` returns only rows with `c < X`,
 * never re-delivering or skipping the row at exactly X. That is what makes
 * "feed the last page's own minimum `c` back in as the next `enddate`" safe.
 * The loop stops when EITHER a page comes back empty (the true beginning of
 * this device's history) OR the oldest row fetched so far already starts
 * before `lowerBoundMs` -- never on how many rows a page contained, since the
 * real server does not actually enforce the spec's documented 400-per-page
 * cap (measured 2026-09-10: 988/988 events in one response).
 */
export async function fetchAgentDvrEventsOverlapping(
  client: AgentDvrClient,
  objectId: number,
  lowerBoundMs: number,
  upperBoundMs: number,
): Promise<AgentDvrEventRowMs[]> {
  // Exclusive cursor covering the WHOLE millisecond `upperBoundMs` names, so a
  // segment starting at exactly that millisecond is still included -- matching
  // the direct-read repository's own inclusive upper bound
  // (`CreatedDateTicksUTC <= upperBoundTicks`), not a new, stricter boundary
  // this HTTP path would otherwise quietly introduce.
  //
  // It used to be `+ 1n`, one 100ns tick, and that was not enough -- this is
  // the bug that made EVERY play button on the timeline answer "这一刻没有录像"
  // in production (2026-09-11). Real Agent DVR rows carry sub-millisecond
  // ticks; measured on `.11`, six consecutive rows had remainders 9503, 770,
  // 8742, 677, 6407 and 7365 ticks, never 0. Callers only ever have the
  // millisecond, because that is all this module hands out (toEventRowMs
  // truncates ticks to ms, and contracts/camera-recordings.ts publishes the
  // ms). So the browser taps the truncated ms, the cursor lands 100ns past it,
  // and the row -- whose real ticks are up to 9999 ticks FURTHER on -- falls
  // outside the page. One millisecond later resolved fine, which is what made
  // it look like "no recording at that instant" rather than a boundary bug.
  //
  // `dotNetTicksFromUnixMillis(upperBoundMs + 1)` is exactly ticks(upperBound)
  // + 10_000: every row inside the requested millisecond is included, and the
  // first row of the NEXT millisecond is still excluded by the exclusive
  // comparison.
  let cursorTicks = dotNetTicksFromUnixMillis(upperBoundMs + 1);
  // Keyed by the ticks value (as a string, since bigint cannot key a Map
  // directly in a way `===` would treat two equal values as one key --
  // actually bigint DOES support this via SameValueZero, but `.toString()`
  // keeps this Map trivially loggable/debuggable, and is a deliberate,
  // cheap dedup guard: if the exclusive-boundary assumption above were ever
  // violated by a future Agent DVR build, the SAME row arriving on two pages
  // would overwrite itself here rather than double-count.
  const byTicks = new Map<string, AgentDvrEventRowMs>();

  for (let pages = 0; ; pages += 1) {
    if (pages >= MAX_AGENT_DVR_EVENTS_PAGES) {
      throw new Error(
        `Agent DVR /q/getEvents pagination exceeded ${MAX_AGENT_DVR_EVENTS_PAGES} pages for object ${objectId} without covering the requested range -- refusing to guess at what the remainder would have said`,
      );
    }
    const page = await client.getEvents(objectId, CAMERA_OBJECT_TYPE_ID, cursorTicks);
    if (page.length === 0) break; // the true beginning of this device's history

    let minTicksInPage = page[0]!.createdTicks;
    for (const row of page) {
      if (row.createdTicks < minTicksInPage) minTicksInPage = row.createdTicks;
      byTicks.set(row.createdTicks.toString(), toEventRowMs(row));
    }

    if (minTicksInPage >= cursorTicks) {
      // Defensive only -- confirmed exclusive semantics (above) mean this
      // should never actually happen. If it does, the boundary this function
      // depends on has changed since 2026-09-10; log it and stop rather than
      // silently re-requesting the identical page forever.
      logSafe({ event: "agent_dvr.get_events_no_forward_progress", component: "agent_dvr", outcome: "degraded" });
      break;
    }

    if (unixMillisFromDotNetTicks(minTicksInPage) < lowerBoundMs) break; // requested window is fully covered
    cursorTicks = minTicksInPage;
  }

  return [...byTicks.values()];
}

/**
 * Same public timeline as getCameraRecordingTimeline, sourced from Agent
 * DVR's own `/q/getEvents` HTTP API instead of a direct SQLite read of
 * fileDB.db3 -- PLAN_REF.MD §2, the path that actually works from inside the
 * deployed container, which has no filesystem access to `.11` at all but
 * already talks to Agent DVR's HTTP API for the live snapshot
 * (camera-snapshot.ts, same credentials, same base URL). No local storage of
 * any kind and no feature flag gating this: every call is a live read, and
 * PLAN_REF.MD §2's own conclusion is that the three-state honest-unknown
 * rendering (domain/camera/timeline-coverage.ts) already IS the graceful
 * degradation for an unreachable upstream -- a flag on top of it would only
 * be a second way for this to silently do nothing (the exact
 * CAMERA_PLAYBACK_ENABLED-shaped failure mode PLAN_REF.MD §2's review found).
 */
export async function getCameraRecordingTimelineFromAgentDvrEvents(
  query: CameraRecordingTimelineQuery,
): Promise<CameraRecordingTimeline> {
  const lowerBoundMs = query.startMs - AGENT_DVR_DURATION_ROUNDING_MARGIN_MS;
  // Served from the shared in-process event index (agent-dvr-event-index.ts):
  // only rows it lacks are fetched from Agent DVR. Rows come back already
  // limited to [lowerBoundMs, endMs]; `earliestStartMs` is the index's own
  // earliest start (never a spread over the rows -- Math.min(...) on a large
  // array overflows the call stack).
  const { rows: fetched, earliestStartMs } = await readAgentDvrEventWindow(query.objectId, lowerBoundMs, query.endMs);

  // Same "widen the lower bound only" scoping AgentDvrRecordingRepository.
  // listRecordingsOverlapping's SQL applies, now done client-side since
  // /q/getEvents has no lower-bound query parameter at all (only `enddate`,
  // an upper bound). `filename` is dropped HERE -- the one place left in this
  // whole path that still has it -- so nothing downstream of this line can
  // accidentally re-expose it (same boundary agent-dvr-recording-repository.
  // ts's module doc states for the direct SQLite read).
  //
  // Sorted ascending by start: AgentDvrRecordingRepository's own SQL orders
  // `ORDER BY CreatedDateTicksUTC ASC`, and /q/getEvents returns newest-first
  // (the opposite), so without this sort the two sources would render
  // `segments` in opposite orders for no reason a consumer could predict.
  const rowsInRange: RecordingSegmentLike[] = fetched
    .filter((row) => row.startMs >= lowerBoundMs && row.startMs <= query.endMs)
    .sort((a, b) => a.startMs - b.startMs)
    .map((row) => ({ startMs: row.startMs, durationSeconds: row.durationSeconds, containsAlert: row.containsAlert, containsAiAlert: row.containsAiAlert }));

  return assembleCameraRecordingTimeline(query, rowsInRange, earliestStartMs);
}
