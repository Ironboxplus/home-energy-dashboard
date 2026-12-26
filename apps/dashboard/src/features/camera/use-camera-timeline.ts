"use client";

import * as React from "react";
import { z } from "zod";
import { cameraEventNarrativeListSchema, cameraNarrativeLiveStatusSchema } from "@/contracts/camera-narrative";
import { cameraRecordingTimelineSchema, type CameraRecordingTimeline } from "@/contracts/camera-recordings";
import { cameraDetectionMarkListSchema, type CameraDetectionMark } from "@/contracts/camera-detections";
import {
  presentCameraPanel,
  presentDayNarrative,
  type CameraPanelPresentation,
  type DailyNarrativeRow,
  type DayNarrativePresentation,
} from "@/domain/camera/day-narrative-presentation";
import { buildTimelineCoverage, type CoverageEvent, type LiveNarrationStatus, type TimelineEntry } from "@/domain/camera/timeline-coverage";
import { buildCameraEventLog, type CameraEventLogRow, type RawSegmentTag } from "@/domain/camera/camera-event-log";
import { recordingCoverageRatio, type TimeRange } from "@/domain/camera/recording-timeline";
import { dailyNarrativeReadSchema, readCameraJson, type CameraRead } from "@/features/camera/camera-read";
import { useCameraAccessVersion } from "@/features/camera/camera-access-signal";

// PLAN_CAMERA.md §2.2: object 2 is the camera (object 1 is the mic-only
// device). The routes default to the same value; sending it explicitly keeps
// the request self-describing.
const CAMERA_OBJECT_ID = 2;

// How many local days the timeline covers at first, and the ceiling it grows
// to. The ceiling is not a preference: app/api/v1/camera/recordings/route.ts
// rejects a range wider than 7 days, so asking for more would fail the whole
// read rather than show more.
const INITIAL_DAY_COUNT = 3;
const MAX_DAY_COUNT = 7;
/** A day picked on the calendar is read with this many newer days around it, so ‹ › still step without a read. */
const DAYS_NEWER_THAN_PICK = 3;

const eventListReadSchema = z.object({ events: cameraEventNarrativeListSchema });
const detectionReadSchema = z.object({ marks: cameraDetectionMarkListSchema });
const liveStatusReadSchema = z.object({ status: cameraNarrativeLiveStatusSchema.nullable(), online: z.boolean() });

// PLAN_LIVE_NARRATION.md §3.3: how often the open dialog re-polls narrative
// text and the live-status heartbeat while today is on screen -- both reads
// stay on this machine, never crossing the public internet (see the
// recordings-refresh throttle below, which is the one read here that does).
const LIVE_POLL_MS = 10_000;
// The recordings read goes over the public internet in production (§3.3's
// hard constraint against polling that endpoint frequently), so a genuinely
// new visit only re-fetches it at most this often.
const RECORDINGS_REFRESH_MIN_GAP_MS = 3 * 60_000;
/** §3.3: a poll that fails this many times in a row (not merely once) is what flips `liveOnline` to false client-side -- one blip must not flicker the UI. */
const LIVE_POLL_FAILURE_STREAK_FOR_OFFLINE = 3;

/** Local-time day key (YYYY-MM-DD), matching the date the nightly batch writes. */
export function localDateKey(date: Date): string {
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${date.getFullYear()}-${month}-${day}`;
}

const WEEKDAY_NAMES = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"] as const;

function dayLabel(start: Date, daysAgo: number): string {
  if (daysAgo === 0) return "今天";
  if (daysAgo === 1) return "昨天";
  if (daysAgo === 2) return "前天";
  return `${start.getMonth() + 1}月${start.getDate()}日 ${WEEKDAY_NAMES[start.getDay()]}`;
}

interface DayWindow {
  readonly dateKey: string;
  readonly label: string;
  readonly isToday: boolean;
  readonly range: TimeRange;
}

/** Whole local days between `date`'s day and today's (0 = today). */
export function localDaysAgo(date: Date, now: Date = new Date()): number {
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const day = new Date(date.getFullYear(), date.getMonth(), date.getDate());
  return Math.round((today.getTime() - day.getTime()) / 86_400_000);
}

/**
 * PLAN_LIVE_NARRATION.md §3.3: "events 按 event_start 合并" -- the 10s poll's
 * own read of today's narrative events, folded into whatever the big window
 * read already had, keyed by `start` (== event_start in ms). Newer wins on a
 * collision (an upsert on `.11`'s side always means the poll's copy is at
 * least as fresh); anything the poll did not mention is left exactly as it
 * was, which is what lets a single 10s read of ONLY today update a `raw.events`
 * that may span several loaded days.
 */
function mergeCoverageEventsByStart(existing: readonly CoverageEvent[], updates: readonly CoverageEvent[]): CoverageEvent[] {
  const merged = new Map(existing.map((event) => [event.start, event] as const));
  for (const update of updates) merged.set(update.start, update);
  return [...merged.values()];
}

/** Newest first, matching §5.1's "按时间倒序"; `newestDaysAgo` is the first window's distance from today. */
function buildDayWindows(now: Date, newestDaysAgo: number, dayCount: number): DayWindow[] {
  const windows: DayWindow[] = [];
  for (let daysAgo = newestDaysAgo; daysAgo < newestDaysAgo + dayCount; daysAgo += 1) {
    const start = new Date(now.getFullYear(), now.getMonth(), now.getDate() - daysAgo);
    const end = new Date(now.getFullYear(), now.getMonth(), now.getDate() - daysAgo + 1);
    windows.push({ dateKey: localDateKey(start), label: dayLabel(start, daysAgo), isToday: daysAgo === 0, range: { start: start.getTime(), end: end.getTime() } });
  }
  return windows;
}

export interface CameraTimelineDay {
  readonly recordingRatio: number | null;
  readonly dateKey: string;
  readonly label: string;
  /** The local day's own bounds -- the window the day's data connection is scoped to. */
  readonly range: TimeRange;
  readonly narrative: DayNarrativePresentation;
  readonly entries: readonly TimelineEntry[];
  /**
   * The same day's "recorded" entries, joined back to Agent DVR's own raw
   * contains_alert/contains_ai_alert tags (domain/camera/camera-event-log.ts).
   * A distinct, admin-facing view of the SAME entries above -- see that
   * module's header for why the family-facing `entries` above never carries
   * these tags.
   */
  readonly eventLog: readonly CameraEventLogRow[];
  /**
   * The yellow marks (PLAN_CAM_YOLO.md §5) that START inside this day, oldest
   * first. Empty when the read failed: marks are an extra, never a reason to
   * say the day could not be read.
   */
  readonly marks: readonly CameraDetectionMark[];
}

export interface CameraTimelineView {
  readonly panel: CameraPanelPresentation;
  readonly loading: boolean;
  readonly days: readonly CameraTimelineDay[];
  /**
   * False when the event-narrative read failed. Without it every recorded span
   * would be presented as "描述还没有生成", which is a claim about the nightly
   * batch rather than about what we could see -- see presentTimelineEntry.
   */
  readonly narrationAvailable: boolean;
  readonly canLoadMore: boolean;
  readonly loadMore: () => void;
  /** How many days before today the newest loaded day is (0 once the window reaches today). */
  readonly newestDaysAgo: number;
  /**
   * Reads the week around `date` (the calendar, and ‹ › past either end of
   * what is loaded): `date` plus up to DAYS_NEWER_THAN_PICK newer days and
   * the older ones up to MAX_DAY_COUNT.
   */
  readonly showDay: (date: Date) => void;
  /**
   * PLAN_LIVE_NARRATION.md §3.6: bumps whenever a poll first sees a described
   * narrative row (for today) carrying a thumbnail this session had not seen
   * before -- camera-timeline.tsx watches this to know when to reconnect
   * today's data session so `thumb:` picks up the new scope entry. Never
   * bumps on the very first read of an already-existing thumbnail (only on a
   * change relative to what this session already knew).
   */
  readonly todayThumbnailVersion: number;
}

interface RawState {
  readonly nowMs: number;
  readonly newestDaysAgo: number;
  readonly windows: readonly DayWindow[];
  readonly recordings: CameraRead<CameraRecordingTimeline>;
  readonly events: CameraRead<CoverageEvent[]>;
  readonly marks: CameraRead<CameraDetectionMark[]>;
  /**
   * `CameraRead<T>.data` is null both when the read failed and when the
   * payload's own value is null, so this one is
   * `CameraRead<DailyNarrativeRow | null>` and every consumer must look at
   * `status` first: a failed read and a day the batch has not reached are
   * two different things to say (see presentDayNarrative's "unavailable" vs
   * "not-generated").
   */
  readonly dailies: readonly CameraRead<DailyNarrativeRow | null>[];
  /**
   * PLAN_LIVE_NARRATION.md §3.3/§3.4: the live narrator's own idea of "what is
   * happening right now", merged in by the 10s poll below. `null` until the
   * first successful poll (or when the dialog never reaches the polling
   * condition at all, e.g. an old day) -- its `online` is what tells that
   * apart from "polled once and it said nobody is describing anything". The
   * Qwen and YOLO heartbeats the status pill shows are not read here (see
   * use-camera-pipeline-status.ts); this one only feeds the coverage.
   */
  readonly liveStatus: LiveNarrationStatus | null;
}

/**
 * Fetches and assembles the camera detail view's timeline (PLAN_CAMERA.md
 * §5.1/§1). Runs nothing at all until `active` -- the home screen must stay
 * free of camera traffic (§1.1), and these reads only make sense once the
 * detail dialog is open.
 *
 * All interpretation lives in the two pure domain modules; this hook only
 * fetches, partitions by local day, and hands the pieces over.
 */
export function useCameraTimeline(active: boolean): CameraTimelineView {
  const [dayCount, setDayCount] = React.useState(INITIAL_DAY_COUNT);
  const [newestDaysAgo, setNewestDaysAgo] = React.useState(0);
  const [raw, setRaw] = React.useState<RawState | null>(null);
  const [loading, setLoading] = React.useState(false);
  // Bumps when the live preview reports denied -> allowed (password entered), or
  // when its access probe just minted this device's session cookie
  // (issued_session: true -- a newly approved device's first open), so a
  // timeline that already read a 401 re-reads instead of staying "没权限".
  // Ordinary already-authorized opens never bump it.
  const accessVersion = useCameraAccessVersion();
  const initialLiveRef = React.useRef<{ readAt: number; live: LiveNarrationStatus } | null>(null);
  // Which access version the last run of the read effect saw, and which window
  // (if any) has a fully landed read that no 401 touched. The issued_session
  // bump races this read (the probe writing the cookie runs in parallel with
  // it): a bump that arrives after a clean read of the same window is skipped,
  // one that arrives mid-flight or after a 401 re-reads.
  const lastAccessVersionRef = React.useRef(accessVersion);
  const settledWindowRef = React.useRef<string | null>(null);

  React.useEffect(() => {
    const accessBumped = lastAccessVersionRef.current !== accessVersion;
    lastAccessVersionRef.current = accessVersion;
    if (!active) {
      // A fresh open starts at the default window again rather than resuming
      // however far a previous visit had scrolled back.
      setDayCount(INITIAL_DAY_COUNT);
      setNewestDaysAgo(0);
      setRaw(null);
      initialLiveRef.current = null;
      settledWindowRef.current = null;
      return;
    }
    const windowKey = `${newestDaysAgo}|${dayCount}`;
    if (accessBumped && settledWindowRef.current === windowKey) return;
    settledWindowRef.current = null;
    let cancelled = false;
    const now = new Date();
    const windows = buildDayWindows(now, newestDaysAgo, dayCount);
    const rangeStart = new Date(windows[windows.length - 1]!.range.start).toISOString();
    // A window that reaches today ends at "now", not at midnight tonight: the
    // future is not a state this timeline can describe (see
    // buildTimelineCoverage's nowMs). An older window ends at its own midnight.
    const rangeEnd = newestDaysAgo === 0 ? now.toISOString() : new Date(windows[0]!.range.end).toISOString();
    const query = `object_id=${CAMERA_OBJECT_ID}&start=${encodeURIComponent(rangeStart)}&end=${encodeURIComponent(rangeEnd)}`;
    setLoading(true);

    void (async () => {
      const [recordings, events, marks, ...dailies] = await Promise.all([
        readCameraJson(`/api/v1/camera/recordings?${query}`, (payload) => cameraRecordingTimelineSchema.parse(payload)),
        readCameraJson(`/api/v1/camera/narrative/events?${query}`, (payload) =>
          eventListReadSchema.parse(payload).events.map((event): CoverageEvent => ({
            start: new Date(event.event_start).getTime(),
            end: new Date(event.event_end).getTime(),
            summary: event.summary,
          })),
        ),
        // Read beside the events, never after them: marks add no serial request to the first paint.
        readCameraJson(`/api/v1/camera/detections?${query}`, (payload) => detectionReadSchema.parse(payload).marks),
        ...windows.map((window) =>
          readCameraJson(`/api/v1/camera/narrative/daily?object_id=${CAMERA_OBJECT_ID}&date=${window.dateKey}`, (payload) => {
            const parsed = dailyNarrativeReadSchema.parse(payload).narrative;
            return parsed === null ? null : { status: parsed.status, summary: parsed.summary };
          }),
        ),
      ]);
      if (cancelled) return;
      // The small heartbeat can finish before the much larger recording read.
      // Preserve that fresh result so the first visible badge is accurate.
      const heartbeat = newestDaysAgo === 0 && initialLiveRef.current && Date.now() - initialLiveRef.current.readAt <= 45_000 ? initialLiveRef.current : null;
      setRaw({ nowMs: now.getTime(), newestDaysAgo, windows, recordings, events, marks, dailies, liveStatus: heartbeat?.live ?? null });
      setLoading(false);
      const touchedBy401 = [recordings, events, marks, ...dailies].some((read) => read.status === "unauthorized");
      settledWindowRef.current = touchedBy401 ? null : windowKey;
    })();

    return () => { cancelled = true; };
  }, [active, dayCount, newestDaysAgo, accessVersion]);

  // PLAN_LIVE_NARRATION.md §3.3: while today is the newest loaded day, poll
  // narrative text and the live-status heartbeat every LIVE_POLL_MS, both
  // requests staying on this machine. `rawRef` gives the interval callback a
  // way to read the LATEST `raw` (windows, known segments) without restarting
  // the interval on every tick -- restarting it on `raw` itself would mean a
  // poll's own update cancels and reschedules its own next tick.
  const rawRef = React.useRef<RawState | null>(raw);
  rawRef.current = raw;
  const seenThumbnailStartsRef = React.useRef<Set<string> | null>(null);
  const [todayThumbnailVersion, setTodayThumbnailVersion] = React.useState(0);

  React.useEffect(() => {
    if (!active || newestDaysAgo !== 0 || typeof document === "undefined") return;

    let cancelled = false;
    let failureStreak = 0;
    let lastRecordingsRefreshAt = 0;

    const noteThumbnails = (rows: readonly { readonly event_start: string; readonly thumbnail_filename: string | null }[]) => {
      // First observation ever seeds the baseline without bumping the
      // version -- everything already described when the dialog opened is
      // not a "new" arrival, only something that shows up afterwards is.
      const seen = seenThumbnailStartsRef.current;
      const withThumbnails = rows.filter((row) => row.thumbnail_filename !== null).map((row) => row.event_start);
      if (seen === null) {
        seenThumbnailStartsRef.current = new Set(withThumbnails);
        return;
      }
      let changed = false;
      for (const eventStart of withThumbnails) {
        if (!seen.has(eventStart)) {
          seen.add(eventStart);
          changed = true;
        }
      }
      if (changed) setTodayThumbnailVersion((version) => version + 1);
    };

    // New marks arriving today make the data session reconnect too (like a
    // new thumbnail): its scope is fixed at connect time, and a mark's frame
    // is only in the scope of a connection opened after the mark existed.
    const seenMarkStarts = new Set<string>();
    let marksSeeded = false;
    const noteMarks = (marks: readonly CameraDetectionMark[]) => {
      let changed = false;
      for (const mark of marks) {
        if (seenMarkStarts.has(mark.start)) continue;
        seenMarkStarts.add(mark.start);
        changed = true;
      }
      if (changed && marksSeeded) setTodayThumbnailVersion((version) => version + 1);
      marksSeeded = true;
    };

    const refreshRecordings = async () => {
      const current = rawRef.current;
      if (!current) return;
      const rangeStart = new Date(current.windows[current.windows.length - 1]!.range.start).toISOString();
      const rangeEnd = new Date().toISOString();
      const query = `object_id=${CAMERA_OBJECT_ID}&start=${encodeURIComponent(rangeStart)}&end=${encodeURIComponent(rangeEnd)}`;
      const recordings = await readCameraJson(`/api/v1/camera/recordings?${query}`, (payload) => cameraRecordingTimelineSchema.parse(payload));
      if (cancelled || recordings.status !== "ok") return;
      lastRecordingsRefreshAt = Date.now();
      setRaw((state) => (state ? { ...state, recordings } : state));
    };

    const poll = async () => {
      if (cancelled || document.visibilityState !== "visible") return;
      const now = new Date();
      const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate());
      const query = `object_id=${CAMERA_OBJECT_ID}&start=${encodeURIComponent(todayStart.toISOString())}&end=${encodeURIComponent(now.toISOString())}`;

      const [eventsResult, marksResult, statusResult] = await Promise.all([
        readCameraJson(`/api/v1/camera/narrative/events?${query}`, (payload) => eventListReadSchema.parse(payload).events),
        readCameraJson(`/api/v1/camera/detections?${query}`, (payload) => detectionReadSchema.parse(payload).marks),
        readCameraJson(`/api/v1/camera/narrative/live-status?object_id=${CAMERA_OBJECT_ID}`, (payload) => liveStatusReadSchema.parse(payload)),
      ]);
      if (cancelled) return;

      const statusFailed = statusResult.status !== "ok";
      failureStreak = statusFailed ? failureStreak + 1 : 0;
      if (eventsResult.status === "ok" && eventsResult.data) noteThumbnails(eventsResult.data);
      if (marksResult.status === "ok" && marksResult.data) noteMarks(marksResult.data);
      const coverageUpdates: CoverageEvent[] | null = eventsResult.status === "ok" && eventsResult.data
        ? eventsResult.data.map((event): CoverageEvent => ({ start: new Date(event.event_start).getTime(), end: new Date(event.event_end).getTime(), summary: event.summary }))
        : null;
      // `.data` is typed `T | null` regardless of `.status` (CameraRead does
      // not tie the two together in its own type), so this is narrowed by
      // hand rather than trusted from `status === "ok"` alone.
      const liveData = statusResult.status === "ok" && statusResult.data ? statusResult.data : null;
      const liveVisit = liveData?.status ?? null;
      const polledLive: LiveNarrationStatus | null = liveData ? {
        online: liveData.online,
        current: liveVisit?.current ? { start: new Date(liveVisit.current.visit_start).getTime(), end: new Date(liveVisit.current.visit_end).getTime() } : null,
        queued: (liveVisit?.queued ?? []).map(visit => ({ start: new Date(visit.visit_start).getTime(), end: new Date(visit.visit_end).getTime() })),
      } : null;
      if (polledLive) initialLiveRef.current = { readAt: Date.now(), live: polledLive };
      else if (statusFailed && failureStreak >= LIVE_POLL_FAILURE_STREAK_FOR_OFFLINE && initialLiveRef.current) initialLiveRef.current.live = { ...initialLiveRef.current.live, online: false };

      setRaw((state) => {
        if (!state) return state;
        const mergedEvents = coverageUpdates && state.events.status === "ok"
          ? { status: "ok" as const, data: mergeCoverageEventsByStart(state.events.data ?? [], coverageUpdates) }
          : state.events;
        const nextLiveStatus: LiveNarrationStatus | null = polledLive
          ? polledLive
          // A read that failed keeps the previous value until the failure
          // streak is long enough to declare it stale (below); a read that
          // succeeded with no heartbeat at all yet is `liveData` truthy with
          // `status: null` above, which already produces `online: false`.
          : state.liveStatus;
        const staleAfterFailures = statusFailed && failureStreak >= LIVE_POLL_FAILURE_STREAK_FOR_OFFLINE;
        // Today's marks replace what the state held for today; older days stay as read.
        const mergedMarks = marksResult.status === "ok" && marksResult.data && state.marks.status === "ok"
          ? { status: "ok" as const, data: [...(state.marks.data ?? []).filter((mark) => Date.parse(mark.start) < todayStart.getTime()), ...marksResult.data] }
          : state.marks;
        return {
          ...state,
          nowMs: now.getTime(),
          events: mergedEvents,
          marks: mergedMarks,
          liveStatus: staleAfterFailures
            ? (nextLiveStatus ? { ...nextLiveStatus, online: false } : { online: false, current: null, queued: [] })
            : nextLiveStatus,
        };
      });

      // §3.3: the recordings read crosses the public internet in production,
      // so it only refreshes on a real signal that something changed, at most
      // once per RECORDINGS_REFRESH_MIN_GAP_MS.
      if (liveVisit) {
        const latestVisitEndMs = Math.max(
          0,
          ...(liveVisit.current ? [new Date(liveVisit.current.visit_end).getTime()] : []),
          ...liveVisit.queued.map((visit) => new Date(visit.visit_end).getTime()),
        );
        const timeline = rawRef.current?.recordings.status === "ok" ? rawRef.current.recordings.data : null;
        const knownLatestSegmentEndMs = timeline ? Math.max(0, ...timeline.segments.map((segment) => new Date(segment.end).getTime())) : 0;
        if (latestVisitEndMs > knownLatestSegmentEndMs && Date.now() - lastRecordingsRefreshAt >= RECORDINGS_REFRESH_MIN_GAP_MS) {
          void refreshRecordings();
        }
      }
    };

    // An immediate poll, not just the interval below: the big window fetch
    // above never asks for live-status at all (it starts every fresh `raw` at
    // `liveStatus: null`, see its own comment), so without this a visit the
    // live narrator is already describing would render as plain "pending"
    // for up to LIVE_POLL_MS after the dialog opens on today.
    void poll();
    const timer = window.setInterval(poll, LIVE_POLL_MS);
    const onVisibility = () => {
      if (document.visibilityState !== "visible") return;
      // §3.3 condition 1: regaining visibility always re-reads the recording
      // list (unthrottled -- it is the one moment a stale list is most
      // likely, e.g. a phone woken from sleep) plus an immediate poll rather
      // than waiting out the rest of the interval.
      void refreshRecordings();
      void poll();
    };
    document.addEventListener("visibilitychange", onVisibility);

    return () => {
      cancelled = true;
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [active, newestDaysAgo]);

  const timeline = React.useMemo<CameraTimelineView>(() => {
    const loadMore = () => setDayCount((current) => Math.min(current + 2, MAX_DAY_COUNT));
    const showDay = (date: Date) => {
      const daysAgo = Math.max(0, localDaysAgo(date));
      setNewestDaysAgo(Math.max(0, daysAgo - DAYS_NEWER_THAN_PICK));
      setDayCount(MAX_DAY_COUNT);
    };
    // What is on screen until the next read lands is still the old window, so
    // its own distance is reported, not the one just asked for -- and asking
    // must not rebuild `days` (not a dependency below): the timeline waits
    // for a NEW `days` to decide whether a requested day arrived.
    const paging = { newestDaysAgo: raw?.newestDaysAgo ?? 0, showDay };
    // todayThumbnailVersion does not sit in this memo's own dependency array
    // (kept at exactly [raw, loading], see below) -- it is only ever updated
    // by the same poll tick that also produces a new `raw` (nowMs always
    // changes), so by the time THIS closure runs it is already the value that
    // goes with the `raw` it is looking at.
    const live = { todayThumbnailVersion };
    if (!raw) {
      return { panel: presentCameraPanel([]), loading, days: [], narrationAvailable: true, canLoadMore: false, loadMore, ...paging, ...live };
    }

    const panel = presentCameraPanel([raw.recordings.status, raw.events.status, ...raw.dailies.map((daily) => daily.status)]);
    if (!panel.showTimeline) {
      return { panel, loading, days: [], narrationAvailable: true, canLoadMore: false, loadMore, ...paging, ...live };
    }

    // A daily read that failed is distinct from one that came back empty:
    // readCameraJson only produces data on 200, so `status !== "ok"` is the failure
    // and `data === null` is the genuine "no row for this day yet".
    const narratives = raw.windows.map((window, index) => {
      const daily = raw.dailies[index] ?? { status: "unavailable" as const, data: null };
      return presentDayNarrative(daily.status === "ok" ? { outcome: "loaded", row: daily.data } : { outcome: "unavailable" }, window.isToday);
    });

    // Every day the pipeline reported as broken, handed to the coverage
    // builder as an explicit range so an absence inside it can never be read
    // as "nobody came" -- on any day, not just its own.
    const pipelineFaultRanges = raw.windows.filter((_, index) => narratives[index]!.state === "fault").map((window) => window.range);

    const timeline = raw.recordings.status === "ok" ? raw.recordings.data : null;
    const events = raw.events.status === "ok" ? raw.events.data ?? [] : [];

    const days = raw.windows.map((window, index) => {
      // Segments and events are assigned to the day they START in, so a clip
      // that runs past midnight is listed once, under the day it began,
      // rather than twice or split in half. The same window filter is
      // applied to the raw tags below, so buildCameraEventLog's join sees
      // exactly the segments buildTimelineCoverage saw for this day.
      const daySegmentsMs = timeline
        ? timeline.segments
            .map((segment) => ({ start: new Date(segment.start).getTime(), end: new Date(segment.end).getTime() }))
            .filter((segment) => segment.start >= window.range.start && segment.start < window.range.end)
        : [];
      const dayRawTags: RawSegmentTag[] = timeline
        ? timeline.segments
            .map((segment) => ({
              start: new Date(segment.start).getTime(),
              end: new Date(segment.end).getTime(),
              containsAlert: segment.contains_alert,
              containsAiAlert: segment.contains_ai_alert,
            }))
            .filter((segment) => segment.start >= window.range.start && segment.start < window.range.end)
        : [];

      const dayMarks = (raw.marks.status === "ok" ? raw.marks.data ?? [] : [])
        .filter((mark) => Date.parse(mark.start) >= window.range.start && Date.parse(mark.start) < window.range.end)
        .sort((left, right) => Date.parse(left.start) - Date.parse(right.start));

      const entries = buildTimelineCoverage({
        range: window.range,
        nowMs: raw.nowMs,
        index: timeline
          ? {
              available: true,
              segments: daySegmentsMs,
              gaps: timeline.gaps.map((gap) => ({ start: new Date(gap.start).getTime(), end: new Date(gap.end).getTime() })),
              indexedFromMs: timeline.indexed_from === null ? null : new Date(timeline.indexed_from).getTime(),
            }
          : { available: false },
        events: events.filter((event) => event.start >= window.range.start && event.start < window.range.end),
        pipelineFaultRanges,
        liveStatus: raw.liveStatus,
      });

      return {
        recordingRatio: timeline ? recordingCoverageRatio(timeline.segments.map((segment) => ({ start: new Date(segment.start).getTime(), end: new Date(segment.end).getTime() })), window.range, raw.nowMs) : null,
        dateKey: window.dateKey,
        label: window.label,
        range: window.range,
        narrative: narratives[index]!,
        entries,
        eventLog: buildCameraEventLog(entries, dayRawTags),
        marks: dayMarks,
      };
    });

    return {
      panel,
      loading,
      days,
      narrationAvailable: raw.events.status === "ok",
      canLoadMore: raw.windows.length < MAX_DAY_COUNT,
      loadMore,
      ...paging,
      ...live,
    };
  }, [raw, loading]);
  return timeline;
}
