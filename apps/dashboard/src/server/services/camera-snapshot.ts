import "server-only";

import { AgentDvrClient, type AgentDvrSnapshot, type AgentDvrSnapshotSize } from "@/server/agent-dvr/client";
import { readAgentDvrCredentials, type ServerEnvironment } from "@/server/env";

// PLAN_CAMERA.md §4: "不做多摄像头宫格（.209 凭据未知）" -- this dashboard has
// exactly one camera object in scope. Hardcoding it here (rather than a
// public query param) keeps the route from accidentally growing into a
// multi-camera picker before that credential/scope question is settled.
const CAMERA_OBJECT_ID = 2;

// PLAN_GO2RTC.md §7.3.1: a bare `grab.jpg?oid=2` (no size parameter) measured
// 320x240 against the real device -- a squashed 4:3 frame of a native
// 2560x1440 16:9 camera (PLAN_CAMERA.md:61), which the cover's own
// aspect-video + object-cover container then crops a second time. 1280x720
// is 16:9 (matches the source, so Agent DVR's hard stretch reintroduces no
// distortion), fills that container with zero cropping, and costs ~100 KB --
// see AgentDvrClient.getSnapshot's own doc comment for why the box must be
// 16:9 and why this stays well under Agent DVR's 3000px-per-side cap
// (anything above the source's own 2560 width is pure upscale, more bytes
// for no more information).
const COVER_SNAPSHOT_SIZE: AgentDvrSnapshotSize = { width: 1280, height: 720 };

/**
 * The home screen's snapshot cover (PLAN_CAMERA.md §4): fetches Agent DVR's
 * `grab.jpg?oid=2&size=1280x720` fresh on every call. Deliberately not
 * cached here -- Agent DVR is already decoding this frame continuously for
 * motion detection, so the marginal cost of one more JPEG grab is near zero,
 * and a server-side cache would just make the "此刻的画面" claim a lie sooner.
 */
export async function getCameraSnapshot(environment: ServerEnvironment): Promise<AgentDvrSnapshot> {
  const client = new AgentDvrClient(environment.AGENT_DVR_BASE_URL!, readAgentDvrCredentials(environment), environment.AGENT_DVR_TIMEOUT_MS);
  return client.getSnapshot(CAMERA_OBJECT_ID, COVER_SNAPSHOT_SIZE);
}
