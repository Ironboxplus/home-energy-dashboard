"use client";

import * as React from "react";

// User's report: 「没权限-填写-有权限-开始直播但是录像始终没权限，得退出重新进才行」.
// The live preview owns its own access probe, so entering the camera password
// only re-ran THAT probe; the recordings timeline had already read once, got a
// 401 and stayed "unauthorized" until the dialog was closed and reopened. The
// preview announces the moment access flips from denied to allowed, and every
// camera read that can be denied (timeline, home card headline) re-reads on it.
export const CAMERA_ACCESS_GRANTED_EVENT = "camera-access-granted";

/**
 * The signal over an EventTarget: the browser uses `window`; taking the target
 * as a parameter lets a node test drive the very same code with a real
 * EventTarget instead of a window it does not have.
 */
export function createCameraAccessSignal(target: EventTarget) {
  return {
    announce: () => target.dispatchEvent(new Event(CAMERA_ACCESS_GRANTED_EVENT)),
    subscribe: (listener: () => void) => {
      target.addEventListener(CAMERA_ACCESS_GRANTED_EVENT, listener);
      return () => target.removeEventListener(CAMERA_ACCESS_GRANTED_EVENT, listener);
    },
  };
}

/**
 * Called on a denied -> allowed transition and on an allowed probe whose body
 * says issued_session: true (that probe just wrote the session cookie a
 * parallel read raced ahead of). Ordinary already-authorized opens never call
 * it. Listeners whose last read already succeeded should skip the re-read
 * (see use-camera-timeline.ts).
 */
export function announceCameraAccessGranted(): void {
  createCameraAccessSignal(window).announce();
}

/** A counter that increments each time access is granted; put it in a read effect's deps. */
export function useCameraAccessVersion(): number {
  const [version, setVersion] = React.useState(0);
  React.useEffect(() => createCameraAccessSignal(window).subscribe(() => setVersion((current) => current + 1)), []);
  return version;
}
