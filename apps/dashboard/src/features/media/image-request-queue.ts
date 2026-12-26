// The order in which a data session sends IMAGE requests to `.11`, kept free
// of WebRTC so it can be tested on its own.
//
// At most `concurrency` requests are out at once. Beyond that:
//   - a "visible" request (a picture someone is looking at right now) goes to
//     the FRONT, newest first -- while a finger drags across a day the frame
//     under it now beats the ones it has already passed;
//   - a "prefetch" request waits at the BACK, in the order it was asked;
//   - a visible ask for something already waiting moves it to the front.
// Without this a drag's frame sat behind the whole day's prefetch and never
// showed (user, 2026-09-27: "拖动的时候，根本不会显示").

export type ImageRequestPriority = "visible" | "prefetch";

export class ImageRequestQueue {
  private active = 0;
  private readonly waiting: Array<{ readonly id: string; readonly run: () => void }> = [];

  constructor(private readonly concurrency: number) {}

  /** Starts `run` now if a slot is free, else queues it by `priority`. */
  enqueue(id: string, run: () => void, priority: ImageRequestPriority): void {
    if (this.active < this.concurrency) {
      this.active += 1;
      run();
      return;
    }
    if (priority === "visible") this.waiting.unshift({ id, run });
    else this.waiting.push({ id, run });
  }

  /** Moves a waiting request to the front; a no-op if it is already out or unknown. */
  promote(id: string): void {
    const index = this.waiting.findIndex((queued) => queued.id === id);
    if (index <= 0) return;
    const [queued] = this.waiting.splice(index, 1);
    this.waiting.unshift(queued!);
  }

  /** One request has finished (either way): its slot goes to the front of the queue. */
  release(): void {
    this.active = Math.max(0, this.active - 1);
    const next = this.waiting.shift();
    if (!next) return;
    this.active += 1;
    next.run();
  }
}
