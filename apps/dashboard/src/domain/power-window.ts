// The inverter power chart's fixed 24-hour window, and the downsampling that
// makes 24 hours shippable.
//
// Why this exists at all: the chart used to be "the last 180 samples", whose
// real span drifted with how often the inverter's reading changed (measured on
// the live database: 3362 samples in 24 hours, between 1 and 548 in any single
// hour). That is why its heading had to be computed as a dynamic "近n小时".
// A fixed window makes the heading a constant statement, but 3362 points is
// ~350 KB of JSON on every snapshot — hence the bucketing below.

export type PowerSample = { observedAt: string; valueInteger: number };

/** The window every surface means by "近24小时的功率". */
export const POWER_WINDOW_MS = 24 * 60 * 60_000;

/**
 * Bucket width. 24h / 10min = 144 buckets, each contributing at most two
 * points, so a full window is bounded at 288 points — the same order as the
 * 180 the chart already carried.
 */
export const POWER_BUCKET_MS = 10 * 60_000;

/**
 * A hard ceiling for the client-side merged series, above which it is bucketed
 * again. Live SSE samples arrive raw, so a page left open all day would
 * otherwise re-accumulate the full raw density the bucketing just removed.
 */
export const POWER_SERIES_MAX_POINTS = 288;

export function powerWindowStart(now: Date): string {
  return new Date(now.getTime() - POWER_WINDOW_MS).toISOString();
}

/** Drops samples that have fallen out of the 24-hour window. */
export function trimToPowerWindow<T extends { observedAt: string }>(samples: readonly T[], now: Date): T[] {
  const cutoff = powerWindowStart(now);
  return samples.filter((sample) => sample.observedAt >= cutoff);
}

/**
 * Reduces a dense sample run to at most two points per fixed-width bucket:
 * the lowest and the highest reading the bucket actually contained.
 *
 * Every emitted point is a real sample — its own observed_at and its own
 * value, never an average, never a synthesised timestamp. That is the whole
 * reason for min+max rather than the usual mean: the chart labels its extremes
 * 峰值 and 低点, and a mean would quietly move both of them. Keeping the true
 * pair per bucket means the window's real peak and real trough always survive
 * downsampling, so those two labels keep pointing at readings that happened.
 *
 * Buckets are anchored to epoch multiples of `bucketMs`, not to the first
 * sample, so the same underlying data reduces to the same points across
 * refreshes instead of shifting under the reader.
 */
export function downsamplePowerSamples<T extends PowerSample>(samples: readonly T[], bucketMs: number = POWER_BUCKET_MS): T[] {
  if (bucketMs <= 0) throw new Error("Power bucket width must be positive");
  const buckets = new Map<number, { low: T; high: T }>();
  const order: number[] = [];
  for (const sample of samples) {
    const time = new Date(sample.observedAt).getTime();
    if (!Number.isFinite(time)) continue;
    const key = Math.floor(time / bucketMs);
    const bucket = buckets.get(key);
    if (!bucket) {
      buckets.set(key, { low: sample, high: sample });
      order.push(key);
      continue;
    }
    // Strict comparisons keep the earliest sample on ties, so a flat bucket
    // contributes one point rather than two identical ones.
    if (sample.valueInteger < bucket.low.valueInteger) bucket.low = sample;
    if (sample.valueInteger > bucket.high.valueInteger) bucket.high = sample;
  }
  const points: T[] = [];
  for (const key of order.sort((left, right) => left - right)) {
    const bucket = buckets.get(key)!;
    if (bucket.low === bucket.high) {
      points.push(bucket.low);
      continue;
    }
    const [first, second] = bucket.low.observedAt <= bucket.high.observedAt
      ? [bucket.low, bucket.high]
      : [bucket.high, bucket.low];
    points.push(first, second);
  }
  return points;
}

/**
 * What the client does after merging a live sample in: hold the window, and
 * re-bucket only once the series has grown past the ceiling. Widening the
 * bucket (rather than dropping the oldest points) is what keeps this a
 * 24-hour chart on a tab that has been open since morning.
 */
export function boundPowerSeries<T extends PowerSample>(samples: readonly T[], now: Date): T[] {
  const windowed = trimToPowerWindow(samples, now);
  if (windowed.length <= POWER_SERIES_MAX_POINTS) return windowed;
  let bucketMs = POWER_BUCKET_MS;
  let reduced = windowed;
  // Doubling terminates: once the bucket spans the whole window the result is
  // at most two points.
  while (reduced.length > POWER_SERIES_MAX_POINTS && bucketMs <= POWER_WINDOW_MS) {
    reduced = downsamplePowerSamples(windowed, bucketMs);
    bucketMs *= 2;
  }
  return reduced;
}
