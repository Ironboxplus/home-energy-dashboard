import "server-only";

import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";

export type ApkArtifact = {
  bytes: Buffer;
  etag: string;
  size: number;
};

export async function readApkArtifact(path: string): Promise<ApkArtifact> {
  const bytes = await readFile(path);
  if (bytes.length < 4 || bytes[0] !== 0x50 || bytes[1] !== 0x4b || bytes[2] !== 0x03 || bytes[3] !== 0x04) {
    throw new Error("Configured APK artifact is not an Android ZIP package");
  }
  return {
    bytes,
    etag: `"${createHash("sha256").update(bytes).digest("hex")}"`,
    size: bytes.length,
  };
}
