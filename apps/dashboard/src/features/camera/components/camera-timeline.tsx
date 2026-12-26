"use client";

import * as React from "react";
import { CalendarDays, ChevronDown, ChevronLeft, ChevronRight, Clock, Loader2, Play, Sparkles, VideoOff } from "lucide-react";
import { AnimatePresence, motion, type PanInfo } from "motion/react";
import { zhCN } from "react-day-picker/locale";
import { motionTransition } from "@/components/motion/transitions";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Calendar } from "@/components/ui/calendar";
import { DetailSection, SectionPlaceholder } from "@/components/ui/detail-section";
import { Sheet, SheetContent, SheetHeader, SheetTitle, SheetTrigger } from "@/components/ui/sheet";
import { presentTimelineEntry } from "@/domain/camera/day-narrative-presentation";
import type { CameraDetectionMark } from "@/contracts/camera-detections";
import { jumpStartFor } from "@/domain/camera/detection-marks";
import { cameraRecordingDaysSchema } from "@/contracts/camera-recordings";
import { DEFAULT_PLAYBACK_SPEED, type PlaybackSpeed } from "@/domain/camera/playback-speed";
import type { TimelineEntry } from "@/domain/camera/timeline-coverage";
import { hasFrame, snapToRecordedEntry } from "@/domain/camera/timeline-scrub";
import { CameraPlaybackPlayer } from "@/features/camera/components/camera-playback-player";
import { readCameraJson } from "@/features/camera/camera-read";
import { CameraDetectionToasts } from "@/features/camera/components/camera-detection-toasts";
import { CameraTimelineDensity } from "@/features/camera/components/camera-timeline-density";
import { CameraTimelineThumbnail } from "@/features/camera/components/camera-timeline-thumbnail";
import { subscribeCameraJumps } from "@/features/camera/camera-jump-store";
import { DaySessionProvider, useDaySessionHost } from "@/features/camera/day-session";
import { publishCameraEventLog } from "@/features/camera/observability/camera-event-log-store";
import { attachThumbnailStats } from "@/features/camera/observability/thumbnail-stats-store";
import { localDateKey, localDaysAgo, useCameraTimeline, type CameraTimelineDay } from "@/features/camera/use-camera-timeline";
import { cn } from "@/lib/cn";

type RecordedEntry = Extract<TimelineEntry, { kind: "recorded" }>;

/** -1 = towards older (content arrives from the left), +1 = towards newer. */
type Direction = -1 | 1;

/**
 * The lower half of the camera detail view: one day at a time
 * (PLAN_GO2RTC_DATA.md §2.3, the user's 2026-09-26 design -- "页面中只会出现
 * 一天的内容").
 *
 * - Day navigation follows the date at the top of the day.
 * - The strip stays on top and ONE card below it stands for the current
 *   visit: its frame with a ▶, its time and its description. Dragging the
 *   strip, swiping the card or the ‹ › buttons move between visits; ▶ turns
 *   the frame into the player in place, which plays the whole visit. There is
 *   no collapsed state (user, 2026-09-27: "没必要展示下拉按钮了，默认就展开").
 *
 * The list of rows this replaces is gone on purpose: on a 412px phone it
 * squeezed text to one character per line, and the user asked for a single
 * visit on screen instead. Everything the list said is still reachable -- one
 * visit at a time, in the same words (presentTimelineEntry), with the strip
 * drawing every quiet and unknown stretch to scale above it.
 *
 * Every decision about WHAT to say stays in the tested domain modules; this
 * file only lays out and animates.
 */
export function CameraTimeline({ active, reducedMotion = false }: { active: boolean; reducedMotion?: boolean }) {
  const view = useCameraTimeline(active);
  const { days, canLoadMore, loading, loadMore, newestDaysAgo, showDay } = view;
  const [dayIndex, setDayIndex] = React.useState(0);
  const [direction, setDirection] = React.useState<Direction>(-1);
  // Defer thumbnail connection refresh while a recording is playing.
  const [playing, setPlaying] = React.useState(false);
  // A day asked for (‹ › past either end of what is loaded, or the calendar)
  // that is not in `days` yet. `daysAtRequest` is what was loaded when it
  // was asked: right after the click `loading` has not turned true yet, so
  // "not loading and not found" alone would drop the request before its read
  // even starts -- only a NEW `days` without the day ends the wait.
  // A toast was tapped: this moment is to be shown and played (PLAN_CAM_YOLO.md §5.5). Cleared by the day card once it has acted on it.
  const [jump, setJump] = React.useState<{ readonly instantMs: number; readonly key: string } | null>(null);
  const [pending, setPending] = React.useState<{ readonly dateKey: string; readonly direction: Direction; readonly daysAtRequest: readonly CameraTimelineDay[] } | null>(null);

  React.useEffect(() => {
    if (active) return;
    // A fresh open starts at today.
    setDayIndex(0);
    setPending(null);
  }, [active]);

  // The raw recorder tags are shown in the badge's panel, not here; it reads
  // the days this timeline already loaded rather than fetching them again.
  React.useEffect(() => {
    publishCameraEventLog(days);
  }, [days]);

  React.useEffect(() => {
    if (pending === null) return;
    const index = days.findIndex((candidate) => candidate.dateKey === pending.dateKey);
    if (index >= 0) {
      setDirection(pending.direction);
      setDayIndex(index);
      setPending(null);
    } else if (!loading && days !== pending.daysAtRequest) {
      setPending(null);
    }
  }, [pending, days, loading]);

  const day = days[Math.min(dayIndex, Math.max(0, days.length - 1))] ?? null;
  const summaryDay = day?.dateKey === localDateKey(new Date())
    ? days.find((candidate) => candidate.dateKey === localDateKey(new Date(day.range.start - 1))) ?? null
    : day;

  /** Moves to the local day `date` is in, reading it first when it is not loaded. */
  const goToDay = React.useCallback((date: Date) => {
    if (!day) return;
    const dateKey = localDateKey(date);
    const nextDirection: Direction = dateKey < day.dateKey ? -1 : 1;
    const index = days.findIndex((candidate) => candidate.dateKey === dateKey);
    if (index >= 0) {
      setDirection(nextDirection);
      setDayIndex(index);
      return;
    }
    setPending({ dateKey, direction: nextDirection, daysAtRequest: days });
    // One day past the oldest loaded one, while the window can still grow
    // from today, widens it; anything else reads the week around the day.
    const oldest = days[days.length - 1];
    const justOlder = oldest !== undefined && localDaysAgo(date) === localDaysAgo(new Date(oldest.range.start)) + 1;
    if (justOlder && canLoadMore && newestDaysAgo === 0) loadMore();
    else showDay(date);
  }, [day, days, canLoadMore, newestDaysAgo, loadMore, showDay]);

  const clearJump = React.useCallback(() => setJump(null), []);
  // A jump to a day that never loads must not fire a minute later when someone browses there.
  React.useEffect(() => {
    if (!jump) return;
    const timer = window.setTimeout(clearJump, 30_000);
    return () => window.clearTimeout(timer);
  }, [jump, clearJump]);

  const onToastJump = React.useCallback((mark: CameraDetectionMark) => {
    const instantMs = Date.parse(mark.instant);
    if (!Number.isFinite(instantMs)) return;
    setJump({ instantMs, key: `${mark.start}:${Date.now()}` });
    goToDay(new Date(instantMs));
  }, [goToDay]);

  // A moment or a day asked for from the status sheet behind the badge (a YOLO mark, a Qwen request), which is not in this tree.
  React.useEffect(() => subscribeCameraJumps((request) => {
    if (request.kind === "mark") onToastJump(request.mark);
    else goToDay(request.date);
  }), [onToastJump, goToDay]);

  const goOlder = React.useCallback(() => {
    if (!day) return;
    if (dayIndex + 1 < days.length) {
      setDirection(-1);
      setDayIndex(dayIndex + 1);
      return;
    }
    const start = new Date(day.range.start);
    goToDay(new Date(start.getFullYear(), start.getMonth(), start.getDate() - 1));
  }, [day, dayIndex, days.length, goToDay]);

  const goNewer = React.useCallback(() => {
    if (!day) return;
    if (dayIndex > 0) {
      setDirection(1);
      setDayIndex(dayIndex - 1);
      return;
    }
    const start = new Date(day.range.start);
    goToDay(new Date(start.getFullYear(), start.getMonth(), start.getDate() + 1));
  }, [day, dayIndex, goToDay]);
  const visits = React.useMemo(
    () => (day ? day.entries.filter((entry): entry is RecordedEntry => entry.kind === "recorded").sort((left, right) => left.start - right.start) : []),
    [day],
  );
  const daySession = useDaySessionHost(active && day && visits.length > 0 ? day.range : null);
  const dataSession = daySession.session;
  // The badge panel's 缩略图 line reads this connection and its picture times.
  React.useEffect(() => (dataSession ? attachThumbnailStats(dataSession) : undefined), [dataSession]);

  // PLAN_LIVE_NARRATION.md §3.6: today's data session must reconnect once a
  // new described visit (with a thumbnail) appears, so the scope the browser
  // already holds picks up the new `thumb:` entry -- but never while a
  // recording is actually playing, and never more than once a minute. A
  // pending flag (rather than acting the instant the version changes) is
  // what lets this defer through "another day on screen" or "playback in
  // progress" and still fire once those clear, instead of the bump being
  // silently missed because the guard failed on the render it arrived.
  const pendingReconnectRef = React.useRef(false);
  const previousThumbnailVersionRef = React.useRef(view.todayThumbnailVersion);
  const lastReconnectAtRef = React.useRef(0);
  React.useEffect(() => {
    if (view.todayThumbnailVersion !== previousThumbnailVersionRef.current) {
      previousThumbnailVersionRef.current = view.todayThumbnailVersion;
      pendingReconnectRef.current = true;
    }
    if (!pendingReconnectRef.current) return;
    if (playing) return;
    if (!day || day.dateKey !== localDateKey(new Date())) return;
    if (Date.now() - lastReconnectAtRef.current < 60_000) return;
    lastReconnectAtRef.current = Date.now();
    pendingReconnectRef.current = false;
    daySession.retry();
  }, [view.todayThumbnailVersion, playing, day, daySession]);

  if (!view.panel.showTimeline) {
    // §7.2/§7.3: one honest sentence, no timeline behind it, nothing asked of
    // the reader. The approval happens on someone else's device.
    return (
      <DetailSection data-testid="camera-awaiting-approval" className="p-4 sm:p-5">
        <p className="text-xl font-bold">{view.panel.headline}</p>
        <p className="mt-2 text-base leading-relaxed text-[var(--muted)]">{view.panel.detail}</p>
      </DetailSection>
    );
  }

  if (!day) {
    return <SectionPlaceholder className="h-24">{loading ? "正在读取家里的记录…" : "暂时没有可显示的记录。"}</SectionPlaceholder>;
  }

  const transition = motionTransition(reducedMotion);
  const dayDaysAgo = localDaysAgo(new Date(day.range.start));
  const hasOlder = dayDaysAgo < CALENDAR_LOOKBACK_DAYS;
  const hasNewer = dayDaysAgo > 0;

  return (
    <div data-testid="camera-timeline" className="space-y-4">
      <DaySessionProvider value={daySession}>
        {/* overflow-x: clip, not hidden -- hidden would make this a scroll
            container of its own, and the slide would scroll inside it. */}
        <div className="relative [overflow-x:clip]">
          <AnimatePresence initial={false} mode="popLayout" custom={direction}>
            <motion.div
              key={day.dateKey}
              custom={direction}
              variants={SLIDE}
              initial="enter"
              animate="center"
              exit="exit"
              transition={transition}
            >
              <CameraDayCard
                day={day}
                summaryDay={summaryDay}
                visits={visits}
                onPlayingChange={setPlaying}
                narrationAvailable={view.narrationAvailable}
                dayPager={<CameraDayPager label={day.label} onOlder={goOlder} onNewer={goNewer} onPick={goToDay} current={new Date(day.range.start)} hasOlder={hasOlder} hasNewer={hasNewer} loadingDirection={pending?.direction ?? null} />}
                marks={day.marks}
                jump={jump !== null && jump.instantMs >= day.range.start && jump.instantMs < day.range.end ? jump : null}
                onJumpHandled={clearJump}
                reducedMotion={reducedMotion}
              />
            </motion.div>
          </AnimatePresence>
        </div>
      </DaySessionProvider>
      <CameraDetectionToasts enabled={active} onJump={onToastJump} />
    </div>
  );
}

/** Direction-aware slide shared by the day and the visit changes. */
const SLIDE = {
  enter: (direction: Direction) => ({ x: `${direction * 40}%`, opacity: 0 }),
  center: { x: "0%", opacity: 1 },
  exit: (direction: Direction) => ({ x: `${-direction * 40}%`, opacity: 0 }),
};

const EMPHASIS_CLASS = {
  normal: "text-[var(--foreground)]",
  muted: "text-[var(--muted)]",
  // Same vocabulary the energy calendar uses for a day whose data is missing
  // rather than zero -- a malfunction must not be styled like ordinary content.
  alert: "rounded-[12px] bg-[var(--warning-soft)] px-2 py-1 text-[var(--warning-ink)]",
} as const;

/**
 * Scrolls `element` to just under the detail dialog's own pinned title row,
 * the only thing that stays on top of the camera page now that the day's
 * header scrolls away with the day.
 */
function revealUnderTitle(element: HTMLElement, reducedMotion: boolean): void {
  const titleRow = element.closest('[role="dialog"]')?.querySelector<HTMLElement>('[data-testid="detail-title-row"]');
  element.style.scrollMarginTop = `${(titleRow?.offsetHeight ?? 0) + 8}px`;
  element.scrollIntoView({ block: "start", behavior: reducedMotion ? "auto" : "smooth" });
}

/**
 * One day. The header (date, coverage, strip) is the top of the day and
 * scrolls with it (user, 2026-10-31: "拖动条要不别始终吸附置顶了"). The strip is
 * therefore not always in reach while the focus card and the player are, which
 * is why a jump to a moment scrolls the header (the strip, and the player under
 * it) into view.
 */
export function CameraDayCard({ day, summaryDay, visits, onPlayingChange, narrationAvailable, dayPager, marks, jump, onJumpHandled, reducedMotion }: {
  day: CameraTimelineDay;
  summaryDay: CameraTimelineDay | null;
  visits: readonly RecordedEntry[];
  onPlayingChange: (playing: boolean) => void;
  narrationAvailable: boolean;
  dayPager: React.ReactNode;
  marks: readonly CameraDetectionMark[];
  /** A tapped toast's moment on THIS day, to show and play once. */
  jump: { readonly instantMs: number; readonly key: string } | null;
  onJumpHandled: () => void;
  reducedMotion: boolean;
}) {
  const narrative = summaryDay?.narrative;
  const headerRef = React.useRef<HTMLDivElement | null>(null);
  const newestStart = visits.length > 0 ? visits[visits.length - 1]!.start : null;
  // Focus is tracked by the visit's OWN `start`, not its array index
  // (PLAN_LIVE_NARRATION.md §3.5, defect #8 acceptance review): a live
  // narration poll can insert a brand-new visit ahead of whichever one is
  // currently focused, which shifts every later index by one -- an
  // index-keyed focus would silently jump to a different visit under
  // someone's thumb. The newest visit first on mount: it is what someone
  // opening the camera most likely came to see.
  const [focus, setFocus] = React.useState({ start: newestStart, direction: 1 as Direction });
  // A new play (a tap, a strip release, a toast's moment) gets a new token and so a new player; the picture moving on keeps it.
  // `originStart` is the visit that play began on: it keys the card, so the card does not slide when the picture moves into the next visit.
  const [playing, setPlaying] = React.useState<{ readonly token: number; readonly originStart: number; readonly visitStart: number; readonly startAtMs?: number; readonly positionMs?: number } | null>(null);
  // Seeking on the day strip opens a new player; the viewer's speed belongs to the day, not that player instance.
  const [playbackSpeed, setPlaybackSpeed] = React.useState<PlaybackSpeed>(DEFAULT_PLAYBACK_SPEED);
  const playToken = React.useRef(0);
  const index = React.useMemo(() => {
    if (focus.start !== null) {
      const found = visits.findIndex((candidate) => candidate.start === focus.start);
      if (found >= 0) return found;
    }
    return Math.max(0, visits.length - 1);
  }, [focus.start, visits]);
  const visit = visits[index] ?? null;

  // A new visit arriving must only move focus when the viewer was ALREADY
  // on the newest visit -- otherwise it stays exactly where it was, at the
  // same visit.start, even though that visit's own index just shifted.
  const previousNewestStartRef = React.useRef(newestStart);
  React.useEffect(() => {
    const previousNewest = previousNewestStartRef.current;
    previousNewestStartRef.current = newestStart;
    if (newestStart === previousNewest) return;
    setFocus((current) => {
      const wasOnNewest = current.start === previousNewest || current.start === null;
      return wasOnNewest ? { start: newestStart, direction: 1 } : current;
    });
  }, [newestStart]);

  const isPlaying = playing !== null;
  React.useEffect(() => {
    onPlayingChange(isPlaying);
  }, [isPlaying, onPlayingChange]);

  // A toast's moment: the visit that holds it (or one that starts or ends within a minute of it, the
  // index being coarser than a mark), playing from three seconds before it. Nothing recorded there is
  // said so, never papered over.
  const [jumpNote, setJumpNote] = React.useState<string | null>(null);
  React.useEffect(() => {
    if (!jump) return;
    const at = jump.instantMs;
    const slack = 60_000;
    const chosen = visits.find((candidate) => candidate.start <= at && at <= candidate.end)
      ?? visits.find((candidate) => candidate.start - slack <= at && at <= candidate.end + slack)
      ?? null;
    if (!chosen) {
      setJumpNote("那一刻的录像读不到");
    } else {
      setJumpNote(null);
      setFocus((current) => ({ start: chosen.start, direction: current.start !== null && chosen.start < current.start ? -1 : 1 }));
      setPlaying({ token: ++playToken.current, originStart: chosen.start, visitStart: chosen.start, startAtMs: jumpStartFor(at, chosen) });
    }
    // The jump may have been asked from anywhere on the page (a toast, the status sheet): bring the strip, the note and the player into view.
    if (headerRef.current) revealUnderTitle(headerRef.current, reducedMotion);
    onJumpHandled();
  }, [jump, visits, onJumpHandled, reducedMotion]);

  const moveTo = React.useCallback((next: number) => {
    if (next < 0 || next >= visits.length || next === index) return;
    setJumpNote(null);
    setPlaying(null);
    setFocus({ start: visits[next]!.start, direction: next > index ? 1 : -1 });
  }, [index, visits]);

  // The strip: a release picks the visit under (or nearest to) the thumb and
  // plays it straight away (user, 2026-09-26: "拖动之后应该是自动播放才对"),
  // from the moment under the thumb when that falls inside the visit.
  const handleStripRelease = React.useCallback(({ instant }: { instant: string }) => {
    const at = new Date(instant).getTime();
    const target = snapToRecordedEntry(day.entries, at);
    if (!target) return;
    const next = visits.findIndex((candidate) => candidate.start === target.start);
    if (next < 0) return;
    const chosen = visits[next]!;
    setFocus({ start: chosen.start, direction: next >= index ? 1 : -1 });
    setPlaying({ token: ++playToken.current, originStart: chosen.start, visitStart: chosen.start, startAtMs: at > chosen.start && at < chosen.end ? at : undefined });
  }, [day.entries, visits, index]);

  // The picture moved on into a later visit of the day (the player keeps playing): the card, the strip's thumb and the visit text follow it.
  const followPlayback = React.useCallback((visitStart: number) => {
    setFocus({ start: visitStart, direction: 1 });
    setPlaying((current) => (current ? { ...current, visitStart } : current));
  }, []);

  const followPosition = React.useCallback((positionMs: number) => {
    setPlaying((current) => current && current.positionMs !== positionMs ? { ...current, positionMs } : current);
  }, []);

  const visitCount = visits.length;
  // "Nothing recorded" and "could not read whether anything was recorded"
  // must never share a label (timeline-coverage.ts's whole reason for
  // `unknown`): a day with no visits and an unreadable stretch says the
  // latter.
  const unreadable = visitCount === 0 && day.entries.some((entry) => entry.kind === "unknown");

  return (
    <DetailSection data-testid={`camera-day-${day.dateKey}`} className="overflow-visible p-0">
      <div ref={headerRef} className="space-y-2 p-3 sm:p-5">
        <div data-testid="camera-day-title-row" className="space-y-2">
          {dayPager ?? <h3 data-testid="camera-day-label" className="text-lg font-bold">{day.label}</h3>}
          <p data-testid="camera-day-coverage" className="text-sm tabular-nums text-[var(--muted)]" title="实际录像时长占当天已过时间的比例">
            {day.recordingRatio === null ? "读不到记录" : `已录制 ${(day.recordingRatio * 100).toFixed(1)}%`}
          </p>
        </div>
        <CameraTimelineDensity
          entries={day.entries}
          syncedInstant={playing?.positionMs ?? playing?.startAtMs ?? visit?.start ?? null}
          onSelectRecording={handleStripRelease}
          marks={marks}
          reducedMotion={reducedMotion}
        />
        {jumpNote ? (
          <p data-testid="camera-jump-missing" role="status" className="rounded-[12px] bg-[var(--mark)] px-3 py-2 text-base font-semibold text-[var(--mark-ink)]">{jumpNote}</p>
        ) : null}
      </div>

      <div className="space-y-4 px-3 pb-3 sm:px-5 sm:pb-5">
        {visit ? (
          <CameraVisitFocus
            visit={visit}
            index={index}
            count={visitCount}
            direction={focus.direction}
            onMove={moveTo}
            playing={playing !== null && playing.visitStart === visit.start ? playing : null}
            playbackSpeed={playbackSpeed}
            onSpeedChange={setPlaybackSpeed}
            onPositionChange={followPosition}
            onPlay={() => setPlaying({ token: ++playToken.current, originStart: visit.start, visitStart: visit.start })}
            onStop={() => setPlaying(null)}
            visits={visits}
            onVisitChange={followPlayback}
            marks={marks}
            narrationAvailable={narrationAvailable}
            reducedMotion={reducedMotion}
          />
        ) : (
          <div data-testid="camera-day-empty" className="flex flex-col items-center gap-2 py-8 text-[var(--muted)]">
            <VideoOff className="size-8" aria-hidden="true" />
            <p className="text-base">{unreadable ? "这一天的录像记录读不到" : "这一天没有录像"}</p>
          </div>
        )}
        {/* The day's sentence in full (user, 2026-09-26: "每天的摘要都被折叠了，
            看不到"), after the visit rather than above it, where a long sentence
            pushed ‹ › down at 360px. */}
        <div data-testid="camera-day-summary" data-date={summaryDay?.dateKey} className="space-y-2 border-t border-[var(--border)] pt-3">
          <h4 className="text-sm font-semibold text-[var(--muted)]">{summaryDay ? `${summaryDay.label}汇总 · ${summaryDay.dateKey}` : "昨天汇总"}</h4>
          <p data-testid="camera-day-headline" data-state={narrative?.state ?? "unavailable"} className={cn("whitespace-pre-line text-base leading-relaxed", EMPHASIS_CLASS[narrative?.emphasis ?? "muted"])}>
            {narrative?.headline ?? "暂时读不到昨天的汇总记录。"}
          </p>
          {narrative?.detail ? (
            <p className="rounded-[12px] bg-[var(--warning-soft)] p-2.5 text-sm leading-relaxed text-[var(--warning-ink)]">{narrative.detail}</p>
          ) : null}
        </div>
      </div>
    </DetailSection>
  );
}

/**
 * PLAN_LIVE_NARRATION.md §3.5: "文字区显示 2 行 shimmer 骨架" + a pulsing
 * Sparkles icon, no caption -- the two graphics ARE the message.
 * `motion-safe:`/`motion-reduce:` (not the `reducedMotion` prop) because
 * these are plain CSS animations, the same convention the chevron rotation
 * elsewhere in this file already uses -- see camera-timeline-density.tsx's
 * own header comment for why that split exists (framer-motion opacity fades
 * need the explicit prop; CSS keyframe animations do not).
 *
 * `inverse`: drawn on the strip's dark drag card rather than on the page.
 */
export function DescribingVisitTextSkeleton({ inverse = false }: { inverse?: boolean }) {
  const bar = inverse ? "bg-[var(--page)]/25" : "bg-[var(--surface-muted)]";
  return (
    <div className="flex items-start gap-2">
      <Sparkles aria-hidden="true" className={cn("mt-1 size-4 shrink-0 motion-safe:animate-pulse", inverse ? "text-[var(--page)]" : "text-[var(--camera-ink)]")} />
      <div className="flex-1 space-y-1.5">
        <div className={cn("h-4 w-full rounded-full motion-safe:animate-pulse", bar)} />
        <div className={cn("h-4 w-2/3 rounded-full motion-safe:animate-pulse", bar)} />
      </div>
    </div>
  );
}

/** §3.5: "文字区显示 1 行静态骨架，加一个 Clock 图标，不动" -- deliberately no animation anywhere in this one. */
export function QueuedVisitTextSkeleton({ inverse = false }: { inverse?: boolean }) {
  return (
    <div className="flex items-center gap-2">
      <Clock aria-hidden="true" className={cn("size-4 shrink-0", inverse ? "text-[var(--page)]/70" : "text-[var(--muted)]")} />
      <div className={cn("h-4 w-1/2 rounded-full", inverse ? "bg-[var(--page)]/25" : "bg-[var(--surface-muted)]")} />
    </div>
  );
}

/** Distance or speed past which a swipe on the card moves one visit. */
const SWIPE_DISTANCE_PX = 60;
const SWIPE_VELOCITY = 400;

/**
 * The current visit. Swiping is only on while the frame is showing: once it
 * has turned into the player, a sideways drag belongs to the progress bar.
 */
function CameraVisitFocus({ visit, index, count, direction, onMove, playing, playbackSpeed, onSpeedChange, onPositionChange, onPlay, onStop, visits, onVisitChange, marks, narrationAvailable, reducedMotion }: {
  visit: RecordedEntry;
  index: number;
  count: number;
  direction: Direction;
  onMove: (next: number) => void;
  playing: { readonly token: number; readonly originStart: number; readonly startAtMs?: number } | null;
  playbackSpeed: PlaybackSpeed;
  onSpeedChange: (speed: PlaybackSpeed) => void;
  onPositionChange: (instantMs: number) => void;
  onPlay: () => void;
  onStop: () => void;
  visits: readonly RecordedEntry[];
  onVisitChange: (visitStart: number) => void;
  marks: readonly CameraDetectionMark[];
  narrationAvailable: boolean;
  reducedMotion: boolean;
}) {
  const presentation = presentTimelineEntry(visit, narrationAvailable);
  const transition = motionTransition(reducedMotion);
  // A drag that ends on the frame must not also count as a tap on ▶.
  const draggedRef = React.useRef(false);

  const onDragEnd = (_event: MouseEvent | TouchEvent | PointerEvent, info: PanInfo) => {
    const swipe = Math.abs(info.offset.x) > SWIPE_DISTANCE_PX || Math.abs(info.velocity.x) > SWIPE_VELOCITY;
    if (!swipe) return;
    // Leftwards = the next (later) visit, the way a card stack pages.
    onMove(info.offset.x < 0 ? index + 1 : index - 1);
  };

  return (
    <section data-testid="camera-visit-focus" data-index={index} data-visit-start={new Date(visit.start).toISOString()} className="space-y-3">
      <div className="relative [overflow-x:clip]">
        <AnimatePresence initial={false} mode="popLayout" custom={direction}>
          <motion.div
            // While playing, the card keeps the key of the visit the play began on: a visit the picture moves on into changes the text in place.
            key={playing ? playing.originStart : visit.start}
            custom={direction}
            variants={SLIDE}
            initial="enter"
            animate="center"
            exit="exit"
            transition={transition}
            // Wide screens: picture and words side by side. Stacked, a
            // full-width 16:9 frame on a desktop dialog is ~400px tall and the
            // card no longer fits on a screen with the day header (measured at 1280×800).
            className="space-y-3 md:grid md:grid-cols-[minmax(0,3fr)_minmax(0,2fr)] md:items-start md:gap-4 md:space-y-0"
          >
            <motion.div
              layout={!reducedMotion}
              transition={transition}
              drag={playing ? false : "x"}
              dragConstraints={{ left: 0, right: 0 }}
              dragElastic={0.35}
              dragSnapToOrigin
              onDragStart={() => { draggedRef.current = true; }}
              onDragEnd={onDragEnd}
              className="touch-pan-y"
            >
              <AnimatePresence initial={false} mode="wait">
                {playing ? (
                  <motion.div
                    key="player"
                    initial={reducedMotion ? false : { opacity: 0, scale: 0.98 }}
                    animate={{ opacity: 1, scale: 1 }}
                    exit={{ opacity: 0 }}
                    transition={transition}
                  >
                    <CameraPlaybackPlayer key={playing.token} visit={visit} visits={visits} startAtMs={playing.startAtMs} initialSpeed={playbackSpeed} onSpeedChange={onSpeedChange} onPositionChange={onPositionChange} onClose={onStop} onVisitChange={onVisitChange} marks={marks} reducedMotion={reducedMotion} />
                  </motion.div>
                ) : (
                  <motion.button
                    key="frame"
                    type="button"
                    data-testid="camera-visit-play"
                    aria-label={`播放 ${formatEntryClock(visit)} 的录像`}
                    initial={reducedMotion ? false : { opacity: 0 }}
                    animate={{ opacity: 1 }}
                    exit={{ opacity: 0, scale: 1.02 }}
                    transition={transition}
                    onClick={() => {
                      if (draggedRef.current) { draggedRef.current = false; return; }
                      onPlay();
                    }}
                    onPointerDown={() => { draggedRef.current = false; }}
                    className="group relative block w-full overflow-hidden rounded-[18px] outline-none focus-visible:ring-3 focus-visible:ring-[var(--focus-ring)]"
                  >
                    <CameraTimelineThumbnail startMs={hasFrame(visit) ? visit.start : null} variant="frame">
                      {visit.narration === "describing" ? (
                        // PLAN_LIVE_NARRATION.md §3.5: "缩略图位置显示现有占位图，
                        // 加一层缓慢呼吸的高亮" -- graphics only, no caption.
                        <span aria-hidden="true" className="absolute inset-0 motion-safe:animate-pulse bg-[var(--camera)]/15" />
                      ) : null}
                    </CameraTimelineThumbnail>
                    <span aria-hidden="true" className="absolute inset-0 flex items-center justify-center">
                      <span className="flex size-16 items-center justify-center rounded-full bg-black/55 text-white shadow-[var(--shadow-card)] transition-transform duration-150 group-hover:scale-105 group-active:scale-95">
                        <Play className="ml-1 size-7 fill-current" />
                      </span>
                    </span>
                    <Badge data-testid="camera-visit-clock" className="absolute left-2 top-2 bg-black/55 tabular-nums text-white backdrop-blur-sm">
                      {formatEntryClock(visit)}
                    </Badge>
                  </motion.button>
                )}
              </AnimatePresence>
            </motion.div>
            <div
              data-testid="camera-visit-text"
              data-state={visit.narration}
              aria-label={visit.narration === "describing" ? "正在生成描述" : undefined}
              className="min-w-0 space-y-1.5"
            >
              {visit.narration === "describing" ? (
                <DescribingVisitTextSkeleton />
              ) : visit.narration === "pending" && visit.queued ? (
                <QueuedVisitTextSkeleton />
              ) : (
                <>
                  {presentation.sentences.length > 0 ? (
                    <motion.p
                      key={presentation.sentences.join("")}
                      initial={reducedMotion ? false : { opacity: 0, y: 6 }}
                      animate={{ opacity: 1, y: 0 }}
                      transition={transition}
                      className="line-clamp-4 text-base leading-relaxed text-[var(--foreground)]"
                    >
                      {presentation.sentences.join("")}
                    </motion.p>
                  ) : null}
                  <div className="flex flex-wrap items-center gap-2">
                    {visit.sentences.length > 0 ? (
                      <Badge data-testid="camera-timeline-machine-mark">
                        <Sparkles className="size-3" aria-hidden="true" />
                        电脑自动描述
                      </Badge>
                    ) : null}
                    {presentation.note ? <p className={cn("text-sm leading-relaxed", EMPHASIS_CLASS[presentation.emphasis])}>{presentation.note}</p> : null}
                  </div>
                </>
              )}
            </div>
          </motion.div>
        </AnimatePresence>
      </div>
      <nav aria-label="切换录像" className="flex items-center gap-2">
        <Button type="button" variant="outline" size="icon" data-testid="camera-visit-previous" aria-label="上一段" disabled={index === 0} onClick={() => onMove(index - 1)} className="size-11 shrink-0 rounded-full">
          <ChevronLeft className="size-5" aria-hidden="true" />
        </Button>
        <p data-testid="camera-visit-position" className="min-w-0 flex-1 text-center text-base font-semibold tabular-nums text-[var(--muted)]">
          第 {index + 1} 段 / 共 {count} 段
        </p>
        <Button type="button" variant="outline" size="icon" data-testid="camera-visit-next" aria-label="下一段" disabled={index >= count - 1} onClick={() => onMove(index + 1)} className="size-11 shrink-0 rounded-full">
          <ChevronRight className="size-5" aria-hidden="true" />
        </Button>
      </nav>
    </section>
  );
}

/** Compact day navigation in the same row as the date, including during playback. */
export function CameraDayPager({ label, onOlder, onNewer, onPick, current, hasOlder, hasNewer, loadingDirection }: {
  label: string;
  onOlder: () => void;
  onNewer: () => void;
  onPick: (date: Date) => void;
  /** The start of the day on screen, for the calendar's selection. */
  current: Date;
  hasOlder: boolean;
  hasNewer: boolean;
  /** Which way a day that still has to be read lies, or null. */
  loadingDirection: Direction | null;
}) {
  const [calendarOpen, setCalendarOpen] = React.useState(false);
  const [calendarMonth, setCalendarMonth] = React.useState(() => new Date(current.getFullYear(), current.getMonth(), 1));
  const [calendarRetry, setCalendarRetry] = React.useState(0);
  const monthKey = localDateKey(calendarMonth);
  const [availability, setAvailability] = React.useState<{ month: string; dates: ReadonlySet<string> | null } | null>(null);
  React.useEffect(() => {
    if (!calendarOpen) return;
    let cancelled = false;
    const start = calendarMonth.toISOString();
    const end = new Date(calendarMonth.getFullYear(), calendarMonth.getMonth() + 1, 1).toISOString();
    setAvailability(null);
    void readCameraJson(`/api/v1/camera/recordings?object_id=2&view=days&start=${encodeURIComponent(start)}&end=${encodeURIComponent(end)}`, (payload) => cameraRecordingDaysSchema.parse(payload)).then((read) => {
      if (!cancelled) setAvailability({ month: monthKey, dates: read.status === "ok" && read.data !== null ? new Set(read.data.dates) : null });
    });
    return () => { cancelled = true; };
  }, [calendarOpen, calendarMonth, monthKey, calendarRetry]);
  const recordedDates = availability?.month === monthKey ? availability.dates : null;
  const loading = loadingDirection !== null;
  const buttonClass = "bg-[var(--surface-muted)] text-[var(--foreground)] hover:bg-[var(--border)] disabled:opacity-35";
  const today = new Date();
  const earliest = new Date(today.getFullYear(), today.getMonth(), today.getDate() - CALENDAR_LOOKBACK_DAYS);
  return (
    <div
      data-testid="camera-day-pager"
      className="flex min-w-0 items-center justify-between"
    >
      <Button type="button" size="badge" data-testid="camera-day-older" aria-label="前一天" onClick={onOlder} disabled={!hasOlder || loading} className={cn(buttonClass, "w-8 shrink-0 px-0")}>
        {loadingDirection === -1 ? <Loader2 className="size-4 animate-spin" aria-hidden="true" /> : <ChevronLeft className="size-4" aria-hidden="true" />}
      </Button>
      {/* The date itself opens the calendar; arrows on its sides step one day. */}
      <Sheet open={calendarOpen} onOpenChange={setCalendarOpen}>
        <SheetTrigger
          data-testid="camera-day-calendar"
          aria-label={`${label}，选择日期`}
          disabled={loading}
          render={<Button type="button" size="badge" className={cn(buttonClass, "mx-2 min-w-0 shrink")} />}
        >
          <CalendarDays className="size-3.5 shrink-0" aria-hidden="true" />
          <span data-testid="camera-day-label" className="truncate">{label}</span>
          <ChevronDown className="size-3 shrink-0" aria-hidden="true" />
        </SheetTrigger>
        <SheetContent data-testid="camera-day-calendar-sheet">
          <SheetHeader>
            <SheetTitle>选择日期</SheetTitle>
          </SheetHeader>
          <Calendar
            mode="single"
            locale={zhCN}
            required
            selected={current}
            month={calendarMonth}
            onMonthChange={setCalendarMonth}
            startMonth={earliest}
            endMonth={today}
            disabled={[{ after: today }, { before: earliest }, (date: Date) => !recordedDates?.has(localDateKey(date))]}
            onSelect={(date: Date) => {
              if (!recordedDates?.has(localDateKey(date))) return;
              setCalendarOpen(false);
              onPick(date);
            }}
            className="mt-2"
          />
          {availability?.month !== monthKey ? (
            <p role="status" className="mt-2 text-sm text-[var(--muted)]">正在读取有录像的日期…</p>
          ) : availability.dates === null ? (
            <div className="mt-2 flex items-center justify-between gap-2">
              <p role="status" className="text-sm text-[var(--muted)]">暂时读不到录像日期。</p>
              <Button type="button" variant="outline" onClick={() => setCalendarRetry((value) => value + 1)}>重试</Button>
            </div>
          ) : availability.dates.size === 0 ? (
            <p role="status" className="mt-2 text-sm text-[var(--muted)]">这个月没有录像。</p>
          ) : null}
        </SheetContent>
      </Sheet>
      <Button type="button" size="badge" data-testid="camera-day-newer" aria-label="后一天" onClick={onNewer} disabled={!hasNewer || loading} className={cn(buttonClass, "w-8 shrink-0 px-0")}>
        {loadingDirection === 1 ? <Loader2 className="size-4 animate-spin" aria-hidden="true" /> : <ChevronRight className="size-4" aria-hidden="true" />}
      </Button>
    </div>
  );
}

/**
 * How far back ‹ and the calendar go. Recording only began in September
 * 2026 and Agent DVR keeps about nine months at today's rate, so a year is
 * past anything that can exist; an older day would only ever say "没有录像".
 */
const CALENDAR_LOOKBACK_DAYS = 365;

/** "HH:mm", shared with the strip's own labels. */
export function formatClock(ms: number): string {
  return new Date(ms).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false });
}

/**
 * A single instant for anything within one minute, a range otherwise; a visit
 * that runs past midnight says so rather than reading as going backwards.
 */
export function formatEntryClock(span: { readonly start: number; readonly end: number }): string {
  const start = formatClock(span.start);
  const end = formatClock(span.end);
  if (new Date(span.start).toDateString() !== new Date(span.end).toDateString()) return `${start} – 次日 ${end}`;
  return start === end ? start : `${start} – ${end}`;
}
