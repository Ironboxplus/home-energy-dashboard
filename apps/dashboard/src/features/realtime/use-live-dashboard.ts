"use client";

import { useCallback, useEffect, useReducer, useRef } from "react";
import type { DashboardSnapshot } from "@/contracts/dashboard";
import { streamEnvelopeSchema } from "@/contracts/events";
import type { StreamEnvelope } from "@/contracts/events";
import { initialLiveState, reduceLiveEvent, setBrowserStatus } from "@/features/realtime/live-reducer";
import { reportBrowserObservation } from "@/features/realtime/browser-observability";
import { STREAM_STALE_AFTER_MS, WATCHDOG_POLL_MS, shouldRebuildStream } from "@/features/realtime/reconnect-policy";

export function useLiveDashboard(initialSnapshot: DashboardSnapshot, clientReleaseId: string) {
  const [state, dispatch] = useReducer(reduceLiveAction, initialSnapshot, initialLiveState);
  const eventSource = useRef<EventSource | null>(null);
  const lastSignalAt = useRef(Date.now());
  // PLAN_UI_FIX_3 §1: the watchdog used to only ever dispatch a status and
  // report an observability event on staleness -- it never called
  // reconnect(), so a phone that kept its Wi-Fi association but lost the
  // route to the server (navigator.onLine stays true, no online/offline
  // event, page stays foregrounded so no visibilitychange either) showed
  // "正在重连" forever with nothing actually reconnecting. These three refs
  // feed reconnect-policy.ts's pure shouldRebuildStream, which the watchdog
  // now drives recovery from.
  const lastAttemptAt = useRef(0);
  const attempt = useRef(0);
  // Whether an `onopen` has ever fired -- distinguishes the very first
  // connection ("connecting") from every recovery after a connection that
  // did once succeed ("reconnecting"), so the status text never claims a
  // network problem before this browser has even tried once.
  const everLive = useRef(false);
  // Tracks whether the current stall has already been reported, so the 5s
  // watchdog poll below reports "the stream stalled" exactly once per stall
  // episode instead of once per poll for as long as it stays stale -- the
  // same per-process write-budget waste §12.7 removed the web_vital producer
  // for. Cleared the moment a real signal arrives (see `consume` below).
  const watchdogReported = useRef(false);
  const reconnect = useCallback(() => {
    lastAttemptAt.current = Date.now();
    attempt.current += 1;
    eventSource.current?.close();
    // Cleared even on the offline early-return below, so the watchdog's
    // "no EventSource at all" reading of sourceClosed stays true and it
    // keeps retrying on schedule instead of assuming a source that no
    // longer exists is still doing something.
    eventSource.current = null;
    dispatch({ kind: "browser", status: navigator.onLine ? (everLive.current ? "reconnecting" : "connecting") : "offline" });
    if (!navigator.onLine) return;
    const source = new EventSource("/api/v1/events");
    eventSource.current = source;
    const consume = (message: MessageEvent<string>) => {
      let payload: unknown;
      try { payload = JSON.parse(message.data); } catch { return; }
      const parsed = streamEnvelopeSchema.safeParse(payload);
      if (!parsed.success) return;
      lastSignalAt.current = Date.now();
      watchdogReported.current = false;
      if (parsed.data.type === "hello" && parsed.data.data.release_id !== clientReleaseId) {
        const guard = `home-energy-release-reload:${parsed.data.data.release_id}`;
        if (sessionStorage.getItem(guard) !== "1") {
          sessionStorage.setItem(guard, "1");
          window.location.reload();
          return;
        }
      }
      dispatch({ kind: "event", event: parsed.data as StreamEnvelope });
    };
    // A manually-built EventSource carries no Last-Event-ID, unlike the
    // browser's own built-in retry -- so the broker replies with a full
    // `snapshot` frame rather than an incremental replay (see
    // event-broker.ts's initialFrames). That is exactly what a phone coming
    // back from a long stall needs: it may have missed an unbounded number
    // of updates, and a snapshot is the only honest way to catch it up.
    for (const type of ["hello", "snapshot", "measurement.updated", "source.status", "sync.status", "reset", "heartbeat"] as const) source.addEventListener(type, consume as EventListener);
    source.onopen = () => {
      everLive.current = true;
      attempt.current = 0;
      dispatch({ kind: "browser", status: "live" });
    };
    source.onerror = () => dispatch({ kind: "browser", status: navigator.onLine ? (everLive.current ? "reconnecting" : "connecting") : "offline" });
  }, [clientReleaseId]);

  useEffect(() => {
    reconnect();
    const online = () => {
      attempt.current = 0;
      reconnect();
    };
    const offline = () => dispatch({ kind: "browser", status: "offline" });
    const visible = () => {
      if (document.visibilityState !== "visible") return;
      const sourceClosed = !eventSource.current || eventSource.current.readyState === EventSource.CLOSED;
      if (sourceClosed || Date.now() - lastSignalAt.current > STREAM_STALE_AFTER_MS) {
        attempt.current = 0;
        reconnect();
      }
    };
    // The self-healing driver (PLAN_UI_FIX_3 §1): `online` and
    // `visibilitychange` above are the fast paths for the cases that still
    // fire one; this poll is what recovers when neither does, which is
    // precisely the phone-drops-route scenario that used to hang forever.
    const watchdog = window.setInterval(() => {
      const now = Date.now();
      const source = eventSource.current;
      // CONNECTING does not count as closed -- that is the browser's own
      // `retry: 3000` still working (event-broker.ts sends it), and racing
      // a manual reconnect against it would just tear down a connection
      // attempt already in flight.
      const sourceClosed = !source || source.readyState === EventSource.CLOSED;
      if (now - lastSignalAt.current > STREAM_STALE_AFTER_MS) {
        // A phone whose own network is fine but whose route to the server
        // is broken is not told to go fix its phone -- that would send an
        // elderly user off to reboot a router that was never the problem.
        dispatch({ kind: "browser", status: navigator.onLine ? "reconnecting" : "offline" });
        // A genuine "the stream stalled" signal (PLAN_UI_FIX_2 §12.7) -- this
        // used to only ever dispatch local state, leaving the sse_watchdog
        // schema/route/storage path with no producer.
        if (!watchdogReported.current) {
          watchdogReported.current = true;
          reportBrowserObservation("sse_watchdog", "stream", 0);
        }
      }
      if (shouldRebuildStream({ now, lastSignalAt: lastSignalAt.current, lastAttemptAt: lastAttemptAt.current, attempt: attempt.current, sourceClosed })) {
        reconnect();
      }
    }, WATCHDOG_POLL_MS);
    window.addEventListener("online", online);
    window.addEventListener("offline", offline);
    document.addEventListener("visibilitychange", visible);
    return () => {
      window.clearInterval(watchdog);
      window.removeEventListener("online", online);
      window.removeEventListener("offline", offline);
      document.removeEventListener("visibilitychange", visible);
      eventSource.current?.close();
      eventSource.current = null;
    };
  }, [clientReleaseId, reconnect]);
  return state;
}

function reduceLiveAction(state: ReturnType<typeof initialLiveState>, action: { kind: "event"; event: StreamEnvelope } | { kind: "browser"; status: "connecting" | "live" | "reconnecting" | "offline" }) {
  return action.kind === "event" ? reduceLiveEvent(state, action.event) : setBrowserStatus(state, action.status);
}
