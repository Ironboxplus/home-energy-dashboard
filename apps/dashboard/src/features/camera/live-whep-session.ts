"use client";

// WHEP client for go2rtc's 档1 adaptive-transcode endpoint (PLAN_CAMERA.md
// §6.2, §3.2). Protocol originally verified against the now-retired camd
// service's server implementation, apps/camd/internal/whep/server.go
// (handlePost/handlePatch/handleDelete, see git history) before that
// implementation was ported into apps/go2rtc/internal/webrtc/whep.go -- not
// guessed:
//
// - POST {endpoint} with Content-Type: application/sdp and the raw offer SDP
//   as the body, sent the moment the offer exists. The server gathers its
//   OWN candidates before answering (go2rtc's GetCompleteAnswer), so the
//   answer is complete; this side trickles instead (PLAN_CAM_ICE_TRICKLE):
//   every candidate found after the POST follows as a PATCH to the answer's
//   resource -- see flushTrickle.
// - A 201 response carries the answer SDP as the body, plus Location (an
//   opaque same-origin resource path minted by signal/route.ts, never
//   `.11`'s own) and ETag (needed again as If-Match for PATCH/DELETE).
// - X-Camera-Session-ID identifies this browser tab's session so a reload/
//   reconnect on the same id replaces the previous resource server-side
//   (Server.register's previous-resource cleanup) instead of leaking it.
// - close() sends DELETE to the resource Location, best-effort (keepalive),
//   the same "don't block teardown on the network call" shape as
//   OperaPeerSession.close().
//
// Shape otherwise mirrors go2rtc-preview-session.ts (recvonly video-only
// transceiver, static .connect() factory, explicit close(), a diagnostic
// callback) -- both are lifecycle-managed WebRTC sessions for the same
// camera-preview feature, just talking to a different server.

/**
 * `phase` is which step of negotiate() is running, reported as each one
 * starts: "signaling" (the WHEP POST), then "answered" (answer applied;
 * ICE/DTLS now running). "gathering" is only reported by clients that still
 * wait for ICE gathering before posting; this one trickles instead. camera-live-preview.tsx turns it into the
 * on-screen step (domain/camera/media-loading-status.ts).
 */
import { browserIceConfiguration, connectionRouteHeaders, type CameraConnectionRoute } from "@/domain/camera/connection-route";
import { describeTrickleEnd } from "@/domain/camera/trickle-delivery";
import { peerConnectionState, watchPeerConnectionState } from "@/domain/camera/peer-connection-state";
import { nextPeerGeneration } from "@/features/media/peer-generation";
import { WhepSignaling, WhepSignalingClosedError, WhepSignalingNegotiationError } from "@/features/media/whep-signaling";

export type LiveWhepDiagnostics = {
  connection: string;
  error: string | null;
  phase: "gathering" | "signaling" | "answered";
  /** Why our candidate delivery stopped early (describeTrickleEnd); informational -- reconnecting stays the preview watchdog's call. */
  trickleEnded?: string;
};

/**
 * Thrown by negotiate() when the WHEP endpoint answered but rejected the
 * offer (any status other than 201). Carries the two facts the caller needs
 * to tell "the signalling server said no, and here is its status code and
 * request id" apart from every other way a connection attempt can fail --
 * see camera-live-preview.tsx's PreviewDiagnostics, which is the reason this
 * is a typed error rather than a plain Error whose message a caller would
 * have to regex apart.
 */
export class LiveWhepNegotiationError extends Error {
  constructor(
    message: string,
    readonly httpStatus: number,
    readonly requestId: string | null,
  ) {
    super(message);
    this.name = "LiveWhepNegotiationError";
  }
}

export class LiveWhepSession {
  readonly pc: RTCPeerConnection;
  private signaling: WhepSignaling | null = null;
  private closed = false;

  private constructor(
    private readonly whepUrl: string,
    private readonly sessionId: string,
    iceServers: RTCIceServer[],
    excludeHevc: boolean,
    private readonly route: CameraConnectionRoute,
    private readonly onTrack: (stream: MediaStream) => void,
    private readonly onDiagnostic: (next: Partial<LiveWhepDiagnostics>) => void,
  ) {
    this.pc = new RTCPeerConnection(browserIceConfiguration(route, iceServers));
    // recvonly both ways: nothing is ever sent from the viewer's end. Audio
    // was left out at first; the user asked for it (2026-09-26: "直播没有
    // 声音"), and go2rtc answers with an Opus track only where the stream
    // config provides one -- a stream without audio simply rejects this m-line.
    const transceiver = this.pc.addTransceiver("video", { direction: "recvonly" });
    if (excludeHevc) hideHevcFromOffer(transceiver);
    this.pc.addTransceiver("audio", { direction: "recvonly" });
    // One stream the caller attaches once: audio and video can arrive in
    // different MediaStreams (or none), and the <video> must get both.
    const remote = new MediaStream();
    this.pc.addEventListener("track", (event) => {
      holdBackForBursts(event.receiver);
      remote.addTrack(event.track);
      if (event.track.kind === "video") this.onTrack(remote);
    });
    // Both state events: Chrome 74 (荣耀 9X) has no connectionState and only
    // ever fires iceconnectionstatechange (domain/camera/peer-connection-state.ts).
    watchPeerConnectionState(this.pc, (state) => {
      this.onDiagnostic({ connection: state });
      if (state === "failed") this.onDiagnostic({ error: "档1 转码连接失败" });
    });
  }

  static async connect(
    whepUrl: string,
    onTrack: (stream: MediaStream) => void,
    onDiagnostic: (next: Partial<LiveWhepDiagnostics>) => void,
    // PLAN_CAMERA_MEDIA.md §4 S2: TURN servers from GET /api/v1/camera/access
    // (contracts/camera-access.ts's ice_servers), or none.
    //
    // Both rungs pass them. The default is [] only for a caller that has no
    // access probe result yet, never as a policy: a browser built with no ICE
    // servers gathers host candidates on its own LAN and nothing else, so off
    // the home network it has no address the camera host can route to, no
    // matter how good the answer SDP is. That is exactly how 档0 failed until
    // 2026-09-09 -- negotiation succeeded, four remote candidates arrived, and
    // the connection still went to `failed`.
    iceServers: RTCIceServer[] = [],
    // Second-attempt-only. See hideHevcFromOffer below and the watchdog's
    // bytes-without-frames branch in camera-live-preview.tsx.
    excludeHevc = false,
    // The viewer's 连接线路 choice (domain/camera/connection-route.ts): it
    // shapes this browser's own RTCConfiguration (no TURN for "direct",
    // relay-only for "relay") and is carried to the signal route as
    // X-Camera-Manual-Direct / X-Camera-Manual-Relay on every negotiate(),
    // the same way X-Camera-Session-ID is.
    route: CameraConnectionRoute = "auto",
    // Constraint 3 (PLAN_GO2RTC.md §7.2 row 3): the server's downgrade
    // decision is keyed on X-Camera-Session-ID and lives only as long as that
    // id does. Defaulting to a fresh randomSessionId() keeps every existing
    // caller (rung 1's escalation, which never participates in that
    // decision) unchanged; camera-live-preview.tsx's rung 0 caller passes
    // its own per-mount id instead, so an automatic retry within one
    // viewing session (bytes-without-frames, no-bytes) reuses the SAME id
    // the failed attempt used, and the server can actually see the failure
    // that led to this reconnect.
    sessionId = randomSessionId(),
  ): Promise<LiveWhepSession> {
    const session = new LiveWhepSession(whepUrl, sessionId, iceServers, excludeHevc, route, onTrack, onDiagnostic);
    try {
      await session.negotiate();
      return session;
    } catch (error) {
      session.close();
      throw error;
    }
  }

  /**
   * PLAN_CAM_ICE_TRICKLE: the offer goes out as soon as it exists, and every
   * candidate found after that follows as a trickle PATCH to the resource the
   * answer named -- instead of waiting up to 15s for gathering to finish
   * first. Relay candidates join the checks the moment TURN hands them out,
   * so a relay pair can carry the first frame while a direct pair is still
   * being tried; Chrome moves to the direct pair by itself if it succeeds
   * later (the observability panel's "ICE 重选" counts that switch).
   *
   * Candidates found before the answer arrives are buffered and sent in one
   * batch once it does. A PATCH that fails for a passing reason is retried
   * (domain/camera/trickle-delivery.ts); one the server refuses ends delivery
   * and is reported through onDiagnostic. An answer that names no resource is
   * a failed negotiation: both of our servers always name one.
   *
   * The mechanics of all that (Location/ETag bookkeeping, buffering
   * candidates until a resource exists, the PATCH/DELETE calls themselves)
   * now live in features/media/whep-signaling.ts, shared with
   * MediaDataSession's data channels (PLAN_GO2RTC_DATA.md §2.1) -- this
   * class only supplies the headers and reacts to the two phases.
   */
  private async negotiate(): Promise<void> {
    const offer = await this.pc.createOffer();
    if (this.closed) throw new WhepSignalingClosedError();

    // A fresh, strictly larger generation for every peer this session id
    // negotiates: go2rtc (via the signal route's X-Go2rtc-Peer-Generation)
    // replaces the previous resource of the same session only when the new
    // generation is higher, and answers 409 to a repeat -- the hard-coded "1"
    // made every same-session reconnect a conflict.
    const headers: Record<string, string> = {
      "X-Camera-Session-ID": this.sessionId,
      "X-Camera-Peer-Generation": nextPeerGeneration(this.sessionId),
    };
    Object.assign(headers, connectionRouteHeaders(this.route));
    // Built (and its icecandidate listener registered) BEFORE the local
    // description is applied: gathering starts inside setLocalDescription,
    // and the first host candidates must not fire into a listener that does
    // not exist yet.
    const signaling = new WhepSignaling(this.pc, this.whepUrl, headers, { "X-Camera-Session-ID": this.sessionId }, "application/sdp", {
      onTrickleEnded: (reason) => this.onDiagnostic({ trickleEnded: describeTrickleEnd(reason) }),
      mediaType: "video",
    });
    this.signaling = signaling;
    await this.pc.setLocalDescription(offer);

    let result;
    try {
      result = await signaling.negotiate((phase) => this.onDiagnostic({ phase }));
    } catch (error) {
      if (error instanceof WhepSignalingNegotiationError) {
        throw new LiveWhepNegotiationError(error.message, error.httpStatus, error.requestId);
      }
      throw error;
    }
    await this.pc.setRemoteDescription({ type: "answer", sdp: result.answerSdp });
    // Also the current connection state: ICE may already be done by now (a
    // fast LAN path), in which case no connectionstatechange is left to
    // report it.
    this.onDiagnostic({ connection: peerConnectionState(this.pc) });
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    // Best effort only, same reasoning as OperaPeerSession.close(): a
    // pagehide may cut this fetch short, while pc.close() below remains
    // the authoritative release path from the browser's own side.
    this.signaling?.close();
    this.pc.getReceivers().forEach((receiver) => receiver.track?.stop());
    this.pc.close();
  }
}

/**
 * How far behind live the picture may run so that bursty arrival plays out
 * evenly (user, 2026-09-26: "直播…默认速度是快进").
 *
 * The camera's packets reach `.11` in bursts: the recordings Agent DVR stamps
 * with arrival time show frames 4 ms apart right after stalls of over a second
 * (PLAN_NATIVE_PLAYBACK.md, 实测证据). The RTP timestamps go2rtc forwards are
 * even, but Chrome's default jitter buffer aims for the lowest latency, so a
 * burst that arrives late is played out as fast as it arrived -- a stall, then
 * a fast-forward. Asking for 1.5 s of buffer covers the measured stalls; for a
 * home camera, being 1.5 s behind is invisible, a fast-forward is not.
 *
 * Both receivers get the same target so sound stays with the picture. A
 * browser without jitterBufferTarget keeps its default.
 */
const LIVE_JITTER_BUFFER_MS = 1500;

function holdBackForBursts(receiver: RTCRtpReceiver): void {
  if (!("jitterBufferTarget" in receiver)) return;
  try {
    (receiver as RTCRtpReceiver & { jitterBufferTarget: number | null }).jitterBufferTarget = LIVE_JITTER_BUFFER_MS;
  } catch {
    // Out of the browser's allowed range: its default is still a working player.
  }
}

/**
 * Removes H.265 from what this offer says it can receive.
 *
 * A browser can advertise HEVC and then fail to decode it. Chrome's WebRTC
 * HEVC path is hardware-only -- there is no software fallback the way there
 * is for H.264 -- so on a machine whose GPU will not take this camera's HEVC
 * stream, `RTCRtpReceiver.getCapabilities("video")` still lists video/H265,
 * the offer still advertises it, the server still sends it, and the result is
 * bytes arriving with framesDecoded stuck at 0. Measured on a real viewer's
 * machine on 2026-09-09: two H265 entries in getCapabilities, a black picture,
 * and the first-frame watchdog reporting exactly "bytes-without-frames".
 *
 * Capability is therefore not a claim this client can take at face value, and
 * the server cannot second-guess it either: go2rtc picks its zero-transcode
 * H.265 producer precisely BECAUSE we said we could take H.265. The only place
 * that knows better is here, after the fact. Removing H265 from the codec
 * preferences makes the next offer H.264-only, which routes the same stream
 * through go2rtc's NVENC producer instead.
 *
 * Best-effort by construction: setCodecPreferences is not universal, and a
 * filter that removed everything would be worse than not filtering, so both
 * cases fall through to an unchanged offer rather than throwing.
 */
function hideHevcFromOffer(transceiver: RTCRtpTransceiver): void {
  if (typeof transceiver.setCodecPreferences !== "function") return;
  const capabilities = RTCRtpReceiver.getCapabilities("video");
  if (!capabilities) return;
  const withoutHevc = capabilities.codecs.filter((codec) => !/^video\/(h265|hevc)$/i.test(codec.mimeType));
  if (withoutHevc.length === 0 || withoutHevc.length === capabilities.codecs.length) return;
  transceiver.setCodecPreferences(withoutHevc);
}

/**
 * Exported so a caller that needs to generate its own stable id up front
 * (camera-live-preview.tsx's iceSessionIdRef -- PLAN_GO2RTC.md §7.2 row 3's
 * downgrade decision needs the SAME X-Camera-Session-ID across every automatic
 * retry within one viewing session, not a fresh one per connect() call) uses
 * the exact same generator connect() itself falls back to, rather than a
 * second, slightly different one.
 */
export function randomSessionId(): string {
  if (typeof crypto !== "undefined" && "randomUUID" in crypto) return crypto.randomUUID();
  // Fallback for an environment without crypto.randomUUID (older embedded
  // WebViews) -- only needs to be unique per tab session, not cryptographic.
  return `live-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}
