// What the camera's live preview and recording playback are doing RIGHT NOW
// while the viewer waits, in plain words -- user item, verbatim: "把加载媒体时
// 的UI也加上正在干什么的提示，不然卡死了都不知道为啥".
//
// Before this module, live preview showed exactly two sentences for its whole
// connection sequence ("正在准备直播…" then "正在连接直播…") and playback one
// ("正在连接家中的录像…"). The longest waits -- up to 15s of ICE gathering, up
// to 5s of the first-frame watchdog, and the watchdog's own silent automatic
// retries -- all looked identical to a frozen page. Each wait below is a
// distinct, real step in the code that owns it (live-whep-session.ts's
// negotiate(), camera-live-preview.tsx's watchdog branches,
// camera-playback-player.tsx's startRaw/startEncoded), so naming the step is
// also what tells a viewer (or whoever they send a screenshot to) WHERE it
// stuck.
//
// Pure, like rung-selection.ts and first-frame-watchdog.ts next door: the
// wording is the part worth pinning exhaustively, and it must not need a
// browser to test. Components own the timers and the state; this owns the
// words.

/** One real step of a live preview connection attempt, in the order they happen. */
export type LiveConnectStep =
  | "checking-access"
  | "preparing-network"
  | "contacting-camera"
  | "opening-channel"
  | "awaiting-first-frame";

const LIVE_STEP_ORDER: readonly LiveConnectStep[] = ["checking-access", "preparing-network", "contacting-camera", "opening-channel", "awaiting-first-frame"];

/**
 * What live-whep-session.ts reports while it negotiates (its
 * LiveWhepDiagnostics `phase`, plus the RTCPeerConnection's own
 * connectionState). Mirrored here as plain strings so this module stays
 * browser-free.
 */
export type WhepProgress = { readonly phase?: "gathering" | "signaling" | "answered"; readonly connection?: string };

/**
 * Folds one negotiation progress report into the step on screen. Monotonic:
 * a report can only move the step forward, never back -- e.g. a later
 * "disconnected" blip after "connected" does not return the viewer to "正在
 * 打通视频通道" while the first-frame watchdog is the thing actually
 * deciding what happens next.
 */
export function advanceLiveConnectStep(current: LiveConnectStep, progress: WhepProgress): LiveConnectStep {
  let reported: LiveConnectStep | null = null;
  if (progress.phase === "gathering") reported = "preparing-network";
  if (progress.phase === "signaling") reported = "contacting-camera";
  if (progress.phase === "answered") reported = "opening-channel";
  if (progress.connection === "connected") reported = "awaiting-first-frame";
  if (reported === null) return current;
  return LIVE_STEP_ORDER.indexOf(reported) > LIVE_STEP_ORDER.indexOf(current) ? reported : current;
}

/**
 * Why the live preview is on its SECOND attempt. Each value is one of
 * camera-live-preview.tsx's three one-shot automatic retries -- named on
 * screen because a retry that silently resets the wait is exactly the
 * "卡死了都不知道为啥" the user reported.
 */
export type LiveRetryReason = "undecodable" | "no-data" | "stalled";

const LIVE_STEP_DETAIL: Record<LiveConnectStep, string> = {
  "checking-access": "正在确认这台设备的观看权限",
  "preparing-network": "正在准备网络线路",
  "contacting-camera": "正在联系家里的摄像头",
  "opening-channel": "正在打通视频通道",
  "awaiting-first-frame": "已连通，正在等待第一帧画面",
};

const LIVE_RETRY_DETAIL: Record<LiveRetryReason, string> = {
  undecodable: "收到了画面数据但解不出来，正在换一种编码重试",
  "no-data": "视频通道没打通，正在重新尝试（可能改走中转线路）",
  stalled: "画面卡住了，正在重新连接",
};

/**
 * The secondary line under the live overlay's headline. A pending retry
 * reason wins over the step: while a retry is running, "why are we starting
 * over" is the more useful fact, and the step it is on is shown after it.
 */
export function describeLiveConnectStep(step: LiveConnectStep, retry: LiveRetryReason | null = null): string {
  return retry ? `${LIVE_RETRY_DETAIL[retry]} · ${LIVE_STEP_DETAIL[step]}` : LIVE_STEP_DETAIL[step];
}

/**
 * Only the fields a plain-language failure reason can depend on --
 * structurally compatible with camera-live-preview.tsx's PreviewDiagnostics,
 * which carries more (request id) than a viewer-facing sentence should.
 */
export type LiveFailureFacts = {
  readonly cause:
    | "awaiting-approval"
    | "revoked"
    | "probe-network-error"
    | "probe-unexpected-status"
    | "signal-rejected"
    | "signal-error"
    | "watchdog"
    | "stall-reconnect-exhausted";
  readonly httpStatus: number | null;
  readonly watchdogReason: "bytes-without-frames" | "no-bytes" | null;
};

/**
 * One short sentence naming why the live preview gave up, shown under
 * "摄像头暂时不可用。". Never a status code or a protocol term on its own --
 * the code is appended in parentheses only where it is the one fact that
 * tells two otherwise-identical sentences apart for whoever debugs it.
 */
export function describeLiveFailure(facts: LiveFailureFacts): string {
  switch (facts.cause) {
    case "probe-network-error":
      return "连不上看板服务器，请检查这台设备的网络";
    case "probe-unexpected-status":
      return `看板服务器出错了${statusSuffix(facts.httpStatus)}`;
    case "signal-rejected":
      return facts.httpStatus === 503
        ? "家里的摄像头服务没有响应"
        : `摄像头服务拒绝了这次连接${statusSuffix(facts.httpStatus)}`;
    case "signal-error":
      return "网络线路没准备好，连接没能发出";
    case "watchdog":
      return facts.watchdogReason === "bytes-without-frames"
        ? "收到了画面数据，但这台设备解不出这种画面"
        : "视频通道一直没打通，没有收到任何画面数据";
    case "stall-reconnect-exhausted":
      return "画面反复卡住，已经停止自动重连";
    case "awaiting-approval":
      return "这台设备还在等待授权";
    case "revoked":
      return "这台设备的观看权限已被取消";
  }
}

/** The live qualities, lowest first -- mirrors camera-quality-selector.tsx's
 * CAMERA_PREVIEW_QUALITIES without importing a component module into the domain. */
export type LiveQuality = "480" | "720" | "1080" | "passthrough";

/** Why the picture is in trouble right now, as far as offering a lower
 * quality is concerned. */
export type LiveTrouble =
  | { readonly kind: "retrying"; readonly retry: LiveRetryReason }
  | { readonly kind: "failed"; readonly facts: LiveFailureFacts };

const STEP_DOWN: Record<LiveQuality, LiveQuality | null> = {
  passthrough: "720",
  "1080": "720",
  "720": "480",
  "480": null,
};

/**
 * The one lower quality worth offering as an on-picture button while the
 * picture is stalling or cannot be decoded -- replacing the two sentences that
 * used to ask the viewer to go and do it themselves ("卡住就选标准" under the
 * selector, "可以换个画质试试" in the failure line). Null when a lower quality
 * would not help: the path never opened (no bytes at all, a refused or failed
 * signal, no approval), or there is nothing lower.
 *
 * Passthrough and 1080p both step to 720p ("标准"), the step the old caption
 * named; 720p steps to 480p.
 */
export function suggestLowerQuality(current: LiveQuality, trouble: LiveTrouble | null): LiveQuality | null {
  if (!trouble) return null;
  const helps = trouble.kind === "retrying"
    ? trouble.retry === "stalled" || trouble.retry === "undecodable"
    : trouble.facts.cause === "stall-reconnect-exhausted" || (trouble.facts.cause === "watchdog" && trouble.facts.watchdogReason === "bytes-without-frames");
  return helps ? STEP_DOWN[current] : null;
}

/** One real step of opening a recording, in the order they happen. */
export type PlaybackLoadStep =
  | "finding-recording"
  | "opening-channel"
  | "loading-player"
  | "reading-file"
  | "seeking"
  | "awaiting-first-frame";

const PLAYBACK_STEP_DETAIL: Record<PlaybackLoadStep, string> = {
  "finding-recording": "正在查找这个时间点的录像",
  "opening-channel": "正在和家里的电脑建立连接",
  "loading-player": "正在加载播放器",
  "reading-file": "正在读取录像文件",
  seeking: "正在跳到你点的时间",
  "awaiting-first-frame": "正在等待第一帧画面",
};

export function describePlaybackLoadStep(step: PlaybackLoadStep): string {
  return PLAYBACK_STEP_DETAIL[step];
}

/** The loading view a restarted recording shows while its first frame is on the way. */
export type PlaybackRestartView = { readonly kind: "connecting"; readonly step: PlaybackLoadStep; readonly startedAt: number };

/**
 * The player's view once a new stream has been asked for. From 「已播完」 (a speed change, 从头再看, or a seek
 * after the end) the screen moves to "waiting for the first frame" at once: leaving the ended overlay up while
 * the new stream loads reads as a frozen player. Any other view is the caller's to keep -- a seek while playing
 * keeps its controls and its own seek feedback.
 */
export function viewOnPlaybackRestart<V extends { readonly kind: string }>(view: V, nowMs: number): V | PlaybackRestartView {
  return view.kind === "ended" ? { kind: "connecting", step: "awaiting-first-frame", startedAt: nowMs } : view;
}

/** What a viewer reads when the real cause is technical or missing. */
export const PLAYBACK_FAILURE_FALLBACK = "暂时无法播放这段录像。";

/**
 * A message is shown to the viewer only if it is plain Chinese: some Chinese,
 * no Latin words, no JSON, no status code. Anything else (an Error from the
 * browser, a response body) is developer text and is replaced; it goes to the
 * console only.
 */
export function isPlainChinese(message: string): boolean {
  return /[\u4e00-\u9fff]/.test(message) && !/[A-Za-z{}"\\]|\(\d{3}\)/.test(message);
}

/**
 * Prefixes a playback failure with the step it died on, so a failure says
 * where it happened ("未能在合理时间内出现画面" at "等待第一帧").
 */
export function describePlaybackFailureAt(step: PlaybackLoadStep, message: string): string {
  if (!isPlainChinese(message)) {
    if (message) console.warn(`playback failed at ${step}: ${message}`);
    message = PLAYBACK_FAILURE_FALLBACK;
  }
  return `${message}（卡在：${PLAYBACK_STEP_DETAIL[step]}）`;
}

/**
 * Seconds-waited counter shown beside a loading step. Hidden for the first
 * few seconds -- a healthy connection finishes inside that, and a counter
 * that flashes "已等待 1 秒" on every normal load is noise, not information.
 */
export const WAITED_COUNTER_THRESHOLD_MS = 3_000;

export function formatWaited(elapsedMs: number): string | null {
  if (!Number.isFinite(elapsedMs) || elapsedMs < WAITED_COUNTER_THRESHOLD_MS) return null;
  return `已等待 ${Math.floor(elapsedMs / 1_000)} 秒`;
}

function statusSuffix(status: number | null): string {
  return status === null ? "" : `（${status}）`;
}
