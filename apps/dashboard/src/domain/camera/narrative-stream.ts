import type { CameraNarrativeStreamChange, CameraNarrativeStreamRequest } from "@/contracts/camera-narrative";

/** Finished requests kept for the panel, newest first -- the same count `.11` keeps. */
export const NARRATIVE_STREAM_KEEP_FINISHED = 24;

const ACTIVE_STATES = new Set<CameraNarrativeStreamRequest["state"]>(["waiting", "sent", "streaming"]);

export function isActiveRequest(request: CameraNarrativeStreamRequest): boolean {
  return ACTIVE_STATES.has(request.state);
}

/**
 * Folds `.11`'s changes into the request list. A change's answer slice lands
 * at its `text_offset`: 0 replaces (a resend, or a retry starting over),
 * the current length appends, anything past the end is a gap and leaves the
 * text alone until the resend that follows a failed push fills it.
 * The result is ordered for display: in-flight requests (newest recording
 * first), then the newest finished ones.
 */
export function applyNarrativeStreamChanges(
  requests: readonly CameraNarrativeStreamRequest[],
  changes: readonly CameraNarrativeStreamChange[],
): CameraNarrativeStreamRequest[] {
  const byId = new Map(requests.map((request) => [request.id, request]));
  for (const change of changes) {
    const { text_offset: offset, text: slice, ...fields } = change;
    const previous = byId.get(change.id)?.text ?? "";
    const text = offset === 0 ? slice : offset <= previous.length ? previous.slice(0, offset) + slice : previous;
    byId.set(change.id, { ...fields, text });
  }
  const all = [...byId.values()];
  const active = all.filter(isActiveRequest).sort(bySubjectNewestFirst);
  const finished = all.filter((request) => !isActiveRequest(request))
    .sort((a, b) => b.updated_at - a.updated_at)
    .slice(0, NARRATIVE_STREAM_KEEP_FINISHED);
  return [...active, ...finished];
}

function bySubjectNewestFirst(a: CameraNarrativeStreamRequest, b: CameraNarrativeStreamRequest): number {
  return (b.subject_start ?? "").localeCompare(a.subject_start ?? "") || b.id - a.id;
}

/**
 * Output speed of one request in tokens a second, from `.11`'s own clock:
 * completion tokens over the time since its first token. Null until there
 * are two tokens' worth of time to measure.
 */
export function outputTokensPerSecond(request: CameraNarrativeStreamRequest): number | null {
  if (request.first_token_at === null || request.completion_tokens === null || request.completion_tokens < 2) return null;
  const seconds = (request.updated_at - request.first_token_at) / 1_000;
  return seconds > 0 ? (request.completion_tokens - 1) / seconds : null;
}

/** Seconds from sending the request to its first token (the model reading the frames). */
export function firstTokenSeconds(request: CameraNarrativeStreamRequest): number | null {
  return request.sent_at !== null && request.first_token_at !== null ? (request.first_token_at - request.sent_at) / 1_000 : null;
}

/** Seconds spent queued for the TPM budget before being sent. */
export function budgetWaitSeconds(request: CameraNarrativeStreamRequest): number | null {
  return request.sent_at !== null ? (request.sent_at - request.opened_at) / 1_000 : null;
}
