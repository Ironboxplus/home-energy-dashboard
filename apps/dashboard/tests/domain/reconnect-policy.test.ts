import { describe, expect, it } from "vitest";
import {
  RECONNECT_BASE_DELAY_MS,
  RECONNECT_MAX_DELAY_MS,
  STREAM_STALE_AFTER_MS,
  reconnectDelayMs,
  shouldRebuildStream,
  type StreamRecoveryProbe,
} from "@/features/realtime/reconnect-policy";

// PLAN_UI_FIX_3 §1: the phone-drops-route bug happened because nothing ever
// called reconnect() once the browser's own EventSource retry gave up.
// These tests pin the pure policy that now drives recovery, independent of
// any DOM/EventSource plumbing (vitest's environment is "node" -- no jsdom).
describe("reconnectDelayMs", () => {
  it("backs off exponentially from the base delay, doubling each attempt", () => {
    expect(reconnectDelayMs(0)).toBe(3_000);
    expect(reconnectDelayMs(1)).toBe(6_000);
    expect(reconnectDelayMs(2)).toBe(12_000);
    expect(reconnectDelayMs(3)).toBe(24_000);
  });

  it("caps at RECONNECT_MAX_DELAY_MS and never exceeds it", () => {
    expect(reconnectDelayMs(4)).toBe(30_000);
    expect(reconnectDelayMs(5)).toBe(RECONNECT_MAX_DELAY_MS);
  });

  it("is safe for huge finite attempt counts nobody should ever really reach", () => {
    expect(reconnectDelayMs(1_000)).toBe(RECONNECT_MAX_DELAY_MS);
    expect(reconnectDelayMs(Number.MAX_SAFE_INTEGER)).toBe(RECONNECT_MAX_DELAY_MS);
  });

  // Non-finite input (NaN, +/-Infinity) is treated as "no prior attempts",
  // the same conservative fallback as a negative count -- never NaN, never
  // an unbounded delay, never a crash.
  it("clamps negative, fractional, and non-finite input rather than producing NaN", () => {
    expect(reconnectDelayMs(-5)).toBe(RECONNECT_BASE_DELAY_MS);
    expect(reconnectDelayMs(1.9)).toBe(reconnectDelayMs(1));
    expect(reconnectDelayMs(NaN)).toBe(RECONNECT_BASE_DELAY_MS);
    expect(reconnectDelayMs(Infinity)).toBe(RECONNECT_BASE_DELAY_MS);
    expect(reconnectDelayMs(-Infinity)).toBe(RECONNECT_BASE_DELAY_MS);
  });
});

function probe(overrides: Partial<StreamRecoveryProbe>): StreamRecoveryProbe {
  return { now: 0, lastSignalAt: 0, lastAttemptAt: 0, attempt: 0, sourceClosed: false, ...overrides };
}

describe("shouldRebuildStream", () => {
  it("does not rebuild a healthy connection with a fresh signal", () => {
    expect(shouldRebuildStream(probe({ now: 10_000, lastSignalAt: 9_000, lastAttemptAt: 0, sourceClosed: false }))).toBe(false);
  });

  it("rebuilds once the source is closed and the backoff for this attempt has elapsed", () => {
    const base = { lastSignalAt: 0, lastAttemptAt: 0, attempt: 0, sourceClosed: true };
    // Signal is fresh (not stale) but the source itself reports CLOSED --
    // the exact scenario a fatal EventSource error produces without ever
    // waiting the full 45s staleness window.
    expect(shouldRebuildStream(probe({ ...base, now: 1_000 }))).toBe(false); // backoff (3s) not elapsed yet
    expect(shouldRebuildStream(probe({ ...base, now: 3_000 }))).toBe(true); // exactly at the backoff
    expect(shouldRebuildStream(probe({ ...base, now: 5_000 }))).toBe(true);
  });

  it("does not rebuild while merely stale but the backoff for the last attempt has not elapsed", () => {
    // Stale (past 45s since last signal) but the last attempt was recent, at
    // attempt count 2 (12s backoff).
    const result = shouldRebuildStream(probe({ now: 50_000, lastSignalAt: 0, lastAttemptAt: 49_000, attempt: 2, sourceClosed: false }));
    expect(result).toBe(false);
  });

  it("rebuilds exactly when the backoff for a stale connection's last attempt elapses", () => {
    const attempt = 2; // 12s backoff
    const lastAttemptAt = 49_000;
    const stillWaiting = probe({ now: lastAttemptAt + 11_999, lastSignalAt: 0, lastAttemptAt, attempt, sourceClosed: false });
    const dueNow = probe({ now: lastAttemptAt + 12_000, lastSignalAt: 0, lastAttemptAt, attempt, sourceClosed: false });
    expect(shouldRebuildStream(stillWaiting)).toBe(false);
    expect(shouldRebuildStream(dueNow)).toBe(true);
  });

  it("requires actually being stale or closed -- a merely-old attempt on a healthy stream does not trigger a rebuild", () => {
    // lastAttemptAt is ancient, sourceClosed is false, and the signal is
    // fresh: nothing here should rebuild a perfectly healthy connection.
    expect(shouldRebuildStream(probe({ now: 1_000_000, lastSignalAt: 999_000, lastAttemptAt: 0, attempt: 10, sourceClosed: false }))).toBe(false);
  });

  it("treats exactly STREAM_STALE_AFTER_MS as not yet stale (strictly greater than, matching the watchdog's own threshold)", () => {
    const now = STREAM_STALE_AFTER_MS;
    expect(shouldRebuildStream(probe({ now, lastSignalAt: 0, lastAttemptAt: 0, attempt: 0, sourceClosed: false }))).toBe(false);
    expect(shouldRebuildStream(probe({ now: now + 1, lastSignalAt: 0, lastAttemptAt: 0, attempt: 0, sourceClosed: false }))).toBe(true);
  });

  // The core anti-regression invariant (PLAN_UI_FIX_3 §1): the policy must
  // never return a permanent "give up", however large the attempt count
  // grows. A phone left disconnected for hours must still be trying every
  // ~30s when this is re-evaluated, not silently stuck forever the way the
  // original bug left it.
  it("never gives up: at an enormous attempt count, a closed/stale source still rebuilds once the 30s-capped backoff elapses", () => {
    const hugeAttempt = 500;
    const lastAttemptAt = 1_000_000;
    const notYet = probe({ now: lastAttemptAt + RECONNECT_MAX_DELAY_MS - 1, lastSignalAt: 0, lastAttemptAt, attempt: hugeAttempt, sourceClosed: true });
    const due = probe({ now: lastAttemptAt + RECONNECT_MAX_DELAY_MS, lastSignalAt: 0, lastAttemptAt, attempt: hugeAttempt, sourceClosed: true });
    expect(shouldRebuildStream(notYet)).toBe(false);
    expect(shouldRebuildStream(due)).toBe(true);

    // And it stays true for every instant after that -- there is no window
    // where it flips back to "never mind, stop trying".
    expect(shouldRebuildStream(probe({ now: lastAttemptAt + RECONNECT_MAX_DELAY_MS + 10_000_000, lastSignalAt: 0, lastAttemptAt, attempt: hugeAttempt, sourceClosed: true }))).toBe(true);
  });
});
