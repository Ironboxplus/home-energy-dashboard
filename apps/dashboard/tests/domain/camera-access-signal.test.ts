import { describe, expect, it } from "vitest";
import { createCameraAccessSignal } from "@/features/camera/camera-access-signal";

// The hook itself needs a DOM (this suite runs in node, with no component
// renderer), so what is tested is the signal it is built on, over a real
// EventTarget -- the same object type `window` is.
describe("camera access signal", () => {
  it("notifies a subscriber exactly once per announce", () => {
    const signal = createCameraAccessSignal(new EventTarget());
    let version = 0;
    signal.subscribe(() => { version += 1; });
    signal.announce();
    expect(version).toBe(1);
    signal.announce();
    expect(version).toBe(2);
  });

  it("announces nothing to anyone until announce is called", () => {
    const signal = createCameraAccessSignal(new EventTarget());
    let version = 0;
    signal.subscribe(() => { version += 1; });
    expect(version).toBe(0);
  });

  it("stops notifying after unsubscribe", () => {
    const signal = createCameraAccessSignal(new EventTarget());
    let version = 0;
    const unsubscribe = signal.subscribe(() => { version += 1; });
    signal.announce();
    unsubscribe();
    signal.announce();
    expect(version).toBe(1);
  });

  it("reaches every subscriber on the same target, and none on another target", () => {
    const target = new EventTarget();
    const first = createCameraAccessSignal(target);
    const second = createCameraAccessSignal(target);
    const other = createCameraAccessSignal(new EventTarget());
    const seen = { first: 0, second: 0, other: 0 };
    first.subscribe(() => { seen.first += 1; });
    second.subscribe(() => { seen.second += 1; });
    other.subscribe(() => { seen.other += 1; });
    first.announce();
    expect(seen).toEqual({ first: 1, second: 1, other: 0 });
  });
});
