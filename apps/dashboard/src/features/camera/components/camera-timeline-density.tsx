"use client";

import * as React from "react";
import { AnimatePresence, motion } from "motion/react";
import { Slider, SliderControl, SliderThumb, SliderTrack } from "@/components/ui/slider";
import type { CameraDetectionMark } from "@/contracts/camera-detections";
import { markClock, markReasonLine, markUnderThumb } from "@/domain/camera/detection-marks";
import { motionTransition } from "@/components/motion/transitions";
import { buildTimelineDensity, densityStateAt, timelineDensityExtent, timelineTicks, type TimelineDensityBlock, type TimelineDensityState } from "@/domain/camera/timeline-density";
import { hasFrame, snapToRecordedEntry } from "@/domain/camera/timeline-scrub";
import type { TimelineEntry } from "@/domain/camera/timeline-coverage";
import { DescribingVisitTextSkeleton, formatClock, formatEntryClock, QueuedVisitTextSkeleton } from "@/features/camera/components/camera-timeline";
import { CameraTimelineThumbnail } from "@/features/camera/components/camera-timeline-thumbnail";
import { STRIP_THUMBNAIL_WIDTH, thumbnailKey, useDaySession } from "@/features/camera/day-session";
import { cn } from "@/lib/cn";
import { BADGE_LAYOUT } from "@/components/ui/badge-layout";

/**
 * PLAN_REF.MD §6.2: the "精美的 UI 标注" of which stretches of a day have a
 * recording, and the coarse way to move through them. Releasing the thumb
 * hands the caller the instant under it; camera-timeline.tsx snaps that to
 * the nearest visit and shows it on the focus card (PLAN_GO2RTC_DATA.md
 * §2.3: "拖动就可以切换").
 *
 * The colour underneath the thumb is density information (§6.2: "不是一串
 * 图标堆叠"): each block is exactly as wide as the real entry it represents,
 * so a busy stretch of many short "recorded" entries reads as a cluster of
 * thin marks, not one icon standing in for an unknown count.
 *
 * Motion / reducedMotion (PLAN_REF.MD §12.2/§12.4): `reducedMotion` is
 * resolved high (dashboard-overview.tsx's `useReducedMotion() ?? false`) and
 * passed down as a prop, all the way through CameraTimeline ->
 * CameraTimelineDaySection -> here -- NOT read a second time via
 * `useReducedMotion()` in this leaf, per energy-domain-card.tsx:15's
 * discipline. It is tempting to assume the ambient `<MotionConfig
 * reducedMotion="user">` this whole tree already sits inside makes that
 * unnecessary, the way it does for energy-domain-card.tsx's own
 * `morphTransition` -- but that assumption is WRONG here and was caught by
 * tests/e2e/camera-timeline-density.spec.ts's own reduced-motion test
 * failing against the real tree: MotionConfig's `reducedMotion="user"` only
 * collapses `layout`/`layoutId` animations (what `morphTransition` is
 * actually used for, on `motion.h2`/`motion.p` with a `layout` prop), not a
 * plain mount `initial`/`animate` opacity fade like the ones below. Those
 * need the same explicit `initial={reducedMotion ? false : {...}}` +
 * `transition={motionTransition(reducedMotion)}` pairing
 * camera-playback-player.tsx's own state-overlay crossfade already uses, or
 * they keep animating under a real `prefers-reduced-motion: reduce`.
 */

// One-minute granularity: matches formatClock's own "HH:mm" precision (no
// seconds shown anywhere else on this timeline), so the preview label below
// the strip never shows more resolution than a drag can actually express.
const STEP_MS = 60_000;
const LARGE_STEP_MS = 15 * STEP_MS;

const DENSITY_LABEL: Record<TimelineDensityState, string> = {
  event: "有录像",
  quiet: "没有录像",
  unknown: "读不到，无法确认",
};

// §0: a human fact ("有录像"/"没有录像"), never a tag enum or a confidence
// number. Colour alone is not the whole signal -- `unknown` additionally gets
// a diagonal hatch (see densityBlockStyle) so the distinction still reads in
// greyscale/colour-blind rendering, not only by hue.
const DENSITY_SWATCH_CLASS: Record<TimelineDensityState, string> = {
  event: "bg-[var(--camera)]",
  quiet: "bg-[var(--border)]",
  unknown: "bg-[var(--warning-soft)]",
};

export interface CameraTimelineDensityProps {
  readonly entries: readonly TimelineEntry[];
  readonly onSelectRecording?: (selection: { instant: string }) => void;
  /**
   * PLAN_CAM_PLAYBACK_UI.md §3.2/§3.3: fired on every drag step (the same
   * moments `onValueChange` fires), so the caller can scroll the entry list
   * to follow the thumb. Deliberately a SEPARATE callback from
   * `onSelectRecording`, which only fires on release -- dragging and opening
   * playback are two different things now, not one `onValueCommitted`.
   */
  readonly onScrub?: (instantMs: number) => void;
  /**
   * The instant the expanded day's focus card is showing, so the thumb parks
   * on the visit the card is about. Followed only while the viewer is not
   * holding the thumb -- a thumb that moved away from under a finger would be
   * PLAN_CAM_PLAYBACK_UI.md §3.5's "以为控件坏了" failure.
   */
  readonly syncedInstant?: number | null;
  /**
   * The day's yellow marks (PLAN_CAM_YOLO.md §5.3), drawn in a thin lane
   * ABOVE the colour track: solid yellow, no hatch, so they cannot be taken
   * for the pale hatched stretch of an unreadable recording index.
   */
  readonly marks?: readonly CameraDetectionMark[];
  readonly reducedMotion?: boolean;
}

/** The lane's bar: never thinner than this, so a 20 s mark on a day-long strip is still a mark. */
const MARK_MIN_WIDTH_PX = 3;
const MARK_LANE_TOP_PX = 37;
const MARK_LANE_HEIGHT_PX = 6;

/** How long the pointer must rest on one visit before its frame is asked for:
 * a fast drag across a busy day should cost close to no requests. */
const PREVIEW_DEBOUNCE_MS = 150;

type RecordedEntry = Extract<TimelineEntry, { kind: "recorded" }>;

/** The drag card never comes closer than this to either side of the screen (or dialog). */
const PREVIEW_EDGE_PX = 8;

/**
 * Where the drag card sits, measured from real boxes while dragging:
 * `top` null = above the strip; `left` null = not measured yet, ride the
 * thumb by percentage (ridingStyle) for that one unmeasured frame.
 */
interface PreviewPlacement {
  readonly top: number | null;
  readonly maxHeight: number | undefined;
  readonly left: number | null;
  readonly maxWidth: number | undefined;
}

const UNPLACED_PREVIEW: PreviewPlacement = { top: null, maxHeight: undefined, left: null, maxWidth: undefined };

function thumbFraction(value: number, extent: { start: number; end: number }): number {
  const span = extent.end - extent.start;
  if (span <= 0) return 0;
  return Math.min(1, Math.max(0, (value - extent.start) / span));
}

/**
 * A label riding the thumb: its anchor point slides from its own left edge
 * (thumb at the start) through its centre to its right edge (thumb at the
 * end), so it stays inside the strip at both ends instead of hanging half off
 * it -- measured on a 412px phone, a centred flag at the newest end poked past
 * the screen edge. Expressed as motion's own `x`, not a CSS `transform`: both
 * riders are motion elements, and the card's scale animation would otherwise
 * overwrite a hand-written transform.
 */
function ridingStyle(fraction: number): { left: string; x: string } {
  return { left: `${fraction * 100}%`, x: `${-fraction * 100}%` };
}

/** An end clock (bold "21:30") plus half an hour mark's label, plus a gap. */
const RULER_END_CLEARANCE_PX = 64;

/** A callback ref, not an effect on a ref object: the strip mounts only once
 * its blocks have arrived, well after this component first renders. */
function useElementWidth(): [(node: HTMLElement | null) => void, number | null] {
  const [width, setWidth] = React.useState<number | null>(null);
  const observerRef = React.useRef<ResizeObserver | null>(null);
  const attach = React.useCallback((node: HTMLElement | null) => {
    observerRef.current?.disconnect();
    observerRef.current = null;
    if (!node) return;
    setWidth(node.getBoundingClientRect().width);
    const observer = new ResizeObserver(([entry]) => setWidth(entry.contentRect.width));
    observer.observe(node);
    observerRef.current = observer;
  }, []);
  return [attach, width];
}

function densityBlockStyle(block: TimelineDensityBlock): React.CSSProperties {
  // A floor on length keeps a genuinely short (e.g. 15s) "event" block from
  // rounding away to nothing at typical strip sizes -- the whole point of
  // this strip is that a short recording must still be visible as a mark,
  // not lost to sub-pixel rounding.
  // Widened blocks are pulled back inside the track: the newest visit ends
  // exactly at the strip's end, and widening it rightwards put most of it
  // past the track's clipped edge.
  const width = Math.max(block.widthFraction * 100, 0.6);
  const style: React.CSSProperties = { left: `${Math.min(block.startFraction * 100, 100 - width)}%`, width: `${width}%` };
  if (block.state === "unknown") {
    // A second, non-colour channel for the one state that must never read
    // the same as "quiet" (PLAN_REF.MD §6.2).
    style.backgroundImage = "repeating-linear-gradient(135deg, var(--warning-ink) 0 3px, transparent 3px 7px)";
    style.opacity = 0.9;
  }
  return style;
}

/**
 * What the drag card shows: the visit releasing here would open
 * (snapToRecordedEntry, the list's own anchor), and when to show its frame.
 *
 * The words (user, 2026-09-27: "在那个小框中展示本次录像的VL识别细节和缩略图")
 * are already in `entries`, so they follow the finger with no delay. The
 * frame shows at once when the day's connection already holds it (the strip
 * width is prefetched for every visit); only a frame still to be fetched
 * waits for the finger to rest -- a fast drag across a busy day should cost
 * close to no requests. Every recorded visit has a frame, described or not
 * (previewThumbnailEntry).
 */
function usePreviewVisit(entries: readonly TimelineEntry[], value: number | null, active: boolean) {
  const { peek } = useDaySession();
  const visit = active && value !== null ? snapToRecordedEntry(entries, value) : null;
  const visitStart = visit?.start ?? null;
  const [rested, setRested] = React.useState<number | null>(null);
  React.useEffect(() => {
    if (visitStart === null) {
      setRested(null);
      return;
    }
    const timer = window.setTimeout(() => setRested(visitStart), PREVIEW_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [visitStart]);
  const frameReady = visit !== null && hasFrame(visit) && (rested === visit.start || peek(thumbnailKey(visit.start), STRIP_THUMBNAIL_WIDTH) !== null);
  return { visit, frameStart: frameReady ? visit.start : null };
}

/**
 * One day's density strip. Renders nothing at all when there is nothing to
 * show yet (§7.5: "图表无真实样本完全不占位") -- the caller does not need to
 * guard this itself.
 *
 * Everything that tells the reader "this can be dragged" is drawn, not
 * written (the user's rule, 2026-09-25: "应该是UI自己去用图形去形象的告诉用户
 * 这个是可以拖动的"): a grip-lined handle that grows under the finger, a clock
 * flag that is always up rather than only mid-drag, the strip's own start and
 * end times at its two ends, and hour marks along it. While dragging, the flag
 * opens into a card with the frame and the name of whatever is under the thumb
 * -- which is what replaced both the "拖动或点一下横条…" sentence and the colour
 * legend that used to sit above the whole timeline.
 */
export function CameraTimelineDensity({ entries, onSelectRecording, onScrub, syncedInstant = null, marks = [], reducedMotion = false }: CameraTimelineDensityProps) {
  const blocks = React.useMemo(() => buildTimelineDensity(entries), [entries]);
  const extent = React.useMemo(() => timelineDensityExtent(blocks), [blocks]);
  // Marks too close to either end would collide with that end's own clock --
  // judged in pixels: a fixed 15% left "18:00" touching "21:30" on a 360px phone.
  const [rootRef, width] = useElementWidth();
  const rootElement = React.useRef<HTMLElement | null>(null);
  const attachRoot = React.useCallback((node: HTMLElement | null) => {
    rootElement.current = node;
    rootRef(node);
  }, [rootRef]);
  const endMargin = width ? Math.min(0.35, RULER_END_CLEARANCE_PX / width) : 0.2;
  const ticks = React.useMemo(
    () => (extent ? timelineTicks(extent, 4).filter((tick) => tick.fraction > endMargin && tick.fraction < 1 - endMargin) : []),
    [extent, endMargin],
  );
  const [value, setValue] = React.useState<number | null>(null);
  const [dragging, setDragging] = React.useState(false);
  const transition = motionTransition(reducedMotion);

  // Re-parks the thumb at the most recent moment when a new day's blocks
  // arrive (including the first load) -- a stale position from a previously
  // rendered extent would otherwise sit outside the new min/max.
  //
  // The open day is re-read every 10 s and hands over a new `extent` object
  // each time, usually with the same start and a slightly later end. Treating
  // that like a new day threw the thumb to the newest moment under the
  // viewer's finger (user: 「全天进度条在中间的时候…拖动会有鬼畜抽动」; measured:
  // the thumb 252 px from the pointer on the first move after a refresh). So a
  // refresh of the same day leaves the thumb where it is, held or parked, and
  // only carries it along when it was already at the newest end.
  const draggingRef = React.useRef(false);
  draggingRef.current = dragging;
  const previousExtent = React.useRef<{ start: number; end: number } | null>(null);
  React.useEffect(() => {
    const previous = previousExtent.current;
    previousExtent.current = extent;
    if (!extent) {
      setValue(null);
      return;
    }
    setValue((current) => {
      if (current === null || previous === null || previous.start !== extent.start) return extent.end;
      const clamped = Math.min(extent.end, Math.max(extent.start, current));
      return !draggingRef.current && current >= previous.end ? extent.end : clamped;
    });
  }, [extent]);

  React.useEffect(() => {
    if (dragging || syncedInstant === null || !extent) return;
    setValue(Math.min(extent.end, Math.max(extent.start, syncedInstant)));
  }, [syncedInstant, dragging, extent]);

  const { visit: previewVisit, frameStart } = usePreviewVisit(entries, value, dragging);
  // The mark under the thumb, if any: inside it or within 8 px of it at this strip's scale.
  const markUnder = React.useMemo(() => {
    if (!dragging || value === null || !extent || !width || marks.length === 0) return null;
    return markUnderThumb(marks, value, width / (extent.end - extent.start));
  }, [dragging, value, extent, width, marks]);
  const [previewPlacement, setPreviewPlacement] = React.useState<PreviewPlacement>(UNPLACED_PREVIEW);
  React.useLayoutEffect(() => {
    if (!dragging) return;
    const placePreview = () => {
      const root = rootElement.current;
      const card = root?.querySelector<HTMLElement>('[data-testid="camera-timeline-density-preview"]');
      const control = root?.querySelector<HTMLElement>('[data-slot="slider-control"]');
      if (!root || !card || !control) return;
      const rootBox = root.getBoundingClientRect();
      const controlBox = control.getBoundingClientRect();
      const dialogBox = root.closest('[role="dialog"]')?.getBoundingClientRect();
      const viewportTop = window.visualViewport?.offsetTop ?? 0;
      const viewportBottom = viewportTop + (window.visualViewport?.height ?? window.innerHeight);
      // Sideways: the card rides the thumb, but its two edges are clamped to
      // the visible screen (and the dialog) with an 8px margin. Measured: a
      // `w-full max-w-[26rem]` card riding a percentage of the strip put its
      // right edge at 476px on a 360px phone with the thumb at the oldest end.
      // Pixels from real boxes, not percentages of the strip, so whatever the
      // strip's own width the card can never hang off either side.
      const viewportLeft = window.visualViewport?.offsetLeft ?? 0;
      const clientWidth = document.documentElement.clientWidth || window.innerWidth;
      const viewportRight = Math.min(viewportLeft + (window.visualViewport?.width ?? window.innerWidth), viewportLeft + clientWidth);
      const minLeft = Math.max(viewportLeft, dialogBox ? dialogBox.left : viewportLeft) + PREVIEW_EDGE_PX;
      const maxRight = Math.min(viewportRight, dialogBox ? dialogBox.right : viewportRight) - PREVIEW_EDGE_PX;
      const maxWidth = Math.max(0, Math.floor(maxRight - minLeft));
      // offsetWidth: the layout width, unaffected by the card's scale-in.
      const cardWidth = Math.min(card.offsetWidth, maxWidth);
      const anchor = card.offsetParent instanceof HTMLElement ? card.offsetParent.getBoundingClientRect() : rootBox;
      const rider = value !== null && extent ? thumbFraction(value, extent) : 0;
      const riding = anchor.left + rider * anchor.width - rider * cardWidth;
      const clampedLeft = Math.min(Math.max(riding, minLeft), Math.max(minLeft, maxRight - cardWidth));
      const left = Math.round((clampedLeft - anchor.left) * 10) / 10;
      // The dialog's pinned title row is the one thing that covers the page's top now that the day header scrolls away.
      const titleBottom = root.closest('[role="dialog"]')?.querySelector<HTMLElement>('[data-testid="detail-title-row"]')?.getBoundingClientRect().bottom ?? viewportTop;
      const upper = Math.max(viewportTop, dialogBox?.top ?? viewportTop, titleBottom) + 12;
      const lower = Math.min(viewportBottom, dialogBox?.bottom ?? viewportBottom) - 12;
      const above = Math.max(0, controlBox.top - upper - 8);
      const below = Math.max(0, lower - controlBox.bottom - 16);
      const height = card.scrollHeight;
      const useAbove = above >= height || above >= below;
      const top = useAbove ? null : controlBox.bottom - rootBox.top + 16;
      const maxHeight = Math.max(0, Math.floor(useAbove ? above : below));
      setPreviewPlacement((current) =>
        current.top === top && current.maxHeight === maxHeight && current.left === left && current.maxWidth === maxWidth
          ? current
          : { top, maxHeight, left, maxWidth },
      );
    };
    placePreview();
    window.addEventListener("resize", placePreview);
    window.addEventListener("scroll", placePreview, true);
    return () => {
      window.removeEventListener("resize", placePreview);
      window.removeEventListener("scroll", placePreview, true);
    };
    // previewPlacement.maxWidth: once a new cap is applied, measure the card again at that width.
  }, [dragging, previewVisit, markUnder, value, extent, width, previewPlacement.maxWidth]);

  if (!extent || blocks.length === 0 || value === null) return null;

  const fraction = thumbFraction(value, extent);
  const stateUnderThumb = densityStateAt(blocks, value);

  return (
    <motion.div
      ref={attachRoot}
      data-testid="camera-timeline-density"
      initial={reducedMotion ? false : { opacity: 0 }}
      animate={{ opacity: 1 }}
      transition={transition}
      // Room above the track for the flag, below it for the ruler.
      className="relative pt-11 pb-6"
    >
      <Slider
        aria-label="回看录像的时刻"
        min={extent.start}
        max={extent.end}
        step={STEP_MS}
        largeStep={LARGE_STEP_MS}
        value={value}
        onValueChange={(next) => {
          if (!dragging && typeof navigator !== "undefined") navigator.vibrate?.(8);
          setDragging(true);
          setValue(next);
          onScrub?.(next);
        }}
        onValueCommitted={(next) => {
          setDragging(false);
          onSelectRecording?.({ instant: new Date(next).toISOString() });
        }}
      >
        <SliderControl>
          <SliderTrack>
            {blocks.map((block) => (
              <div
                key={`${block.start}-${block.end}`}
                aria-hidden="true"
                data-testid="camera-timeline-density-block"
                data-density-state={block.state}
                data-live-state={block.liveState}
                className={cn(
                  "pointer-events-none absolute inset-y-0 first:rounded-l-[var(--radius-control)] last:rounded-r-[var(--radius-control)]",
                  DENSITY_SWATCH_CLASS[block.state],
                  // Above its neighbours: a short visit is widened to a
                  // visible minimum (densityBlockStyle), and the quiet block
                  // after it -- starting at the visit's REAL end and drawn
                  // later -- otherwise paints over the widened part. Measured:
                  // five of six 20s visits on a day were invisible.
                  block.state === "event" && "z-[1]",
                  // PLAN_LIVE_NARRATION.md §3.5: "密度条上对应的块也做脉冲" --
                  // the one block the live narrator is describing right now.
                  block.liveState === "describing" && "motion-safe:animate-pulse",
                )}
                style={densityBlockStyle(block)}
              />
            ))}
          </SliderTrack>
          <SliderThumb
            getAriaValueText={(_, current) => formatClock(current)}
            className="flex h-14 w-6 flex-row items-center justify-center gap-[3px] rounded-full border-[3px] border-[var(--page)] bg-[var(--foreground)]"
          >
            {/* Grip lines: the conventional "you can take hold of this" mark. */}
            {[0, 1, 2].map((line) => (
              <span key={line} aria-hidden="true" className="h-5 w-[2px] rounded-full bg-[var(--page)]/70" />
            ))}
          </SliderThumb>
        </SliderControl>
      </Slider>

      <DensityRuler extent={extent} ticks={ticks} />

      {marks.length > 0 && width ? <MarkLane marks={marks} extent={extent} widthPx={width} /> : null}

      <div className="pointer-events-none absolute inset-x-0 top-0 z-20 h-9">
        <AnimatePresence initial={false} mode="popLayout">
          {dragging ? (
            <motion.div
              key="card"
              data-testid="camera-timeline-density-preview"
              initial={reducedMotion ? false : { opacity: 0, scale: 0.9 }}
              animate={{ opacity: 1, scale: 1 }}
              exit={{ opacity: 0, scale: 0.9 }}
              transition={transition}
              // A large picture with the words beneath it. Flip below the
              // strip when the pinned title row above it leaves too little room.
              className={cn("absolute overflow-hidden rounded-[16px]", previewVisit || markUnder ? "w-full max-w-[26rem]" : "w-max")}
              style={{
                ...(previewPlacement.left === null ? ridingStyle(fraction) : { left: previewPlacement.left, x: 0 }),
                top: previewPlacement.top ?? undefined,
                bottom: previewPlacement.top === null ? 8 : undefined,
                maxHeight: previewPlacement.maxHeight,
                maxWidth: previewPlacement.maxWidth,
              }}
            >
              <div className="flex flex-col gap-2 overflow-hidden rounded-[16px] bg-[var(--foreground)] p-2 text-[var(--page)] shadow-[var(--shadow-card)]">
                {markUnder ? (
                  <div data-testid="camera-timeline-density-preview-mark" className="rounded-[12px] bg-[var(--mark)] px-2.5 py-2 text-[var(--mark-ink)]">
                    <p data-testid="camera-timeline-density-preview-mark-reason" className="whitespace-normal text-sm font-bold leading-snug">{markReasonLine(markUnder)}</p>
                    <p className="text-xs tabular-nums">{markClock(markUnder.instant)}</p>
                  </div>
                ) : null}
                {previewVisit || markUnder ? (
                  <div className="relative w-full" style={{ paddingTop: "56.25%" }}>
                    <CameraTimelineThumbnail
                      key={markUnder ? `mark-${markUnder.instant}` : previewVisit!.start}
                      startMs={markUnder ? null : frameStart}
                      markInstant={markUnder ? markUnder.instant : null}
                      variant="preview"
                      className="absolute inset-0 h-full w-full rounded-[12px]"
                    >
                      {!markUnder && previewVisit?.narration === "describing" ? (
                        <span aria-hidden="true" className="absolute inset-0 bg-[var(--camera)]/25 motion-safe:animate-pulse" />
                      ) : null}
                    </CameraTimelineThumbnail>
                  </div>
                ) : null}
                <div className="min-w-0 flex-1 space-y-1 px-1 py-0.5">
                  <div className="flex items-center gap-2 whitespace-nowrap">
                    <span data-testid="camera-timeline-density-preview-clock" className="text-sm font-semibold tabular-nums">{formatClock(value)}</span>
                    {stateUnderThumb ? (
                      <span data-testid="camera-timeline-density-preview-state" data-density-state={stateUnderThumb} className="inline-flex items-center gap-1 text-xs">
                        <DensitySwatch state={stateUnderThumb} />
                        {DENSITY_LABEL[stateUnderThumb]}
                      </span>
                    ) : null}
                  </div>
                  {previewVisit ? <PreviewVisitText visit={previewVisit} /> : null}
                </div>
              </div>
            </motion.div>
          ) : (
            <motion.span
              key="flag"
              data-testid="camera-timeline-density-flag"
              initial={reducedMotion ? false : { opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              transition={transition}
              className={cn(BADGE_LAYOUT, "absolute bottom-1 inline-flex items-center bg-[var(--foreground)] tabular-nums text-[var(--page)] shadow-[var(--shadow-card)]")}
              style={ridingStyle(fraction)}
            >
              {formatClock(value)}
            </motion.span>
          )}
        </AnimatePresence>
      </div>
    </motion.div>
  );
}

/**
 * The words half of the drag card: the visit's own time (it can differ from
 * the clock under the thumb -- a quiet stretch snaps to the next visit) and
 * what the model saw, or the same drawn "being described" / "waiting its
 * turn" marks the focus card uses. Declined and plain pending say nothing.
 */
function PreviewVisitText({ visit }: { visit: RecordedEntry }) {
  return (
    <div data-testid="camera-timeline-density-preview-visit" data-state={visit.narration} className="space-y-1 text-left">
      <p className="text-xs tabular-nums text-[var(--page)]/70">{formatEntryClock(visit)}</p>
      {visit.narration === "describing" ? (
        <DescribingVisitTextSkeleton inverse />
      ) : visit.narration === "pending" && visit.queued ? (
        <QueuedVisitTextSkeleton inverse />
      ) : visit.narration === "described" && visit.sentences.length > 0 ? (
        <p data-testid="camera-timeline-density-preview-text" className="line-clamp-3 whitespace-normal text-sm leading-snug">
          {visit.sentences.join("")}
        </p>
      ) : null}
    </div>
  );
}

/**
 * The yellow lane above the track (PLAN_CAM_YOLO.md §5.3): one solid bar per
 * mark at the strip's own scale, at least MARK_MIN_WIDTH_PX wide, pulled back
 * inside the strip at its right end. Pixels rather than percentages because
 * of that minimum -- the strip's width is already measured here.
 */
function MarkLane({ marks, extent, widthPx }: {
  marks: readonly CameraDetectionMark[];
  extent: { start: number; end: number };
  widthPx: number;
}) {
  const span = extent.end - extent.start;
  if (span <= 0) return null;
  return (
    <div
      role="img"
      aria-label={`${marks.length} 个黄色标记`}
      data-testid="camera-timeline-density-marks"
      className="pointer-events-none absolute inset-x-0"
      style={{ top: MARK_LANE_TOP_PX, height: MARK_LANE_HEIGHT_PX }}
    >
      {marks.map((mark) => {
        const from = Math.min(1, Math.max(0, (Date.parse(mark.start) - extent.start) / span));
        const to = Math.min(1, Math.max(0, (Date.parse(mark.end) - extent.start) / span));
        if (!Number.isFinite(from) || !Number.isFinite(to) || (to <= 0 && from <= 0) || (from >= 1 && to >= 1)) return null;
        const barWidth = Math.max(MARK_MIN_WIDTH_PX, (to - from) * widthPx);
        const left = Math.min(from * widthPx, Math.max(0, widthPx - barWidth));
        return (
          <span
            key={mark.start}
            data-testid="camera-timeline-density-mark"
            data-mark-start={mark.start}
            className="absolute inset-y-0 rounded-[2px] bg-[var(--mark)]"
            style={{ left, width: barWidth }}
          />
        );
      })}
    </div>
  );
}

function DensitySwatch({ state }: { state: TimelineDensityState }) {
  return (
    <span
      aria-hidden="true"
      className={cn("inline-block size-2.5 rounded-full", DENSITY_SWATCH_CLASS[state])}
      style={state === "unknown" ? { backgroundImage: "repeating-linear-gradient(135deg, var(--warning-ink) 0 2px, transparent 2px 4px)" } : undefined}
    />
  );
}

/**
 * The scale along the strip: exact clocks at both ends and whole-hour marks
 * between (domain timelineTicks). Decorative for assistive tech -- the slider
 * already announces its own value as a clock.
 */
function DensityRuler({ extent, ticks }: {
  extent: { start: number; end: number };
  ticks: readonly { instant: number; fraction: number }[];
}) {
  return (
    <div
      aria-hidden="true"
      data-testid="camera-timeline-density-ruler"
      className="pointer-events-none absolute inset-x-0 bottom-0 h-6 text-xs tabular-nums text-[var(--muted)]"
    >
      {ticks.map((tick) => (
        <span
          key={tick.instant}
          data-testid="camera-timeline-density-tick"
          className="absolute top-0 flex -translate-x-1/2 flex-col items-center gap-0.5"
          style={{ left: `${tick.fraction * 100}%` }}
        >
          <span className="h-1.5 w-px bg-[var(--border)]" />
          {/* The same "HH:mm" as both ends -- a bare "1" read as a count, not
              a time, on a real phone. */}
          {formatClock(tick.instant)}
        </span>
      ))}
      <span data-testid="camera-timeline-density-start" className="absolute left-0 top-1.5 font-semibold">
        {formatClock(extent.start)}
      </span>
      <span data-testid="camera-timeline-density-end" className="absolute right-0 top-1.5 font-semibold">
        {formatClock(extent.end)}
      </span>
    </div>
  );
}
