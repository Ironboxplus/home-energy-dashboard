import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MediaDataSession, type ImageSettled } from "@/features/media/data-session";
import { FakePeerConnection, imageFrame, whepAnswerResponse, type FakePeerConnectionMode } from "./support/fake-webrtc";

const HELLO = JSON.stringify({ v: 2, type: "HELLO", entries: [{ key: "img-1", kind: "image" }] });

async function flush(): Promise<void> {
  await vi.advanceTimersByTimeAsync(0);
}

/** Runs connect() up to "answer applied"; the test then decides which channels open and when HELLO arrives. */
async function startConnect(): Promise<{ pending: Promise<MediaDataSession>; pc: FakePeerConnection; state: { settled: "pending" | "resolved" | "rejected"; error: Error | null } }> {
  const pending = MediaDataSession.connect({ signalUrl: "/api/v1/camera/data/signal" });
  const state: { settled: "pending" | "resolved" | "rejected"; error: Error | null } = { settled: "pending", error: null };
  pending.then(() => { state.settled = "resolved"; }, (error: Error) => { state.settled = "rejected"; state.error = error; });
  await flush();
  const pc = FakePeerConnection.last();
  expect(pc.remoteDescription?.type).toBe("answer");
  return { pending, pc, state };
}

async function connected(): Promise<{ session: MediaDataSession; pc: FakePeerConnection }> {
  const { pending, pc } = await startConnect();
  pc.channel("opra-control").open();
  pc.channel("opra-media").open();
  pc.channel("opra-image").open();
  pc.channel("opra-control").receive(HELLO);
  await flush();
  return { session: await pending, pc };
}

function imageRequests(pc: FakePeerConnection): Array<{ requestId: number; key: string }> {
  return pc.channel("opra-control").messages().filter((message) => message.type === "IMAGE") as Array<{ requestId: number; key: string }>;
}

function install(mode: FakePeerConnectionMode = "modern"): void {
  FakePeerConnection.reset(mode);
  vi.stubGlobal("RTCPeerConnection", FakePeerConnection);
  vi.stubGlobal("fetch", vi.fn(async () => whepAnswerResponse()));
}

beforeEach(() => {
  vi.useFakeTimers();
  install();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("MediaDataSession IMAGE settlement (H1)", () => {
  it("reports a finished picture exactly once and leaves no 8s timer behind to fake a failure", async () => {
    const { session, pc } = await connected();
    const settled: ImageSettled[] = [];
    session.onImageSettled((result) => settled.push(result));

    const picture = session.image("img-1", 320);
    const [request] = imageRequests(pc);
    pc.channel("opra-image").receive(imageFrame({ requestId: request!.requestId, type: "DATA", payload: [1, 2, 3] }));
    pc.channel("opra-image").receive(imageFrame({ requestId: request!.requestId, type: "END", total: 3 }));
    expect((await picture).size).toBe(3);

    await vi.advanceTimersByTimeAsync(8_500);
    expect(settled.map((result) => result.ok)).toEqual([true]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("keeps IMAGE_CONCURRENCY at 4 after refusals: an 8s-old timer must not free a slot a second time", async () => {
    const { session, pc } = await connected();
    const settled: ImageSettled[] = [];
    session.onImageSettled((result) => settled.push(result));

    // Four refused by the control channel, then four by an image ERROR frame.
    const first = [0, 1, 2, 3].map((index) => session.image(`a-${index}`, 320).catch((error: Error) => error));
    for (const request of imageRequests(pc)) {
      pc.channel("opra-control").receive(JSON.stringify({ v: 2, type: "ERROR", requestId: request.requestId, code: "not_found" }));
    }
    await Promise.all(first);
    const second = [0, 1, 2, 3].map((index) => session.image(`b-${index}`, 320).catch((error: Error) => error));
    for (const request of imageRequests(pc).slice(4)) {
      pc.channel("opra-image").receive(imageFrame({ requestId: request.requestId, type: "ERROR" }));
    }
    await Promise.all(second);
    expect(settled).toHaveLength(8);

    // Every old timer fires now; then eight fresh asks must still be throttled to 4 on the wire.
    await vi.advanceTimersByTimeAsync(8_500);
    expect(settled).toHaveLength(8);
    for (let index = 0; index < 8; index += 1) void session.image(`c-${index}`, 320).catch(() => undefined);
    expect(imageRequests(pc).filter((request) => request.key.startsWith("c-"))).toHaveLength(4);
    session.close();
  });

  it("close() clears every timer and rejects requests still waiting in the queue instead of leaving them hanging", async () => {
    const { session } = await connected();
    const outcomes = [0, 1, 2, 3, 4, 5].map((index) => session.image(`k-${index}`, 320).then(() => "resolved", () => "rejected"));
    session.close();
    expect(await Promise.all(outcomes)).toEqual(["rejected", "rejected", "rejected", "rejected", "rejected", "rejected"]);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("MediaDataSession readiness (H4)", () => {
  it("does not resolve connect() on HELLO while opra-media and opra-image are still opening", async () => {
    const { pending, pc, state } = await startConnect();
    pc.channel("opra-control").open();
    pc.channel("opra-control").receive(HELLO);
    await flush();
    expect(state.settled).toBe("pending");

    pc.channel("opra-media").open();
    await flush();
    expect(state.settled).toBe("pending");
    pc.channel("opra-image").open();
    const session = await pending;
    expect(session.entries).toEqual([{ key: "img-1", kind: "image" }]);
  });

  it("names the channel that never opened when the readiness wait times out", async () => {
    const { pc, state } = await startConnect();
    pc.channel("opra-control").open();
    pc.channel("opra-media").open();
    pc.channel("opra-control").receive(HELLO);
    await vi.advanceTimersByTimeAsync(8_100);
    expect(state.settled).toBe("rejected");
    expect(state.error?.message).toMatch(/opra-image=connecting/);
    expect(pc.closed).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("MediaDataSession transport loss (L2, H6)", () => {
  it("closes when opra-image closes underneath it", async () => {
    const { session, pc } = await connected();
    const onClose = vi.fn();
    session.onClose(onClose);
    pc.channel("opra-image").remoteClose();
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("closes on ICE failure in Chrome 74, which has no connectionState and no connectionstatechange", async () => {
    install("chrome74");
    const { session, pc } = await connected();
    expect(pc.connectionState).toBeUndefined();
    const onClose = vi.fn();
    session.onClose(onClose);
    pc.setIceState("checking");
    pc.setIceState("connected");
    expect(onClose).not.toHaveBeenCalled();
    pc.setIceState("failed");
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("reports an ICE-derived connection state on Chrome 74 instead of undefined", async () => {
    install("chrome74");
    const { session, pc } = await connected();
    pc.setIceState("completed");
    expect(session.connectionState).toBe("connected");
  });
});

describe("MediaDataSession opra-image ordering (L5)", () => {
  it("keeps a Blob-delivered chunk ahead of the ArrayBuffer END that followed it on the ordered channel", async () => {
    const { session, pc } = await connected();
    const picture = session.image("img-1", 320);
    const [request] = imageRequests(pc);
    pc.channel("opra-image").receive(new Blob([imageFrame({ requestId: request!.requestId, type: "DATA", payload: [9, 8, 7, 6] })]));
    pc.channel("opra-image").receive(imageFrame({ requestId: request!.requestId, type: "END", total: 4 }));
    const blob = await picture;
    expect(Array.from(new Uint8Array(await blob.arrayBuffer()))).toEqual([9, 8, 7, 6]);
  });

  it("decodes an ArrayBuffer frame synchronously inside the message event", async () => {
    const { session, pc } = await connected();
    const settled: ImageSettled[] = [];
    session.onImageSettled((result) => settled.push(result));
    void session.image("img-1", 320);
    const [request] = imageRequests(pc);
    pc.channel("opra-image").receive(imageFrame({ requestId: request!.requestId, type: "DATA", payload: [1] }));
    pc.channel("opra-image").receive(imageFrame({ requestId: request!.requestId, type: "END", total: 1 }));
    // No await between delivery and this check.
    expect(settled.map((result) => result.ok)).toEqual([true]);
  });
});
