import "server-only";

import { selectPlaybackSegment, type PlaybackCandidate, type PlaybackSelection } from "@/domain/camera/playback-selection";
import { VISIT_GROUPING_TOLERANCE_MS } from "@/domain/camera/visit-grouping";
import { AgentDvrRecordingRepository } from "@/server/db/repositories/agent-dvr-recording-repository";
import { readAgentDvrEventWindow } from "@/server/services/agent-dvr-event-index";

/**
 * Turns "the viewer tapped this instant" into "open this file, seek to here".
 *
 * This is the one seam F3 has onto the unresolved question in
 * PLAN_CAMERA_DELIVERY.md §2: `AGENT_DVR_FILEDB_PATH` is a filesystem path to a
 * file that lives on `.11`, and the dashboard runs on `.88`, so
 * `/api/v1/camera/recordings` answers 503 in production today (ENV.md §5.6).
 * Whichever way that is eventually solved -- Agent DVR's HTTP API, an index
 * pushed up from `.11`, or something else -- it lands behind this interface and
 * nothing above it changes.
 *
 * Deliberately NOT solved by putting SQLite in the Go agent. The agent does sit
 * next to fileDB.db3 and could read it, but that would be a second index path,
 * in a second language, that exists only until §2 lands and then rots.
 *
 * PLAN_REF.MD §6.3: the seam has now been filled a second way
 * (createAgentDvrEventsPlaybackSource below), the same Agent DVR HTTP API
 * `/api/v1/camera/recordings` already reads live from. `resolve` returns a
 * Promise -- the SQLite-backed source (createFileDbPlaybackSource) resolves it
 * synchronously under the hood, but the HTTP-backed source is a real network
 * round trip, and this interface has exactly one shape both must satisfy.
 */
export interface CameraPlaybackSource {
  resolve(objectId: number, instantMs: number): Promise<PlaybackSelection>;
}

/**
 * How far back a segment may have started and still cover the requested
 * instant. The longest recording measured on `.11` is 172 seconds
 * (2026-09-10), so an hour is roughly twenty times the observed maximum --
 * generous enough that a change in Agent DVR's segmenting cannot quietly make
 * segments unresolvable, small enough that the query stays an indexed range
 * scan rather than a table scan.
 */
export const PLAYBACK_LOOKBACK_MS = 60 * 60 * 1_000;

/**
 * How far past a tapped instant that falls between two files the next file
 * may start and still be what plays: the same gap that joins files into one
 * visit (visit-grouping.ts), so a release anywhere on a visit's block finds
 * that visit's footage and a release on a genuinely quiet stretch does not.
 */
export const PLAYBACK_FORWARD_MS = VISIT_GROUPING_TOLERANCE_MS;

export function createFileDbPlaybackSource(databasePath: string): CameraPlaybackSource {
  return {
    async resolve(objectId: number, instantMs: number): Promise<PlaybackSelection> {
      // Short-lived connection per call, exactly as the timeline service does:
      // Agent DVR writes this file continuously and this is a low-frequency,
      // request-driven read, not a hot path.
      const repository = new AgentDvrRecordingRepository(databasePath);
      try {
        return selectPlaybackSegment(repository.listRecordingsCovering(objectId, instantMs, PLAYBACK_LOOKBACK_MS, PLAYBACK_FORWARD_MS), instantMs, PLAYBACK_FORWARD_MS);
      } finally {
        repository.close();
      }
    },
  };
}

/**
 * The production path (PLAN_REF.MD §6.3): resolves a tapped instant against
 * Agent DVR's own `/q/getEvents` HTTP API instead of a local read of
 * fileDB.db3, so playback works from inside the deployed container, which has
 * no filesystem access to `.11` at all.
 *
 * Reuses `fetchAgentDvrEventsOverlapping` -- the SAME pagination walk
 * `getCameraRecordingTimelineFromAgentDvrEvents` uses to build the recordings
 * list (services/camera-recording-timeline.ts) -- rather than a second copy
 * of the cursor/exclusivity/forward-progress logic. The two callers just do
 * different things with the rows it returns: the timeline strips `filename`
 * before it ever reaches the public contract; this resolver keeps it, because
 * `selectPlaybackSegment` cannot pick a file without one, and hands the
 * chosen segment's `filename` no further than the caller of `resolve` --
 * still never to the browser (PLAN_REF.MD §6.3: "`fn` must never reach the
 * browser").
 *
 * Window: `[instantMs - PLAYBACK_LOOKBACK_MS, instantMs]`, the same bounds
 * `AgentDvrRecordingRepository.listRecordingsCovering` uses for the direct
 * read -- an inclusive upper bound (a segment starting exactly at the tapped
 * instant covers it) and a lookback wide enough that a segment starting well
 * before the tap is still found.
 *
 * `streamFile.cgi` (PLAN_REF.MD §2.4.2, measured: ignores `Range`, always
 * answers the whole file with 200) is NOT used here or anywhere in this
 * module. This function only resolves an index; the video bytes it points at
 * continue to travel over the existing WebRTC playback path (the OPRA agent's
 * own long-poll for tier 1, go2rtc's `ffmpeg:` source for tier 2), both of
 * which already read the file directly from local disk on `.11` -- proxying
 * it through `streamFile.cgi` over the public link was never on the table
 * (PLAN_REF.MD §2.5: "绝对不可以在公网传大量数据").
 */
export function createAgentDvrEventsPlaybackSource(): CameraPlaybackSource {
  return {
    async resolve(objectId: number, instantMs: number): Promise<PlaybackSelection> {
      // The same shared index the timeline and the day session read, so a
      // tap on a recording already on screen costs no Agent DVR round trip.
      const lowerBoundMs = instantMs - PLAYBACK_LOOKBACK_MS;
      const { rows: fetched } = await readAgentDvrEventWindow(objectId, lowerBoundMs, instantMs + PLAYBACK_FORWARD_MS);
      const candidates: PlaybackCandidate[] = fetched.map((row) => ({
        filename: row.filename,
        startMs: row.startMs,
        durationSeconds: row.durationSeconds,
        sizeBytes: row.sizeBytes,
      }));
      return selectPlaybackSegment(candidates, instantMs, PLAYBACK_FORWARD_MS);
    },
  };
}
