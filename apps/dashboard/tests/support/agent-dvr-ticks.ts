import { dotNetTicksFromUnixMillis } from "@/domain/camera/dotnet-ticks";

/**
 * The `c` value a fake `/q/getEvents` row should carry for a segment that
 * starts at `startMs`.
 *
 * Not `dotNetTicksFromUnixMillis(startMs)`. A real Agent DVR row's
 * `CreatedDateTicksUTC` is a .NET tick count with 100ns resolution, and it is
 * essentially never a whole millisecond: measured against the live index on
 * `.11` (2026-09-11), six consecutive rows carried sub-millisecond remainders
 * of 9503, 770, 8742, 677, 6407 and 7365 ticks. Not one was 0.
 *
 * Every fake in this repository used to build `c` from whole milliseconds, and
 * that single missing digit of precision hid a production bug that broke the
 * feature completely: `fetchAgentDvrEventsOverlapping` set its exclusive page
 * cursor to `ticks(upperBoundMs) + 1` -- one tick -- which is enough to include
 * a row sitting exactly on the millisecond boundary and not enough to include a
 * real one up to 9999 ticks further into the same millisecond. Callers only
 * ever hold the truncated millisecond (that is all `toEventRowMs` and
 * `contracts/camera-recordings.ts` publish), so the timeline's play button --
 * which sends a segment's own start -- asked for exactly the boundary the fake
 * rows sat on and the real rows did not. Every play button answered
 * "这一刻没有录像" in production while this suite stayed green.
 *
 * Derived from `startMs` rather than randomised: a fixture that varies run to
 * run turns a boundary regression into a flake, which is a worse outcome than
 * the bug. The `1 +` guarantees the remainder is never 0, which is the one
 * value reality does not produce and the old fixtures produced every time.
 */
export function agentDvrEventTicks(startMs: number): string {
  const subMillisecondTicks = BigInt(1 + (Math.abs(Math.trunc(startMs)) % 9_999));
  return (dotNetTicksFromUnixMillis(startMs) + subMillisecondTicks).toString();
}
