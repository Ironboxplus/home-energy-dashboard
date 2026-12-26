"use client";

import * as React from "react";
import type { OperaCatalogItem } from "@/contracts/opera";
import { fractionAlongBar, TALL_SEEK_BAR_HEIGHT, type StageRotation } from "@/domain/opera/feed-geometry";
import { trickplayBackground, trickplayTileAt } from "@/domain/opera/trickplay";
import { useSessionImage } from "@/features/media/media-session-host";
import { formatDuration } from "@/features/opera/opera-shell";
import type { OperaPlayback } from "@/features/opera/use-opera-playback";

const TRICKPLAY_PREVIEW_WIDTH = 208;
const KEY_STEP_SECONDS = 30;

/**
 * The progress bar of the 换台 screen. Not the shared Slider: that one reads
 * the finger's clientX against its own box, which stops meaning anything once
 * the stage is turned a quarter (the bar then runs down the screen). This one
 * asks feed-geometry where along the bar, in the stage's own frame, the finger
 * is. Thick track, big thumb, and a trickplay tile riding above the thumb
 * while dragging, so a two-hour performance can be scrubbed by eye.
 *
 * `data-swipe-lock`: a drag here is a seek, never a channel change -- the hard
 * lock, unlike the soft `data-no-swipe` of buttons and cards (see OperaFeed).
 *
 * The times ride on the bar itself: the current one over its left end, the
 * total over its right end, inside the upper part of the bar's own hit area, so
 * they add no height and the bar gets the full width (it used to share its row
 * with a "0:05 / 1:23:45" span). `height` is that hit area, 56 by default.
 */
export function OperaSeekBar({ item, playback, rotation, height = TALL_SEEK_BAR_HEIGHT }: { item: OperaCatalogItem; playback: OperaPlayback; rotation: StageRotation; height?: number }) {
  const bar = React.useRef<HTMLDivElement>(null);
  const dragging = React.useRef(false);
  const { duration, shown, scrub, setScrub, commitSeek } = playback;

  const secondsAt = (event: React.PointerEvent) => {
    const rect = bar.current?.getBoundingClientRect();
    return rect ? fractionAlongBar(event.clientX, event.clientY, rect, rotation) * duration : 0;
  };

  const fraction = duration > 0 ? shown / duration : 0;
  return (
    <div data-swipe-lock="">
      <div className="relative">
        <TrickplayBubble item={item} seconds={scrub} duration={duration} />
        <div
          ref={bar}
          role="slider"
          tabIndex={0}
          aria-label="播放进度"
          aria-valuemin={0}
          aria-valuemax={Math.round(duration)}
          aria-valuenow={Math.round(shown)}
          aria-valuetext={formatDuration(shown)}
          data-testid="opera-seek-bar"
          className="relative flex cursor-pointer touch-none items-center rounded-full outline-none focus-visible:ring-3 focus-visible:ring-[var(--focus-ring)]"
          style={{ height }}
          onPointerDown={(event) => {
            event.stopPropagation();
            event.currentTarget.setPointerCapture(event.pointerId);
            dragging.current = true;
            setScrub(secondsAt(event));
          }}
          onPointerMove={(event) => {
            if (dragging.current) setScrub(secondsAt(event));
          }}
          onPointerUp={(event) => {
            event.stopPropagation();
            if (!dragging.current) return;
            dragging.current = false;
            commitSeek(secondsAt(event));
          }}
          onPointerCancel={() => {
            dragging.current = false;
            setScrub(null);
          }}
          onKeyDown={(event) => {
            const step = event.key === "ArrowRight" ? KEY_STEP_SECONDS : event.key === "ArrowLeft" ? -KEY_STEP_SECONDS : 0;
            if (step === 0) return;
            event.preventDefault();
            event.stopPropagation();
            commitSeek(Math.min(duration, Math.max(0, shown + step)));
          }}
        >
          <span aria-hidden="true" className="absolute inset-x-0 h-3 rounded-full bg-white/25" />
          <span aria-hidden="true" className="absolute left-0 h-3 rounded-full bg-[var(--opera)]" style={{ width: `${fraction * 100}%` }} />
          <span
            aria-hidden="true"
            // A margin, not -translate-x-1/2: Tailwind's translate is the
            // standalone `translate` property, which Chrome 74 (Honor 9X) lacks.
            className="absolute size-8 rounded-full border-4 border-white bg-[var(--opera)] shadow-[var(--shadow-overlay)]"
            style={{ left: `${fraction * 100}%`, marginLeft: -16 }}
          />
        </div>
        {/* Over the bar's upper part, clear of the 12px track in the middle;
            pointer-events-none so a touch on them still seeks. */}
        <div
          data-testid="opera-time"
          className="pointer-events-none absolute inset-x-0 top-0 flex justify-between text-sm font-semibold leading-4 tabular-nums text-white"
          style={{ textShadow: "0 1px 3px rgba(0,0,0,0.9)" }}
        >
          <span className="whitespace-nowrap">{formatDuration(shown)}</span>
          <span className="whitespace-nowrap">{formatDuration(duration)}</span>
        </div>
      </div>
    </div>
  );
}

/**
 * The trickplay tile for the moment under the thumb, riding above it. Nothing
 * but the time when the performance has no trickplay yet.
 */
function TrickplayBubble({ item, seconds, duration }: { item: OperaCatalogItem; seconds: number | null; duration: number }) {
  const manifest = item.trickplay;
  const tile = manifest && seconds !== null ? trickplayTileAt(manifest, seconds) : null;
  const sheetWidth = manifest ? Math.min(1280, manifest.width * manifest.tileWidth) : 0;
  const { url } = useSessionImage(tile && manifest ? `trick:${item.id}:${manifest.width}:${tile.sheet}` : null, sheetWidth);
  if (seconds === null || duration <= 0) return null;
  const fraction = Math.min(1, Math.max(0, seconds / duration));
  const aspect = manifest ? manifest.width / manifest.height : 16 / 9;
  return (
    <div
      data-testid="opera-trickplay"
      className="pointer-events-none absolute bottom-full z-20 mb-1 w-max"
      style={{ left: `${fraction * 100}%`, transform: `translateX(${-fraction * 100}%)` }}
    >
      <div className="overflow-hidden rounded-[14px] bg-white text-black shadow-[var(--shadow-overlay)]">
        {tile && url ? (
          <div
            aria-hidden="true"
            data-testid="opera-trickplay-tile"
            style={{ width: TRICKPLAY_PREVIEW_WIDTH, height: TRICKPLAY_PREVIEW_WIDTH / aspect, backgroundImage: `url(${url})`, backgroundRepeat: "no-repeat", ...trickplayBackground(tile) }}
          />
        ) : null}
        <p className="px-3 py-1 text-center text-xl font-bold tabular-nums">{formatDuration(seconds)}</p>
      </div>
    </div>
  );
}
