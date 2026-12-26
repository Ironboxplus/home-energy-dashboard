"use client";

import * as React from "react";
import { MediaDataSession } from "@/features/media/data-session";
import { readStoredConnectionRoute } from "@/features/camera/stored-connection-route";
import { randomSessionId } from "@/features/camera/live-whep-session";

/**
 * One WebRTC data connection to `.11`'s go2rtc, owned by a piece of UI, plus
 * the frames fetched over it (PLAN_GO2RTC_DATA.md §2.1).
 *
 * The camera's expanded day and the opera page each hold one of these: the
 * pictures on screen and the media played come over the same connection,
 * and `.88` only carried the signalling that set it up. Shared here so the
 * two features cannot drift in how they connect, retry, cache or tear down.
 *
 * Images are fetched once per (key, width) and kept as object URLs for as
 * long as the owner asks for the same scope (signalUrl) -- across a
 * reconnect of that scope too: today's day reconnects whenever a new frame
 * is written (camera-timeline.tsx), and wiping every picture each time made
 * the whole day reload. They are revoked when the scope changes or the owner
 * goes. The connection closes when the owner asks for none (signalUrl null),
 * when the page is hidden, and on pagehide.
 */

const ACCESS_PROBE_URL = "/api/v1/camera/access";
/** How long the page may stay hidden before its data connection is closed. */
const HIDDEN_GRACE_MS = 5_000;

export type MediaSessionStatus = "idle" | "connecting" | "ready" | "failed";

export interface MediaSessionHandle {
  readonly status: MediaSessionStatus;
  readonly session: MediaDataSession | null;
  /** An object URL owned by this connection, or null when there is no such image. */
  readonly image: (key: string, width: number, priority?: "visible" | "prefetch") => Promise<string | null>;
  /** The object URL for an image already fetched, synchronously; null when it has not arrived (yet). */
  readonly peek: (key: string, width: number) => string | null;
  readonly retry: () => void;
}

const IDLE: MediaSessionHandle = { status: "idle", session: null, image: async () => null, peek: () => null, retry: () => {} };

const MediaSessionContext = React.createContext<MediaSessionHandle>(IDLE);

export function useMediaSession(): MediaSessionHandle {
  return React.useContext(MediaSessionContext);
}

export function MediaSessionProvider({ value, children }: { value: MediaSessionHandle; children: React.ReactNode }) {
  return <MediaSessionContext.Provider value={value}>{children}</MediaSessionContext.Provider>;
}

async function readIceServers(): Promise<RTCIceServer[]> {
  // The same TURN list the live preview gets; none just means no relay.
  try {
    const probe = await fetch(ACCESS_PROBE_URL, { cache: "no-store" });
    if (!probe.ok) return [];
    const body = (await probe.json().catch(() => null)) as { ice_servers?: RTCIceServer[] } | null;
    return Array.isArray(body?.ice_servers) ? body.ice_servers : [];
  } catch {
    return [];
  }
}

export interface MediaSessionPrefetch {
  /** Keys starting with this are fetched at `width` as soon as the connection is up. */
  readonly prefix: string;
  readonly width: number;
}

export function useMediaSessionHost(signalUrl: string | null, prefetch?: MediaSessionPrefetch): MediaSessionHandle {
  const [status, setStatus] = React.useState<MediaSessionStatus>("idle");
  const [session, setSession] = React.useState<MediaDataSession | null>(null);
  const [attempt, setAttempt] = React.useState(0);
  const [hidden, setHidden] = React.useState(false);
  const images = React.useRef(new Map<string, Promise<string | null>>());
  const resolved = React.useRef(new Map<string, string>());
  // One id per owner: a reconnect after a lock screen is still the same
  // viewer as far as the server's route decision is concerned.
  const sessionIdRef = React.useRef<string | null>(null);
  if (sessionIdRef.current === null && typeof window !== "undefined") sessionIdRef.current = randomSessionId();

  React.useEffect(() => {
    // A short trip away (pulling down the notification shade, a glance at
    // another app) must not cost a whole reconnect: the session is only torn
    // down once the page has stayed hidden for HIDDEN_GRACE_MS. Coming back
    // before that cancels the teardown and keeps the open session.
    let timer: ReturnType<typeof setTimeout> | null = null;
    const cancelTimer = () => {
      if (timer !== null) clearTimeout(timer);
      timer = null;
    };
    const onVisibility = () => {
      if (document.visibilityState === "hidden") {
        if (timer !== null) return;
        timer = setTimeout(() => {
          timer = null;
          setHidden(true);
        }, HIDDEN_GRACE_MS);
        return;
      }
      cancelTimer();
      setHidden(false);
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      cancelTimer();
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, []);

  React.useEffect(() => {
    // Requests still on their way belong to the connection that is going
    // away: they will settle (most likely to null) against it, and must not
    // be handed to a caller asking the next connection. Fetched pictures
    // (`resolved`) stay -- they belong to the scope.
    const pendingImages = images.current;
    pendingImages.clear();
    if (signalUrl === null || hidden) {
      setStatus("idle");
      setSession(null);
      return;
    }
    let cancelled = false;
    let opened: MediaDataSession | null = null;
    setStatus("connecting");
    setSession(null);
    void (async () => {
      try {
        const iceServers = await readIceServers();
        if (cancelled) return;
        opened = await MediaDataSession.connect({
          signalUrl,
          sessionId: sessionIdRef.current ?? undefined,
          route: readStoredConnectionRoute(),
          iceServers,
        });
        if (cancelled) {
          opened.close();
          return;
        }
        opened.onClose(() => {
          if (cancelled) return;
          pendingImages.clear();
          setStatus("failed");
        });
        setSession(opened);
        setStatus("ready");
      } catch {
        if (!cancelled) setStatus("failed");
      }
    })();
    const onPageHide = () => opened?.close();
    window.addEventListener("pagehide", onPageHide);
    return () => {
      cancelled = true;
      window.removeEventListener("pagehide", onPageHide);
      opened?.close();
      pendingImages.clear();
    };
  }, [signalUrl, hidden, attempt]);

  // The pictures belong to the scope, not to one connection of it.
  React.useEffect(() => {
    const pending = images.current;
    const urls = resolved.current;
    return () => {
      pending.clear();
      for (const url of urls.values()) URL.revokeObjectURL(url);
      urls.clear();
    };
  }, [signalUrl]);

  const image = React.useCallback(async (key: string, width: number, priority: "visible" | "prefetch" = "visible"): Promise<string | null> => {
    const cacheKey = `${key}@${width}`;
    const done = resolved.current.get(cacheKey);
    if (done) return done;
    if (!session || !session.entries.some((entry) => entry.key === key)) return null;
    const cached = images.current.get(cacheKey);
    if (cached) {
      // Still on its way: a visible ask moves a queued prefetch forward.
      if (priority === "visible") void session.image(key, width, "visible").catch(() => undefined);
      return cached;
    }
    const pending: Promise<string | null> = session.image(key, width, priority).then(
      (blob) => {
        const url = URL.createObjectURL(blob);
        resolved.current.set(cacheKey, url);
        return url;
      },
      () => {
        // A failed image may succeed later (a busy moment on `.11`); forget
        // it so the next ask retries instead of caching "no". Only our own
        // entry: a reconnect may already have put a newer request there.
        if (images.current.get(cacheKey) === pending) images.current.delete(cacheKey);
        return null;
      },
    );
    images.current.set(cacheKey, pending);
    return pending;
  }, [session]);

  const prefetchPrefix = prefetch?.prefix ?? null;
  const prefetchWidth = prefetch?.width ?? 0;
  React.useEffect(() => {
    if (!session || prefetchPrefix === null) return;
    // Newest first (keys carry an ISO instant, so they sort by time): the day
    // opens on its newest visit, and that is where a drag starts from.
    const keys = session.entries
      .filter((entry) => entry.kind === "image" && entry.key.startsWith(prefetchPrefix))
      .map((entry) => entry.key)
      .sort()
      .reverse();
    for (const key of keys) void image(key, prefetchWidth, "prefetch");
  }, [session, image, prefetchPrefix, prefetchWidth]);

  const peek = React.useCallback((key: string, width: number) => resolved.current.get(`${key}@${width}`) ?? null, []);
  const retry = React.useCallback(() => setAttempt((current) => current + 1), []);

  return React.useMemo(() => ({ status, session, image, peek, retry }), [status, session, image, peek, retry]);
}

/**
 * One image from the surrounding connection as an object URL, or null while
 * loading / when there is none. `key` null asks for nothing. An image already
 * fetched is returned on the very first render -- no placeholder flash while
 * a drag moves across pictures that are already here.
 */
export function useSessionImage(key: string | null, width: number): { url: string | null; state: "idle" | "loading" | "loaded" | "unavailable" } {
  const { image, peek, status } = useMediaSession();
  // `source` is the connection's image() the answer came from: a "no" from a
  // connection that has since been replaced says nothing about the new one,
  // so it must not keep this image on "unavailable" after a reconnect.
  const [result, setResult] = React.useState<{ key: string | null; width: number; url: string | null; source: MediaSessionHandle["image"] | null }>({ key: null, width: 0, url: null, source: null });
  const ready = key ? peek(key, width) : null;
  React.useEffect(() => {
    if (!key || ready || status !== "ready") return;
    let cancelled = false;
    void image(key, width).then((url) => {
      if (!cancelled) setResult({ key, width, url, source: image });
    });
    return () => { cancelled = true; };
  }, [key, width, ready, image, status]);
  if (!key) return { url: null, state: "idle" };
  if (ready) return { url: ready, state: "loaded" };
  if (status === "failed") return { url: null, state: "unavailable" };
  if (result.key !== key || result.width !== width || result.source !== image) return { url: null, state: status === "idle" ? "idle" : "loading" };
  return result.url ? { url: result.url, state: "loaded" } : { url: null, state: "unavailable" };
}
