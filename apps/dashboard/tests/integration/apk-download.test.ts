import { describe, expect, it } from "vitest";
import { readFile, readdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { readApkArtifact } from "@/server/artifacts/apk";

describe("public APK download artifact", () => {
  it("reads and hashes an actually signed Android package from the release artifacts", async () => {
    const artifactDirectory = resolve(process.cwd(), "../../artifacts/android");
    const apkNames = (await readdir(artifactDirectory)).filter((name) => name.endsWith(".apk")).sort();
    expect(apkNames.length).toBeGreaterThan(0);

    const artifact = await readApkArtifact(join(artifactDirectory, apkNames.at(-1)!));
    // The production WebView shell contains no bundled web application and is intentionally tiny.
    // Keep this lower bound high enough to reject an empty/truncated ZIP without assuming
    // that a native UI or asset bundle must exist inside the APK.
    expect(artifact.size).toBeGreaterThan(10_000);
    expect(artifact.etag).toMatch(/^"[a-f0-9]{64}"$/);
    expect([...artifact.bytes.subarray(0, 4)]).toEqual([0x50, 0x4b, 0x03, 0x04]);
  });

  it("fails closed when the configured release file is absent", async () => {
    await expect(readApkArtifact(resolve(process.cwd(), "../../artifacts/android/not-published.apk"))).rejects.toThrow();
  });

  it("publishes only the frozen production identity in Digital Asset Links", async () => {
    const statements = JSON.parse(
      await readFile(resolve(process.cwd(), "public/.well-known/assetlinks.json"), "utf8"),
    ) as Array<{ target: { namespace: string; package_name: string; sha256_cert_fingerprints: string[] } }>;

    expect(statements).toEqual([
      {
        relation: ["delegate_permission/common.handle_all_urls"],
        target: {
          namespace: "android_app",
          package_name: "com.rnarket.homeenergy",
          sha256_cert_fingerprints: [
            "17:DE:ED:E0:1F:59:CF:32:A2:41:F8:6A:6C:46:F3:08:B9:3B:39:F8:F1:1D:91:DD:6C:5D:4B:B9:E3:7A:E7:70",
          ],
        },
      },
    ]);
  });
});
