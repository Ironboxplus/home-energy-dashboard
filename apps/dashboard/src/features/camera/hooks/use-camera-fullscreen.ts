"use client";

import * as React from "react";
import { recordCameraDebugEvent } from "@/features/camera/observability/camera-observability-store";

/**
 * A <video> element whose vendor-prefixed iOS Safari fullscreen API and
 * fullscreen-state events are absent from lib.dom.d.ts.
 */
type IOSVideoElement = HTMLVideoElement & {
  webkitEnterFullscreen?: () => void;
  webkitExitFullscreen?: () => void;
  webkitDisplayingFullscreen?: boolean;
};

type OrientationWithLock = ScreenOrientation & {
  lock?: (orientation: string) => Promise<void>;
};

// PLAN_REF.MD §7.4/§4.1.2 (defect #4a's blocking instrumentation): "手机出画
// 了但放大键按不了" has survived three disproved hypotheses precisely because
// every failure path below used to be a bare `.catch(() => {})` -- silent by
// construction, so nothing about a real failed attempt on a real device could
// ever reach this codebase. The leading hypothesis left standing is that
// fullscreen SUCCEEDS but a still-portrait-locked screen leaves the 16:9
// picture as a narrow strip inside the fullscreen frame, which *looks*
// exactly like "nothing happened". `screen.orientation.type` read both
// BEFORE and AFTER the lock("landscape") attempt is the direct evidence for
// or against that, which is why both reads are recorded, not just the
// outcome.
//
// None of this is ever shown to the viewer -- §0's boundary is which
// audience, not which facts, and every event below is written to the
// module-singleton debug store (features/camera/observability/
// camera-observability-store.ts), never rendered inline here. Deliberately
// does NOT change requestFullscreen()'s own call site, its container target,
// or add any await/setTimeout before it -- see this file's own top comment
// on why an inserted async step would reproduce the #1 cause of Android
// fullscreen failures (transient user activation expiring). This is
// observation only.
function errorName(error: unknown): string | null {
  return error instanceof Error ? error.name : typeof error === "string" ? error : null;
}
function errorMessage(error: unknown): string | null {
  return error instanceof Error ? error.message : null;
}
function readOrientationType(): string | null {
  return typeof screen !== "undefined" && screen.orientation ? screen.orientation.type : null;
}

interface UseCameraFullscreenResult {
  /** False when neither fullscreen path exists at all -- callers should not render a dead button. */
  readonly supported: boolean;
  readonly isFullscreen: boolean;
  readonly toggle: () => void;
  /**
   * Set while the container covers the screen on its own (see
   * isAndroidWebView); callers put it on the container's `style`.
   */
  readonly containerStyle: React.CSSProperties | undefined;
  /**
   * The container is drawn turned a quarter (the WebView cover on an upright
   * phone). Pointer coordinates are still the screen's, so anything that
   * measures a drag along the picture's own axis must use
   * fractionAlongQuarterTurnedBar instead of clientX.
   */
  readonly quarterTurned: boolean;
}

const QUARTER_TURN = "rotate(90deg)";

/**
 * How far along a bar inside the quarter-turned container a finger is, 0 at
 * the bar's start and 1 at its end. Turned clockwise about its top-left
 * corner, the bar's own left-to-right runs down the screen, so the screen box
 * (getBoundingClientRect) is tall and the position is read off clientY.
 */
export function fractionAlongQuarterTurnedBar(clientY: number, screenBox: { readonly top: number; readonly height: number }): number {
  if (!(screenBox.height > 0)) return 0;
  return Math.min(1, Math.max(0, (clientY - screenBox.top) / screenBox.height));
}

/**
 * The home-energy Android app is a plain WebView whose WebChromeClient has no
 * onShowCustomView (apps/android MainActivity, frozen): there,
 * requestFullscreen() never settles -- measured over adb 2026-09-26, the debug
 * log shows the tap and then nothing, neither result nor error -- and the
 * screen cannot be locked to landscape. So inside it the container covers the
 * viewport itself, turned a quarter when the phone is upright.
 */
function isAndroidWebView(): boolean {
  return typeof navigator !== "undefined" && /Android/.test(navigator.userAgent) && /; wv\)/.test(navigator.userAgent);
}

function coverViewportStyle(): React.CSSProperties {
  // These are runtime styles: an old WebView cannot parse dvh, and the CSS
  // compiler cannot provide a fallback here. Use measured CSS pixels for
  // both axes, including after rotation or the browser chrome resizing.
  const width = window.visualViewport?.width ?? window.innerWidth;
  const height = window.visualViewport?.height ?? window.innerHeight;
  const portrait = height > width;
  const base: React.CSSProperties = { position: "fixed", zIndex: 1000, borderRadius: 0, margin: 0, top: 0 };
  return portrait
    ? { ...base, left: width, width: height, height: width, aspectRatio: "auto", transform: QUARTER_TURN, transformOrigin: "top left" }
    : { ...base, left: 0, width, height, aspectRatio: "auto" };
}

/** A transformed dialog/card ancestor makes fixed children relative to its
 * small box. Temporarily remove containing blocks and clipping without moving
 * or remounting the video; restore every inline declaration and scroll offset. */
function releaseViewportContainingBlocks(container: HTMLElement | null): () => void {
  const properties: Record<string, string> = {
    transform: "none", translate: "none", rotate: "none", scale: "none", perspective: "none",
    filter: "none", "backdrop-filter": "none", "will-change": "auto", contain: "none",
    "clip-path": "none", overflow: "visible", "overflow-x": "visible", "overflow-y": "visible", "z-index": "1000",
  };
  const snapshots: { node: HTMLElement; scrollTop: number; scrollLeft: number; values: [string, string, string][] }[] = [];
  for (let node = container?.parentElement; node && node !== document.body; node = node.parentElement) {
    snapshots.push({ node, scrollTop: node.scrollTop, scrollLeft: node.scrollLeft,
      values: Object.keys(properties).map(property => [property, node!.style.getPropertyValue(property), node!.style.getPropertyPriority(property)]) });
    for (const [property, value] of Object.entries(properties)) node.style.setProperty(property, value, "important");
  }
  return () => {
    for (const { node, values } of snapshots) for (const [property, value, priority] of values) {
      if (value) node.style.setProperty(property, value, priority);
      else node.style.removeProperty(property);
    }
    for (const { node, scrollTop, scrollLeft } of snapshots) { node.scrollTop = scrollTop; node.scrollLeft = scrollLeft; }
  };
}

/**
 * Fullscreen + best-effort landscape lock for the camera live preview
 * (PLAN_GO2RTC.md §7.5 F6). Entirely additive to CameraLivePreview's own
 * WebRTC lifecycle: this hook never reads or writes any of that component's
 * session state (generationRef, hevcExcludedRef, transportRetryAttemptedRef,
 * iceSessionIdRef, sessionRef, or the `active`-driven mount effect) and must
 * never be the reason any of it resets. That is not a style preference --
 * PLAN_GO2RTC.md §7.2's server-side ICE downgrade decision is keyed on
 * iceSessionIdRef staying the SAME id across a session's own retries, and
 * hevcExcludedRef/transportRetryAttemptedRef are ONE-SHOT budgets that stop()
 * spends by resetting; a fullscreen toggle that accidentally called stop()
 * or remounted this component would silently reset a budget or a session id
 * an elderly viewer would never know to blame.
 *
 * Two real fullscreen paths exist, feature-detected rather than assumed --
 * Android Chrome and desktop browsers support one, iOS Safari the other, and
 * neither supports the other's API:
 *
 *   - Element.requestFullscreen() on the CONTAINER passed in as `containerRef`
 *     (not the <video> itself): works on Android Chrome and desktop
 *     Chrome/Firefox, and keeps this hook's own toggle button (and anything
 *     else rendered inside that container) visible over the video while
 *     fullscreen. screen.orientation.lock("landscape") is attempted -- never
 *     required -- only on this path, and only AFTER fullscreen has actually
 *     been entered: the Screen Orientation API rejects lock() before the
 *     document is fullscreen on every browser that implements it at all.
 *   - HTMLVideoElement.webkitEnterFullscreen() on iOS SAFARI ONLY:
 *     Element.requestFullscreen does not exist there for an arbitrary
 *     container -- WebKit restricts native fullscreen to <video> -- and this
 *     hands the whole experience to iOS's own native player, complete with
 *     its own controls and its own rotate-to-landscape behaviour. There is
 *     nothing for screen.orientation.lock() to do on this path (it is
 *     unsupported on iOS Safari regardless -- MDN documents it rejecting
 *     with NotSupportedError), so it is never attempted here.
 *
 * A rejection from either the fullscreen request or the orientation lock is
 * always swallowed, never thrown and never surfaced to the viewer: an
 * elderly person watching a camera should never see an error about an
 * entirely optional visual enhancement.
 */
export function useCameraFullscreen(
  containerRef: React.RefObject<HTMLElement | null>,
  videoRef: React.RefObject<HTMLVideoElement | null>,
): UseCameraFullscreenResult {
  const [supported, setSupported] = React.useState(false);
  const [isFullscreen, setIsFullscreen] = React.useState(false);
  const [covering, setCovering] = React.useState(false);
  const [containerStyle, setContainerStyle] = React.useState<React.CSSProperties | undefined>(undefined);

  // Feature detection reads the DOM (typeof a method on a real element), so
  // it has to run after mount -- there is nothing to detect during SSR, and
  // `document`/`screen` do not exist there at all.
  React.useEffect(() => {
    const hasContainerFullscreen = typeof document !== "undefined" && typeof document.exitFullscreen === "function" && typeof containerRef.current?.requestFullscreen === "function";
    const hasVideoFullscreen = typeof (videoRef.current as IOSVideoElement | null)?.webkitEnterFullscreen === "function";
    setSupported(hasContainerFullscreen || hasVideoFullscreen || isAndroidWebView());
  }, [containerRef, videoRef]);

  // The WebView path: follows the phone turning, and the back key leaves the
  // picture instead of the page (an entry is pushed on the way in).
  React.useLayoutEffect(() => {
    if (!covering) {
      setContainerStyle(undefined);
      return;
    }
    const restoreAncestors = releaseViewportContainingBlocks(containerRef.current);
    const restyle = () => setContainerStyle(coverViewportStyle());
    restyle();
    // This history entry only represents the fullscreen overlay. Letting the
    // app router process it can rebuild the page and lose the active player.
    const onBack = (event: PopStateEvent) => {
      event.stopImmediatePropagation();
      setCovering(false);
    };
    window.addEventListener("resize", restyle);
    window.visualViewport?.addEventListener("resize", restyle);
    window.addEventListener("popstate", onBack, true);
    return () => {
      window.removeEventListener("resize", restyle);
      window.visualViewport?.removeEventListener("resize", restyle);
      window.removeEventListener("popstate", onBack, true);
      restoreAncestors();
    };
  }, [covering, containerRef]);

  // Standard path's own state: fires on the container's requestFullscreen()/
  // exitFullscreen(), and equally on the browser's own Escape-key exit or a
  // system-level interruption (e.g. an incoming call) -- so this is the one
  // source of truth for "is the STANDARD path fullscreen right now", not a
  // flag toggle() sets optimistically.
  React.useEffect(() => {
    const onFullscreenChange = () => setIsFullscreen(document.fullscreenElement === containerRef.current);
    document.addEventListener("fullscreenchange", onFullscreenChange);
    return () => document.removeEventListener("fullscreenchange", onFullscreenChange);
  }, [containerRef]);

  // iOS Safari's native video player fires its OWN pair of events, not
  // fullscreenchange -- document.fullscreenElement never changes on that
  // path at all, so without this listener isFullscreen would stay false
  // (and this hook's own toggle button would show the wrong icon) for the
  // entire time the native iOS player is on screen.
  React.useEffect(() => {
    const video = videoRef.current as IOSVideoElement | null;
    if (!video) return;
    const onBegin = () => setIsFullscreen(true);
    const onEnd = () => setIsFullscreen(false);
    video.addEventListener("webkitbeginfullscreen", onBegin);
    video.addEventListener("webkitendfullscreen", onEnd);
    return () => {
      video.removeEventListener("webkitbeginfullscreen", onBegin);
      video.removeEventListener("webkitendfullscreen", onEnd);
    };
  }, [videoRef]);

  // PLAN_REF.MD §7.4: the `fullscreenerror` event is the ONE failure signal
  // requestFullscreen()'s own promise cannot report at all -- per spec it can
  // fire instead of (not in addition to) a promise rejection on some
  // browsers/situations, so a probe that only wrapped the promise would still
  // have a blind spot. Document-scoped, independent of which call site
  // (toggle() below) triggered it, so this listens for the whole component's
  // lifetime rather than only around one requestFullscreen() call.
  React.useEffect(() => {
    const onFullscreenError = () => {
      recordCameraDebugEvent(Date.now(), "fullscreen-error", "浏览器触发了 fullscreenerror 事件", {
        source: "fullscreenerror-event",
        errorName: null,
        errorMessage: null,
      });
    };
    document.addEventListener("fullscreenerror", onFullscreenError);
    return () => document.removeEventListener("fullscreenerror", onFullscreenError);
  }, []);

  const toggle = React.useCallback(() => {
    if (covering) {
      recordCameraDebugEvent(Date.now(), "fullscreen-toggle", "点击退出全屏", { path: "webview-cover" });
      // Pops the entry pushed on the way in; popstate above ends the cover.
      window.history.back();
      return;
    }
    if (isAndroidWebView()) {
      recordCameraDebugEvent(Date.now(), "fullscreen-toggle", "点击全屏播放（App 内铺满屏幕）", { path: "webview-cover" });
      window.history.pushState({ ...window.history.state, cameraFullscreen: true }, "");
      setCovering(true);
      return;
    }
    if (document.fullscreenElement) {
      recordCameraDebugEvent(Date.now(), "fullscreen-toggle", "点击退出全屏", { path: "container" });
      document.exitFullscreen().catch((error: unknown) => {
        // Nothing recoverable -- the viewer stays fullscreen, which is a far
        // less confusing outcome than an error about exiting a picture.
        // Previously a bare `.catch(() => {})`: §7.4 names this exact line
        // (originally ~113) as one of three silent failure paths that made
        // defect #4a's investigation stall on guesses instead of evidence.
        recordCameraDebugEvent(Date.now(), "fullscreen-error", "退出全屏失败", {
          source: "exitFullscreen",
          errorName: errorName(error),
          errorMessage: errorMessage(error),
        });
      });
      return;
    }

    const container = containerRef.current;
    if (container && typeof container.requestFullscreen === "function") {
      const orientationBefore = readOrientationType();
      recordCameraDebugEvent(Date.now(), "fullscreen-toggle", "点击全屏播放", { path: "container" });
      container
        .requestFullscreen()
        .then(() => {
          // The direct evidence for/against the leading #4a hypothesis
          // (PLAN_REF.MD §4.1): did document.fullscreenElement actually end
          // up pointing at OUR container after a successful resolve? If this
          // is false despite no rejection, fullscreen granted itself to a
          // DIFFERENT element than the one this hook asked for -- a fact no
          // amount of guessing at CSS could have surfaced without this read.
          const matchesContainer = document.fullscreenElement === container;
          recordCameraDebugEvent(Date.now(), "fullscreen-result", matchesContainer ? "已进入全屏，容器匹配" : "已进入全屏，但 fullscreenElement 与容器不一致", {
            matchesContainer,
          });

          const orientation = screen.orientation as OrientationWithLock | undefined;
          if (!orientation || typeof orientation.lock !== "function") {
            // §4.1.2's second piece of direct evidence: screen.orientation.type
            // read before AND after the (never-attempted, here) lock -- on a
            // device with no lock() at all these two reads are necessarily
            // equal, which is itself useful: it rules out "the lock silently
            // succeeded" as an explanation for whatever the viewer saw.
            recordCameraDebugEvent(Date.now(), "orientation-lock", "屏幕方向锁 API 不可用", {
              before: orientationBefore,
              after: readOrientationType(),
              outcome: "not-supported",
              errorName: null,
              errorMessage: null,
            });
            return;
          }
          orientation
            .lock("landscape")
            .then(() => {
              recordCameraDebugEvent(Date.now(), "orientation-lock", "已锁定横屏", {
                before: orientationBefore,
                after: readOrientationType(),
                outcome: "locked",
                errorName: null,
                errorMessage: null,
              });
            })
            .catch((error: unknown) => {
              // NotSupportedError (iOS Safari never reaches this branch at
              // all; some desktop browsers on a device with no accelerometer)
              // or SecurityError (permissions-policy) -- either way this is
              // the browser declining an optional enhancement, not a failure
              // of fullscreen itself, which already succeeded above.
              // Previously a bare `.catch(() => {})` (§7.4's second silent
              // path, originally ~126) -- `before`/`after` here are the
              // measurement §4.1.2 names as the direct evidence for the
              // leading #4a hypothesis (fullscreen succeeds, but a still-
              // portrait screen leaves the 16:9 picture as a narrow strip).
              recordCameraDebugEvent(Date.now(), "orientation-lock", "横屏锁定被拒绝", {
                before: orientationBefore,
                after: readOrientationType(),
                outcome: "rejected",
                errorName: errorName(error),
                errorMessage: errorMessage(error),
              });
            });
        })
        .catch((error: unknown) => {
          // requestFullscreen rejects without a preceding user gesture, or
          // when a permissions policy forbids it -- there is nothing to
          // recover from, so the viewer simply stays in the inline view.
          // Previously a bare `.catch(() => {})` (§7.4's third silent path,
          // originally ~134) -- §4.1.2 calls this exact rejection "a failure
          // path that never speaks", and not knowing whether it even fires is
          // the single biggest reason defect #4a's investigation stalled.
          recordCameraDebugEvent(Date.now(), "fullscreen-error", "进入全屏失败", {
            source: "requestFullscreen",
            errorName: errorName(error),
            errorMessage: errorMessage(error),
          });
        });
      return;
    }

    recordCameraDebugEvent(Date.now(), "fullscreen-toggle", "点击全屏播放（iOS 原生播放器）", { path: "ios-video" });
    const video = videoRef.current as IOSVideoElement | null;
    video?.webkitEnterFullscreen?.();
  }, [containerRef, videoRef, covering]);

  return { supported, isFullscreen: isFullscreen || covering, toggle, containerStyle, quarterTurned: containerStyle?.transform === QUARTER_TURN };
}
