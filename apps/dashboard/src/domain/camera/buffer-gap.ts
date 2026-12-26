/** Where to jump when playback stands in a hole of the buffered ranges (a stream keeps the media-time gap of a recording that has one); null when it is not stuck at one. */
export function gapJumpTarget(ranges: ReadonlyArray<readonly [number, number]>, time: number): number | null {
  const inside = ranges.find(([start, end]) => start <= time + 0.05 && time < end - 0.25);
  if (inside) return null;
  const next = ranges.find(([start]) => start > time);
  return next ? next[0] : null;
}
