"use client";

// X-Camera-Peer-Generation (PLAN-2026-12-27 §5 shared contract): a positive
// integer, strictly increasing per X-Camera-Session-ID, that the signal route
// forwards to go2rtc as X-Go2rtc-Peer-Generation. go2rtc keeps one resource
// per session id and lets a new offer replace it only when its generation is
// higher -- a repeat is refused with 409. One counter per session id for the
// whole page lifetime, shared by every kind of session that signals with it
// (live preview, media data session), so two sessions can never send the same
// generation for the same id.

const generations = new Map<string, number>();

/** "1" for a session id's first peer, then "2", "3", ... */
export function nextPeerGeneration(sessionId: string): string {
  const next = (generations.get(sessionId) ?? 0) + 1;
  generations.set(sessionId, next);
  return String(next);
}
