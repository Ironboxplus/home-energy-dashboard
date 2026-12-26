import { describe, expect, it } from "vitest";
import { ImageRequestQueue } from "@/features/media/image-request-queue";

function recorder() {
  const started: string[] = [];
  return { started, run: (id: string) => () => { started.push(id); } };
}

describe("ImageRequestQueue", () => {
  it("starts requests at once while slots are free", () => {
    const queue = new ImageRequestQueue(2);
    const { started, run } = recorder();
    queue.enqueue("a", run("a"), "prefetch");
    queue.enqueue("b", run("b"), "visible");
    expect(started).toEqual(["a", "b"]);
  });

  it("serves prefetch in the order it was asked", () => {
    const queue = new ImageRequestQueue(1);
    const { started, run } = recorder();
    for (const id of ["busy", "p1", "p2", "p3"]) queue.enqueue(id, run(id), "prefetch");
    queue.release();
    queue.release();
    queue.release();
    expect(started).toEqual(["busy", "p1", "p2", "p3"]);
  });

  it("puts what is on screen ahead of every prefetch, the newest visible first", () => {
    const queue = new ImageRequestQueue(1);
    const { started, run } = recorder();
    queue.enqueue("busy", run("busy"), "prefetch");
    for (const id of ["p1", "p2"]) queue.enqueue(id, run(id), "prefetch");
    // A drag passes over v1, then v2, and rests on v3.
    for (const id of ["v1", "v2", "v3"]) queue.enqueue(id, run(id), "visible");
    for (let step = 0; step < 5; step += 1) queue.release();
    expect(started).toEqual(["busy", "v3", "v2", "v1", "p1", "p2"]);
  });

  it("moves an already-queued prefetch to the front when it becomes visible", () => {
    const queue = new ImageRequestQueue(1);
    const { started, run } = recorder();
    for (const id of ["busy", "p1", "p2", "p3"]) queue.enqueue(id, run(id), "prefetch");
    queue.promote("p3");
    queue.release();
    expect(started).toEqual(["busy", "p3"]);
  });

  it("ignores a promote for something not waiting", () => {
    const queue = new ImageRequestQueue(1);
    const { started, run } = recorder();
    queue.enqueue("busy", run("busy"), "prefetch");
    queue.enqueue("p1", run("p1"), "prefetch");
    queue.promote("busy");
    queue.promote("nope");
    queue.release();
    expect(started).toEqual(["busy", "p1"]);
  });

  it("never runs more than its concurrency at once, and a release with nothing waiting frees the slot", () => {
    const queue = new ImageRequestQueue(1);
    const { started, run } = recorder();
    queue.enqueue("a", run("a"), "visible");
    queue.release();
    queue.release();
    queue.enqueue("b", run("b"), "prefetch");
    queue.enqueue("c", run("c"), "prefetch");
    expect(started).toEqual(["a", "b"]);
  });
});
