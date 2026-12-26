"use client";

import * as React from "react";
import { campusLocationSnapshotSchema, type CampusLocationSnapshot } from "@/contracts/campus-location";
import { reconnectDelayMs } from "@/features/realtime/reconnect-policy";

/**
 * The live campus location for /campus (PLAN-2026-12-17-campus-live-location.md §2.3).
 *
 * Order matters, and is the camera's: GET /api/v1/camera/access first. That
 * one request is the silent device registration (an approved device collects
 * its credential on it), so an unapproved phone is told "等待授权" and is
 * never asked for a password. Only an allowed device goes on to read
 * /api/v1/location/current and subscribe to /api/v1/location/stream.
 *
 * - Hidden page: the EventSource is closed (the server allows 16 listeners in
 *   all), and coming back to the foreground re-runs the whole sequence, so the
 *   first thing on screen after unlocking the phone is a fresh read.
 * - The browser retries a dropped stream by itself; when it gives up
 *   (readyState CLOSED -- a 401 after revocation, a proxy cut) the sequence
 *   restarts on reconnect-policy's 3 s .. 30 s backoff, never "give up".
 * - Awaiting approval: the probe repeats every 20 s, so the page opens by
 *   itself once the device is approved remotely.
 */

export type CampusAccess = "checking" | "allowed" | "awaiting-approval" | "revoked" | "unavailable";
export type CampusStreamStatus = "idle" | "connecting" | "open" | "reconnecting";

export type CampusLocationState = {
  readonly access: CampusAccess;
  readonly snapshot: CampusLocationSnapshot | null;
  readonly stream: CampusStreamStatus;
};

export type CampusLocationHandle = CampusLocationState & {
  readonly refresh: () => void;
  /** Admin-only; resolves false when the viewer may not, or the request failed. */
  readonly toggleSharing: (paused: boolean) => Promise<boolean>;
  readonly sharingBusy: boolean;
};

const ACCESS_URL = "/api/v1/camera/access";
const CURRENT_URL = "/api/v1/location/current";
const STREAM_URL = "/api/v1/location/stream";
const SHARING_URL = "/api/v1/location/sharing";
const APPROVAL_RECHECK_MS = 20_000;

function parseSnapshot(raw: unknown): CampusLocationSnapshot | null {
  const parsed = campusLocationSnapshotSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

async function probeAccess(signal: AbortSignal): Promise<CampusAccess> {
  const response = await fetch(ACCESS_URL, { cache: "no-store", signal });
  // Only the allowed branch answers 200 (contracts/camera-access.ts).
  if (response.ok) return "allowed";
  if (response.status === 401 || response.status === 403) {
    const body = (await response.json().catch(() => null)) as { state?: unknown } | null;
    return body?.state === "revoked" ? "revoked" : "awaiting-approval";
  }
  return "unavailable";
}

export function useCampusLocation(): CampusLocationHandle {
  const [state, setState] = React.useState<CampusLocationState>({ access: "checking", snapshot: null, stream: "idle" });
  const [cycle, setCycle] = React.useState(0);
  const [visible, setVisible] = React.useState(true);
  const [sharingBusy, setSharingBusy] = React.useState(false);
  const failuresRef = React.useRef(0);
  const canManageRef = React.useRef(false);
  canManageRef.current = state.snapshot?.can_manage_sharing === true;

  React.useEffect(() => {
    const syncVisibility = () => setVisible(document.visibilityState !== "hidden");
    const onOnline = () => setCycle((current) => current + 1);
    syncVisibility();
    document.addEventListener("visibilitychange", syncVisibility);
    window.addEventListener("online", onOnline);
    return () => {
      document.removeEventListener("visibilitychange", syncVisibility);
      window.removeEventListener("online", onOnline);
    };
  }, []);

  React.useEffect(() => {
    if (!visible) {
      setState((current) => (current.stream === "idle" ? current : { ...current, stream: "idle" }));
      return;
    }
    const controller = new AbortController();
    let disposed = false;
    let source: EventSource | null = null;
    let timer: number | undefined;

    const restartAfter = (ms: number) => {
      window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        if (!disposed) setCycle((current) => current + 1);
      }, ms);
    };

    const onSnapshot = (event: Event) => {
      let raw: unknown;
      try {
        raw = JSON.parse((event as MessageEvent<string>).data);
      } catch {
        return;
      }
      const snapshot = parseSnapshot(raw);
      if (snapshot && !disposed) setState((current) => ({ ...current, access: "allowed", snapshot, stream: "open" }));
    };

    const openStream = () => {
      const opened = new EventSource(STREAM_URL);
      source = opened;
      opened.addEventListener("snapshot", onSnapshot);
      opened.addEventListener("update", onSnapshot);
      opened.addEventListener("open", () => {
        failuresRef.current = 0;
        if (!disposed) setState((current) => ({ ...current, stream: "open" }));
      });
      opened.addEventListener("error", () => {
        if (disposed || source !== opened) return;
        if (opened.readyState === EventSource.CLOSED) {
          opened.close();
          source = null;
          setState((current) => ({ ...current, stream: "reconnecting" }));
          restartAfter(reconnectDelayMs(failuresRef.current++));
          return;
        }
        setState((current) => (current.stream === "reconnecting" ? current : { ...current, stream: "reconnecting" }));
      });
    };

    void (async () => {
      let access: CampusAccess;
      try {
        access = await probeAccess(controller.signal);
      } catch {
        if (disposed) return;
        access = "unavailable";
      }
      if (disposed) return;
      if (access !== "allowed") {
        // A revoked or never-approved device keeps nothing from an earlier session on screen.
        setState({ access, snapshot: null, stream: "idle" });
        restartAfter(access === "unavailable" ? reconnectDelayMs(failuresRef.current++) : APPROVAL_RECHECK_MS);
        return;
      }
      setState((current) => ({ ...current, access: "allowed", stream: "connecting" }));
      try {
        const response = await fetch(CURRENT_URL, { cache: "no-store", signal: controller.signal });
        if (disposed) return;
        if (response.status === 401 || response.status === 403) {
          setState({ access: "awaiting-approval", snapshot: null, stream: "idle" });
          restartAfter(APPROVAL_RECHECK_MS);
          return;
        }
        if (response.ok) {
          const snapshot = parseSnapshot(await response.json().catch(() => null));
          if (snapshot && !disposed) setState((current) => ({ ...current, snapshot }));
        }
      } catch {
        if (disposed) return;
        // The stream's own opening snapshot carries the same data; carry on.
      }
      if (!disposed) openStream();
    })();

    return () => {
      disposed = true;
      controller.abort();
      window.clearTimeout(timer);
      source?.close();
      source = null;
    };
  }, [visible, cycle]);

  const refresh = React.useCallback(() => setCycle((current) => current + 1), []);

  const toggleSharing = React.useCallback(async (paused: boolean): Promise<boolean> => {
    if (!canManageRef.current) return false;
    setSharingBusy(true);
    try {
      const response = await fetch(SHARING_URL, {
        method: "POST",
        cache: "no-store",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ paused }),
      });
      if (!response.ok) return false;
      const snapshot = parseSnapshot(await response.json().catch(() => null));
      if (snapshot) setState((current) => ({ ...current, snapshot }));
      return true;
    } catch {
      return false;
    } finally {
      setSharingBusy(false);
    }
  }, []);

  return React.useMemo(() => ({ ...state, refresh, toggleSharing, sharingBusy }), [state, refresh, toggleSharing, sharingBusy]);
}
