import { beforeEach, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({ access: vi.fn(), probe: vi.fn() }));
vi.mock("@/server/http/camera-access", () => ({ requireCameraAccess: mocks.access }));
vi.mock("@/server/services/camera-backend-video-status", () => ({ fetchCameraBackendVideoStatus: mocks.probe }));
vi.mock("@/server/env", () => ({ getServerEnvironment: () => ({}) }));
beforeEach(() => { vi.resetModules(); mocks.access.mockReset(); mocks.probe.mockReset(); });
it("denies access before probing the camera", async () => {
  mocks.access.mockReturnValue(new Response(null, { status: 401 }));
  const { GET } = await import("@/app/api/v1/camera/status/route");
  expect((await GET(new Request("http://localhost/api/v1/camera/status"))).status).toBe(401);
  expect(mocks.probe).not.toHaveBeenCalled();
});
it("coalesces authorized concurrent probes and keeps unreachable distinct from offline", async () => {
  mocks.access.mockReturnValue(null);
  mocks.probe.mockResolvedValue(null);
  const { GET } = await import("@/app/api/v1/camera/status/route");
  const responses = await Promise.all([GET(new Request("http://localhost/api/v1/camera/status")), GET(new Request("http://localhost/api/v1/camera/status"))]);
  expect(mocks.probe).toHaveBeenCalledTimes(1);
  for (const response of responses) {
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(await response.json()).toEqual({ device: null, checkedAt: expect.any(String) });
  }
});
