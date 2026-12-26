/**
 * Pure recovery policy for the browser's SSE connection to /api/v1/events.
 *
 * The bug this exists to fix (PLAN_UI_FIX_3 §1): a phone can keep its Wi-Fi
 * association while losing the route to the server. `navigator.onLine`
 * never flips false, `online`/`offline` never fire, and the page never
 * leaves the foreground, so `visibilitychange` never fires either. The
 * browser's own EventSource retry (the server sends `retry: 3000`, see
 * event-broker.ts) eventually hits a fatal error and parks `readyState` at
 * `CLOSED` for good. Nothing in the old watchdog ever looked at
 * `readyState` or called `reconnect()` -- it only ever dispatched a status
 * and reported an observability event, forever, until the human manually
 * reloaded the page.
 *
 * This module has no DOM dependency (no `EventSource`, no `window`) so it
 * can be unit-tested directly under vitest's `node` environment -- see
 * `vitest.config.ts`, which has no jsdom. `use-live-dashboard.ts` is the
 * only caller and owns all the browser-API plumbing around it.
 */

// Aligned with the server's own `retry: 3000` (event-broker.ts) -- the first
// manual attempt waits no longer than the browser's own built-in retry
// would have.
export const RECONNECT_BASE_DELAY_MS = 3_000;
export const RECONNECT_MAX_DELAY_MS = 30_000;
// Three missed 15s heartbeats (event-broker.ts's default heartbeatMs).
export const STREAM_STALE_AFTER_MS = 45_000;
export const WATCHDOG_POLL_MS = 5_000;

/**
 * Exponential backoff for the Nth reconnect attempt: 3s, 6s, 12s, 24s, then
 * capped at 30s. `attempt` counts prior attempts since the last successful
 * `onopen` (0 = about to make the first one).
 *
 * Negative or non-finite input is treated as 0, and the exponent is capped
 * well below where `2 ** exponent` could overflow -- both clamp to a real,
 * finite delay rather than producing NaN/Infinity. There is deliberately no
 * input for which this returns anything other than a bounded number of
 * milliseconds: a policy that can return "never" would reintroduce the bug
 * this module exists to fix.
 */
export function reconnectDelayMs(attempt: number): number {
  const safeAttempt = Number.isFinite(attempt) ? Math.max(0, Math.floor(attempt)) : 0;
  const exponent = Math.min(safeAttempt, 10); // 2**10 already dwarfs the 30s cap
  return Math.min(RECONNECT_BASE_DELAY_MS * 2 ** exponent, RECONNECT_MAX_DELAY_MS);
}

export type StreamRecoveryProbe = {
  now: number;
  lastSignalAt: number;
  lastAttemptAt: number;
  attempt: number;
  /** `readyState === EventSource.CLOSED`, or there is no EventSource at all. */
  sourceClosed: boolean;
};

/**
 * Whether the watchdog should tear the current EventSource down and build a
 * fresh one right now.
 *
 * Deliberately takes no `navigator.onLine` input: being offline is a reason
 * to keep retrying on schedule, not a reason to stop -- conflating the two
 * is the exact defect this module replaces. Online/offline only ever
 * changes what the UI *says* (see use-live-dashboard.ts), never whether
 * this function keeps trying.
 *
 * Never returns a "give up" signal. For any `attempt`, however large,
 * `reconnectDelayMs` is capped at RECONNECT_MAX_DELAY_MS, so once the
 * source is closed or stale this is guaranteed to go true within 30s of the
 * last attempt -- there is no branch that stops recovery permanently. This
 * invariant is the one the phone-drops-route bug violated and must never
 * regress.
 */
export function shouldRebuildStream(probe: StreamRecoveryProbe): boolean {
  const stale = probe.now - probe.lastSignalAt > STREAM_STALE_AFTER_MS;
  if (!probe.sourceClosed && !stale) return false;
  return probe.now - probe.lastAttemptAt >= reconnectDelayMs(probe.attempt);
}
