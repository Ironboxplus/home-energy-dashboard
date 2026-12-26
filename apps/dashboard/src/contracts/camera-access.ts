import { z } from "zod";
import { iceServerSchema } from "@/contracts/ice-servers";

/**
 * Public contract for GET /api/v1/camera/access (PLAN_CAMERA.md §7.3,
 * extended by PLAN_CAMERA_MEDIA.md §4 S2).
 *
 * Two shapes, not one with optional fields: `ice_servers` exists ONLY on the
 * allowed response. A caller that has not cleared resolveDeviceAccess must
 * never see a TURN relay address, so the denied shape does not carry the key
 * at all -- .strict() on both branches turns "someone added ice_servers to
 * the denied branch by accident" into a schema validation failure at the one
 * call site that builds this response, rather than a silent leak.
 */
export const cameraAccessAllowedResponseSchema = z.object({
  state: z.literal("allowed"),
  can_approve_devices: z.boolean(),
  ice_servers: z.array(iceServerSchema),
  /** True only when this response just minted and attached a brand-new session cookie. */
  issued_session: z.boolean().optional(),
}).strict();
export type CameraAccessAllowedResponse = z.infer<typeof cameraAccessAllowedResponseSchema>;

export const cameraAccessDeniedResponseSchema = z.object({
  state: z.enum(["awaiting-approval", "revoked"]),
  can_approve_devices: z.boolean(),
}).strict();
export type CameraAccessDeniedResponse = z.infer<typeof cameraAccessDeniedResponseSchema>;

export const cameraAccessResponseSchema = z.union([cameraAccessAllowedResponseSchema, cameraAccessDeniedResponseSchema]);
export type CameraAccessResponse = z.infer<typeof cameraAccessResponseSchema>;
