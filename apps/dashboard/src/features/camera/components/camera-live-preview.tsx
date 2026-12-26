"use client";

import * as React from "react";
import { AnimatePresence, motion } from "motion/react";
import { ArrowDownToLine, RotateCw } from "lucide-react";
import { useLiveSound } from "@/features/camera/use-live-sound";
import { motionTransition } from "@/components/motion/transitions";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/cn";
import { CameraSnapshotCover } from "@/features/overview/components/camera-snapshot-cover";
import { LiveWhepSession, LiveWhepNegotiationError, randomSessionId } from "@/features/camera/live-whep-session";
import { PictureFullscreenButton, PictureSoundButton } from "@/features/camera/components/camera-picture-chrome";
import { CameraLiveSettings, CAMERA_PREVIEW_QUALITIES, CAMERA_QUALITY_SWITCH_LABEL, type CameraPreviewQuality } from "@/features/camera/components/camera-quality-selector";
import type { CameraConnectionRoute } from "@/domain/camera/connection-route";
import { readStoredConnectionRoute, ROUTE_STORAGE_KEY } from "@/features/camera/stored-connection-route";
import { browserSupportsH265Receive } from "@/domain/camera/hevc-receive-capability";
import { fencedGetStats, isPeerConnectionAlive } from "@/domain/camera/peer-connection-state";
import { useCameraFullscreen } from "@/features/camera/hooks/use-camera-fullscreen";
import { DEFAULT_RUNG_SELECTION_CONFIG, evaluateRungSelection, type RungStatsSample } from "@/domain/camera/rung-selection";
import {
  DEFAULT_FIRST_FRAME_WATCHDOG_CONFIG,
  evaluateFirstFrameWatchdog,
  type FirstFrameSample,
} from "@/domain/camera/first-frame-watchdog";
import { reportBrowserObservation } from "@/features/realtime/browser-observability";
import { announceCameraAccessGranted } from "@/features/camera/camera-access-signal";
import { CameraPasswordPrompt } from "@/features/camera/components/camera-password-prompt";
import { DeviceApprovalMenu } from "@/features/camera/components/device-approval-menu";
import { recordCameraDebugEvent, recordCameraWebrtcStatsSample } from "@/features/camera/observability/camera-observability-store";
import {
  advanceLiveConnectStep,
  describeLiveConnectStep,
  describeLiveFailure,
  suggestLowerQuality,
  type LiveConnectStep,
  type LiveRetryReason,
  type LiveTrouble,
} from "@/domain/camera/media-loading-status";
import { MediaLoadingStatus } from "@/features/camera/components/media-loading-status";

// PLAN_CAMERA.md §7.2, 2026-09-08 rewrite, extended 2026-09-09. Three defects
// are fixed here, and all three were structural rather than incidental:
//
// 1. This component used to connect to ws://192.168.4.100:1984 and
//    http://192.168.4.100:8189 directly. Production serves from
//    https://home.example.com, and a ws:// or http:// request from an https
//    page is blockable mixed content -- refused by the browser before any
//    network I/O, with the http exemption covering only localhost/127.0.0.1/
//    ::1 and never 192.168.x.x. **That path never worked in production**, and
//    the e2e suite could not catch it because it runs on an http origin.
//    Both rungs now go through this dashboard's own origin
//    (/api/v1/camera/signal), which is exactly what opera already does in
//    production. Media is unaffected: ICE decides the media path, and with
//    both ends on the home LAN it still picks the host candidate pair and no
//    media byte leaves the house.
//
// 2. Authorization used to be discovered by failing to negotiate, then waiting
//    out an 8s timeout, then displaying a guess -- "暂时无法连接直播，请确认在
//    家中 Wi-Fi 下查看" -- which collapsed three unrelated failures (not
//    authorized / camera service down / actually off the network) into one
//    wrong sentence. A viewer sitting at home was sent to go check their
//    router. The user's instruction was explicit: "应该在开启摄像头预览之前主
//    动探测是否『本地能直接过认证』，不要把 WebRTC 的协商和我们的这种认证耦
//    合在一起". So the probe below answers that question, by status code,
//    before any negotiation is attempted.
//
// 3. The only way out of 等待授权 used to be a human clicking approve from a
//    *separate page* (/pair), on a *different device*, at a *different time*.
//    That is exactly what stranded the user on 2026-09-09: 等待授权 on their
//    own phone, from another city, with nobody home to click anything. Their
//    own words: "你这设计的不行，不能直接等待批准，需要输入密码你就弹窗输入
//    密码，把pair页面删掉". /pair and its component are gone; whoever can
//    type the password now does so right here, inline, via
//    CameraPasswordPrompt, behind a plainly-labelled 我知道密码 control that
//    is never open and never focused by default -- it is a SHORTCUT offered
//    alongside 等待授权, never a gate that replaces it. The elderly viewer's
//    device is unaffected: it cannot type a password, nobody can reach it to
//    try, and it is never shown anything but 等待授权 -- the silent-
//    registration + remote-approval path (§7.3) still exists underneath,
//    unweakened, for exactly that device (and PLAN_CAMERA_MEDIA.md §4 S3's
//    "直连即凭证" still skips even that when the device's own egress matches
//    home's). A password session can also approve pending devices from right
//    here (DeviceApprovalPanel, gated on can_approve_devices), so the person
//    who types it never has to leave this dialog either.

// Rung 0 is go2rtc passthrough, rung 1 is go2rtc's adaptive-transcode WHEP
// endpoint (formerly served by the now-retired camd service, folded into
// go2rtc -- see apps/go2rtc/FORK.md). Both are same-origin now, so there is
// nothing to configure and nothing environment-specific left in this file --
// the upstream addresses live in server configuration, where the browser
// cannot see them.
const SIGNAL_URL_RUNG0_BASE = "/api/v1/camera/signal?rung=0";
const SIGNAL_URL_RUNG1 = "/api/v1/camera/signal?rung=1";
const ACCESS_PROBE_URL = "/api/v1/camera/access";

/**
 * PLAN_CAMERA_QUALITY.md §2: the route re-validates `quality` against its own
 * server-side allowlist independently (app/api/v1/camera/signal/route.ts),
 * so building the query string from the typed CameraPreviewQuality union
 * here is belt-and-braces rather than the security boundary -- it just means
 * a typo would be a compile error in this file instead of a live 400
 * discovered by a viewer.
 */
function signalUrlRung0(quality: CameraPreviewQuality): string {
  return `${SIGNAL_URL_RUNG0_BASE}&quality=${quality}`;
}

// localStorage key for the remembered quality choice (PLAN_CAMERA_QUALITY.md
// §3's "初值从 localStorage[...] 读"), prefixed like the rest of this
// feature's client state so it can't collide with an unrelated key.
const QUALITY_STORAGE_KEY = "camera-preview-quality";
// PLAN_REF.MD §10①: separate from QUALITY_STORAGE_KEY on purpose -- see the
// one-time migration inside readStoredQuality below for why a single combined
// key cannot express "migrated once" and "the viewer's own later choice"
// at the same time.
const QUALITY_MIGRATION_1080_MARKER_KEY = "camera-preview-quality-migrated-1080";
const DEFAULT_PREVIEW_QUALITY: CameraPreviewQuality = "1080";
// Where a passthrough viewer goes when its browser turns out not to decode the
// camera's H.265 (the watchdog's bytes-without-frames retry below): the
// highest NVENC H.264 tier, the closest picture to the one it asked for.
const HEVC_FALLBACK_QUALITY: CameraPreviewQuality = "1080";

// PLAN_GO2RTC.md §7.8: a browser this session already knows cannot receive
// H.265 over WebRTC at all (camera-quality-selector.tsx's passthroughDisabledReason
// disables the pill for exactly this reason). The elderly-facing register
// this reads in ("这台设备还不能查看摄像头。不需要做任何操作。",
// domain/camera/day-narrative-presentation.ts) states the fact and the
// remedy in one sentence, and does not presuppose an automatic switch just
// happened -- it stays true whether the viewer's stored preference needed
// correcting (see readStoredQuality below) or they were already on a
// working tier and are simply looking at the row for the first time.
const PASSTHROUGH_UNAVAILABLE_REASON = "这台设备的浏览器暂时打不开原画·直通不转码，请选择其他画质。";

function isPreviewQuality(value: unknown): value is CameraPreviewQuality {
  return typeof value === "string" && (CAMERA_PREVIEW_QUALITIES as readonly string[]).includes(value);
}

/**
 * "读不到或不认识就用默认档" (PLAN_CAMERA_QUALITY.md §3), extended by §7.8:
 * a stored "passthrough" preference from before this device was known to be
 * unable to negotiate it (a browser update, a different profile, or simply
 * the first time this capability was ever checked) is corrected the same
 * way an unrecognised value already is -- fall back to the default rather
 * than let the viewer land on a tier this component is about to render as
 * disabled. Read once, via useState's lazy initializer below, rather than
 * in an effect -- an effect would render the default for one frame and then
 * jump, which is exactly the flash this control is supposed to avoid
 * drawing attention to (§3's "不能长得像必须先做的一步").
 *
 * PLAN_REF.MD §10① (task #5, 2026-09-10): the default moved from "720" to
 * "1080", but an explicitly-stored "720" is a legal value on its own terms
 * (someone may have picked it on purpose) -- changing DEFAULT_PREVIEW_QUALITY
 * alone does nothing for a device that already has "720" sitting in
 * localStorage from before this change, and the user asked for those devices
 * to be moved to 1080p once. "Once" is the entire difficulty: without a
 * marker separate from the value itself, EVERY load would see "720", have no
 * way to tell "the old default, never touched" apart from "chosen again on
 * purpose after the migration already ran", and re-migrate it back to 1080p
 * forever -- a viewer who deliberately picks 720p (e.g. for a slow link)
 * would find their choice silently reverted on every reload, which is a
 * worse bug than the one being fixed here.
 *
 * QUALITY_MIGRATION_1080_MARKER_KEY is set on the FIRST read this function
 * ever performs after this code shipped, regardless of what was stored --
 * that is what makes it correctly distinguish the two cases above: a legacy
 * "720" is only ever seen with the marker still unset (the very first read),
 * so the rewrite-to-1080p branch below can never fire again after that,
 * whether the device was migrated just now or never had "720" stored at all.
 */
// The 连接线路 choice, remembered per device like the quality pick
// (stored-connection-route.ts, shared with the timeline's day session).
const readStoredRoute = readStoredConnectionRoute;

function readStoredQuality(passthroughUsable: boolean): CameraPreviewQuality {
  if (typeof window === "undefined") return DEFAULT_PREVIEW_QUALITY; // SSR has no localStorage
  try {
    const stored = window.localStorage.getItem(QUALITY_STORAGE_KEY);
    const alreadyMigrated = window.localStorage.getItem(QUALITY_MIGRATION_1080_MARKER_KEY) === "1";
    if (!alreadyMigrated) {
      window.localStorage.setItem(QUALITY_MIGRATION_1080_MARKER_KEY, "1");
      if (stored === "720") {
        // Rewrite the stored value itself, not just the value this call
        // returns -- otherwise the NEXT load would see alreadyMigrated=true,
        // skip this branch, fall through to the plain read below, and find
        // "720" still sitting there unchanged, undoing the migration on its
        // very first reload.
        window.localStorage.setItem(QUALITY_STORAGE_KEY, "1080");
        return "1080";
      }
    }
    if (!isPreviewQuality(stored)) return DEFAULT_PREVIEW_QUALITY;
    if (stored === "passthrough" && !passthroughUsable) return DEFAULT_PREVIEW_QUALITY;
    return stored;
  } catch {
    // Safari private browsing throws on ACCESS, not just on write -- still
    // exactly the "读不到" case the plan already names, not a new failure
    // mode worth its own state.
    return DEFAULT_PREVIEW_QUALITY;
  }
}

// How often to sample getStats() while on 档0, and how many samples to keep
// in the rolling window handed to evaluateRungSelection. 2s matches
// DEFAULT_RUNG_SELECTION_CONFIG.minSamples=3 to reach a first possible
// decision (2 real intervals = "sustained") within about 4-6s of degraded
// video -- fast enough to matter for a live preview, slow enough that
// getStats() itself is not a meaningful load.
const STATS_POLL_INTERVAL_MS = 2_000;
const STATS_WINDOW_MAX_SAMPLES = 4;

// How long to wait for 档1 to produce a track before giving up on this
// escalation attempt and staying on 档0. Escalation is make-before-break: a
// 档1 connection that never arrives must never blank a working 档0 picture,
// so this bounds the ATTEMPT, not a fallback to a black screen.
const ESCALATION_TIMEOUT_MS = 8_000;

// The first-frame watchdog samples on the same tick as rung selection; its own
// budget (5s, justified against the measured 30-rep distribution in
// domain/camera/first-frame-watchdog.ts) does the deciding.
const FIRST_FRAME_WINDOW_MAX_SAMPLES = 6;

// PLAN_REF.MD §3 (task #9). Team-lead review, 2026-09-10: a quick app-switch
// or notification-shade pull produces a hidden->visible cycle in well under a
// second, and tearing the PeerConnection down for that -- only to rebuild it
// a moment later -- is pure churn on a phone. This is a judgment call, not a
// measurement, sized against the same precedent the review pointed at:
// E:\JETB\pythons\agricuture's frontend/mobile-web/src/webrtc/
// transport-recovery.ts (a pure reducer this file does not adopt wholesale --
// see the visibilitychange effect's own comment) uses DISCONNECTED_GRACE_MS
// = 8_000 for the same "was this a real disconnect or a blip" question.
const HIDDEN_TEARDOWN_GRACE_MS = 8_000;

// PLAN_CAMERA_MEDIA.md §4 S4: the previous version of this state collapsed
// every non-happy outcome into a single sentence on screen and left nothing
// behind it -- no status code, no reason, no console output at all. The
// first-frame watchdog (domain/camera/first-frame-watchdog.ts) already
// distinguishes "delivered but undecodable" from "never sent"; that verdict
// used to be computed and then thrown away. PreviewDiagnostics is what keeps
// it, plus the HTTP facts (status code, X-Request-Id) from whichever probe or
// signalling call produced the failure, so a person reading the console (or
// the observability feed) can tell these cases apart. None of this reaches
// the screen -- see the `simpleOverlay` map and CameraPasswordPrompt below,
// neither of which ever renders PreviewDiagnostics.
type WatchdogFailureReason = "bytes-without-frames" | "no-bytes";

/**
 * Which code path produced a non-playing state. Distinct from
 * WatchdogFailureReason: this says WHERE the failure was detected (probe,
 * signalling, watchdog, stall-recovery), the reason field says WHAT the
 * watchdog concluded when that is where it came from.
 */
type PreviewCause =
  | "awaiting-approval"
  | "revoked"
  | "probe-network-error"
  | "probe-unexpected-status"
  | "signal-rejected"
  | "signal-error"
  | "watchdog"
  | "stall-reconnect-exhausted";

type PreviewDiagnostics = {
  readonly cause: PreviewCause;
  readonly httpStatus: number | null;
  readonly requestId: string | null;
  readonly watchdogReason: WatchdogFailureReason | null;
};

type PreviewState =
  | { readonly status: "probing" }
  | { readonly status: "connecting" }
  | { readonly status: "playing" }
  /**
   * PLAN_CAM_NEXT.md WP-6: a quality change is in flight and the NEW
   * producer's first real frame has not arrived yet. `targetQuality` is what
   * the elder-facing "正在切换到…" sentence names (CAMERA_QUALITY_SWITCH_LABEL)
   * -- distinct from `quality` state (which already flipped to the pick the
   * moment the viewer clicked, PLAN_CAMERA_QUALITY.md §3's "初值从
   * localStorage[...] 读" persistence semantics) because this field only
   * exists to drive the sentence, not the selector's own highlighted pill.
   * Carries no PreviewDiagnostics: leaving this state is never a failure
   * outcome by itself (see connectRung0's catch branch for what a genuine
   * failure transitions to instead).
   */
  | { readonly status: "switching"; readonly targetQuality: CameraPreviewQuality }
  /** Registered, waiting for the user to approve remotely. Never a prompt. */
  | { readonly status: "awaiting-approval"; readonly diagnostics: PreviewDiagnostics }
  /** The user took this device's access away. */
  | { readonly status: "revoked"; readonly diagnostics: PreviewDiagnostics }
  /** Authorized, but the camera service itself is not answering. */
  | { readonly status: "unavailable"; readonly diagnostics: PreviewDiagnostics };

type PreviewStatus = PreviewState["status"];

function extractInboundVideoStatsSample(report: RTCStatsReport, atMs: number): RungStatsSample | null {
  for (const stat of report.values()) {
    const candidate = stat as RTCStats & { kind?: string; mediaType?: string; packetsLost?: number; packetsReceived?: number; framesDropped?: number };
    if (candidate.type !== "inbound-rtp") continue;
    if (candidate.kind !== "video" && candidate.mediaType !== "video") continue;
    if (typeof candidate.packetsLost !== "number" || typeof candidate.packetsReceived !== "number") continue;
    return { atMs, packetsLost: candidate.packetsLost, packetsReceived: candidate.packetsReceived, framesDropped: candidate.framesDropped ?? 0 };
  }
  return null;
}

function extractFirstFrameSample(report: RTCStatsReport, atMs: number): FirstFrameSample | null {
  for (const stat of report.values()) {
    const candidate = stat as RTCStats & { kind?: string; mediaType?: string; bytesReceived?: number; framesDecoded?: number };
    if (candidate.type !== "inbound-rtp") continue;
    if (candidate.kind !== "video" && candidate.mediaType !== "video") continue;
    if (typeof candidate.bytesReceived !== "number") continue;
    return { atMs, bytesReceived: candidate.bytesReceived, framesDecoded: candidate.framesDecoded ?? 0 };
  }
  return null;
}

// Debug-facing prose for emitPreviewDiagnostics's six status values -- §0's
// boundary again: this text is technical vocabulary on purpose, and reaches
// only the observability panel's log (never simpleOverlay/CameraPasswordPrompt,
// the elder-facing surfaces below, which have their own, independent copy).
const DIAGNOSTIC_MESSAGE: Record<Exclude<PreviewStatus, "probing" | "connecting" | "playing" | "switching"> | "retrying-without-hevc" | "retrying-after-no-bytes", string> = {
  "awaiting-approval": "设备等待远程授权",
  revoked: "设备授权已被撤销",
  unavailable: "摄像头连接不可用",
  "retrying-without-hevc": "检测到 bytes-without-frames，关闭 HEVC 后重试",
  "retrying-after-no-bytes": "检测到 no-bytes，复用 ICE 会话重试一次（可能触发服务端降级）",
};

/**
 * The one place a non-playing state's diagnostics get written down. Always a
 * single object argument, never string interpolation, so the fields stay
 * inspectable and filterable in the browser console rather than flattened
 * into unparseable prose. Only "unavailable" -- a genuine failure -- is also
 * forwarded to the existing observability channel; "awaiting-approval" and
 * "revoked" are both the system working as designed (§7.3's approval flow,
 * or the user deliberately taking a device's access away), not something an
 * operator should be paged about.
 *
 * PLAN_REF.MD §7.2 points 1/4: also the single interception point for the
 * observability panel's debug log -- every one of this function's six status
 * values already maps 1:1 onto a CameraDebugEventKind (retrying-without-hevc/
 * retrying-after-no-bytes ARE this file's own reconnect-after-failure
 * branches; awaiting-approval/revoked/unavailable are the connection-shape
 * transitions §7.2 point 1 asks for). Recording here, once, is what keeps
 * every one of those transitions in the panel without a second call site
 * added per branch below.
 */
function emitPreviewDiagnostics(
  status: Exclude<PreviewStatus, "probing" | "connecting" | "playing" | "switching"> | "retrying-without-hevc" | "retrying-after-no-bytes",
  diagnostics: PreviewDiagnostics,
  elapsedMs: number,
): void {
  console.warn("[camera-live-preview]", { status, ...diagnostics });
  recordCameraDebugEvent(Date.now(), status, DIAGNOSTIC_MESSAGE[status], {
    cause: diagnostics.cause,
    httpStatus: diagnostics.httpStatus,
    requestId: diagnostics.requestId,
    watchdogReason: diagnostics.watchdogReason,
    elapsedMs: Math.round(elapsedMs),
  });
  if (status === "unavailable") {
    reportBrowserObservation("client_error", "stream", Math.min(60_000, Math.max(0, Math.round(elapsedMs))));
  }
}

/**
 * LiveWhepSession.connect() throws LiveWhepNegotiationError when the WHEP
 * endpoint answered and said no -- that carries a real status code and
 * X-Request-Id. Every other way negotiation can fail (network unreachable,
 * ICE gathering timed out, an empty answer body) has neither, and is worth
 * telling apart from a signalling rejection for the same reason
 * first-frame-watchdog.ts tells "bytes-without-frames" apart from "no-bytes":
 * different fault, different remedy.
 */
function negotiationDiagnostics(error: unknown): PreviewDiagnostics {
  if (error instanceof LiveWhepNegotiationError) {
    return { cause: "signal-rejected", httpStatus: error.httpStatus, requestId: error.requestId, watchdogReason: null };
  }
  return { cause: "signal-error", httpStatus: null, requestId: null, watchdogReason: null };
}

/**
 * Live preview for the camera detail view. Opens no connection until `active`
 * is true (PLAN_CAMERA.md §1.1's "点开卡片才起预览") and tears the session
 * down for real whenever `active` goes false, the tab is hidden, or the page
 * is navigated away from.
 *
 * `reducedMotion` (PLAN_REF.MD §12.1/§12.4, 2026-09-10): resolved by
 * dashboard-overview.tsx's `useReducedMotion() ?? false` and passed straight
 * through -- this component sits inside that tree's own `<MotionConfig
 * reducedMotion="user">`, so calling the hook again here would be a second,
 * redundant source of truth (energy-domain-card.tsx's own comment gives the
 * same reasoning). Defaults to false so this component still type-checks and
 * still animates (rather than silently going motion-dead) for any future
 * caller that does not thread the prop through.
 */
export function CameraLivePreview({ active, reducedMotion = false, approvalPortalTarget = null }: { active: boolean; reducedMotion?: boolean; approvalPortalTarget?: HTMLElement | null }) {
  const videoRef = React.useRef<HTMLVideoElement>(null);
  // Fullscreen target (PLAN_GO2RTC.md §7.5 F6): the video's own visual
  // container, not the <video> element itself and not this component's
  // outer wrapper -- fullscreening the container keeps the poster/overlay
  // status text (both absolutely positioned inside it) layered correctly,
  // and fullscreening exactly this element (rather than everything this
  // component renders) is what naturally hides the quality selector and
  // device-approval panel while fullscreen, matching how a live video
  // player is expected to behave. See useCameraFullscreen's own doc comment
  // for why this hook never touches any of the WebRTC session state below.
  const fullscreenContainerRef = React.useRef<HTMLDivElement>(null);
  const fullscreen = useCameraFullscreen(fullscreenContainerRef, videoRef);
  const sessionRef = React.useRef<LiveWhepSession | null>(null);
  const statsPollRef = React.useRef<number | null>(null);
  // Which connection attempt (generationRef value) the running stats poll and
  // first-frame watchdog belong to. connectRung0 asks for polling twice --
  // from onTrack and again once connect() resolves -- and the second ask must
  // not restart the watchdog the first one already armed.
  const statsPollGenerationRef = React.useRef<number | null>(null);
  const statsWindowRef = React.useRef<RungStatsSample[]>([]);
  const firstFrameWindowRef = React.useRef<FirstFrameSample[]>([]);
  const escalationAttemptedRef = React.useRef(false);
  // PLAN_CAMERA_MEDIA.md §4 S2: filled from the access probe's ice_servers
  // (empty when TURN is not configured, or when the probe never got that
  // far), and handed to BOTH rungs.
  //
  // It used to go to 档1 only, on the stated grounds that "档0 stays LAN-only
  // by design". That was measured false on 2026-09-09: a real browser off the
  // home LAN negotiated 档0 successfully (201, answer applied, four remote
  // candidates including a public srflx one) and then failed, because its own
  // RTCPeerConnection had been built with `iceServers: []` and could therefore
  // only offer host candidates on the viewer's own LAN -- addresses the camera
  // host has no route to. 档0 is not the LAN rung, it is the ONLY rung that is
  // deployed (nothing listens on camd's port), so denying it a relay denied
  // every remote viewer a picture.
  const iceServersRef = React.useRef<RTCIceServer[]>([]);
  // PLAN_GO2RTC.md §7.2 row 3's downgrade decision (server/services/
  // camera-go2rtc-ice.ts) is keyed on X-Camera-Session-ID and evaluated at the
  // START of the NEXT signal request for that same id -- so that request has
  // to actually happen, carrying the SAME id, for the decision to ever run
  // at all. LiveWhepSession.connect() used to mint a brand-new random id on
  // every single call (live-whep-session.ts's randomSessionId()), which made
  // every retry within this component look like a new session to the server
  // and left the downgrade permanently unreachable. A ref that is generated
  // ONCE per mount and threaded into every rung 0 connect() call is what
  // makes "automatic retry within one viewing session" and "the server's own
  // session key" the same thing -- while still resetting to a fresh id in
  // stop() (below), which is this component's own definition of a genuinely
  // new viewing session (§7.2 row 3: "下次连接仍默认打洞优先").
  //
  // Lazily assigned rather than `useRef(randomSessionId())` for the same
  // reason qualityRef's own comment gives: useRef's argument is evaluated on
  // every render even though only the first call's value is kept, so a bare
  // call would mint a UUID and throw it away on every re-render.
  const iceSessionIdRef = React.useRef<string | null>(null);
  if (iceSessionIdRef.current === null) iceSessionIdRef.current = randomSessionId();
  // Bumped by stop() so an in-flight async continuation can detect it has been
  // superseded -- the same generation-fencing idea go2rtc's own WHEP server
  // uses server-side (apps/go2rtc/internal/webrtc/whep.go, ported from the
  // now-retired camd's server.go), applied here.
  const generationRef = React.useRef(0);
  // True once a probe in this instance landed in awaiting-approval/revoked. The
  // next allowed probe then announces camera-access-granted so the recordings
  // timeline (which already read a 401) re-reads -- user's report: 「没权限-填写-
  // 有权限-开始直播但是录像始终没权限，得退出重新进才行」.
  // An allowed probe whose body says issued_session: true also announces: that
  // probe just silently registered a newly approved device and wrote its
  // session cookie, and the timeline's recordings read is fired in parallel
  // with it -- on a device's first open after approval that read races ahead
  // of the cookie, gets a 401, and the timeline was hidden until the dialog
  // was reopened (real E2E trace, camera-device-management.spec.ts). Ordinary
  // already-authorized opens get no issued_session and announce nothing.
  const accessWasDeniedRef = React.useRef(false);
  // PLAN_REF.MD §3 (task #9), both for the visibilitychange effect's grace
  // window -- see that effect's own comment for how these two are read
  // together to gate a lock-screen resume without reconnecting on every
  // blip.
  const hiddenTeardownTimerRef = React.useRef<number | null>(null);
  const hiddenAtGenerationRef = React.useRef(0);
  const reconnectAttemptedRef = React.useRef(false);
  // True whenever the NEXT connectRung0() attempt should not offer H.265 --
  // for two different reasons that share this one flag because they have the
  // same effect on the offer:
  //  1. Set by connectRung0 itself, unconditionally, for every quality tier
  //     but passthrough (PLAN_CAMERA_QUALITY.md §3): those tiers are go2rtc
  //     transcode-only producers (deploy/camera-go2rtc/go2rtc.yaml.example's
  //     cam158_1080/720/480) with no H.265 output to ask for in the first
  //     place.
  //  2. Set once by the watchdog, after a "bytes-without-frames" verdict on
  //     passthrough: this viewer's browser advertised a codec it cannot
  //     actually decode. See hideHevcFromOffer in live-whep-session.ts for why
  //     that is a real state and not a contradiction. Retried at most once
  //     per mount (case 2 only -- case 1 has nothing left to retry into),
  //     because a second bytes-without-frames after H.265 is already off the
  //     table is a different fault and pretending otherwise would loop
  //     forever.
  // Reset to false by stop() and by a quality change (PLAN_CAMERA_QUALITY.md
  // §3's literal reset step) -- a fresh attempt gets a fresh single-retry
  // budget.
  const hevcExcludedRef = React.useRef(false);
  // Same one-shot-retry shape as hevcExcludedRef, for the watchdog's OTHER
  // failure reason. A "no-bytes" verdict used to go straight to stop()/
  // unavailable -- which meant the connection this component just watched
  // fail never triggered a second signal request, and PLAN_GO2RTC.md §7.2
  // row 3's server-side downgrade decision (evaluated at the START of the
  // next request for this session, server/services/camera-go2rtc-ice.ts)
  // never got a next request to run on. Reconnecting once, reusing
  // iceSessionIdRef (above) unchanged, is what lets the server actually see
  // that the previous attempt failed to punch through and re-signal with
  // COTURN. A second "no-bytes" after this budget is spent is reported
  // honestly instead of retried again -- if a relay-eligible reconnect still
  // gets no bytes, retrying a third time would not fix a fault that is not
  // ICE-shaped at all (e.g. the camera or go2rtc itself is down), and would
  // turn a bounded retry into a loop.
  // Reset to false by stop() and by a quality change, same as hevcExcludedRef.
  const transportRetryAttemptedRef = React.useRef(false);
  // PLAN_CAMERA_QUALITY.md §3: which rung0 stream tier the next connectRung0()
  // should ask for. A ref, not read from `quality` state directly inside
  // connectRung0's closure, for the same reason generationRef/iceServersRef
  // are refs -- connectRung0 is itself a dependency of other callbacks
  // (startStatsPolling, the mount effect), and letting IT change identity
  // every time the user picks a different quality would re-run those
  // effects/callbacks for a reason that has nothing to do with what they
  // actually watch for (mount/unmount, stall recovery). changeQuality below
  // is the only place that writes both this ref and the `quality` state, in
  // the same call, so they never drift apart.
  // Starts at the module default and is corrected to the real localStorage
  // read below, in the `quality` state's own lazy initializer, rather than
  // calling readStoredQuality() again here -- React re-evaluates a
  // useRef(...) call's ARGUMENT on every render even though it only uses it
  // once, so doing the (try/catch, localStorage-touching) read twice would
  // mean paying for a wasted read on every re-render this component makes.
  const qualityRef = React.useRef<CameraPreviewQuality>(DEFAULT_PREVIEW_QUALITY);
  // PLAN_CAM_NEXT.md WP-6: true from the moment changeQuality kicks off a
  // reconnect until the NEW producer's first real frame is confirmed. A ref,
  // not derived from `state.status === "switching"` inside connectRung0's
  // onTrack callback, for the same reason every other flag connectRung0 reads
  // is a ref rather than closed-over state -- connectRung0 is memoized with a
  // stable identity ([elapsedSinceAttemptStart] only) and does not re-create
  // per render, so a closed-over `state` would be whatever it was the render
  // connectRung0 was LAST created in, not the current value.
  //
  // Read by the onTrack callback (skip the immediate "playing" transition
  // while true) and by the <video> element's onLoadedData handler (perform
  // the transition once true AND a real frame has actually arrived). Reset to
  // false by: this same onLoadedData handler once it fires; stop() (whatever
  // this attempt was doing, it is being torn down for real); and connectRung0's
  // own catch branch (a negotiation failure ends this switch attempt with a
  // genuine "unavailable", not a still-pending switch) -- every path that can
  // end a switch attempt without going through onLoadedData resets this, so a
  // later, UNRELATED connection can never inherit a stale `true` and get
  // stuck waiting for a loadeddata event that has nothing to do with it.
  const awaitingSwitchFrameRef = React.useRef(false);
  // Wall-clock start of the current preview attempt (performance.now()), used
  // only to give reportBrowserObservation's required value a real number --
  // see emitPreviewDiagnostics. Reset each time `active` turns this preview on.
  const attemptStartedAtRef = React.useRef(0);
  // True from the moment a (non-switch) connection's track arrives until its
  // first frame is confirmed decoded. The track event fires as soon as the
  // answer is applied -- long before ICE/DTLS finish and the next keyframe
  // arrives -- and "playing" used to be set right there, which removed the
  // overlay and left the viewer in front of a silent black rectangle for the
  // whole wait (and through the watchdog's own automatic retries). Now either
  // of two independent frame signals ends it: the <video> element's
  // loadeddata (handleVideoLoadedData) or getStats() reporting
  // framesDecoded > 0 (startStatsPolling's tick), whichever lands first.
  // Reset by stop(); set again by every connectRung0() track.
  const awaitingFirstFrameRef = React.useRef(false);
  const [state, setState] = React.useState<PreviewState>({ status: "probing" });
  const sound = useLiveSound(videoRef, state.status === "playing");
  // What the loading overlay says underneath its headline -- see
  // domain/camera/media-loading-status.ts. `startedAt` (Date.now()) drives
  // the seconds-waited counter: reset when a genuinely new attempt starts
  // (activation, lock-screen resume, password login, quality switch), NOT on
  // the automatic retries, whose whole cost is exactly what the counter is
  // meant to show.
  const [loading, setLoading] = React.useState<{ step: LiveConnectStep; retry: LiveRetryReason | null; startedAt: number }>(() => ({ step: "checking-access", retry: null, startedAt: Date.now() }));
  const beginLoading = React.useCallback(() => setLoading({ step: "checking-access", retry: null, startedAt: Date.now() }), []);
  const markRetry = React.useCallback((retry: LiveRetryReason) => setLoading((current) => ({ ...current, step: "preparing-network", retry })), []);
  // PLAN_GO2RTC.md §7.8: a per-tab, unchanging browser fact (RTCRtpReceiver.
  // getCapabilities is synchronous, no network, and does not vary within one
  // page's lifetime), read exactly once via useState's lazy initializer --
  // the same one-read idiom `quality` below already uses, not an effect
  // (which would render the passthrough pill as enabled for one frame and
  // then disable it, the exact flash PLAN_CAMERA_QUALITY.md §3 says this
  // control must avoid). `null` (capability query unavailable) counts as
  // usable -- fail-open, matching hevc-receive-capability.ts's own posture.
  const [hevcReceiveSupported] = React.useState<boolean | null>(() => browserSupportsH265Receive());
  const passthroughUsable = hevcReceiveSupported !== false;
  // Render-facing copy of qualityRef.current, for the selector below (React
  // state, unlike a ref, is what actually triggers a re-render when the
  // selected pill changes). The lazy initializer runs exactly once, so this
  // is also the ONE place readStoredQuality() actually runs -- and it
  // back-fills qualityRef synchronously in the same pass, so the two never
  // observe different values even on this very first render. Every write
  // after mount goes through changeQuality, which updates both together.
  const [quality, setQuality] = React.useState<CameraPreviewQuality>(() => {
    const initial = readStoredQuality(passthroughUsable);
    qualityRef.current = initial;
    return initial;
  });
  // Same state-plus-ref pairing as quality/qualityRef, for the same reason:
  // connectRung0 reads the ref so its identity never changes with the pick.
  const routeRef = React.useRef<CameraConnectionRoute>("auto");
  const [route, setRoute] = React.useState<CameraConnectionRoute>(() => {
    const initial = readStoredRoute();
    routeRef.current = initial;
    return initial;
  });
  // Mirrors the most recent access probe's can_approve_devices field
  // (contracts/camera-access.ts requires it on both the allowed and denied
  // response shapes). Deliberately NOT part of PreviewState: a password
  // session's own probe usually resolves "allowed" (evaluateDeviceAccess's
  // hasPasswordSession branch short-circuits to allow), so DeviceApprovalPanel
  // has to be able to render beside a *playing* video, not only inside the
  // awaiting-approval overlay.
  const [canApproveDevices, setCanApproveDevices] = React.useState(false);

  const elapsedSinceAttemptStart = React.useCallback(() => performance.now() - attemptStartedAtRef.current, []);

  const stopStatsPolling = React.useCallback(() => {
    if (statsPollRef.current !== null) { window.clearInterval(statsPollRef.current); statsPollRef.current = null; }
    statsPollGenerationRef.current = null;
    statsWindowRef.current = [];
    firstFrameWindowRef.current = [];
  }, []);

  /**
   * `preserveIceSession` (PLAN_REF.MD §10②, task #9, 2026-09-10): a lock-
   * screen hide/show is the viewer's SAME viewing session -- they never left,
   * the OS just killed the PeerConnection while the screen was off -- and the
   * visibilitychange effect below passes `true` for exactly that call. Every
   * OTHER caller (the `active`-driven mount effect's cleanup and its `!active`
   * branch, handleStall's exhausted-retry branch, `pagehide`) means a
   * genuinely new future session -- the viewer collapsed the card, navigated
   * away, or this component is unmounting -- and keeps minting a fresh id,
   * unchanged from before this option existed.
   *
   * hevcExcludedRef/transportRetryAttemptedRef are NOT covered by this option
   * -- they are reset unconditionally below, lock-screen resume included.
   * See the visibilitychange effect's own comment for why that is the
   * correct call and not an oversight: those two are one-shot budgets scoped
   * to a single connection ATTEMPT (already reset on every ordinary stop()
   * and on every quality change), not to the SESSION iceSessionIdRef tracks,
   * and a resumed connection is a brand new attempt -- new PeerConnection,
   * new negotiation -- that has not spent either retry yet.
   */
  const stop = React.useCallback((options?: { preserveIceSession?: boolean }) => {
    stopStatsPolling();
    escalationAttemptedRef.current = false;
    generationRef.current += 1;
    reconnectAttemptedRef.current = false;
    hevcExcludedRef.current = false;
    transportRetryAttemptedRef.current = false;
    // WP-6: whatever this attempt was doing -- mid-switch or not -- it is
    // being torn down for real here, so no future onLoadedData event has
    // anything left to complete. Without this reset, a stale `true` left over
    // from an abandoned switch would make the NEXT, unrelated connection's
    // onTrack callback wait forever for a loadeddata event tied to nothing.
    awaitingSwitchFrameRef.current = false;
    awaitingFirstFrameRef.current = false;
    sessionRef.current?.close();
    sessionRef.current = null;
    if (videoRef.current) videoRef.current.srcObject = null;
    // Do not carry a short-lived TURN credential past the session that fetched
    // it; the next probe issues its own.
    iceServersRef.current = [];
    if (options?.preserveIceSession) return;
    // A fresh id for the NEXT viewing session -- this is this component's own
    // definition of "next connection" for PLAN_GO2RTC.md §7.2 row 3's "下次
    // 连接仍默认打洞优先": stop() runs when `active` goes false (the viewer
    // collapsed the preview) or this component unmounts, either of which
    // ends the session the server-side downgrade decision was scoped to.
    // Deliberately NOT reset by the in-session retry branches below (the
    // hevc retry and the no-bytes retry both bypass stop() and manage their
    // own subset of state) -- those need iceSessionIdRef to stay THE SAME so
    // the server can see the failure that led to the retry. Also not reset
    // when preserveIceSession is set (see this function's own doc comment
    // above) -- a lock-screen resume is the same case for the same reason.
    iceSessionIdRef.current = randomSessionId();
  }, [stopStatsPolling]);

  /**
   * The one transition into "playing" for a non-switch connection: called by
   * whichever frame signal lands first (see awaitingFirstFrameRef). The
   * functional setState re-checks status at commit time, so a late signal
   * after a failure or teardown is a no-op rather than a spurious "playing".
   */
  const completeInitialFirstFrame = React.useCallback((via: "loadeddata" | "stats") => {
    if (!awaitingFirstFrameRef.current) return;
    awaitingFirstFrameRef.current = false;
    setState((current) => (current.status === "connecting" ? { status: "playing" } : current));
    // §7.2 point 1's operations feed: "playing" is the one connection-shape
    // transition emitPreviewDiagnostics never sees (it only ever runs for a
    // non-playing status), so it is recorded here, at the one place this
    // file transitions into it for a first connection.
    recordCameraDebugEvent(Date.now(), "playing", "开始播放（档0）", { quality: qualityRef.current, firstFrameVia: via });
  }, []);

  // Make-before-break: connect 档1 while 档0 is still live and on screen, and
  // swap over only once 档1 actually produces a track. A 档1 connection that is
  // slow, unreachable, or rejects the offer must never blank an already-working
  // 档0 picture -- it just means this viewing session stays on 档0 (转码器是兜底
  // 不是默认, §3.2). Attempted at most once per mount.
  const startEscalation = React.useCallback(() => {
    if (escalationAttemptedRef.current) return;
    escalationAttemptedRef.current = true;
    stopStatsPolling();
    const myGeneration = ++generationRef.current;
    const previousSession = sessionRef.current;

    void (async () => {
      let resolveTrack!: (stream: MediaStream) => void;
      const trackArrived = new Promise<MediaStream>((resolve) => { resolveTrack = resolve; });

      let session: LiveWhepSession;
      try {
        session = await LiveWhepSession.connect(
          SIGNAL_URL_RUNG1,
          (stream) => resolveTrack(stream),
          () => {
            // 档1 diagnostics are not surfaced: the viewer is still watching a
            // live 档0 picture, and there is nothing actionable for them in a
            // background attempt failing.
          },
          iceServersRef.current,
          // PLAN_GO2RTC.md §7.1①/F2 follow-up: F2 made rung 1 process ICE
          // headers at all (it used to be camd, which understood none of
          // them). Before this fix, this call passed nothing past
          // iceServers, so excludeHevc/manualDirect/sessionId all fell to
          // LiveWhepSession.connect()'s own defaults -- in particular a
          // FRESH randomSessionId() on every escalation. That left the
          // server's downgrade decision (server/services/camera-go2rtc-
          // ice.ts, keyed on X-Camera-Session-ID) blind to this session's own
          // history: a viewer whose rung0 connection already proved this
          // network needs COTURN would still have their one-shot rung1
          // escalation try hole-punch-first -- with no retry loop behind it
          // (escalationAttemptedRef fires once per mount) to recover when
          // that predictably failed, most likely timing out back to rung0
          // instead of succeeding via relay. Same class of defect c815e91
          // fixed for rung0's own in-session retries; it never applied here
          // before because rung1 had no ICE injection to be blind to yet.
          //
          // hevcExcludedRef.current: this viewer's browser having already
          // proven (a rung0 bytes-without-frames verdict) that it cannot
          // decode H.265 is a fact about the BROWSER, not about which rung
          // is negotiating -- carrying it into the escalation offer is a
          // pure hedge either way: the nvenc stream may already be H.264
          // (deploy/camera-go2rtc/go2rtc.yaml.example's cam158_nvenc
          // recommends exactly that), in which case this changes nothing,
          // or it is H.265, in which case this avoids reproducing on rung1
          // the exact undecodable-black-screen bug hideHevcFromOffer exists
          // to prevent on rung0.
          //
          // routeRef.current: the viewer's 连接线路 choice applies to the
          // escalation exactly as to rung 0 -- the browser-side ICE config
          // follows it, and the server's own session state (keyed on the
          // same iceSessionIdRef) already holds it from rung 0's request.
          hevcExcludedRef.current,
          routeRef.current,
          iceSessionIdRef.current!,
        );
      } catch {
        return; // negotiation failed outright -- stay on 档0
      }
      if (generationRef.current !== myGeneration) { session.close(); return; }

      const stream = await new Promise<MediaStream | null>((resolve) => {
        let settled = false;
        const timer = window.setTimeout(() => { if (!settled) { settled = true; resolve(null); } }, ESCALATION_TIMEOUT_MS);
        void trackArrived.then((s) => { if (!settled) { settled = true; window.clearTimeout(timer); resolve(s); } });
      });
      if (generationRef.current !== myGeneration) { session.close(); return; }
      if (!stream) { session.close(); return; }

      if (videoRef.current) videoRef.current.srcObject = stream;
      sessionRef.current = session;
      previousSession?.close();
    })();
  }, [stopStatsPolling]);

  // connectRung0 -> startStatsPolling -> handleStall -> connectRung0 is a real
  // cycle in this control flow, so the ref breaks it without an effect.
  const startStatsPollingRef = React.useRef<() => void>(() => {});

  const connectRung0 = React.useCallback(() => {
    const myGeneration = generationRef.current;
    // go2rtc's three transcode-only tiers (deploy/camera-go2rtc/
    // go2rtc.yaml.example's cam158_1080/720/480) each have exactly one
    // producer, and it is H.264 -- there is no H.265 alternative to fall
    // back FROM, so the watchdog's "retry without HEVC" branch below could
    // never accomplish anything on them. Marking HEVC excluded here,
    // unconditionally, for every tier but passthrough is what stops that
    // branch from reconnecting one of these tiers in a loop: without this,
    // a genuine bytes-without-frames failure on (say) the 480p tier would
    // find hevcExcludedRef.current permanently false (nothing here would
    // ever flip it) and retry on every stats-poll tick with nothing left to
    // fix.
    if (qualityRef.current !== "passthrough") hevcExcludedRef.current = true;
    void (async () => {
      let session: LiveWhepSession;
      try {
        session = await LiveWhepSession.connect(
          signalUrlRung0(qualityRef.current),
          (stream) => {
            if (generationRef.current !== myGeneration) return;
            if (videoRef.current && videoRef.current.srcObject !== stream) videoRef.current.srcObject = stream;
            startStatsPollingRef.current();
            // PLAN_CAM_NEXT.md WP-6: a track existing is NOT the same fact as
            // a decoded frame existing -- BUG-2's whole premise
            // (PLAN_ENCODER_REBUILD.MD) is that a cold-started producer can
            // take up to one full GOP (measured 1.9~2.7s, ceiling 4s) to emit
            // its next keyframe, and this callback fires as soon as
            // negotiation completes, long before that. If this attempt is a
            // quality switch, leave `state` exactly as "switching" -- the
            // <video> element's own onLoadedData handler below is the only
            // thing allowed to clear it, once a real frame has actually
            // arrived.
            if (awaitingSwitchFrameRef.current) {
              recordCameraDebugEvent(Date.now(), "playing", "画质切换：新连接已就绪，等待首帧", { quality: qualityRef.current });
              return;
            }
            // Same "a track is not a frame" fact, now for every connection,
            // not only a quality switch -- see awaitingFirstFrameRef.
            // completeInitialFirstFrame is what moves this to "playing".
            awaitingFirstFrameRef.current = true;
          },
          // The overlay's step line (domain/camera/media-loading-status.ts).
          (progress) => {
            if (generationRef.current !== myGeneration) return;
            setLoading((current) => {
              const step = advanceLiveConnectStep(current.step, progress);
              return step === current.step ? current : { ...current, step };
            });
          },
          iceServersRef.current,
          hevcExcludedRef.current,
          // The 连接线路 choice (routeRef). iceSessionIdRef.current is the
          // per-mount id described where it is declared above -- passed on
          // EVERY connectRung0() call, including the two in-session retries
          // below, so the server can tell them apart from a new session.
          routeRef.current,
          iceSessionIdRef.current!,
        );
      } catch (error) {
        // The proxy already distinguished the cases by status code before we
        // got here, so a failure at this point means the camera service is not
        // answering -- not that the viewer should go check their Wi-Fi. Which
        // status code and request id (if any) came back is exactly what used
        // to be discarded here.
        if (generationRef.current === myGeneration) {
          // WP-6: a failed negotiation ends whatever switch attempt this
          // was -- "unavailable" below is a genuine, terminal outcome, not a
          // still-pending switch, so nothing will ever fire the loadeddata
          // event this flag is waiting for. Left true, it would make the
          // NEXT successful connection (a manual retry, or another quality
          // pick) silently skip its own "playing" transition too.
          awaitingSwitchFrameRef.current = false;
          const diagnostics = negotiationDiagnostics(error);
          setState({ status: "unavailable", diagnostics });
          emitPreviewDiagnostics("unavailable", diagnostics, elapsedSinceAttemptStart());
        }
        return;
      }
      if (generationRef.current !== myGeneration) { session.close(); return; }
      sessionRef.current = session;
      // No CONNECT_TIMEOUT_MS here any more. Waiting out a fixed 8s and then
      // guessing is exactly what this rewrite removes: the first-frame
      // watchdog decides, on measured evidence, and says which failure it is.
      startStatsPollingRef.current();
    })();
  }, [elapsedSinceAttemptStart]);

  /**
   * Called from the quality selector rendered below. PLAN_CAMERA_QUALITY.md
   * §3's literal sequence: stop polling, close whatever session is live --
   * rung0 mid-negotiate or already playing, and, if escalation to 档1
   * already happened, rung1's session too, because the user just made an
   * explicit rung0 choice and 档1 has no notion of "quality" for this
   * control to defer to -- drop the frame, give the new attempt a fresh
   * single-retry HEVC budget, then reconnect.
   *
   * Bumping generationRef here is not one of the plan's literal steps, but it
   * is required by its "必须走 generationRef 围栏" sentence: without it, a
   * still-in-flight LiveWhepSession.connect() from an ABANDONED earlier
   * quality pick (the viewer clicked twice before the first negotiation
   * finished) could resolve later, pass the "generation matches" check with
   * the SAME number this new attempt would also capture, and overwrite this
   * selection's video with the wrong stream -- the exact race stop() and the
   * mount effect already guard against elsewhere in this file, here for two
   * connectRung0() calls in a row instead of one.
   *
   * Reconnecting only when a session was actually up or in flight
   * (connecting / playing / unavailable) is this file's own reading of a
   * case PLAN_CAMERA_QUALITY.md does not spell out: what to do when the
   * picker is touched before there is anything to restart. Forcing
   * "connecting" + connectRung0() while still "probing" would skip the
   * access probe that "connecting" implicitly depends on having already
   * passed; doing it while "awaiting-approval" or "revoked" would turn an
   * accurate status back into a misleading "摄像头暂时不可用" for a viewer
   * who is not authorized yet, or never will be this session. Those three
   * states just record the preference in qualityRef for whichever attempt
   * runs next -- connectRung0 already reads qualityRef.current fresh, so
   * there is nothing to kick off by hand. "unavailable" IS included, on
   * purpose: PLAN_CAMERA_QUALITY.md's whole premise is a viewer stuck on a
   * black passthrough picture, and the on-picture "切到标准" button
   * (suggestLowerQuality) is offered from exactly that state.
   */
  const changeQuality = React.useCallback((next: CameraPreviewQuality) => {
    if (next === qualityRef.current) return;
    // The disabled pill already makes this unreachable through the UI; the guard does not assume the caller is that pill.
    if (next === "passthrough" && !passthroughUsable) return;
    // PLAN_CAM_NEXT.md WP-6: a switch already in flight owns the only pending
    // connection attempt. The selector's own `busy` prop (set from
    // state.status === "switching" below) already makes a second click on the
    // ROW unreachable through the UI -- this is the same defense-in-depth this
    // function's other guards already practice, for a caller that is not that
    // row. Letting a second click through here would tear the in-flight
    // attempt down mid-GOP-wait and start a THIRD cold start on top of the
    // 2~4s the first one is already paying for -- exactly what disabling the
    // selector during "switching" exists to prevent.
    if (state.status === "switching") return;
    // §7.2 point 1: "画质切换…谁在什么时候做了什么" -- recorded before the
    // ref/state writes below so `from` still reads the pre-change value.
    recordCameraDebugEvent(Date.now(), "quality-change", `画质切换为 ${next}`, { from: qualityRef.current, to: next });
    qualityRef.current = next;
    setQuality(next);
    try {
      window.localStorage.setItem(QUALITY_STORAGE_KEY, next);
    } catch {
      // Best-effort only, same as readStoredQuality's own try/catch. Losing
      // the PERSISTED preference is not losing the live change: `next`
      // already applies to this session via qualityRef regardless.
    }

    if (state.status !== "connecting" && state.status !== "playing" && state.status !== "unavailable") return;

    stopStatsPolling();
    sessionRef.current?.close();
    sessionRef.current = null;
    if (videoRef.current) videoRef.current.srcObject = null;
    hevcExcludedRef.current = false;
    transportRetryAttemptedRef.current = false;
    generationRef.current += 1;
    // WP-6: the NEW producer this reconnect is about to cold-start pays the
    // same up-to-4s GOP wait BUG-2 measured (PLAN_ENCODER_REBUILD.MD) --
    // connectRung0's onTrack callback reads this flag to hold off the
    // "playing" transition until the <video> element's own onLoadedData
    // handler below confirms a real frame, not merely that the track exists.
    awaitingSwitchFrameRef.current = true;
    awaitingFirstFrameRef.current = false;
    setLoading({ step: "preparing-network", retry: null, startedAt: Date.now() });
    setState({ status: "switching", targetQuality: next });
    connectRung0();
  }, [state.status, stopStatsPolling, connectRung0, passthroughUsable]);

  // rung-selection.ts's "reconnect"/"stalled" outcome: 档0's counters stopped
  // moving entirely (§9.3's "长时间黑屏…不可接受"). Escalating would not help
  // -- 档1 depends on the same dead path -- so this reconnects 档0, at most
  // once per mount. A second stall gives up honestly rather than leaving a
  // frozen last frame that an elderly viewer could read as "nothing is
  // happening", the same principle decideDailyNarrativeStatus enforces.
  const handleStall = React.useCallback(() => {
    if (reconnectAttemptedRef.current) {
      stop();
      const diagnostics: PreviewDiagnostics = { cause: "stall-reconnect-exhausted", httpStatus: null, requestId: null, watchdogReason: null };
      setState({ status: "unavailable", diagnostics });
      emitPreviewDiagnostics("unavailable", diagnostics, elapsedSinceAttemptStart());
      return;
    }
    reconnectAttemptedRef.current = true;
    markRetry("stalled");
    stopStatsPolling();
    sessionRef.current?.close();
    sessionRef.current = null;
    if (videoRef.current) videoRef.current.srcObject = null;
    // WP-6: a stall can, in principle, be detected while a quality-switch
    // reconnect is itself still waiting for its first frame (awaitingSwitchFrameRef
    // still true). Overwriting "switching" with plain "connecting" here would
    // desync the two -- the quality selector's `busy` gate below reads
    // state.status, not the ref, so it would silently re-enable clicking
    // while a switch attempt (now retried) is still genuinely in flight.
    setState((current) => (current.status === "switching" ? current : { status: "connecting" }));
    // A new attempt: the abandoned one's late callbacks (onTrack, progress,
    // an in-flight getStats) must see a different generation and drop out.
    generationRef.current += 1;
    connectRung0();
  }, [stop, stopStatsPolling, connectRung0, elapsedSinceAttemptStart, markRetry]);

  const startStatsPolling = React.useCallback(() => {
    // Once per connection attempt. A track can arrive before connect()
    // resolves or (rarely) after it; whichever of the two calls comes second
    // used to clear firstFrameWindowRef and restart the interval, silently
    // resetting the first-frame watchdog's evidence mid-attempt.
    if (statsPollRef.current !== null && statsPollGenerationRef.current === generationRef.current) return;
    statsWindowRef.current = [];
    firstFrameWindowRef.current = [];
    if (statsPollRef.current !== null) window.clearInterval(statsPollRef.current);
    statsPollGenerationRef.current = generationRef.current;
    statsPollRef.current = window.setInterval(() => {
      const session = sessionRef.current;
      if (!session) return;
      // getStats() resolves later; by then a retry or quality switch may have
      // replaced this session. Its report must not be read as the new
      // session's (a stale "no bytes" would fail a healthy new attempt), and a
      // closed connection's rejected getStats() must not go unhandled.
      const myGeneration = generationRef.current;
      void fencedGetStats(session.pc, () => generationRef.current === myGeneration && sessionRef.current === session).then((report) => {
        if (!report) return;
        const atMs = performance.now();

        // PLAN_REF.MD §7.2 points 2/3: the SAME real getStats() report this
        // tick already fetched for rung-selection/the first-frame watchdog,
        // also fed to the observability store -- domain/camera/webrtc-stats.ts
        // (commit cabf890) does the extraction/diffing/series-keying, this is
        // only the wiring. `Date.now()` here is deliberately a SEPARATE
        // reading from `atMs` above (performance.now(), monotonic but not
        // wall-clock) -- the panel's charts/log need real wall-clock instants
        // to correlate against, while every OTHER use of atMs in this
        // function is untouched and keeps its own timestamp basis exactly as
        // before this instrumentation was added. iceSessionIdRef.current is
        // this component's own per-viewing-session id (see its declaration's
        // doc comment) -- the store starts a fresh series whenever this
        // differs from its own last-seen key, giving §7.6 ⑥'s
        // series-keyed-by-session for free at the store boundary.
        recordCameraWebrtcStatsSample(iceSessionIdRef.current!, report, Date.now());

        // The watchdog runs first and on every session: a connection that
        // negotiated, reports itself connected, and then shows a black
        // rectangle forever is the failure mode three separate measured
        // defects all produce (§9.2 point 8, §10). It must not be able to look
        // like a quiet picture.
        const firstFrameSample = extractFirstFrameSample(report, atMs);
        // The second of awaitingFirstFrameRef's two frame signals: a decoded
        // frame counted by the browser itself, for the case loadeddata never
        // reaches this element (or reaches it late).
        if (firstFrameSample && firstFrameSample.framesDecoded > 0) completeInitialFirstFrame("stats");
        if (firstFrameSample) {
          const nextFirstFrame = [...firstFrameWindowRef.current, firstFrameSample].slice(-FIRST_FRAME_WINDOW_MAX_SAMPLES);
          firstFrameWindowRef.current = nextFirstFrame;
          const verdict = evaluateFirstFrameWatchdog(nextFirstFrame, DEFAULT_FIRST_FRAME_WATCHDOG_CONFIG);
          if (verdict.action === "fail") {
            // "bytes-without-frames" is not a dead end the first time it
            // happens. It says the packets arrived and the decoder produced
            // nothing, which for this stream means one specific thing: we
            // offered H.265, the server therefore sent its zero-transcode
            // H.265 producer, and this browser could not decode what it
            // asked for. Measured 2026-09-09 -- Brave on a machine whose
            // Chrome plays the same stream at 2560x1440 with zero PLI, and
            // whose Brave plays H.265 fine on other sites (so this is a
            // WebRTC-path/negotiation problem, not a machine that "cannot do
            // HEVC"). Whatever the underlying reason, the remedy is the
            // same and it is available immediately: take H.265 off the
            // table and ask again, on an NVENC H.264 tier. Since 2026-09-26
            // passthrough (cam158_hd) is H.265 picture + Opus and nothing
            // else, so an H.264-only offer to IT is always go2rtc's "codecs
            // not matched" 500 -- the viewer saw "摄像头服务拒绝了这次连接
            // （502）". The retry therefore also moves this session to the
            // 1080 tier (shown in the selector, not persisted: the stored
            // preference stays the viewer's own).
            //
            // Retried at most once (hevcExcludedRef), and only for this
            // reason -- "no-bytes" is a transport failure that a codec
            // change cannot help, and a second bytes-without-frames with
            // H.265 already excluded is a different fault that must be
            // reported rather than looped on.
            if (verdict.reason === "bytes-without-frames" && !hevcExcludedRef.current) {
              hevcExcludedRef.current = true;
              if (qualityRef.current === "passthrough") {
                recordCameraDebugEvent(Date.now(), "quality-change", `原画解不出画面，改用 ${HEVC_FALLBACK_QUALITY}`, { from: "passthrough", to: HEVC_FALLBACK_QUALITY });
                qualityRef.current = HEVC_FALLBACK_QUALITY;
                setQuality(HEVC_FALLBACK_QUALITY);
              }
              markRetry("undecodable");
              emitPreviewDiagnostics("retrying-without-hevc", { cause: "watchdog", httpStatus: null, requestId: null, watchdogReason: verdict.reason }, elapsedSinceAttemptStart());
              stopStatsPolling();
              sessionRef.current?.close();
              sessionRef.current = null;
              if (videoRef.current) videoRef.current.srcObject = null;
              // WP-6: see handleStall's identical guard above -- this retry
              // can land while a quality-switch attempt is still waiting for
              // its first frame, and must not knock the visible state back to
              // plain "connecting" (and the selector's busy gate off) while
              // awaitingSwitchFrameRef is still genuinely true.
              setState((current) => (current.status === "switching" ? current : { status: "connecting" }));
              generationRef.current += 1; // see handleStall
              connectRung0();
              return;
            }
            // "no-bytes" IS a transport failure -- unlike bytes-without-frames,
            // a codec change cannot help it, but PLAN_GO2RTC.md §7.2 row 2/3's
            // ICE downgrade can: go2rtc's own /api/streams feedback on THIS
            // failed connection (Conn.Feedback().CandidateTypes) is what the
            // server-side decision (server/services/camera-go2rtc-ice.ts)
            // reads at the START of the next signal request for this same
            // X-Camera-Session-ID -- so reconnecting once, reusing
            // iceSessionIdRef unchanged (connectRung0 always passes it), is
            // what gives that decision a next request to actually run on.
            // Without this, every no-bytes failure went straight to
            // stop()/unavailable and the downgrade this component exists to
            // trigger never had a chance to fire.
            //
            // Retried at most once (transportRetryAttemptedRef): if a
            // relay-eligible reconnect ALSO gets no bytes, the fault is not
            // ICE-shaped at all (e.g. the camera or go2rtc itself is down),
            // and must be reported rather than retried again.
            if (verdict.reason === "no-bytes" && !transportRetryAttemptedRef.current) {
              transportRetryAttemptedRef.current = true;
              markRetry("no-data");
              emitPreviewDiagnostics("retrying-after-no-bytes", { cause: "watchdog", httpStatus: null, requestId: null, watchdogReason: verdict.reason }, elapsedSinceAttemptStart());
              stopStatsPolling();
              sessionRef.current?.close();
              sessionRef.current = null;
              if (videoRef.current) videoRef.current.srcObject = null;
              // WP-6: same guard as the bytes-without-frames retry above.
              setState((current) => (current.status === "switching" ? current : { status: "connecting" }));
              generationRef.current += 1; // see handleStall
              connectRung0();
              return;
            }
            // Both failure reasons mean the same thing to this viewer -- the
            // picture is not coming -- but they are kept distinct in the
            // domain layer because they have different remedies for whoever
            // reads the logs, and now there is somewhere for that distinction
            // to actually go.
            const diagnostics: PreviewDiagnostics = { cause: "watchdog", httpStatus: null, requestId: null, watchdogReason: verdict.reason };
            stop();
            setState({ status: "unavailable", diagnostics });
            emitPreviewDiagnostics("unavailable", diagnostics, elapsedSinceAttemptStart());
            return;
          }
        }

        if (escalationAttemptedRef.current) return;
        const sample = extractInboundVideoStatsSample(report, atMs);
        if (!sample) return;
        const nextWindow = [...statsWindowRef.current, sample].slice(-STATS_WINDOW_MAX_SAMPLES);
        statsWindowRef.current = nextWindow;
        const decision = evaluateRungSelection(nextWindow, DEFAULT_RUNG_SELECTION_CONFIG);
        if (decision.action === "escalate") startEscalation();
        else if (decision.action === "reconnect") handleStall();
      });
    }, STATS_POLL_INTERVAL_MS);
  }, [startEscalation, handleStall, stop, stopStatsPolling, connectRung0, elapsedSinceAttemptStart, markRetry, completeInitialFirstFrame]);
  startStatsPollingRef.current = startStatsPolling;

  /**
   * §7.2's access probe, extracted into its own callback (2026-09-09) so it
   * can be re-run from two places: the mount effect below, and
   * CameraPasswordPrompt's onAuthenticated after a successful
   * /api/v1/camera/login POST. It used to live inline in the effect and
   * could only ever run once per mount, because logging in used to happen on
   * a different page (/pair) entirely -- there was nothing here to retry.
   *
   * Reads generationRef.current directly rather than taking the generation as
   * a parameter: every caller either just bumped it (the mount effect) or has
   * no reason to (handlePasswordAuthenticated, where nothing else is in
   * flight for this attempt), so the current value is always the right one.
   */
  const runAccessProbe = React.useCallback(() => {
    const myGeneration = generationRef.current;
    void (async () => {
      // §7.2: the three cases are separated by an HTTP status code BEFORE any
      // WebRTC is attempted, so the viewer is never shown a guess and is never
      // made to wait out a timeout to learn something a request answers in a
      // second. This call also performs the silent registration (§7.3) -- it
      // prompts for nothing and the viewer never notices it happened.
      let probe: Response;
      try {
        probe = await fetch(ACCESS_PROBE_URL, { cache: "no-store" });
      } catch {
        if (generationRef.current === myGeneration) {
          const diagnostics: PreviewDiagnostics = { cause: "probe-network-error", httpStatus: null, requestId: null, watchdogReason: null };
          setState({ status: "unavailable", diagnostics });
          emitPreviewDiagnostics("unavailable", diagnostics, elapsedSinceAttemptStart());
        }
        return;
      }
      if (generationRef.current !== myGeneration) return;

      if (probe.status === 401) {
        const body = (await probe.json().catch(() => null)) as { state?: string; can_approve_devices?: boolean } | null;
        const revoked = body?.state === "revoked";
        // Read on every probe response, allowed or denied alike (contracts/
        // camera-access.ts requires can_approve_devices on both shapes) --
        // see the canApproveDevices state declaration above for why this is
        // not folded into PreviewState.
        setCanApproveDevices(body?.can_approve_devices ?? false);
        accessWasDeniedRef.current = true;
        const diagnostics: PreviewDiagnostics = {
          cause: revoked ? "revoked" : "awaiting-approval",
          httpStatus: probe.status,
          requestId: probe.headers.get("X-Request-Id"),
          watchdogReason: null,
        };
        setState({ status: revoked ? "revoked" : "awaiting-approval", diagnostics });
        emitPreviewDiagnostics(revoked ? "revoked" : "awaiting-approval", diagnostics, elapsedSinceAttemptStart());
        return;
      }
      if (!probe.ok) {
        const diagnostics: PreviewDiagnostics = {
          cause: "probe-unexpected-status",
          httpStatus: probe.status,
          requestId: probe.headers.get("X-Request-Id"),
          watchdogReason: null,
        };
        setState({ status: "unavailable", diagnostics });
        emitPreviewDiagnostics("unavailable", diagnostics, elapsedSinceAttemptStart());
        return;
      }
      // contracts/camera-access.ts's allowed shape carries ice_servers and
      // can_approve_devices; a malformed or unreadable body just means no
      // TURN this session and no approval panel, not a failure to connect --
      // 档0 needs no ICE server at all (LAN-only by design).
      const body = (await probe.json().catch(() => null)) as { ice_servers?: RTCIceServer[]; can_approve_devices?: boolean; issued_session?: boolean } | null;
      iceServersRef.current = Array.isArray(body?.ice_servers) ? body.ice_servers : [];
      setCanApproveDevices(body?.can_approve_devices ?? false);
      // Announce only when the timeline's parallel reads may have hit a 401:
      // this instance saw a denial earlier, or this very probe just minted the
      // home_camera_session cookie (issued_session, contracts/camera-access.ts).
      // A normal already-authorized open announces nothing, so it never
      // re-fetches recordings/status/narrative over the public internet.
      if (accessWasDeniedRef.current || body?.issued_session === true) {
        accessWasDeniedRef.current = false;
        announceCameraAccessGranted();
      }
      setState({ status: "connecting" });
      connectRung0();
    })();
  }, [connectRung0, elapsedSinceAttemptStart]);

  /**
   * CameraPasswordPrompt's onAuthenticated: a successful /api/v1/camera/login
   * mints a password-session cookie (server/services/device-access.ts's
   * createPasswordSession) that makes THIS device's own next access probe
   * resolve to "allowed" (evaluateDeviceAccess's hasPasswordSession branch
   * short-circuits to allow, ahead of any device-approval check). Re-running
   * the exact probe this component already runs on mount is therefore the
   * entire "proceed to connect" step the task calls for -- there is no page
   * reload, and nothing else needs wiring up.
   *
   * Does not bump generationRef.current: nothing else is in flight for this
   * attempt (the prior probe already settled into "awaiting-approval", which
   * is the only state that renders CameraPasswordPrompt at all), so reusing
   * the current generation is correct, not merely convenient.
   */
  const handlePasswordAuthenticated = React.useCallback(() => {
    attemptStartedAtRef.current = performance.now();
    beginLoading();
    escalationAttemptedRef.current = false;
    reconnectAttemptedRef.current = false;
    runAccessProbe();
  }, [runAccessProbe, beginLoading]);

  /**
   * DeviceApprovalPanel's onSessionLost: its own /api/v1/camera/devices GET
   * came back 401, meaning the password session backing can_approve_devices
   * is gone. Just hides the panel -- an already-playing video does not need
   * to be torn down over this, and if the viewer's OWN access also depended
   * on that session, the next access probe (there isn't a scheduled one, but
   * the component remount or a future connection fault will trigger one) will
   * surface that on its own terms rather than this callback guessing at it.
   */
  const handleSessionLost = React.useCallback(() => {
    setCanApproveDevices(false);
  }, []);

  /**
   * A genuinely new viewing session, started by the viewer: the 重新连接
   * button on the failure overlay, and a 连接线路 change. The same steps the
   * mount effect below runs, after a full stop() -- which also mints a fresh
   * X-Camera-Session-ID, so the server's per-session ICE decision (a relay
   * downgrade, a manual choice) starts over instead of carrying the failed or
   * superseded session's history into the new one.
   *
   * PLAN_CAMERA.md §3.3 once ruled a manual reconnect button out. Reversed
   * 2026-09-26 on purpose: the failure overlay otherwise leaves the viewer
   * nothing on the picture to act on -- the user's own "卡死了都不知道为啥".
   */
  const restartPreview = React.useCallback(() => {
    recordCameraDebugEvent(Date.now(), "manual-reconnect", "重新建立直播连接", { route: routeRef.current });
    stop();
    setState({ status: "probing" });
    beginLoading();
    attemptStartedAtRef.current = performance.now();
    runAccessProbe();
  }, [stop, beginLoading, runAccessProbe]);

  const changeRoute = React.useCallback((next: CameraConnectionRoute) => {
    if (next === routeRef.current || state.status === "switching") return;
    recordCameraDebugEvent(Date.now(), "route-change", `连接线路切换为 ${next}`, { from: routeRef.current, to: next });
    routeRef.current = next;
    setRoute(next);
    try {
      window.localStorage.setItem(ROUTE_STORAGE_KEY, next);
    } catch {
      // Best-effort only, same as the quality pick.
    }
    // Same gate as changeQuality: probing/awaiting-approval/revoked have
    // nothing to restart; the next attempt reads routeRef anyway.
    if (state.status === "connecting" || state.status === "playing" || state.status === "unavailable") restartPreview();
  }, [state.status, restartPreview]);

  /**
   * PLAN_CAM_NEXT.md WP-6's judgment call, made explicitly rather than by a
   * timer: `loadeddata` fires when the browser can render the media data at
   * the CURRENT playback position for the first time (HTML spec) -- for a
   * live MediaStream srcObject that reaching HAVE_CURRENT_DATA is, in
   * practice, "a real decoded video frame exists now", which is exactly the
   * fact BUG-2's cold-start wait is about. Reassigning `videoRef.current.
   * srcObject` (connectRung0's onTrack callback, above) re-runs the media
   * element's load algorithm, so this fires again for a quality switch's new
   * source exactly as it did for the very first connection -- no extra
   * plumbing needed to make it re-observable per attempt.
   *
   * `<video>`'s own event rather than polling framesDecoded off getStats()
   * (domain/camera/webrtc-stats.ts, extended by WP-4): that poll runs every
   * STATS_POLL_INTERVAL_MS (2s), so gating on it would tack up to 2s of
   * spinner onto an already-decoded picture purely from poll latency --
   * exactly the "过晚" failure mode PLAN_CAM_NEXT.md WP-6 rules out. A DOM
   * event fires the instant the browser itself notices, with no polling
   * interval in between.
   *
   * WP-6 built this for quality switches only and left the very first
   * connection's "connecting" -> "playing" on the track event; that left a
   * silent black rectangle for the whole first-frame wait, so the first
   * connection now routes here too (completeInitialFirstFrame, gated on
   * awaitingFirstFrameRef). The functional setState form re-checks
   * state.status at commit time rather than trusting the ref alone, so a
   * stray/late event after this attempt was already superseded (stop(),
   * or a real failure) is a silent no-op instead of a spurious transition.
   */
  const handleVideoLoadedData = React.useCallback(() => {
    // A first connection's own first frame (awaitingFirstFrameRef) -- the
    // same event, reused for the same "a real frame exists now" reason.
    if (!awaitingSwitchFrameRef.current) { completeInitialFirstFrame("loadeddata"); return; }
    awaitingSwitchFrameRef.current = false;
    setState((current) => (current.status === "switching" ? { status: "playing" } : current));
    recordCameraDebugEvent(Date.now(), "playing", "画质切换：收到首帧，开始播放", { quality: qualityRef.current });
  }, [completeInitialFirstFrame]);

  React.useEffect(() => {
    if (!active) { stop(); setState({ status: "probing" }); setCanApproveDevices(false); return; }

    setState({ status: "probing" });
    beginLoading();
    setCanApproveDevices(false);
    attemptStartedAtRef.current = performance.now();
    escalationAttemptedRef.current = false;
    reconnectAttemptedRef.current = false;
    generationRef.current += 1;
    runAccessProbe();

    return () => stop();
  }, [active, stop, runAccessProbe, beginLoading]);

  // PLAN_REF.MD §3 (task #9, 2026-09-10). Root cause of the reported defect:
  // this effect used to have only the `hidden` branch below, and stop() did
  // not reset state.status -- so lock -> hidden -> stop() killed the
  // PeerConnection, unlock -> visible -> nothing ran, and the viewer was left
  // looking at a dead <video> (still opacity-100, status still "playing")
  // with NO overlay at all, because line ~990's overlay only renders for a
  // non-"playing" status. The user's own screenshot was exactly this: a
  // broken-poster placeholder with no dark overlay over it.
  //
  // Revised in team-lead review (2026-09-10, after research into
  // E:\JETB\pythons\agricuture's frontend/mobile-web/src/webrtc/
  // transport-recovery.ts, which solves this same class of problem as a pure
  // reducer -- visible/online as fields of ONE state, alongside
  // PC_DISCONNECTED/PC_FAILED/TICK, with an explicit disconnected-grace
  // lifecycle and staged backoff). This file does NOT adopt that reducer --
  // that is a bigger structural change than this one defect calls for -- but
  // two of its ideas are load-bearing fixes to the first version of this
  // effect, which reconnected unconditionally on every single `visible`:
  //
  //   1. A quick app-switch or notification-shade pull produces a
  //      hidden->visible cycle in well under a second. Reconnecting for that
  //      is pure teardown/rebuild churn on a phone -- so `hidden` no longer
  //      tears the PeerConnection down immediately, it schedules that for
  //      HIDDEN_TEARDOWN_GRACE_MS later, and `visible` cancels the pending
  //      teardown if it fires first. A real lock screen stays hidden far
  //      longer than that, so this changes nothing for the actual bug.
  //   2. `visible` only ever runs the recovery sequence when something
  //      genuinely needs recovering -- see the gate inside onVisibilityChange
  //      below for exactly what that checks and why, including the overlap
  //      guard against racing a probe that is already in flight.
  //
  // PLAN_REF.MD §7's observability panel is where the reducer's shape
  // eventually belongs: TransportPath ("direct"|"relay") is literally the
  // 「直连/中转」 §10③ wants on the elderly-facing summary, and
  // TransportHealth is that layer's 「正常/卡了」. This effect's ad hoc
  // gating below should not be read as a rejection of that shape, only as
  // not building it for one defect fix.
  React.useEffect(() => {
    const onVisibilityChange = () => {
      if (document.visibilityState === "hidden") {
        // §10②: a lock-screen hide is the SAME viewing session, not a new
        // one -- the viewer did not leave, so when the deferred teardown
        // below eventually runs, it preserves iceSessionIdRef so the
        // server-side ICE downgrade decision (server/services/
        // camera-go2rtc-ice.ts, keyed on that id) keeps accumulating
        // evidence across lock/unlock cycles instead of starting over every
        // time -- see stop()'s own doc comment for the full reasoning,
        // including why the two retry BUDGETS are NOT preserved the same
        // way.
        //
        // hiddenAtGenerationRef records generationRef's value BEFORE any of
        // that teardown can happen, so the `visible` branch below can later
        // tell "something (this timer, or anything else) actually tore work
        // down while hidden" apart from "nothing changed, this was a blip"
        // by comparing generations -- see that branch's own comment.
        hiddenAtGenerationRef.current = generationRef.current;
        if (hiddenTeardownTimerRef.current === null) {
          hiddenTeardownTimerRef.current = window.setTimeout(() => {
            hiddenTeardownTimerRef.current = null;
            stop({ preserveIceSession: true });
          }, HIDDEN_TEARDOWN_GRACE_MS);
        }
        return;
      }

      // Visible again. Cancel a still-pending deferred teardown first,
      // unconditionally -- whatever the gate below decides, the grace timer
      // must never fire later and tear down a connection this branch just
      // decided was fine (or already started recovering on its own terms).
      if (hiddenTeardownTimerRef.current !== null) {
        window.clearTimeout(hiddenTeardownTimerRef.current);
        hiddenTeardownTimerRef.current = null;
      }

      // Only resume if this preview is actually the active one: `active`
      // false means the card was collapsed or navigated away from while
      // backgrounded, and the mount effect above already tore that session
      // down (with a genuinely fresh id -- THAT really is a new session) for
      // that reason. There is nothing to resume into, and starting one here
      // would open a connection for a view the viewer is not even looking
      // at.
      if (!active) return;

      // The gate (team-lead review, 2026-09-10): recover only when the
      // session is actually gone, by either of two signals --
      //
      //  1. generationRef changed while this tab was hidden. The ONLY things
      //     that bump it are stop() and the small set of callbacks that
      //     start a genuinely fresh attempt (this branch included) -- so if
      //     it is UNCHANGED since the moment `hidden` fired, nothing tore
      //     anything down: whatever was true then (a live "playing" session,
      //     or a probe/connect still mid-flight) is still exactly as true
      //     now, and this is the quick-blip case point 1 above exists to
      //     skip. If it DID change, the deferred teardown above actually ran
      //     (a real background/lock, not a blip) -- or something else torn
      //     down for an unrelated reason -- and either way there is
      //     genuinely nothing left to resume without kicking a fresh probe.
      //  2. Independent of that: the OS can kill a backgrounded socket
      //     faster than this file's own grace timer runs, so a session can
      //     be genuinely dead (connectionState no longer "connected" or
      //     "connecting") even though the timer has not fired yet and
      //     generationRef has therefore not changed. Reading the real
      //     RTCPeerConnection's own state catches that case too.
      //
      // Either signal alone is sufficient; a session that is still both
      // "generation unchanged" AND "reports itself connected/connecting"
      // needs no action at all -- that combination IS the blip this gate
      // exists to recognise, and doing nothing there is also what prevents
      // this branch from ever racing a probe that generationRef proves is
      // still genuinely in flight (the overlap guard from review point 2:
      // a second connectRung0() started here would open a REAL second
      // RTCPeerConnection before either one notices the other via
      // generationRef's own fencing, which only discards results, not the
      // network I/O already spent getting them -- the "intermittent
      // double-connection" failure mode named in review).
      const generationChangedWhileHidden = generationRef.current !== hiddenAtGenerationRef.current;
      const session = sessionRef.current;
      // isPeerConnectionAlive falls back to iceConnectionState where
      // connectionState does not exist (Chrome 74, 荣耀 9X) -- reading
      // connectionState alone there sees `undefined`, calls every resumed
      // session dead and reconnects unconditionally. "new" still counts as
      // alive: a session that has not finished setting up is not dead.
      const sessionReportsDead = session !== null && !isPeerConnectionAlive(session.pc);
      if (!generationChangedWhileHidden && !sessionReportsDead) return;

      // §3.2/§3.3: the SAME recovery sequence the mount effect below runs
      // for a brand-new `active` transition -- probing (a plain-language
      // "正在准备直播…"), not a dead "playing" video with no overlay (the bug
      // above), and not a manual "点击重新连接" button, which §3.3 rules out
      // as the default path: an elderly viewer does not know a lock screen
      // killed a WebRTC session, so recovery has to just happen. If THIS
      // attempt also fails, it falls through to the exact same probe/
      // connect/watchdog state machine every other connection attempt in
      // this file already uses -- there is no separate failure path to keep
      // in sync.
      //
      // Tear the old attempt down first (PLAN-2026-12-27 §2.4). When the
      // grace timer already ran this is a no-op, but when the OS killed the
      // PeerConnection before that timer fired (sessionReportsDead with an
      // unchanged generation) the dead LiveWhepSession, its stats interval,
      // its WHEP resource on go2rtc and every per-attempt ref were all still
      // live -- and the new probe below would have built a second connection
      // on top of them. Same session as far as the server's ICE decision is
      // concerned, so the id is preserved.
      stop({ preserveIceSession: true });
      setState({ status: "probing" });
      beginLoading();
      setCanApproveDevices(false);
      attemptStartedAtRef.current = performance.now();
      escalationAttemptedRef.current = false;
      reconnectAttemptedRef.current = false;
      generationRef.current += 1;
      runAccessProbe();
    };
    // stop() now takes an options object (preserveIceSession), which is not
    // assignable to DOM's own PageTransitionEvent-typed listener signature --
    // wrapped rather than passed directly, unlike before this option existed.
    // A pagehide is unambiguously a real departure, so this calls stop() with
    // no arguments, same as every other genuinely-new-session caller.
    const onPageHide = () => stop();
    window.addEventListener("pagehide", onPageHide);
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      window.removeEventListener("pagehide", onPageHide);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      // A pending deferred teardown must not fire later against a `stop`
      // this cleanup is about to make stale (this effect re-running on an
      // `active` change, or the component unmounting outright) -- the mount
      // effect's own cleanup (`return () => stop()`, above) already tears
      // everything down for real in both of those cases.
      if (hiddenTeardownTimerRef.current !== null) {
        window.clearTimeout(hiddenTeardownTimerRef.current);
        hiddenTeardownTimerRef.current = null;
      }
    };
  }, [stop, runAccessProbe, active, beginLoading]);

  // Every message below names one definite situation. None of them asks the
  // viewer to do anything they cannot do, and none of them sends them to check
  // a router that is working fine. These are the HEADLINES; underneath them,
  // probing/connecting/switching also show the step currently running and a
  // seconds-waited counter, and "unavailable" shows a one-line reason --
  // user item "加载媒体时的UI也加上正在干什么的提示，不然卡死了都不知道为啥".
  // Both come from domain/camera/media-loading-status.ts in plain words; the
  // raw PreviewDiagnostics (request id, watchdog verdict name) still never
  // reach the screen, only the debug panel.
  //
  // "awaiting-approval" is excluded here and handled separately below: since
  // 2026-09-09 it is no longer a single sentence, it also carries the
  // password shortcut (CameraPasswordPrompt). "switching" is also excluded
  // and handled separately (PLAN_CAM_NEXT.md WP-6): its sentence names the
  // TARGET quality (CAMERA_QUALITY_SWITCH_LABEL[state.targetQuality]), which
  // this static Record<PreviewStatus, string> shape has no way to express.
  // Every other status is still exactly one fixed sentence, on the same dark
  // backdrop as before.
  const simpleOverlay: Record<Exclude<PreviewStatus, "playing" | "awaiting-approval" | "switching">, string> = {
    probing: "正在准备直播…",
    connecting: "正在连接直播…",
    revoked: "这台设备的观看权限已被取消。",
    unavailable: "摄像头暂时不可用。",
  };
  // PLAN_REF.MD §12.1's target for this file: "shadcn button/card + motion
  // 状态切换" -- the overlay below is the state switch. `motionTransition()`
  // only, never a hand-written tween (transitions.ts's own doc comment
  // records why: two of three packages independently reimplemented it during
  // parallel development and picked different units, silently).
  const transition = motionTransition(reducedMotion);

  // The lower quality worth offering right on the picture while it stalls or
  // cannot be decoded -- the button that replaced "卡住就选标准" under the
  // selector and "可以换个画质试试" in the failure line.
  const trouble: LiveTrouble | null =
    state.status === "unavailable" ? { kind: "failed", facts: state.diagnostics }
      : state.status === "connecting" && loading.retry ? { kind: "retrying", retry: loading.retry }
        : null;
  const lowerQuality = suggestLowerQuality(quality, trouble);
  const stepDownButton = lowerQuality ? (
    <Button
      type="button"
      onClick={() => changeQuality(lowerQuality)}
      data-testid="camera-live-step-down"
      data-target-quality={lowerQuality}
      className="gap-2 rounded-full bg-white/15 px-4 text-base font-semibold text-white ring-1 ring-white/60 hover:bg-white/25"
    >
      <ArrowDownToLine className="size-4" aria-hidden="true" />
      切到{CAMERA_QUALITY_SWITCH_LABEL[lowerQuality]}
    </Button>
  ) : null;

  return (
    <div className="flex flex-col gap-4">
      <div ref={fullscreenContainerRef} style={fullscreen.containerStyle} className="relative aspect-video w-full overflow-hidden rounded-[20px] bg-black">
        {/* The same static snapshot the card already uses, kept as the base
            layer: for a viewer who cannot get live video right now, a
            few-minutes-old real photo is far more honest and useful than a black
            rectangle, and it is what this dialog showed before live preview
            existed. */}
        <CameraSnapshotCover cacheBust="live-preview-poster" className="absolute inset-0 h-full w-full" silentOnFailure />
        <video
          ref={videoRef}
          autoPlay
          playsInline
          muted
          // PLAN_CAM_NEXT.md WP-6: the ONLY signal allowed to clear a
          // quality-switch's "switching" state -- see handleVideoLoadedData's
          // own doc comment for why this event, not a timer or the stats poll.
          onLoadedData={handleVideoLoadedData}
          // Real-stack e2e (tests/e2e/camera-live-preview.spec.ts) reads the
          // element's own readyState/videoWidth through this, and the status
          // so a failure names the state the preview was actually in.
          data-testid="camera-live-video"
          data-preview-status={state.status}
          className={cn("absolute inset-0 h-full w-full bg-black object-contain transition-opacity duration-300", state.status === "playing" ? "opacity-100" : "opacity-0")}
        />
        {/* PLAN_GO2RTC.md §7.5 F6. Rendered whenever the browser supports
            EITHER fullscreen path (useCameraFullscreen's own doc comment) --
            never rendered as a dead control on a browser that supports
            neither. Present regardless of state.status, same reasoning as
            CameraQualitySelector below: a viewer mid-connection or looking
            at the fallback poster still benefits from a larger picture, and
            toggling it never touches the connection itself. */}
        {fullscreen.supported ? (
          <PictureFullscreenButton fullscreen={fullscreen} testId="camera-fullscreen-toggle" className="absolute right-3 top-3 z-10" />
        ) : null}
        {/* Same overlay control as the fullscreen toggle beside it (and the
            same reason it is not the Button primitive: it floats on the
            video, in black/45 and white). Only shown once there is sound. */}
        {sound.hasAudio && state.status === "playing" ? (
          <PictureSoundButton sound={sound} testId="camera-live-sound" className={cn("absolute top-3 z-10", fullscreen.supported ? "right-15" : "right-3")} />
        ) : null}
        {/* PLAN_REF.MD §12.1/§12.4: crossfades between overlay states
            (probing -> connecting -> playing, or into revoked/unavailable/
            awaiting-approval) instead of the previous hard swap -- a fade
            is what makes "the message on screen just changed" legible at a
            glance (§0: comprehension, not flourish), and it is the same
            AnimatePresence + motion.div vocabulary the dialog patterns in
            energy-calendar.tsx/solar-forecast-detail-view.tsx already use,
            reused here for a plain overlay rather than a Base UI Dialog
            (this is an in-place state layer over the video, not a modal).
            `key={state.status}` gives AnimatePresence a stable per-state
            identity; "playing" renders no overlay at all (key absent), so
            the last real overlay simply fades out with nothing replacing
            it. `mode="wait"` (measured, not assumed): AnimatePresence's
            default mode animates the outgoing and incoming children
            SIMULTANEOUSLY, so for the length of the exit transition both
            the old and the new overlay sentence are in the DOM at once --
            e2e's `getByText(/正在准备直播…|正在连接直播…/)` is exactly the
            case that breaks, a real strict-mode violation ("resolved to 2
            elements") caught by tests/e2e/camera-live-preview.spec.ts's own
            lock-screen-resume case, not a hypothetical. `mode="wait"` waits
            for the exiting element to fully unmount before mounting the
            next one, so at most one overlay is ever in the DOM. */}
        <AnimatePresence mode="wait">
          {state.status === "playing" ? null : state.status === "awaiting-approval" ? (
            <motion.div
              key={state.status}
              initial={reducedMotion ? false : { opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              transition={transition}
              className="absolute inset-0 flex items-center justify-center bg-slate-950/45 p-4"
            >
              <CameraPasswordPrompt onAuthenticated={handlePasswordAuthenticated} />
            </motion.div>
          ) : state.status === "switching" ? (
            // PLAN_CAM_NEXT.md WP-6, §0's layering: the ONLY sentence this
            // overlay may say is the plain-language "正在切换到…" form --
            // never "等待关键帧"/"缓冲"/anything GOP-shaped, which belongs in
            // the debug panel alone (recordCameraDebugEvent above carries
            // that side). Same key={state.status} as every other branch here,
            // so this stays the ONE overlay in the DOM (mode="wait") for the
            // whole switch, rather than re-triggering its own enter animation
            // when the underlying connectRung0 retries internally.
            <motion.div
              key={state.status}
              initial={reducedMotion ? false : { opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              transition={transition}
              className="absolute inset-0 flex items-center justify-center bg-slate-950/45 p-4 pt-14 text-center text-base font-semibold text-white"
            >
              <MediaLoadingStatus
                headline={`正在切换到${CAMERA_QUALITY_SWITCH_LABEL[state.targetQuality]}…`}
                detail={describeLiveConnectStep(loading.step, loading.retry)}
                startedAt={loading.startedAt}
                testId="camera-live-loading"
              />
            </motion.div>
          ) : (
            <motion.div
              key={state.status}
              initial={reducedMotion ? false : { opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              transition={transition}
              className="absolute inset-0 flex items-center justify-center bg-slate-950/45 p-4 pt-14 text-center text-base font-semibold text-white"
            >
              {state.status === "probing" || state.status === "connecting" ? (
                <div className="flex flex-col items-center gap-2">
                  <MediaLoadingStatus
                    headline={simpleOverlay[state.status]}
                    detail={describeLiveConnectStep(loading.step, loading.retry)}
                    startedAt={loading.startedAt}
                    testId="camera-live-loading"
                  />
                  {stepDownButton}
                </div>
              ) : state.status === "unavailable" ? (
                <div className="flex max-w-md flex-col items-center gap-2" role="alert">
                  <p>{simpleOverlay.unavailable}</p>
                  <p className="text-sm font-normal text-slate-200" data-testid="camera-live-failure-reason">{describeLiveFailure(state.diagnostics)}</p>
                  <div className="mt-1 flex flex-wrap items-center justify-center gap-2">
                    <Button
                      type="button"
                      onClick={restartPreview}
                      data-testid="camera-live-reconnect"
                      className="gap-2 rounded-full bg-white px-4 text-base font-semibold text-slate-950 hover:bg-slate-200"
                    >
                      <RotateCw className="size-4" aria-hidden="true" />
                      重新连接
                    </Button>
                    {stepDownButton}
                  </div>
                </div>
              ) : (
                simpleOverlay[state.status]
              )}
            </motion.div>
          )}
        </AnimatePresence>
        {/* After the overlays so it stays usable over them (a viewer stuck
            on "正在连接…" may want another quality or route), and on every
            state but the password prompt, where there is nothing to switch. */}
        {state.status === "awaiting-approval" ? null : (
          <CameraLiveSettings
            quality={quality}
            onQualityChange={changeQuality}
            passthroughDisabledReason={passthroughUsable ? undefined : PASSTHROUGH_UNAVAILABLE_REASON}
            route={route}
            onRouteChange={changeRoute}
            // PLAN_CAM_NEXT.md WP-6: held while a previous pick still waits for
            // its first real frame -- see changeQuality's own early return.
            switching={state.status === "switching"}
            reducedMotion={reducedMotion}
          />
        )}
      </div>
      {/* Admin-only header control. The list stays closed until requested;
          family approval credentials never grant device-management access. */}
      {canApproveDevices && approvalPortalTarget ? <DeviceApprovalMenu target={approvalPortalTarget} onSessionLost={handleSessionLost} /> : null}
    </div>
  );
}
