/** How far inside the end of the last range a stream that ended short of its target is shown: at the very end the video would just fire `ended`. */
const END_MARGIN_SECONDS = 0.1;

/**
 * Where a new stream can actually be landed for `target` (media seconds), or null to wait for more media.
 * A target in a hole (or before the first range) goes to the next range: a stream's media arrives in order, so a
 * hole with media after it is a gap in the recording that will never fill. Once everything has been buffered
 * (`allBuffered`), a target past the end settles just inside the last range -- the stream ended short of it.
 */
export function landingTarget(ranges: ReadonlyArray<readonly [number, number]>, target: number, allBuffered: boolean): number | null {
  if (ranges.some(([start, end]) => start <= target && target < end)) return target;
  const next = ranges.find(([start]) => start > target);
  if (next) return next[0];
  const last = ranges[ranges.length - 1];
  if (!allBuffered || !last) return null;
  return Math.max(last[0], last[1] - END_MARGIN_SECONDS);
}

/** Where to jump when playback stands in a hole of the buffered ranges (a stream keeps the media-time gap of a recording that has one); null when it is not stuck at one. */
export function gapJumpTarget(ranges: ReadonlyArray<readonly [number, number]>, time: number): number | null {
  const inside = ranges.find(([start, end]) => start <= time + 0.05 && time < end - 0.25);
  if (inside) return null;
  const next = ranges.find(([start]) => start > time);
  return next ? next[0] : null;
}
