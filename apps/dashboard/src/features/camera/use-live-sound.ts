"use client";

import * as React from "react";

const SOUND_STORAGE_KEY = "camera-live-sound";

function readWantsSound(): boolean {
  if (typeof window === "undefined") return true;
  try {
    // An old forever-"off" from before sound was remembered per visit only.
    window.localStorage.removeItem(SOUND_STORAGE_KEY);
    return window.sessionStorage.getItem(SOUND_STORAGE_KEY) !== "off";
  } catch {
    return true;
  }
}

/**
 * Sound on by default, the way every video site does it (user, 2026-09-26:
 * "直播没有声音", "你见过那个播放视频的网站会问用户要不要声音的").
 *
 * The <video> starts muted -- that is what lets it autoplay at all, on every
 * browser -- and once it is playing this unmutes it. A viewer who has tapped
 * the page (pressed play, released the timeline) hears it straight away; a
 * browser that still refuses leaves the picture running muted, and the
 * speaker button is the gesture that unmutes it. Turning sound off lasts for
 * this visit to the page (shared by live and playback); the next visit starts
 * with sound again (user, 2026-10-07: "声音应该是默认开启的").
 *
 * `hasAudio` comes from the caller: a live stream knows from its tracks, a
 * recording from its file index. Without audio no speaker button is shown.
 */
export function useVideoSound(videoRef: React.RefObject<HTMLVideoElement | null>, playing: boolean, hasAudio: boolean) {
  const [muted, setMuted] = React.useState(true);
  const wantsSoundRef = React.useRef(readWantsSound());

  React.useEffect(() => {
    const video = videoRef.current;
    if (!playing || !hasAudio || !video) return;
    let cancelled = false;
    const unmute = () => {
      if (cancelled || !wantsSoundRef.current || !video.muted) return;
      video.muted = false;
      setMuted(false);
      // A refusal pauses the element; put the picture back, muted.
      void video.play().catch(() => {
        if (cancelled) return;
        video.muted = true;
        setMuted(true);
        void video.play().catch(() => undefined);
      });
    };
    // The icon follows the element, whoever muted it.
    const sync = () => {
      if (!cancelled) setMuted(video.muted);
    };
    unmute();
    // A quality switch or the next file reloads the element without leaving
    // "playing", and the player mutes it again to start it without a gesture.
    // That can land after its "loadeddata" (Media Source fires it as soon as
    // the first part is appended), so "playing" -- after every play() -- is
    // the one that always comes last.
    video.addEventListener("loadeddata", unmute);
    video.addEventListener("playing", unmute);
    video.addEventListener("volumechange", sync);
    return () => {
      cancelled = true;
      video.removeEventListener("loadeddata", unmute);
      video.removeEventListener("playing", unmute);
      video.removeEventListener("volumechange", sync);
    };
  }, [playing, hasAudio, videoRef]);

  const toggle = React.useCallback(() => {
    const video = videoRef.current;
    if (!video) return;
    const next = !video.muted;
    video.muted = next;
    setMuted(next);
    wantsSoundRef.current = !next;
    try {
      window.sessionStorage.setItem(SOUND_STORAGE_KEY, next ? "off" : "on");
    } catch {
      // Private mode: the choice lasts for this page only.
    }
    if (!next) void video.play().catch(() => undefined);
  }, [videoRef]);

  return { hasAudio: playing && hasAudio, muted, toggle };
}

/** Live: whether there is anything to hear is read off the WebRTC stream itself. */
export function useLiveSound(videoRef: React.RefObject<HTMLVideoElement | null>, playing: boolean) {
  const [hasAudio, setHasAudio] = React.useState(false);

  React.useEffect(() => {
    const video = videoRef.current;
    if (!playing || !video) {
      setHasAudio(false);
      return;
    }
    let watched: MediaStream | null = null;
    const check = () => {
      const stream = video.srcObject instanceof MediaStream ? video.srcObject : null;
      // A quality switch replaces srcObject without leaving "playing".
      if (stream !== watched) {
        watched?.removeEventListener("addtrack", check);
        watched = stream;
        watched?.addEventListener("addtrack", check);
      }
      setHasAudio(!!stream && stream.getAudioTracks().length > 0);
    };
    check();
    video.addEventListener("loadeddata", check);
    return () => {
      video.removeEventListener("loadeddata", check);
      watched?.removeEventListener("addtrack", check);
    };
  }, [playing, videoRef]);

  return useVideoSound(videoRef, playing, hasAudio);
}
