import { notFound } from "next/navigation";
import { PlaybackSpeedHarness } from "./playback-speed-client";

// Read per request, like the other dev pages: the production image is the same
// build, and there this page must not exist.
export const dynamic = "force-dynamic";

/**
 * Hosts the real recording player (CameraPlaybackPlayer) on the day and moment named in
 * the query, so a browser test can drive it against the real recordings route and data session. Only in a process started with DASHBOARD_PLAYBACK_SPEED_HARNESS=1.
 */
export default function PlaybackSpeedPage() {
  if (process.env.DASHBOARD_PLAYBACK_SPEED_HARNESS !== "1") notFound();
  return <PlaybackSpeedHarness />;
}
