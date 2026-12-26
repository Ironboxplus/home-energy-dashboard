import "server-only";

import type { OperaIceServer } from "@/contracts/ice-servers";
import { deriveCameraStunUrls, getCameraIceConfig, issueCameraIceServers, type CameraIceConfig } from "@/server/services/camera-ice";

/**
 * The per-request ICE injection + downgrade decision for the camera's rung 0
 * (go2rtc passthrough) WHEP path (user hard constraints 2/3/4;
 * PLAN_GO2RTC.md §7.1②/§7.2). go2rtc already accepts
 * `X-Go2rtc-Ice-Servers` / `X-Go2rtc-Ice-Transport-Policy` per request
 * (apps/go2rtc/internal/webrtc/ice_request.go) and deliberately does not
 * decide when to send them -- that file's own doc comment: "go2rtc does not
 * decide WHEN to send these -- that is explicitly the business layer's
 * call". This module IS that business layer.
 *
 * Division of responsibility, end to end:
 * - go2rtc executes whatever ICE config showed up on one request, and
 *   reports back which candidate pair actually got selected
 *   (pkg/webrtc/conn.go's Feedback.CandidateTypes) -- nothing more.
 * - This module decides what to send NEXT, from that report plus whether
 *   this browser tab (X-Camera-Session-ID) has manually chosen direct-only.
 * - Callers (app/api/v1/camera/signal/route.ts for live rung 0/1; camera/
 *   playback/encoded's own signal route for tier 2 recording playback,
 *   PLAN_GO2RTC.md §7.3.3) own the HTTP sequencing -- fetching go2rtc's own
 *   /api/streams for the previous connection's feedback via
 *   resolveGo2rtcIceHeaders, then the actual WHEP POST, then
 *   recordGo2rtcNewestConsumer after it succeeds. Both share the one
 *   process-lifetime SessionStore instance below, keyed by whatever session
 *   id each caller supplies -- live's own browser-tab id and a playback
 *   session's id are just two different sources of the same kind of key,
 *   never colliding by construction (a playback session id is a UUID, never
 *   equal to a live tab's crypto.randomUUID() by chance).
 *
 * Everything in this file that touches the network (fetchStreamSnapshot) is
 * best-effort and fails toward "unknown" -- never toward blocking or
 * mis-deciding the actual signal exchange it rides alongside.
 */

export type IceTransportPolicy = "all" | "relay";

export type CandidateTypes = { readonly local: string; readonly remote: string };

export type HolePunchVerdict = "connected" | "failed" | "unknown";

/**
 * Classifies one Feedback().CandidateTypes reading into what constraints 2/3
 * need: did the PREVIOUS connection attempt (made with policy "all" and a
 * STUN-only server list -- see buildIceServersForPolicy) actually punch
 * through, or not.
 *
 * `null` means no reading was available at all -- the consumer had already
 * aged out of go2rtc's own registry, or the probe request itself failed.
 * That is NOT evidence of a bad hole-punch: a viewer who watched for five
 * minutes and then closed the tab looks identical from here to one that
 * never connected, and treating "don't know" as "it failed" would downgrade
 * every ordinary tab close to COTURN on its next visit. So `null` in,
 * "unknown" out, and "unknown" never triggers a downgrade -- see
 * nextPolicyAfterHolePunchCheck.
 *
 * `{local: "", remote: ""}` is the zero value Feedback reports before ICE
 * ever selects a pair (conn.go: "the zero value...before ICE has selected
 * one yet"). This is checked at the START of the viewer's NEXT reconnect
 * attempt, not polled right after connecting, so by the time this runs
 * enough wall-clock time has passed for a real hole-punch to have settled --
 * a still-empty pair at that point means ICE never found a working route.
 * That is the one and only "failed" verdict.
 *
 * Any selected pair -- host, reflexive or relay, since the default request
 * now carries TURN too (buildIceServersForPolicy) -- means the attempt
 * connected, so nothing needs to change for the next one.
 */
export const HOLE_PUNCH_GRACE_MS = 5_000;

export function classifyHolePunch(candidateTypes: CandidateTypes | null, elapsedMs?: number): HolePunchVerdict {
  if (candidateTypes === null) return "unknown";
  const { local, remote } = candidateTypes;
  if (local === "" && remote === "") {
    if (elapsedMs !== undefined && elapsedMs < HOLE_PUNCH_GRACE_MS) return "unknown";
    return "failed";
  }
  return "connected";
}

/**
 * The downgrade decision itself (constraints 2-4). Pure: every input is
 * already-resolved state, so this is exhaustively unit-testable without
 * go2rtc, fetch, or wall-clock time.
 *
 * - manualDirect always wins, resolving to "all" unconditionally -- (4) "the
 *   dashboard is the only layer that knows whether the choice was manual",
 *   so once recorded it overrides even an existing "relay" verdict from
 *   before the manual choice was made.
 * - Once `current` is already "relay", it STAYS "relay" regardless of
 *   verdict -- (3) "no toggle UI": there is deliberately no code path here
 *   that upgrades a session back to "all" mid-session. The only way back to
 *   "all" is a brand new session (a new X-Camera-Session-ID -- a new browser
 *   tab or page load), which starts a fresh CameraIceSessionState and calls
 *   this function with current="all" again.
 * - From "all", only a "failed" verdict moves to "relay". "connected" and
 *   "unknown" both leave it at "all" -- "unknown" must NOT downgrade (see
 *   classifyHolePunch's doc comment on why "don't know" is not "it failed").
 */
export function nextPolicyAfterHolePunchCheck(current: IceTransportPolicy, manualDirect: boolean, verdict: HolePunchVerdict): IceTransportPolicy {
  if (manualDirect) return "all";
  if (current === "relay") return "relay";
  return verdict === "failed" ? "relay" : "all";
}

/**
 * Builds the ICE server list for one go2rtc request, per the resolved
 * policy.
 *
 * The default ("all") request carries STUN AND a COTURN credential from the
 * very first attempt (user, 2026-10-07: "打洞的时候先用relay快速建立连接，
 * 减少首屏延迟"). go2rtc then gathers a relay candidate alongside its host and
 * reflexive ones, so ICE races every pair at once: a relay pair can carry the
 * first frame while the direct pairs are still being checked, and a direct
 * pair that works still wins on ICE priority. Before this, "all" was STUN
 * only and a viewer whose hole-punch failed had to sit through that whole
 * failed attempt before the next one was even allowed TURN.
 * `manualDirect` (只走直连) keeps the old STUN-only list: no relay candidate
 * exists to be chosen. "relay" is TURN only, with policy relay.
 * Every credential comes from the EXISTING issueCameraIceServers
 * (constraint 1: no second credential minter).
 */
function selectGo2rtcTurnConfig(config: CameraIceConfig): CameraIceConfig {
  // go2rtc on `.11` runs udp4-only (`webrtc.listen: ":8555/udp"`,
  // `filters.networks: [udp4]`), so handing it TCP/TLS TURN URLs only makes
  // Pion burn GatherDeadline waiting on TCP TURN allocations that can never
  // complete. Keep TCP/TLS only when no UDP TURN URL is configured.
  const udpTurnUrls = config.turnUrls.filter((url) => !/^turns:/i.test(url) && !/[?&]transport=tcp(?:&|$)/i.test(url));
  if (udpTurnUrls.length === 0) return config;
  return { ...config, turnUrls: udpTurnUrls };
}

export function buildIceServersForPolicy(policy: IceTransportPolicy, config: CameraIceConfig, sessionId: string, manualDirect = false): OperaIceServer[] {
  const turn = issueCameraIceServers(selectGo2rtcTurnConfig(config), sessionId);
  if (policy === "relay") return turn;
  const stunUrls = deriveCameraStunUrls(config);
  const stun: OperaIceServer[] = stunUrls.length > 0 ? [{ urls: stunUrls }] : [];
  return manualDirect ? stun : [...stun, ...turn];
}

/**
 * The exact wire shape ice_request.go's requestICEOptions decodes
 * (pkg/webrtc.UnmarshalICEServers): a JSON array of {urls, username?,
 * credential?}. OperaIceServer additionally carries `credentialType`, which
 * go2rtc's decoder does not declare and therefore silently ignores (plain
 * encoding/json, no DisallowUnknownFields -- confirmed against
 * apps/go2rtc/pkg/webrtc/helpers.go's UnmarshalICEServers), so reusing the
 * same OperaIceServer contract end to end is safe rather than needing a
 * stripped-down type just for this header.
 */
export function iceServersHeaderValue(servers: OperaIceServer[]): string {
  return JSON.stringify(servers);
}

// --- Session state -----------------------------------------------------

export type CameraIceSessionState = {
  readonly policy: IceTransportPolicy;
  readonly manualDirect: boolean;
  /**
   * The stream + consumer id go2rtc reported as newest immediately after
   * this session's last successful signal exchange, or null before any
   * connect has completed (or once already consumed). Read once, at the
   * START of the NEXT request for this same session, then always cleared --
   * a one-shot check-point, not a poll. This repo does not do
   * fire-and-forget background work after a route handler's response has
   * returned, so the natural place to look is the start of whatever request
   * comes next, not a timer.
   */
  readonly pendingConsumer: { readonly streamSrc: string; readonly consumerId: number; readonly recordedAt?: number } | null;
  readonly updatedAt: number;
};

export function initialSessionState(now: number): CameraIceSessionState {
  return { policy: "all", manualDirect: false, pendingConsumer: null, updatedAt: now };
}

/**
 * Records constraint 4's manual-direct signal, once true always true for
 * this session (the same "no toggle UI" sticky shape as the relay side) --
 * there is no client control that clears it back, mirroring that there is
 * none that clears a "relay" downgrade back either. See
 * app/api/v1/camera/signal/route.ts for the (currently header-only, not yet
 * wired to any UI control) request signal this reads.
 */
export function applyManualDirectSignal(state: CameraIceSessionState, manualDirectRequested: boolean, now: number): CameraIceSessionState {
  if (state.manualDirect || !manualDirectRequested) return state;
  return { ...state, manualDirect: true, policy: "all", updatedAt: now };
}

/**
 * The viewer's own "只走中转" choice (the live preview's 连接线路 control,
 * 2026-09-26): go straight to COTURN for this session instead of waiting for a
 * failed hole-punch to earn it. The mirror image of applyManualDirectSignal,
 * with the same sticky shape; a manual-direct choice already on record wins,
 * since the dashboard sends one or the other and a fresh session id whenever
 * the viewer changes their mind.
 */
export function applyManualRelaySignal(state: CameraIceSessionState, manualRelayRequested: boolean, now: number): CameraIceSessionState {
  if (!manualRelayRequested || state.manualDirect || state.policy === "relay") return state;
  return { ...state, policy: "relay", updatedAt: now };
}

const SESSION_TTL_MS = 30 * 60 * 1000;

/**
 * In-memory, per-process session state for the ICE downgrade decision.
 * Deliberately not persisted anywhere (constraint 3: "不落任何持久状态") --
 * a process restart, or simply a new browser tab (a fresh
 * X-Camera-Session-ID, live-whep-session.ts's doc comment: "a per-tab,
 * reconnect-stable crypto.randomUUID()"), both legitimately reset a session
 * back to hole-punch-first, and a Map that only lives as long as this
 * process is exactly that.
 *
 * TTL eviction, not an explicit Forget-on-close the way
 * pkg/control.IDRLimiter has: nothing on this path currently tells the
 * server when a browser tab closes -- WHEP teardown is ICE-state-driven on
 * go2rtc's own side, not signalled back through this same-origin proxy.
 * Swept lazily on every get/set rather than on a timer, so a process with no
 * camera traffic at all does no background work either.
 */
export class CameraIceSessionStore {
  private readonly sessions = new Map<string, CameraIceSessionState>();

  private sweep(now: number): void {
    for (const [sessionId, state] of this.sessions) {
      if (now - state.updatedAt > SESSION_TTL_MS) this.sessions.delete(sessionId);
    }
  }

  /** A fresh, hole-punch-first state for a session id never seen before (or aged out of the TTL window). */
  get(sessionId: string, now: number = Date.now()): CameraIceSessionState {
    this.sweep(now);
    return this.sessions.get(sessionId) ?? initialSessionState(now);
  }

  set(sessionId: string, state: CameraIceSessionState, now: number = Date.now()): void {
    this.sweep(now);
    this.sessions.set(sessionId, { ...state, updatedAt: now });
  }

  /**
   * Leak-test / ops-observability accessor -- same reasoning as
   * pkg/control.IDRLimiter.TrackedViewers's doc comment. Not part of any
   * decision.
   */
  size(): number {
    return this.sessions.size;
  }
}

/** The one process-lifetime instance app/api/v1/camera/signal/route.ts reads and writes. Tests that need isolation construct their own CameraIceSessionStore instead of touching this one. */
export const cameraIceSessions = new CameraIceSessionStore();

// --- go2rtc /api/streams correlation ------------------------------------

type Go2rtcConsumerSnapshot = {
  readonly id?: number;
  readonly feedback?: { readonly candidate_types?: { readonly local?: string; readonly remote?: string } };
};

export type Go2rtcStreamSnapshot = {
  readonly consumers?: readonly Go2rtcConsumerSnapshot[];
};

/**
 * /api/streams lives on the same host:port as the WHEP endpoint
 * (internal/streams/api.go's apiStreams is registered on the same mux as
 * internal/webrtc's WHEP handler, both served from go2rtc's configured
 * `api.listen`), so this is derived from the already-configured upstream
 * WHEP URL's origin rather than needing a second env var. Exported (not just
 * streamsApiUrl below) because the observability route needs the same base URL.
 */
export function go2rtcStreamsBaseUrl(whepUpstreamUrl: string): URL {
  const url = new URL(whepUpstreamUrl);
  url.pathname = "/api/streams";
  url.search = "";
  return url;
}

/** The GET-with-src shape used to probe one stream's current consumers. */
export function streamsApiUrl(whepUpstreamUrl: string, streamSrc: string): string {
  const url = go2rtcStreamsBaseUrl(whepUpstreamUrl);
  url.searchParams.set("src", streamSrc);
  return url.toString();
}

/**
 * Fetches and parses one go2rtc /api/streams?src=... snapshot. Best-effort
 * by construction: every failure mode (network error, non-2xx, malformed
 * JSON, timeout) collapses to `null` rather than throwing -- this probe
 * rides alongside the actual WHEP signal exchange (serveCameraSignal calls
 * it both before and after the upstream fetch) and must never be able to
 * fail that exchange just because go2rtc's stats endpoint is momentarily
 * unreachable.
 */
export async function fetchStreamSnapshot(streamsUrl: string, timeoutMs: number, fetchImpl: typeof fetch = fetch): Promise<Go2rtcStreamSnapshot | null> {
  try {
    const response = await fetchImpl(streamsUrl, { signal: AbortSignal.timeout(timeoutMs), cache: "no-store" });
    if (!response.ok) return null;
    const body: unknown = await response.json();
    if (typeof body !== "object" || body === null) return null;
    return body as Go2rtcStreamSnapshot;
  } catch {
    return null;
  }
}

/**
 * The highest consumer id currently reported for a stream, or null if there
 * are none. Consumer ids are core.NewID()'s monotonic atomic uint32
 * (pkg/core/connection.go), so the newest connection to a given stream is
 * the numerically largest id among its consumers at the moment this reads --
 * exact only when nobody else connects to the SAME stream in the narrow
 * window between this session's WHEP POST completing and this probe
 * running. PLAN_GO2RTC.md §7 accepts this as a documented residual race
 * given the small expected viewer count for a family camera; go2rtc exposes
 * no WHEP-resource-id-to-consumer-id mapping that would let this be exact
 * (confirmed against internal/whep and internal/streams/api.go).
 */
export function newestConsumerId(snapshot: Go2rtcStreamSnapshot | null): number | null {
  if (!snapshot?.consumers?.length) return null;
  let max: number | null = null;
  for (const consumer of snapshot.consumers) {
    if (typeof consumer.id !== "number") continue;
    if (max === null || consumer.id > max) max = consumer.id;
  }
  return max;
}

/** The candidate-types reading for one specific consumer id, or null if that id is not present in this snapshot (already disconnected/aged out) or its feedback is missing/malformed. */
export function candidateTypesForConsumer(snapshot: Go2rtcStreamSnapshot | null, consumerId: number): CandidateTypes | null {
  const consumer = snapshot?.consumers?.find((c) => c.id === consumerId);
  const candidateTypes = consumer?.feedback?.candidate_types;
  if (typeof candidateTypes?.local !== "string" || typeof candidateTypes.remote !== "string") return null;
  return { local: candidateTypes.local, remote: candidateTypes.remote };
}

// --- Shared per-request decision, for every caller that signals through this ladder ---

export const ICE_SERVERS_HEADER = "X-Go2rtc-Ice-Servers";
export const ICE_TRANSPORT_POLICY_HEADER = "X-Go2rtc-Ice-Transport-Policy";
const STREAMS_PROBE_TIMEOUT_MS = 1_500;

export type ResolvedIce = { readonly sessionId: string; readonly headers: Readonly<Record<string, string>> };

/**
 * Resolves one request's ICE headers and advances the downgrade state
 * machine one step (constraints 2-4), for whichever session id the caller
 * is keying on. Originally private to app/api/v1/camera/signal/route.ts
 * (live rung 0/1); moved here, unchanged in behaviour, so camera/playback/
 * encoded's own signal route (tier 2 recording playback, PLAN_GO2RTC.md
 * §7.3.3) can reuse the identical hole-punch-first-then-downgrade decision
 * against the same go2rtc host rather than a second copy of it. Takes an
 * already-resolved sessionId/manualDirect pair rather than a Request so each
 * caller can supply them however is natural for it -- live reads
 * X-Camera-Session-ID/X-Camera-Manual-Direct off the browser's request;
 * playback already has its own session id from the route's own URL and has
 * no manual-direct UI concept yet (same "not yet wired to any UI control" as
 * rung 1's own manualDirect parameter today).
 *
 * Returns null only when sessionId itself is null/empty -- there is no
 * stable id to key state on, so ICE injection is skipped entirely, falling
 * back to go2rtc's own configured default (empty `ice_servers: []`) rather
 * than crashing.
 *
 * Takes no streamSrc for THIS request on purpose: the one-shot check below
 * looks at state.pendingConsumer.streamSrc, the stream the PREVIOUS connect
 * actually probed (recordGo2rtcNewestConsumer below) -- if the caller's
 * target stream changed between requests, checking the OLD stream's
 * consumer is still correct (that is what the feedback describes), while
 * the new stream this request is about to open has no feedback yet.
 */
export type ResolveGo2rtcIceOptions = {
  readonly consumePending?: boolean;
};

export async function resolveGo2rtcIceHeaders(
  sessionId: string | null,
  manualDirectRequested: boolean,
  upstream: string,
  manualRelayRequested = false,
  options?: ResolveGo2rtcIceOptions,
): Promise<ResolvedIce | null> {
  if (!sessionId) return null;

  const consumePending = options?.consumePending ?? true;

  // The previous connect's probe runs after its answer was sent; its
  // checkpoint is what this request is about to read.
  if (consumePending) {
    await settledGo2rtcConsumerProbe(sessionId);
  }

  const now = Date.now();
  let state = cameraIceSessions.get(sessionId, now);
  state = applyManualDirectSignal(state, manualDirectRequested, now);
  state = applyManualRelaySignal(state, manualRelayRequested, now);

  let consumedPending: CameraIceSessionState["pendingConsumer"] = null;
  if (consumePending && state.pendingConsumer) {
    consumedPending = state.pendingConsumer;
    if (!state.manualDirect && state.policy === "all") {
      const snapshotUrl = streamsApiUrl(upstream, consumedPending.streamSrc);
      const snapshot = await fetchStreamSnapshot(snapshotUrl, STREAMS_PROBE_TIMEOUT_MS);
      const candidateTypes = candidateTypesForConsumer(snapshot, consumedPending.consumerId);
      const elapsedMs = consumedPending.recordedAt !== undefined ? now - consumedPending.recordedAt : undefined;
      const verdict = classifyHolePunch(candidateTypes, elapsedMs);
      state = { ...state, policy: nextPolicyAfterHolePunchCheck(state.policy, state.manualDirect, verdict) };
    }
  }

  // Merge back against the latest stored state so a concurrent
  // recordGo2rtcNewestConsumer (or a parallel consumePending:false data-signal
  // call) never has its pendingConsumer overwritten by a stale RMW snapshot.
  const writeTime = Date.now();
  const latest = cameraIceSessions.get(sessionId, writeTime);
  const mergedManualDirect = latest.manualDirect || state.manualDirect;
  const mergedPolicy: IceTransportPolicy = mergedManualDirect
    ? "all"
    : latest.policy === "relay" || state.policy === "relay"
      ? "relay"
      : "all";
  const samePending =
    consumedPending !== null &&
    latest.pendingConsumer !== null &&
    latest.pendingConsumer.consumerId === consumedPending.consumerId &&
    latest.pendingConsumer.streamSrc === consumedPending.streamSrc;
  const mergedPending = consumePending && samePending ? null : latest.pendingConsumer;
  const mergedState: CameraIceSessionState = {
    policy: mergedPolicy,
    manualDirect: mergedManualDirect,
    pendingConsumer: mergedPending,
    updatedAt: writeTime,
  };

  const servers = buildIceServersForPolicy(mergedState.policy, getCameraIceConfig(), sessionId, mergedState.manualDirect);
  cameraIceSessions.set(sessionId, mergedState, writeTime);

  const headers: Record<string, string> = { [ICE_TRANSPORT_POLICY_HEADER]: mergedState.policy };
  if (servers.length > 0) headers[ICE_SERVERS_HEADER] = iceServersHeaderValue(servers);
  return { sessionId, headers };
}

/**
 * Best-effort. Finds the numerically-highest consumer id go2rtc currently
 * reports for this stream and stores it as this session's next
 * check-point. Every failure (probe timeout, no consumers, malformed
 * response) is a silent no-op -- there is simply nothing to check next
 * time, which is exactly the same as "unknown" in classifyHolePunch's own
 * terms, i.e. never a downgrade. Moved here alongside resolveGo2rtcIceHeaders
 * for the same reuse reason.
 *
 * Callers do not await it before answering the browser (it used to add up to
 * STREAMS_PROBE_TIMEOUT_MS to every connect); the in-flight probe is kept
 * here so the session's next resolveGo2rtcIceHeaders still waits for it.
 */
export function recordGo2rtcNewestConsumer(sessionId: string, upstream: string, streamSrc: string): Promise<void> {
  const probe = (async () => {
    const snapshot = await fetchStreamSnapshot(streamsApiUrl(upstream, streamSrc), STREAMS_PROBE_TIMEOUT_MS);
    const consumerId = newestConsumerId(snapshot);
    if (consumerId === null) return;
    const now = Date.now();
    const state = cameraIceSessions.get(sessionId, now);
    cameraIceSessions.set(sessionId, { ...state, pendingConsumer: { streamSrc, consumerId, recordedAt: now } }, now);
  })().catch(() => undefined).finally(() => {
    if (consumerProbes.get(sessionId) === probe) consumerProbes.delete(sessionId);
  });
  consumerProbes.set(sessionId, probe);
  return probe;
}

const consumerProbes = new Map<string, Promise<void>>();

/** Resolves once the session's in-flight consumer probe (if any) has recorded its checkpoint. */
export function settledGo2rtcConsumerProbe(sessionId: string): Promise<void> {
  return consumerProbes.get(sessionId) ?? Promise.resolve();
}
