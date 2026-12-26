// Deterministic stand-ins for the browser WebRTC objects MediaDataSession,
// LiveWhepSession and WhepSignaling touch. No network, no media: a test drives
// every state change (channel open, ICE state, inbound frame) by hand.

class FakeMessageEvent extends Event {
  constructor(readonly data: unknown) {
    super("message");
  }
}

export class FakeDataChannel extends EventTarget {
  readyState: RTCDataChannelState = "connecting";
  binaryType: BinaryType = "blob";
  readonly sent: string[] = [];

  constructor(readonly label: string) {
    super();
  }

  send(data: string): void {
    if (this.readyState !== "open") throw new Error(`${this.label} is not open`);
    this.sent.push(data);
  }

  open(): void {
    this.readyState = "open";
    this.dispatchEvent(new Event("open"));
  }

  remoteClose(): void {
    this.readyState = "closed";
    this.dispatchEvent(new Event("close"));
  }

  receive(data: unknown): void {
    this.dispatchEvent(new FakeMessageEvent(data));
  }

  /** The control messages sent so far, parsed. */
  messages(): Array<Record<string, unknown>> {
    return this.sent.map((raw) => JSON.parse(raw) as Record<string, unknown>);
  }
}

export type FakePeerConnectionMode = "modern" | "chrome74";

export class FakePeerConnection extends EventTarget {
  static instances: FakePeerConnection[] = [];
  static mode: FakePeerConnectionMode = "modern";

  /** Chrome 74 has no RTCPeerConnection.connectionState at all: the property reads `undefined`. */
  connectionState: RTCPeerConnectionState | undefined;
  iceConnectionState: RTCIceConnectionState = "new";
  iceGatheringState: RTCIceGatheringState = "complete";
  localDescription: RTCSessionDescriptionInit | null = null;
  remoteDescription: RTCSessionDescriptionInit | null = null;
  readonly channels: FakeDataChannel[] = [];
  closed = false;

  constructor(readonly configuration?: RTCConfiguration) {
    super();
    this.connectionState = FakePeerConnection.mode === "chrome74" ? undefined : "new";
    FakePeerConnection.instances.push(this);
  }

  static last(): FakePeerConnection {
    const pc = FakePeerConnection.instances[FakePeerConnection.instances.length - 1];
    if (!pc) throw new Error("no FakePeerConnection was created");
    return pc;
  }

  static reset(mode: FakePeerConnectionMode = "modern"): void {
    FakePeerConnection.instances = [];
    FakePeerConnection.mode = mode;
  }

  createDataChannel(label: string): FakeDataChannel {
    const channel = new FakeDataChannel(label);
    this.channels.push(channel);
    return channel;
  }

  channel(label: string): FakeDataChannel {
    const channel = this.channels.find((candidate) => candidate.label === label);
    if (!channel) throw new Error(`no data channel ${label}`);
    return channel;
  }

  addTransceiver(): { setCodecPreferences?: undefined } {
    return {};
  }

  getReceivers(): RTCRtpReceiver[] {
    return [];
  }

  async createOffer(): Promise<RTCSessionDescriptionInit> {
    return { type: "offer", sdp: "v=0\r\n" };
  }

  async setLocalDescription(description: RTCSessionDescriptionInit): Promise<void> {
    this.localDescription = description;
  }

  async setRemoteDescription(description: RTCSessionDescriptionInit): Promise<void> {
    this.remoteDescription = description;
  }

  async getStats(): Promise<RTCStatsReport> {
    return new Map() as unknown as RTCStatsReport;
  }

  /** Moves ICE (and, outside Chrome 74, the aggregate state) and fires the events a browser would. */
  setIceState(state: RTCIceConnectionState): void {
    this.iceConnectionState = state;
    this.dispatchEvent(new Event("iceconnectionstatechange"));
  }

  setConnectionState(state: RTCPeerConnectionState): void {
    if (FakePeerConnection.mode === "chrome74") throw new Error("Chrome 74 has no connectionState");
    this.connectionState = state;
    this.dispatchEvent(new Event("connectionstatechange"));
  }

  close(): void {
    this.closed = true;
    for (const channel of this.channels) channel.readyState = "closed";
  }
}

/** A 201 WHEP answer as fetch would hand it back; `text()` resolves on a microtask, never on real I/O. */
export function whepAnswerResponse(answer = "v=0\r\nanswer\r\n"): Response {
  return {
    status: 201,
    ok: true,
    headers: new Headers({ Location: "/api/v1/camera/data/resource/1", ETag: "\"e1\"" }),
    text: async () => answer,
  } as unknown as Response;
}

/** One `opra-image` frame (DATA=1, END=2, ERROR=3). */
export function imageFrame(input: { requestId: number; type: "DATA" | "END" | "ERROR"; payload?: number[]; total?: number; chunkOffset?: number }): ArrayBuffer {
  const payload = new Uint8Array(input.payload ?? []);
  const buffer = new ArrayBuffer(36 + payload.length);
  const view = new DataView(buffer);
  for (const [index, char] of [..."OPRA"].entries()) view.setUint8(index, char.charCodeAt(0));
  view.setUint8(4, 2);
  view.setUint8(5, input.type === "DATA" ? 1 : input.type === "END" ? 2 : 3);
  view.setUint32(8, input.requestId, false);
  view.setUint32(24, input.total ?? Math.max(1, payload.length), false);
  view.setUint32(28, input.chunkOffset ?? 0, false);
  view.setUint32(32, payload.length, false);
  new Uint8Array(buffer, 36).set(payload);
  return buffer;
}
