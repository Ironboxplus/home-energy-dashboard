"use client";

import * as React from "react";
import type { OperaCatalogItem } from "@/contracts/opera";
import { describePlaybackFailureAt, type PlaybackLoadStep } from "@/domain/camera/media-loading-status";
import { locateMedia, withPart, type StreamClock } from "@/domain/camera/stream-clock";
import { useMediaSession } from "@/features/media/media-session-host";
import { MseStreamPlayer } from "@/features/camera/playback/mse-stream-player";
import { resumePoint, useOperaShell } from "@/features/opera/opera-shell";
import { PROGRESS_INTERVAL_MS, reportOperaProgress } from "@/features/opera/opera-progress";

export type OperaPlaybackView =
  | { readonly kind: "idle" }
  | { readonly kind: "connecting"; readonly step: PlaybackLoadStep; readonly startedAt: number }
  | { readonly kind: "playing" }
  | { readonly kind: "ended" }
  | { readonly kind: "failed"; readonly message: string };

const POSITION_POLL_MS = 250;

const ERROR_MESSAGE: Record<string, string> = {
  not_found: "这出戏暂时找不到。",
  busy: "家里的电脑正忙，请稍后再试。",
  closed: "和家里的电脑连不上，暂时无法播放。",
  timeout: "这出戏未能在合理时间内出现画面，这台设备可能无法播放它的编码格式。",
};

/**
 * One performance's playback, without any picture of its own (PLAN_ONDEMAND_PLAYBACK.md §8): a one-item stream
 * over the /opera page's data connection into `video`; the library is H.264 + AAC mp4, so always `copy`. A seek is a new stream at that second. The 换台 screen
 * draws around it.
 *
 * Leaving (unmounting) reports where it stopped, so swiping away mid-way
 * keeps the place for when the viewer swipes back.
 */
export function useOperaPlayback(item: OperaCatalogItem, video: React.RefObject<HTMLVideoElement | null>) {
  const media = useMediaSession();
  const { rememberPosition } = useOperaShell();
  const player = React.useRef<MseStreamPlayer | null>(null);
  const clock = React.useRef<StreamClock | null>(null);
  const attempt = React.useRef(0);
  const [view, setView] = React.useState<OperaPlaybackView>({ kind: "idle" });
  const [paused, setPaused] = React.useState(false);
  const duration = item.durationSeconds;
  const [position, setPosition] = React.useState(() => resumePoint(item) ?? 0);
  const [scrub, setScrub] = React.useState<number | null>(null);
  const [seeking, setSeeking] = React.useState<{ seconds: number; startedAt: number } | null>(null);
  const positionRef = React.useRef(position);
  positionRef.current = position;
  const pausedRef = React.useRef(paused);
  pausedRef.current = paused;

  const stop = React.useCallback((report: boolean, beacon = false) => {
    attempt.current += 1;
    if (report && player.current) reportOperaProgress(item.id, positionRef.current, "stop", true, beacon);
    player.current?.destroy();
    player.current = null;
  }, [item.id]);

  /** A new stream from `from` seconds in. */
  const begin = React.useCallback((from: number) => {
    const element = video.current;
    if (!player.current || !element) return;
    clock.current = { speed: 1, requestedStartMs: from * 1000, itemSeconds: [duration > 0 ? duration : Number.POSITIVE_INFINITY], parts: [] };
    player.current.restart({ key: `media:${item.id}`, startMs: from * 1000, variant: "copy", speed: 1 });
    // Sound on where the page has had a tap; a browser that refuses gets the picture muted.
    element.muted = false;
    void element.play().catch(() => { element.muted = true; return element.play().catch(() => undefined); });
  }, [video, item.id, duration]);

  const start = React.useCallback(async (from: number) => {
    stop(false);
    const element = video.current;
    const session = media.session;
    setView({ kind: "connecting", step: "opening-channel", startedAt: Date.now() });
    if (!session || !element) {
      setView({ kind: "failed", message: describePlaybackFailureAt("opening-channel", "和家里的电脑还没连上") });
      return;
    }
    setView({ kind: "connecting", step: "awaiting-first-frame", startedAt: Date.now() });
    player.current = new MseStreamPlayer(element, session, {
      onMime: () => undefined,
      onPart: (part) => { if (clock.current) clock.current = withPart(clock.current, part); },
      onFirstFrame: () => {
        setView({ kind: "playing" });
        setPaused(false);
        setSeeking(null);
        setScrub(null);
        reportOperaProgress(item.id, positionRef.current, "start", false);
      },
      onEnded: () => {
        setView({ kind: "ended" });
        reportOperaProgress(item.id, 0, "stop", true);
        rememberPosition(item.id, 0);
      },
      onError: (code, message) => {
        stop(false);
        setSeeking(null);
        setScrub(null);
        setView({ kind: "failed", message: ERROR_MESSAGE[code] ?? describePlaybackFailureAt("awaiting-first-frame", message ?? "") });
      },
    });
    setPosition(from);
    begin(from);
  }, [media.session, video, item.id, stop, begin, rememberPosition]);

  // Leaving the page (or this performance) reports where it stopped.
  React.useEffect(() => {
    const onPageHide = () => stop(true, true);
    window.addEventListener("pagehide", onPageHide);
    return () => {
      window.removeEventListener("pagehide", onPageHide);
      rememberPosition(item.id, positionRef.current);
      stop(true);
    };
  }, [stop, rememberPosition, item.id]);

  const playing = view.kind === "playing";
  React.useEffect(() => {
    if (!playing) return;
    const poll = window.setInterval(() => {
      if (scrub !== null || seeking !== null || !clock.current || !player.current) return;
      const at = locateMedia(clock.current, player.current.mediaSeconds());
      if (at) setPosition(at.sourceSeconds);
    }, POSITION_POLL_MS);
    const report = window.setInterval(() => reportOperaProgress(item.id, positionRef.current, "progress", pausedRef.current), PROGRESS_INTERVAL_MS);
    return () => {
      window.clearInterval(poll);
      window.clearInterval(report);
    };
  }, [playing, scrub, seeking, item.id]);

  const togglePause = React.useCallback(() => {
    if (view.kind === "ended") {
      void start(0);
      return;
    }
    if (view.kind !== "playing") return;
    if (paused) {
      void video.current?.play();
      setPaused(false);
    } else {
      video.current?.pause();
      setPaused(true);
      reportOperaProgress(item.id, positionRef.current, "progress", true);
    }
  }, [view.kind, paused, start, item.id, video]);

  const commitSeek = React.useCallback((seconds: number) => {
    if (view.kind === "ended") {
      void start(seconds);
      return;
    }
    if (view.kind !== "playing") return;
    setScrub(seconds);
    setSeeking({ seconds, startedAt: Date.now() });
    setPosition(seconds);
    begin(seconds);
  }, [view.kind, start, begin]);

  return {
    media,
    view,
    paused,
    duration,
    /** Where the bar shows: the dragged-to point while scrubbing, the clock otherwise. */
    shown: Math.min(duration, Math.max(0, scrub ?? position)),
    scrub,
    seeking,
    start,
    togglePause,
    setScrub,
    commitSeek,
    /** Back to where it was idle, e.g. after a failure. */
    reset: React.useCallback(() => setView({ kind: "idle" }), []),
  };
}

export type OperaPlayback = ReturnType<typeof useOperaPlayback>;
