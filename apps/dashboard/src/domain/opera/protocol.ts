import { z } from "zod";

// OPRA v2: the browser-side mirror of apps/go2rtc/pkg/opra/protocol.go. HELLO/IMAGE serve a day's catalog and
// thumbnails; PLAY/CREDIT/STOP/SINIT/SPART/SEND stream recordings (PLAN_ONDEMAND_PLAYBACK.md §2).
export const OPRA_PROTOCOL_VERSION = 2 as const;
export const OPRA_HEADER_BYTES = 36;
/** Largest frame total (one segment / one image) either end accepts: pkg/opra MaxRead, 4 MiB on both sides. */
export const OPRA_MAX_READ = 4 << 20;
export const OPRA_MIN_IMAGE_WIDTH = 32;
export const OPRA_MAX_IMAGE_WIDTH = 1280;

export const operaEntryKindSchema = z.enum(["media", "image"]);
export type OperaEntryKind = z.infer<typeof operaEntryKindSchema>;

/**
 * One HELLO catalog item. Deliberately carries no source/path: the whole
 * point of PLAN_GO2RTC_DATA.md §0.3① is that the browser only ever learns
 * opaque keys, never filesystem locations.
 */
export const operaEntrySchema = z.object({
  key: z.string().min(1).max(200),
  kind: operaEntryKindSchema,
  startMs: z.number().int().optional(),
  durationMs: z.number().int().nonnegative().optional(),
  label: z.string().max(200).optional(),
}).strict();
export type OperaEntry = z.infer<typeof operaEntrySchema>;

// PLAY/CREDIT/STOP go browser -> go2rtc; SINIT/SPART/SEND come back (ERROR carries requestId = streamId).
const STREAM_CONTROL_TYPES = ["PLAY", "CREDIT", "STOP", "SINIT", "SPART", "SEND"] as const;
export const STREAM_VARIANTS = ["copy", "h264"] as const;
export type StreamVariant = (typeof STREAM_VARIANTS)[number];
export const STREAM_SPEEDS = [1, 4, 10, 100] as const;
export type StreamSpeed = (typeof STREAM_SPEEDS)[number];
const streamIdSchema = z.number().int().min(0).max(0xffff_ffff);
const msSchema = z.number().int().min(Number.MIN_SAFE_INTEGER).max(Number.MAX_SAFE_INTEGER);

export const operaControlSchema = z.object({
  v: z.literal(OPRA_PROTOCOL_VERSION),
  type: z.enum(["HELLO", "PING", "PONG", "IMAGE", "ERROR", ...STREAM_CONTROL_TYPES]),
  key: z.string().min(1).max(200).optional(),
  width: z.number().int().positive().max(4096).optional(),
  entries: z.array(operaEntrySchema).optional(),
  generation: z.number().int().min(0).max(0xffff_ffff).optional(),
  requestId: z.number().int().min(0).max(0xffff_ffff).optional(),
  code: z.string().min(1).max(64).optional(),
  message: z.string().min(1).max(256).optional(),
  streamId: streamIdSchema.optional(),
  items: z.array(z.object({ key: z.string().min(1).max(200) }).strict()).length(1).optional(),
  follow: z.boolean().optional(),
  startMs: msSchema.optional(),
  variant: z.enum(STREAM_VARIANTS).optional(),
  speed: z.union([z.literal(1), z.literal(4), z.literal(10), z.literal(100)]).optional(),
  untilMs: msSchema.optional(),
  mime: z.string().min(1).max(256).optional(),
  index: z.number().int().min(0).max(0xffff_ffff).optional(),
  mediaStartMs: msSchema.optional(),
  sourceStartMs: msSchema.optional(),
  segments: z.number().int().min(0).max(0xffff_ffff).optional(),
}).strict();

export type OperaControl = z.infer<typeof operaControlSchema>;

export function decodeOperaControl(value: unknown): OperaControl {
  const parsed = typeof value === "string" ? JSON.parse(value) : value;
  const message = operaControlSchema.parse(parsed);
  if (message.type === "HELLO" && message.entries === undefined) throw new Error("HELLO lacks entries");
  if (message.type === "ERROR" && !message.code) throw new Error("ERROR lacks code");
  if (message.type === "PLAY" && (message.streamId === undefined || !message.items || message.startMs === undefined || message.startMs < 0 || !message.variant || !message.speed)) throw new Error("PLAY lacks stream request");
  if (message.type === "PLAY" && message.speed !== 1 && message.variant !== "h264") throw new Error("PLAY speed above 1 needs h264");
  if (message.type === "CREDIT" && (message.streamId === undefined || message.untilMs === undefined)) throw new Error("CREDIT lacks limit");
  if ((message.type === "STOP" || message.type === "SEND") && message.streamId === undefined) throw new Error(`${message.type} lacks streamId`);
  if (message.type === "SEND" && message.segments === undefined) throw new Error("SEND lacks segment count");
  if (message.type === "SINIT" && (message.streamId === undefined || !message.mime)) throw new Error("SINIT lacks mime");
  if (message.type === "SPART" && (message.streamId === undefined || message.index === undefined || !message.key || message.mediaStartMs === undefined || message.sourceStartMs === undefined)) throw new Error("SPART lacks part");
  return message;
}

export type StreamPlayRequest = {
  /** The recording the stream starts in. */
  readonly key: string;
  /** Carry on into the session's later recordings, oldest first; go2rtc picks them from the scope. */
  readonly follow?: boolean;
  /** Offset into that recording, in source milliseconds. */
  readonly startMs: number;
  readonly variant: StreamVariant;
  readonly speed: StreamSpeed;
};

/** The PLAY control message for `request` (the caller owns streamId allocation). */
export function playMessage(streamId: number, request: StreamPlayRequest): Record<string, unknown> {
  return { v: OPRA_PROTOCOL_VERSION, type: "PLAY", streamId, items: [{ key: request.key }], ...(request.follow ? { follow: true } : {}), startMs: Math.max(0, Math.round(request.startMs)), variant: request.variant, speed: request.speed };
}
export function creditMessage(streamId: number, untilMs: number): Record<string, unknown> {
  return { v: OPRA_PROTOCOL_VERSION, type: "CREDIT", streamId, untilMs: Math.round(untilMs) };
}
export function stopMessage(streamId: number): Record<string, unknown> {
  return { v: OPRA_PROTOCOL_VERSION, type: "STOP", streamId };
}

/** Clamps an IMAGE request's width the same way pkg/opra.ClampImageWidth does. */
export function clampImageWidth(width: number): number {
  return Math.min(Math.max(Math.round(width), OPRA_MIN_IMAGE_WIDTH), OPRA_MAX_IMAGE_WIDTH);
}

export type OperaMediaFrame = {
  type: "DATA" | "END" | "ERROR" | "STREAM";
  flags: number;
  requestId: number;
  generation: number;
  absoluteOffset: bigint;
  totalLength: number;
  chunkOffset: number;
  payload: Uint8Array;
};

export function decodeOperaMediaFrame(buffer: ArrayBuffer): OperaMediaFrame {
  if (buffer.byteLength < OPRA_HEADER_BYTES) throw new Error("short OPRA frame");
  const view = new DataView(buffer);
  const magic = String.fromCharCode(view.getUint8(0), view.getUint8(1), view.getUint8(2), view.getUint8(3));
  if (magic !== "OPRA" || view.getUint8(4) !== OPRA_PROTOCOL_VERSION) throw new Error("invalid OPRA frame header");
  const rawType = view.getUint8(5);
  const type = rawType === 1 ? "DATA" : rawType === 2 ? "END" : rawType === 3 ? "ERROR" : rawType === 4 ? "STREAM" : null;
  if (!type) throw new Error("unknown OPRA frame type");
  const totalLength = view.getUint32(24, false);
  const chunkOffset = view.getUint32(28, false);
  const payloadLength = view.getUint32(32, false);
  if (totalLength === 0 || totalLength > OPRA_MAX_READ || chunkOffset > totalLength || payloadLength > totalLength - chunkOffset || buffer.byteLength !== OPRA_HEADER_BYTES + payloadLength || (type === "END" && payloadLength !== 0)) {
    throw new Error("invalid OPRA frame bounds");
  }
  return {
    type, flags: view.getUint16(6, false), requestId: view.getUint32(8, false), generation: view.getUint32(12, false),
    absoluteOffset: view.getBigUint64(16, false), totalLength, chunkOffset,
    payload: new Uint8Array(buffer, OPRA_HEADER_BYTES, payloadLength),
  };
}
