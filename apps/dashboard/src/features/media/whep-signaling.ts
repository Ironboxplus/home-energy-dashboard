"use client";

// The WHEP resource lifecycle (RFC 9725-shaped POST/PATCH/DELETE against a
// go2rtc-minted resource, trickle ICE per PLAN_CAM_ICE_TRICKLE) factored out
// of live-whep-session.ts (PLAN_GO2RTC_DATA.md §2.1) so a second kind of
// session -- MediaDataSession's data channels (data-session.ts) -- can reuse
// the exact same Location/ETag/trickle handling go2rtc's live preview
// already relies on, instead of a second, slightly different copy.
// LiveWhepSession itself now delegates to this class; its own behaviour
// (headers, HEVC codec stripping, track wiring) is unchanged, verified by
// tests/e2e/camera-live-preview.spec.ts.
import { buildTrickleFragment, localIceParameters, type LocalIceCredentials, type TrickleMediaType } from "@/domain/camera/ice-trickle";
import { nextTrickleStep, type TrickleEndReason, type TrickleFailure } from "@/domain/camera/trickle-delivery";

export type WhepSignalingPhase = "signaling" | "answered";

/**
 * Thrown when the WHEP endpoint answered but rejected the offer (any status
 * other than 201), or answered 201 without a resource to trickle to or close.
 * Carries the two facts a caller needs to tell "the signalling server said
 * no" apart from every other failure mode.
 */
export class WhepSignalingNegotiationError extends Error {
  constructor(
    message: string,
    readonly httpStatus: number,
    readonly requestId: string | null,
  ) {
    super(message);
    this.name = "WhepSignalingNegotiationError";
  }
}

/** The session was closed while its offer was still on the wire. */
export class WhepSignalingClosedError extends Error {
  constructor() {
    super("WHEP session closed during negotiation");
    this.name = "WhepSignalingClosedError";
  }
}

/** The WHEP endpoint did not answer in time; the request was aborted. */
export class WhepSignalingTimeoutError extends Error {
  constructor(what: string, timeoutMs: number) {
    super(`${what} timed out after ${timeoutMs}ms`);
    this.name = "WhepSignalingTimeoutError";
  }
}

/**
 * How long the offer POST may take, answer body included. The server gathers its own candidates (and may
 * cold-start a producer) before answering, so this is generous -- it only exists so a request the network
 * swallowed ends in an error the viewer sees instead of a connect that never resolves.
 *
 * Strictly longer than the dashboard server's own upstream budget (CAMERA_SIGNAL_TIMEOUT_MS = 20s): when
 * go2rtc is slow, the server's timeout must fire first and come back as a real 502/504 with a request id.
 * With both at 20s the browser gave up ~35ms earlier, the server never saw the abort, and go2rtc kept a
 * zombie consumer (and a hot producer) alive for 45s -- the "first attempt always fails, second one connects
 * in a second" bug (PLAN-2026-12-27 §0).
 */
export const OFFER_TIMEOUT_MS = 25_000;
/** A trickle PATCH that has not answered by now is a failed delivery (retried like any network failure). */
const TRICKLE_TIMEOUT_MS = 10_000;

/**
 * One request's abort handle plus its deadline timer. Built from AbortController + setTimeout rather than
 * the static timeout-signal helper, which Chrome 74 (the wall tablets) does not have; the controller also
 * lets close() cancel the request outright.
 */
type RequestDeadline = {
  readonly controller: AbortController;
  timer: ReturnType<typeof setTimeout> | null;
  timedOut: boolean;
};

export type WhepSignalingResult ={ readonly answerSdp: string; readonly resourceUrl: string; readonly etag: string | null };

export type WhepSignalingListener = {
  /** Candidate delivery ended before the end-of-candidates marker got through. */
  readonly onTrickleEnded?: (reason: TrickleEndReason) => void;
};

export type WhepSignalingOptions = WhepSignalingListener & {
  /** Budget for the offer POST, answer body included. Defaults to OFFER_TIMEOUT_MS. */
  readonly offerTimeoutMs?: number;
  /**
   * The m= line trickle PATCHes describe: "video" for the live preview (its first section), "application"
   * for a data-channel-only session (RFC 8840: the fragment names the section its candidates belong to).
   */
  readonly mediaType?: TrickleMediaType;
};

export class WhepSignaling {
  private resourceUrl: string | null = null;
  private readonly etag: { current: string | null } = { current: null };
  private closed = false;
  private readonly offerTimeoutMs: number;
  private readonly mediaType: TrickleMediaType;
  /**
   * Candidates the browser found before negotiate() could read the ICE credentials out of the local
   * description. The listener is registered before setLocalDescription() so none of them is lost; they
   * become the first trickle batch once negotiate() runs.
   */
  private early: { candidates: string[]; ended: boolean } | null = { candidates: [], ended: false };
  private trickle: {
    readonly credentials: LocalIceCredentials;
    readonly mid: string;
    pending: string[];
    ended: boolean;
    inFlight: boolean;
    /** Consecutive failed PATCHes; reset by a success. */
    failures: number;
    retryTimer: ReturnType<typeof setTimeout> | null;
  } | null = null;
  /** Requests still on the wire (offer POST, trickle PATCHes); close() aborts them all. */
  private readonly deadlines = new Set<RequestDeadline>();

  /**
   * `headers` go on the initial POST only (they may carry route/generation
   * hints a PATCH/DELETE has no use for); `closeHeaders` -- defaulting to
   * `headers` -- go on every PATCH and the closing DELETE, matching
   * live-whep-session.ts's pre-extraction behaviour of sending only the
   * session-id header on those two.
   *
   * Construct it BEFORE setLocalDescription(): the icecandidate listener is
   * registered here, and gathering starts the moment the local description is
   * applied, so a later construction could miss the first host candidates.
   */
  constructor(
    private readonly pc: RTCPeerConnection,
    private readonly url: string,
    private readonly headers: Record<string, string>,
    private readonly closeHeaders: Record<string, string> = headers,
    private readonly contentType: string = "application/sdp",
    private readonly listener: WhepSignalingOptions = {},
  ) {
    this.offerTimeoutMs = listener.offerTimeoutMs ?? OFFER_TIMEOUT_MS;
    this.mediaType = listener.mediaType ?? "video";
    this.pc.addEventListener("icecandidate", (event) => this.onLocalCandidate(event.candidate));
  }

  get currentResourceUrl(): string | null {
    return this.resourceUrl;
  }

  /**
   * POSTs the peer connection's current local description -- createOffer/
   * setLocalDescription must already have run -- and returns the answer.
   * Trickle candidates found before this resolves are buffered; ones found
   * after go out as PATCHes against the resource this mints.
   */
  async negotiate(onPhase?: (phase: WhepSignalingPhase) => void): Promise<WhepSignalingResult> {
    const localDescription = this.pc.localDescription;
    if (!localDescription?.sdp) throw new Error("no local SDP after createOffer");
    const parameters = localIceParameters(localDescription.sdp);
    const early = this.early;
    this.early = null;
    if (parameters) {
      this.trickle = {
        ...parameters,
        pending: early ? early.candidates : [],
        ended: (early?.ended ?? false) || this.pc.iceGatheringState === "complete",
        inFlight: false,
        failures: 0,
        retryTimer: null,
      };
    }

    onPhase?.("signaling");
    if (this.closed) throw new WhepSignalingClosedError();
    // The deadline covers the answer body too, so it ends only in `finally`.
    const deadline = this.startDeadline(this.offerTimeoutMs);
    try {
      const response = await fetch(this.url, {
        method: "POST",
        headers: { "Content-Type": this.contentType, ...this.headers },
        body: localDescription.sdp,
        cache: "no-store",
        signal: deadline.controller.signal,
      });
      if (response.status !== 201) {
        const detail = await response.text().catch(() => "");
        throw new WhepSignalingNegotiationError(
          `WHEP offer rejected (${response.status})${detail ? `: ${detail}` : ""}`,
          response.status,
          response.headers.get("X-Request-Id"),
        );
      }
      const location = response.headers.get("Location");
      if (!location) {
        throw new WhepSignalingNegotiationError("WHEP answer named no resource (201 without Location)", response.status, response.headers.get("X-Request-Id"));
      }
      // Resolved against the page, not against `url` alone: `url` is itself a
      // relative path, and `new URL()` throws on a relative base.
      this.resourceUrl = new URL(location, new URL(this.url, globalThis.location?.href ?? "http://localhost/")).toString();
      this.etag.current = response.headers.get("ETag");
      if (this.closed) {
        // close() ran after the answer headers arrived but before this
        // continuation, and found no resource to delete; the server has made
        // one now, so release it.
        this.deleteResource();
        throw new WhepSignalingClosedError();
      }
      const answerSdp = await response.text();
      if (!answerSdp.trim()) throw new Error("WHEP answer body was empty");
      onPhase?.("answered");
      // Candidates found while the offer was on its way go out now.
      void this.flushTrickle();
      return { answerSdp, resourceUrl: this.resourceUrl, etag: this.etag.current };
    } catch (error) {
      if (error instanceof WhepSignalingNegotiationError || error instanceof WhepSignalingClosedError) throw error;
      if (deadline.timedOut) throw new WhepSignalingTimeoutError("WHEP offer", this.offerTimeoutMs);
      if (this.closed) throw new WhepSignalingClosedError();
      throw error;
    } finally {
      this.endDeadline(deadline);
    }
  }

  /** Starts a request's deadline: when `timeoutMs` passes first, the request is aborted and marked timed out. */
  private startDeadline(timeoutMs: number): RequestDeadline {
    const deadline: RequestDeadline = { controller: new AbortController(), timer: null, timedOut: false };
    deadline.timer = setTimeout(() => {
      deadline.timer = null;
      deadline.timedOut = true;
      deadline.controller.abort();
    }, timeoutMs);
    this.deadlines.add(deadline);
    return deadline;
  }

  /** The request settled (or was aborted): its timer must not outlive it. */
  private endDeadline(deadline: RequestDeadline): void {
    if (deadline.timer !== null) clearTimeout(deadline.timer);
    deadline.timer = null;
    this.deadlines.delete(deadline);
  }

  private onLocalCandidate(candidate: RTCIceCandidate | null): void {
    const early = this.early;
    if (early) {
      // negotiate() has not read the credentials yet: hold the candidate for the first batch.
      if (candidate === null) early.ended = true;
      else if (candidate.candidate) early.candidates.push(candidate.candidate);
      return;
    }
    const trickle = this.trickle;
    if (!trickle) return;
    if (candidate === null) trickle.ended = true;
    else if (candidate.candidate) trickle.pending.push(candidate.candidate);
    void this.flushTrickle();
  }

  /** Delivery is no longer needed once ICE is up: the server learns the rest from checks. */
  private iceIsUp(): boolean {
    return this.pc.iceConnectionState === "connected" || this.pc.iceConnectionState === "completed";
  }

  private async flushTrickle(): Promise<void> {
    const trickle = this.trickle;
    if (!trickle || !this.resourceUrl || this.closed || trickle.inFlight || trickle.retryTimer !== null) return;
    if (trickle.pending.length === 0 && !trickle.ended) return;
    const batch = trickle.pending.splice(0);
    const ended = trickle.ended;
    trickle.inFlight = true;
    let failure: TrickleFailure | null = null;
    // A PATCH that never answers is aborted at the deadline and lands in the
    // catch below as a network failure, i.e. retried like any other hiccup.
    const deadline = this.startDeadline(TRICKLE_TIMEOUT_MS);
    try {
      const headers: Record<string, string> = { "Content-Type": "application/trickle-ice-sdpfrag", ...this.closeHeaders };
      // Omitted rather than sent empty when the answer carried no ETag: an
      // empty If-Match is "match nothing" to a strict server, which would
      // silently end trickling for the whole session.
      if (this.etag.current) headers["If-Match"] = this.etag.current;
      const response = await fetch(this.resourceUrl, {
        method: "PATCH",
        headers,
        body: buildTrickleFragment(trickle.credentials, trickle.mid, batch, ended, this.mediaType),
        cache: "no-store",
        signal: deadline.controller.signal,
      });
      // A plain candidate PATCH answers 204 with no ETag (RFC 9725 4.3.2);
      // only a restart rotates it, so an absent header keeps the old value.
      const etag = response.headers.get("ETag");
      if (etag) this.etag.current = etag;
      if (!response.ok) failure = { kind: "status", status: response.status };
    } catch {
      failure = { kind: "network" };
    } finally {
      this.endDeadline(deadline);
    }
    trickle.inFlight = false;
    if (this.closed || this.trickle !== trickle) return;

    if (failure === null) {
      trickle.failures = 0;
      if (ended) this.trickle = null;
      else if (trickle.pending.length > 0 || trickle.ended) void this.flushTrickle();
      return;
    }

    // The batch was not acknowledged: it goes back in front of anything that
    // arrived meanwhile, and the end-of-candidates marker (`trickle.ended`)
    // was never cleared, so the next attempt carries it too.
    trickle.pending.unshift(...batch);
    trickle.failures += 1;
    if (this.iceIsUp()) {
      this.trickle = null;
      return;
    }
    const step = nextTrickleStep(failure, trickle.failures);
    if (step.action === "stop") {
      this.trickle = null;
      this.listener.onTrickleEnded?.(step.reason);
      return;
    }
    trickle.retryTimer = setTimeout(() => {
      trickle.retryTimer = null;
      if (this.iceIsUp()) {
        this.trickle = null;
        return;
      }
      void this.flushTrickle();
    }, step.delayMs);
  }

  private deleteResource(): void {
    if (!this.resourceUrl) return;
    const headers: Record<string, string> = { ...this.closeHeaders };
    if (this.etag.current) headers["If-Match"] = this.etag.current;
    void fetch(this.resourceUrl, { method: "DELETE", headers, keepalive: true }).catch(() => undefined);
  }

  /** Best-effort DELETE of the resource. Never blocks teardown on the network. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.early = null;
    if (this.trickle?.retryTimer) {
      clearTimeout(this.trickle.retryTimer);
      this.trickle.retryTimer = null;
    }
    // Abort whatever is still on the wire and drop its deadline timer. The
    // aborted requests settle on a later microtask, after the set is cleared.
    this.deadlines.forEach((deadline) => {
      if (deadline.timer !== null) clearTimeout(deadline.timer);
      deadline.timer = null;
      deadline.controller.abort();
    });
    this.deadlines.clear();
    this.deleteResource();
  }
}
