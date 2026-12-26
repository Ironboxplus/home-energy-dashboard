import "server-only";

import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import type { OperaIceServer } from "@/contracts/ice-servers";

export type TurnRestCredential = {
  username: string;
  credential: string;
  expiresAt: Date;
};

// Coturn's use-auth-secret mode expects base64(HMAC-SHA1(secret, username)).
// The opaque UUID is a server-generated session id, not a user/device id; the
// business prefix lets shared Coturn logs distinguish traffic (Opera vs.
// camera media, PLAN_CAMERA_MEDIA.md §4 S1) without exposing a person.
//
// usernamePrefix defaults to "opera" so every existing caller (opera's own
// session issuance, and this file's own tests) keeps its exact username shape
// with no change at any call site. camera-ice.ts is the one caller that
// passes "cam".
const usernamePrefixPattern = /^[a-z][a-z0-9-]{0,15}$/;

export function createTurnRestCredential(secret: string, now: Date, ttlSeconds: number, sessionId: string, usernamePrefix = "opera"): TurnRestCredential {
  if (!Number.isInteger(ttlSeconds) || ttlSeconds < 300 || ttlSeconds > 600) throw new Error("TURN credential TTL must be between 300 and 600 seconds");
  if (!/^[0-9a-f-]{36}$/i.test(sessionId)) throw new Error("TURN credential requires an opaque UUID session id");
  // Lower-case, no colons: the prefix sits between two colons in the wire
  // username (Coturn only splits on the first one, but a stray colon here
  // would still make the value harder to read back out of shared logs).
  if (!usernamePrefixPattern.test(usernamePrefix)) throw new Error("TURN credential username prefix must be a short lower-case token");
  const expiresAt = new Date(now.getTime() + ttlSeconds * 1_000);
  const expiry = Math.floor(expiresAt.getTime() / 1_000);
  const username = `${expiry}:${usernamePrefix}:${sessionId}`;
  return { username, credential: createHmac("sha1", secret).update(username).digest("base64"), expiresAt };
}

export function issueTurnIceServer(input: { urls: string[]; secretFile: string; ttlSeconds: number; sessionId: string; usernamePrefix?: string; now?: Date }): OperaIceServer {
  if (input.urls.length === 0 || input.urls.some((url) => !/^turn:/i.test(url) || /^turns:/i.test(url))) throw new Error("Opera P0 only supports explicit turn: UDP/TCP URLs");
  let secret: string;
  try {
    secret = readFileSync(input.secretFile, "utf8").trim();
  } catch {
    throw new Error("TURN shared secret is unavailable");
  }
  if (!secret) throw new Error("TURN shared secret is unavailable");
  const credential = createTurnRestCredential(secret, input.now ?? new Date(), input.ttlSeconds, input.sessionId, input.usernamePrefix);
  return { urls: input.urls, username: credential.username, credential: credential.credential, credentialType: "password" };
}
