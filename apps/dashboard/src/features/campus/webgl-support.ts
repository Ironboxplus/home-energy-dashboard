// WebGL 2 probe with no three.js in it (PLAN-2026-12-17-campus-live-location.md §2.3.1).
//
// three r163+ refuses WebGL 1 outright, so the question the 3D button needs
// answered is "WebGL 2, yes or no" -- asked BEFORE the 600 KB three chunk and
// the 3.7 MB model are fetched, so a WebView that cannot draw them never pays
// for them. The probe context is released at once: an old phone holds only a
// handful of live WebGL contexts, and a leaked probe would be one of them.

let cached: boolean | null = null;

export function supportsWebGL2(): boolean {
  if (cached !== null) return cached;
  if (typeof document === "undefined") return false;
  let supported = false;
  try {
    const canvas = document.createElement("canvas");
    const gl = canvas.getContext("webgl2", { antialias: false, powerPreference: "default" }) as WebGL2RenderingContext | null;
    supported = gl !== null && typeof gl.createVertexArray === "function";
    gl?.getExtension("WEBGL_lose_context")?.loseContext();
  } catch {
    supported = false;
  }
  cached = supported;
  return supported;
}
