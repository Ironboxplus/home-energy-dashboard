import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WhepSignaling, WhepSignalingClosedError } from "@/features/media/whep-signaling";
import { FakePeerConnection, whepAnswerResponse } from "./support/fake-webrtc";

const OFFER_WITH_ICE = "v=0\r\na=ice-ufrag:abcd\r\na=ice-pwd:0123456789abcdefghijkl\r\na=mid:0\r\n";

type FetchCall = { url: string; init: RequestInit; settle: (response: Response) => void };

let calls: FetchCall[];

/** A fetch that never answers on its own: only the test (settle) or an abort ends a request. */
function hangingFetch(url: string, init: RequestInit = {}): Promise<Response> {
  return new Promise<Response>((resolve, reject) => {
    calls.push({ url, init, settle: resolve });
    init.signal?.addEventListener("abort", () => reject(new DOMException("The operation was aborted.", "AbortError")));
  });
}

function signalingFor(sdp = "v=0\r\n"): { signaling: WhepSignaling; pc: FakePeerConnection } {
  const pc = new FakePeerConnection();
  pc.localDescription = { type: "offer", sdp };
  pc.iceGatheringState = "gathering";
  const signaling = new WhepSignaling(pc as unknown as RTCPeerConnection, "/api/v1/camera/signal", { "X-Camera-Session-ID": "s" });
  return { signaling, pc };
}

function track<T>(promise: Promise<T>): { settled: "pending" | "resolved" | "rejected"; error: unknown } {
  const state: { settled: "pending" | "resolved" | "rejected"; error: unknown } = { settled: "pending", error: null };
  promise.then(() => { state.settled = "resolved"; }, (error: unknown) => { state.settled = "rejected"; state.error = error; });
  return state;
}

beforeEach(() => {
  vi.useFakeTimers();
  FakePeerConnection.reset();
  calls = [];
  vi.stubGlobal("fetch", vi.fn(hangingFetch));
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("WhepSignaling request deadlines (M6)", () => {
  it("gives up on an offer POST the server never answers instead of hanging the connect for ever", async () => {
    const { signaling } = signalingFor();
    const state = track(signaling.negotiate());
    await vi.advanceTimersByTimeAsync(25_000);
    expect(state.settled).toBe("rejected");
    expect(String((state.error as Error).message)).toMatch(/超时|timed out/i);
    expect(calls[0]!.init.signal?.aborted).toBe(true);
  });

  it("aborts the in-flight offer POST on close()", async () => {
    const { signaling } = signalingFor();
    const state = track(signaling.negotiate());
    await vi.advanceTimersByTimeAsync(0);
    signaling.close();
    await vi.advanceTimersByTimeAsync(0);
    expect(calls[0]!.init.signal?.aborted).toBe(true);
    expect(state.settled).toBe("rejected");
    expect(state.error).toBeInstanceOf(WhepSignalingClosedError);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("aborts an in-flight trickle PATCH on close() and leaves no timer behind", async () => {
    const { signaling, pc } = signalingFor(OFFER_WITH_ICE);
    const negotiated = signaling.negotiate();
    await vi.advanceTimersByTimeAsync(0);
    calls[0]!.settle(whepAnswerResponse());
    await negotiated;
    pc.dispatchEvent(Object.assign(new Event("icecandidate"), { candidate: { candidate: "candidate:1 1 udp 1 192.0.2.1 5000 typ host" } }));
    await vi.advanceTimersByTimeAsync(0);
    const patch = calls.find((call) => call.init.method === "PATCH");
    expect(patch).toBeDefined();
    signaling.close();
    expect(patch!.init.signal?.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("treats a trickle PATCH that never answers as a transient failure and retries it", async () => {
    const { signaling, pc } = signalingFor(OFFER_WITH_ICE);
    const negotiated = signaling.negotiate();
    await vi.advanceTimersByTimeAsync(0);
    calls[0]!.settle(whepAnswerResponse());
    await negotiated;
    pc.dispatchEvent(Object.assign(new Event("icecandidate"), { candidate: { candidate: "candidate:1 1 udp 1 192.0.2.1 5000 typ host" } }));
    await vi.advanceTimersByTimeAsync(0);
    expect(calls.filter((call) => call.init.method === "PATCH")).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(calls[1]!.init.signal?.aborted).toBe(true);
    expect(calls.filter((call) => call.init.method === "PATCH").length).toBeGreaterThanOrEqual(2);
    signaling.close();
  });
});
