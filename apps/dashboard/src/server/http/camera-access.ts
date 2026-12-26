import "server-only";

import { type DeviceAccessDecision } from "@/domain/device-authorization";
import { apiError } from "@/server/http/api-response";
import { resolveDeviceAccess } from "@/server/services/device-access";

/**
 * PLAN_CAMERA.md §7.3's single check point, in front of every camera read.
 *
 * Why it exists ahead of the rest of the auth work: on 2026-09-08 all four
 * camera GET routes ran under withPublicRequestContext with no guard at all,
 * and /api/v1/camera/narrative/daily was returning real household narrative
 * for the previous day to anyone on the internet. snapshot and recordings
 * were answering 503 only because AGENT_DVR_* was unset on the deployed
 * instance -- nothing was refusing them, so finishing the deployment
 * configuration would have published live frames of the house.
 *
 * This guards reads only. The narrative POST routes keep their own bearer
 * check (requireIngestToken): that is the VLM batch job on .11 writing in, a
 * machine path with a machine credential, and a device check in front of it
 * would break the pipeline that fills these tables.
 *
 * The energy dashboard stays public-read -- §7.1's last clause is explicit
 * that the site as a whole is deliberately open and only the camera (and now
 * opera) endpoints get locked.
 */

const DENIAL_MESSAGES: Record<Extract<DeviceAccessDecision, { allow: false }>["reason"], string> = {
  // §7.2: this replaces "请确认在家中 Wi-Fi 下查看". The viewer is not being
  // asked to fix anything, and never to type anything.
  "awaiting-approval": "等待授权。",
  revoked: "这台设备的授权已被撤销。",
  "unknown-device": "等待授权。",
  "no-device-identity": "等待授权。",
};

/**
 * Mirrors requireIngestToken's shape: a Response to short-circuit with, or
 * null to proceed.
 */
export function requireCameraAccess(request: Request, requestId: string): Response | null {
  const decision = resolveDeviceAccess(request);
  if (decision.allow) return null;
  // One wire response for every denial reason. The reasons stay distinct in
  // the domain layer because §7.2's UI needs them, but the browser learns
  // which state it is in from GET /api/v1/camera/access, not from the body of
  // a refusal -- so this stays a single shape and cannot become an oracle.
  return apiError("unauthorized", DENIAL_MESSAGES[decision.reason], requestId, 401);
}
