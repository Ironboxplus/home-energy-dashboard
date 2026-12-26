// What to do when a trickle-ICE PATCH (RFC 9725 4.3, WHEP resource) does not
// succeed. Pure, so every status code is testable without a browser.
//
// Two kinds of failure, and they need opposite answers:
// - the resource is gone, was replaced, or refuses this fragment (400, 404,
//   409, 412, 413, 415, and any other status that is not a transient one):
//   retrying repeats the refusal, so delivery stops and the owner is told why;
// - the path or the server hiccuped (a network error, 408, 429, 500, 502,
//   503, 504 -- `.88` -> frp -> `.11` produces these now and then): the batch
//   goes back to the front of the queue and is sent again after a short wait.

/** Seconds-scale waits between attempts: 0.5, 1, 2, 4. A hiccup on the frp
 * hop clears within a couple of seconds; waiting longer than ~7.5s in total
 * would outlast the viewer's own 5s no-bytes / 8s HELLO watchdogs, which then
 * reconnect on their own, so a later retry could not help the session anyway. */
export const TRICKLE_RETRY_DELAYS_MS: readonly number[] = [500, 1_000, 2_000, 4_000];

const TRANSIENT_STATUSES: ReadonlySet<number> = new Set([408, 429, 500, 502, 503, 504]);

export type TrickleFailure = { readonly kind: "network" } | { readonly kind: "status"; readonly status: number };

export type TrickleEndReason =
  | { readonly kind: "rejected"; readonly status: number }
  | { readonly kind: "exhausted"; readonly failures: number; readonly last: TrickleFailure };

export type TrickleStep =
  | { readonly action: "retry"; readonly delayMs: number }
  | { readonly action: "stop"; readonly reason: TrickleEndReason };

export function isTransientTrickleFailure(failure: TrickleFailure): boolean {
  return failure.kind === "network" || TRANSIENT_STATUSES.has(failure.status);
}

/** `failures` counts consecutive failures including this one (>= 1). */
export function nextTrickleStep(failure: TrickleFailure, failures: number): TrickleStep {
  if (!isTransientTrickleFailure(failure)) {
    return { action: "stop", reason: { kind: "rejected", status: failure.kind === "status" ? failure.status : 0 } };
  }
  const delayMs = TRICKLE_RETRY_DELAYS_MS[failures - 1];
  if (delayMs === undefined) return { action: "stop", reason: { kind: "exhausted", failures, last: failure } };
  return { action: "retry", delayMs };
}

/** One line a user-facing error or a diagnostic can carry. */
export function describeTrickleEnd(reason: TrickleEndReason): string {
  if (reason.kind === "rejected") return `候选地址补发被拒绝（${reason.status}）`;
  const last = reason.last.kind === "status" ? String(reason.last.status) : "网络错误";
  return `候选地址补发失败（${last}×${reason.failures}）`;
}
