import { z } from "zod";

/**
 * The ICE server contract shared by every WebRTC feature in this app: live
 * camera preview (contracts/camera-access.ts), go2rtc's per-request ICE
 * injection (server/services/camera-go2rtc-ice.ts), and the COTURN REST
 * credential minter (server/opera/turn-rest.ts, despite its path -- it is not
 * opera-specific, camera-ice.ts calls it directly too).
 *
 * Used to live in contracts/opera-lab.ts, back when opera/lab's single-file
 * OPRA session was the only thing minting one of these. PLAN_GO2RTC_DATA.md
 * §2.2 retires that whole route tree; this schema outlives it because the
 * live camera path (never opera/lab-specific) still needs it.
 */
const iceUrlSchema = z.string().regex(/^(stun|turn|turns):/i);
export const iceServerSchema = z.object({
  // RTCIceServer.urls is spec-legal as either a bare string or an array
  // (https://www.w3.org/TR/webrtc/#rtciceserver-dictionary). The .transform()
  // always yields an array: go2rtc's UnmarshalICEServers
  // (apps/go2rtc/pkg/webrtc/helpers.go) requires a JSON array, so every
  // consumer of this schema -- config validation, the ICE session store, and
  // the wire header/body this schema is reused for -- gets the one shape the
  // Go side can actually read, without each having to remember to re-check it.
  urls: z.union([iceUrlSchema, z.array(iceUrlSchema).min(1).max(8)]).transform((urls) => (Array.isArray(urls) ? urls : [urls])),
  username: z.string().max(512).optional(),
  credential: z.string().max(512).optional(),
  credentialType: z.enum(["password", "oauth"]).optional(),
}).strict();

export type OperaIceServer = z.infer<typeof iceServerSchema>;
