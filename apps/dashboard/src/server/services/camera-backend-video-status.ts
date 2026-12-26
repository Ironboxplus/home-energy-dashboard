import "server-only";

import { AgentDvrClient, type AgentDvrObjectStatus } from "@/server/agent-dvr/client";
import { readAgentDvrCredentials, type ServerEnvironment } from "@/server/env";

// PLAN_CAM_NEXT.md WP-5's "后端视频状态" node (team-lead review, 2026-09-11):
// this dashboard has exactly one camera object in scope (id 2, typeId 2 --
// the OTHER object, id 1, is the paired microphone) -- the SAME hardcoded
// pair camera-snapshot.ts's CAMERA_OBJECT_ID and camera-recording-timeline.ts's
// CAMERA_OBJECT_TYPE_ID already use, for the identical reason (PLAN_CAMERA.md
// §4: no multi-camera picker).
const CAMERA_OBJECT_ID = 2;
const CAMERA_OBJECT_TYPE_ID = 2;

/**
 * Best-effort probe of Agent DVR's own live device status, for the
 * observability route's media-chain response. Mirrors
 * server/services/camera-go2rtc-ice.ts's fetchStreamSnapshot in spirit: this
 * rides alongside the main observability response and must never be able to
 * break it just because Agent DVR is momentarily unreachable, so every
 * failure (unconfigured, network error, timeout, malformed response)
 * collapses to `null` here -- the caller (media-chain.ts's
 * backend-video-status node) already treats `null` as "unknown", the exact
 * distinction team-lead's review asked for: "取不到（上游不可达/字段缺失）
 * 为 unknown", never coerced to a fabricated "ok" or "degraded".
 */
export async function fetchCameraBackendVideoStatus(environment: ServerEnvironment, timeoutMs: number): Promise<AgentDvrObjectStatus | null> {
  if (!environment.AGENT_DVR_BASE_URL || !environment.AGENT_DVR_CREDENTIALS_FILE) return null;
  try {
    const client = new AgentDvrClient(environment.AGENT_DVR_BASE_URL, readAgentDvrCredentials(environment), timeoutMs);
    return await client.getObjects(CAMERA_OBJECT_ID, CAMERA_OBJECT_TYPE_ID);
  } catch {
    // Every failure -- transport (AgentDvrUnavailableError), a malformed
    // credentials file, anything -- collapses to null here, matching
    // fetchStreamSnapshot's own "best-effort, never able to break the main
    // response" contract exactly. A misconfigured credentials file is a real
    // deployment bug, but it belongs to whatever ALREADY depends on Agent DVR
    // being configured correctly (the snapshot cover, the recordings index),
    // not to this probe riding alongside the observability response.
    return null;
  }
}
