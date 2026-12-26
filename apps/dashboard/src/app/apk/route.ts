import { NextResponse } from "next/server";
import { readApkArtifact } from "@/server/artifacts/apk";
import { getServerEnvironment } from "@/server/env";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const cacheControl = "public, max-age=0, must-revalidate";

export async function GET(request: Request) {
  try {
    const artifact = await readApkArtifact(getServerEnvironment().DASHBOARD_APK_PATH);
    const headers = {
      "Cache-Control": cacheControl,
      "Content-Disposition": 'attachment; filename="home-energy-latest.apk"',
      "Content-Length": String(artifact.size),
      "Content-Type": "application/vnd.android.package-archive",
      ETag: artifact.etag,
      "X-Content-Type-Options": "nosniff",
    };
    if (request.headers.get("if-none-match") === artifact.etag) {
      return new NextResponse(null, { status: 304, headers });
    }
    return new NextResponse(new Uint8Array(artifact.bytes), { status: 200, headers });
  } catch {
    return NextResponse.json(
      { error: { code: "apk_not_available", message: "正式版 APK 尚未发布。" } },
      { status: 404, headers: { "Cache-Control": "no-store" } },
    );
  }
}
