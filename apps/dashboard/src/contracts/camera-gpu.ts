import { z } from "zod";

/**
 * One reading of the home computer's graphics card, as go2rtc's
 * `GET /api/gpu/stream` sends it and as the dashboard relays it
 * (`GET /api/v1/camera/gpu/stream`, event `gpu`). Percentages of device 0.
 */
const percent = z.number().int().min(0).max(100);

export const cameraGpuSampleSchema = z.object({
  gpu: percent,
  enc: percent,
  dec: percent,
  at: z.string().datetime(),
});
export type CameraGpuSample = z.infer<typeof cameraGpuSampleSchema>;
