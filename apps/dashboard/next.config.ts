import type { NextConfig } from "next";

const familyDataHeaders = [{ key: "Cache-Control", value: "private, no-store" }];
const immutableAssetHeaders = [{ key: "Cache-Control", value: "public, max-age=31536000, immutable" }];

const nextConfig: NextConfig = {
  output: "standalone",
  poweredByHeader: false,
  async headers() {
    return [
      { source: "/", headers: familyDataHeaders },
      { source: "/details", headers: familyDataHeaders },
      { source: "/status", headers: familyDataHeaders },
      { source: "/campus", headers: familyDataHeaders },
      // path-to-regexp refuses `hitwh-:path*` (a repeated param needs a whole segment), so name the file pattern explicitly.
      { source: "/campus/:file(hitwh-[^/]+)", headers: immutableAssetHeaders },
      { source: "/campus/draco/:path*", headers: immutableAssetHeaders },
    ];
  },
};

export default nextConfig;
