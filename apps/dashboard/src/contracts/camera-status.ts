import { z } from "zod";

export const cameraStatusSchema = z.object({
  checkedAt: z.string().datetime(),
  device: z.object({
    connected: z.boolean(), online: z.boolean(), recording: z.boolean(), detected: z.boolean(),
    width: z.number(), height: z.number(),
  }).nullable(),
});
export type CameraStatus = z.infer<typeof cameraStatusSchema>;
