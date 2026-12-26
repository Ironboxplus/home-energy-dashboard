/**
 * Agent DVR's `fileDB.db3` stores recording timestamps as .NET
 * `DateTime.Ticks` (100ns units since `0001-01-01T00:00:00`), a private
 * storage-format detail of a third party we do not control (PLAN_CAMERA.md
 * §2.3) -- not a documented public API. Real observed values (e.g.
 * `639243129436871581`) are on the order of 6.4e17, far past
 * `Number.MAX_SAFE_INTEGER` (~9.0e15), so they must be read out of SQLite as
 * `bigint` (better-sqlite3's `safeIntegers` mode) and converted with BigInt
 * arithmetic -- converting through a plain `number` first silently loses
 * precision and corrupts the timestamp.
 *
 * The offset below is the number of ticks between 0001-01-01 and the Unix
 * epoch (1970-01-01), independently verified two ways: by hand (719162 days
 * between the two dates x 864,000,000,000 ticks/day = 621,355,968,000,000,000),
 * and via `Date` arithmetic using `setUTCFullYear(1, 0, 1)` (NOT
 * `Date.UTC(1, 0, 1)`, which hits the two-digit-year-mapping quirk and
 * silently produces 1901 instead of year 1).
 */
const DOTNET_TICKS_PER_MILLISECOND = 10_000n;
export const DOTNET_EPOCH_OFFSET_TICKS = 621_355_968_000_000_000n;

/**
 * Converts .NET ticks to Unix milliseconds. The division truncates toward
 * zero, discarding sub-millisecond (100ns-resolution) precision that no
 * consumer here needs -- recordings are keyed to the second, not smaller.
 */
export function unixMillisFromDotNetTicks(ticks: bigint): number {
  const millis = (ticks - DOTNET_EPOCH_OFFSET_TICKS) / DOTNET_TICKS_PER_MILLISECOND;
  if (millis > BigInt(Number.MAX_SAFE_INTEGER) || millis < BigInt(Number.MIN_SAFE_INTEGER)) {
    throw new Error(`.NET ticks value ${ticks} converts to a millisecond count outside the safe integer range`);
  }
  return Number(millis);
}

/**
 * The inverse conversion, needed to translate a requested time-range
 * boundary (ordinary Unix milliseconds) into the units the `AgentFile` table
 * is actually indexed by, for building SQL range bounds.
 */
export function dotNetTicksFromUnixMillis(unixMillis: number): bigint {
  return DOTNET_EPOCH_OFFSET_TICKS + BigInt(Math.trunc(unixMillis)) * DOTNET_TICKS_PER_MILLISECOND;
}
