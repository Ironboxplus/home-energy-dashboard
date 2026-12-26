import { describe, expect, it } from "vitest";
import { classifySwipe, controlSizes, fractionAlongBar, gestureOutcome, isWideStage, nextRotation, parseRotation, pictureBox, screenToStage, stageStyle, wideControlSizes, wideOverlayHeights, type GestureOrigin, type Swipe } from "@/domain/opera/feed-geometry";

describe("nextRotation / parseRotation", () => {
  it("toggles between the two states only: 横着看 / 竖着看", () => {
    expect(nextRotation(0)).toBe(90);
    expect(nextRotation(90)).toBe(0);
  });

  it("reads a stored turn, including the old 270, anything else is upright", () => {
    expect(parseRotation("90")).toBe(90);
    expect(parseRotation("270")).toBe(90);
    expect(parseRotation("180")).toBe(0);
    expect(parseRotation(null)).toBe(0);
  });
});

describe("screenToStage", () => {
  // Turned 90° clockwise, the stage's "up" points at the screen's right edge.
  it("maps a swipe towards the screen's right to the stage's up when turned 90", () => {
    expect(screenToStage(100, 0, 90)).toEqual({ dx: 0, dy: -100 });
  });

  it("is the identity when upright", () => {
    expect(screenToStage(3, -4, 0)).toEqual({ dx: 3, dy: -4 });
  });
});

describe("classifySwipe", () => {
  it("up is the next performance and down the previous one, in the stage's own frame", () => {
    expect(classifySwipe(0, -120, 0)).toBe("next");
    expect(classifySwipe(0, 120, 0)).toBe("previous");
    expect(classifySwipe(120, 0, 90)).toBe("next");
  });

  it("a finger that barely moved is a tap", () => {
    expect(classifySwipe(4, -5, 0)).toBe("tap");
  });

  it("a short or mostly sideways drift changes nothing", () => {
    expect(classifySwipe(0, -40, 0)).toBeNull();
    expect(classifySwipe(150, -80, 0)).toBeNull();
    // Upright, a sideways swipe on a turned stage is the stage's sideways too.
    expect(classifySwipe(0, -120, 90)).toBeNull();
  });
});

describe("fractionAlongBar", () => {
  const upright = { left: 100, top: 500, width: 400, height: 20 };
  const turned = { left: 500, top: 100, width: 20, height: 400 };

  it("reads left-to-right when upright", () => {
    expect(fractionAlongBar(200, 510, upright, 0)).toBeCloseTo(0.25);
  });

  it("reads top-to-bottom when turned", () => {
    expect(fractionAlongBar(510, 200, turned, 90)).toBeCloseTo(0.25);
  });

  it("clamps outside the bar", () => {
    expect(fractionAlongBar(0, 510, upright, 0)).toBe(0);
    expect(fractionAlongBar(900, 510, upright, 0)).toBe(1);
  });
});

describe("isWideStage", () => {
  it("a landscape tablet or a turned portrait one is wide, a portrait phone is not", () => {
    expect(isWideStage(1180, 820)).toBe(true);
    expect(isWideStage(390, 844)).toBe(false);
    expect(isWideStage(1000, 1000)).toBe(false);
  });
});

describe("stageStyle", () => {
  // Pixels, never dvw/dvh: the Honor 9X's WebView (CSS target Chrome 74) has no dvh at all.
  it("fills the measured viewport upright", () => {
    expect(stageStyle(0, { width: 360, height: 780 })).toEqual({ width: "360px", height: "780px" });
  });

  it("swaps width and height when turned, and brings the stage back on screen", () => {
    expect(stageStyle(90, { width: 360, height: 780 })).toEqual({ width: "780px", height: "360px", transformOrigin: "top left", transform: "rotate(90deg) translateY(-100%)" });
  });

  it("never emits a unit an old WebView cannot read", () => {
    const styles = ([0, 90] as const).map((rotation) => JSON.stringify(stageStyle(rotation, { width: 412, height: 915 })));
    for (const style of styles) expect(style).not.toMatch(/dv[wh]|vh|vw|cq/);
  });
});

describe("pictureBox", () => {
  it("is full width and 16:9 on a tall stage", () => {
    expect(pictureBox({ width: 360, height: 780 }, false)).toEqual({ width: 360, height: 203 });
  });

  it("is as large as fits on a wide stage, whichever side limits it", () => {
    expect(pictureBox({ width: 780, height: 360 }, true)).toEqual({ width: 640, height: 360 });
    expect(pictureBox({ width: 1280, height: 800 }, true)).toEqual({ width: 1280, height: 720 });
  });

  it("is empty before the stage has been measured", () => {
    expect(pictureBox({ width: 0, height: 0 }, true)).toEqual({ width: 0, height: 0 });
  });
});

describe("controlSizes", () => {
  it("fits five labelled buttons across a 320px phone", () => {
    const sizes = controlSizes(320);
    expect(sizes.primary + 4 * sizes.button + 4 * sizes.gap).toBeLessThanOrEqual(320 - 2 * 16);
  });

  it("stops growing on a tablet", () => {
    expect(controlSizes(1280)).toMatchObject({ button: 64, primary: 80, play: 112 });
  });
});

describe("wideControlSizes / wideOverlayHeights", () => {
  const phone = { width: 780, height: 360 };
  const smallPhone = { width: 640, height: 360 };
  const tablet = { width: 1280, height: 800 };

  it("sizes from the height: a phone held sideways gets far smaller controls than controlSizes(width) gave", () => {
    const wide = wideControlSizes(phone);
    const fromWidth = controlSizes(phone.width);
    expect(wide.button).toBeLessThan(fromWidth.button);
    expect(wide.primary).toBeLessThan(fromWidth.primary);
    expect(wide.title).toBeLessThanOrEqual(24);
    expect(wide.button).toBeLessThanOrEqual(40);
    expect(wide.play).toBeLessThan(fromWidth.play);
  });

  it("keeps the two overlays within about 40% of a 360px-tall stage, on both phone widths", () => {
    for (const stage of [phone, smallPhone]) {
      const { top, bottom } = wideOverlayHeights(stage);
      expect((top + bottom) / stage.height).toBeLessThanOrEqual(0.42);
    }
  });

  it("leaves a tablet bigger controls than a phone, while the overlays stay a small share of its height", () => {
    const big = wideControlSizes(tablet);
    const small = wideControlSizes(phone);
    expect(big.button).toBeGreaterThan(small.button);
    expect(big.title).toBeGreaterThan(small.title);
    expect(big.label).toBeGreaterThan(small.label);
    const { top, bottom } = wideOverlayHeights(tablet);
    expect((top + bottom) / tablet.height).toBeLessThanOrEqual(0.3);
  });

  it("is capped by width on a very narrow wide stage, so five buttons still fit across", () => {
    const narrow = wideControlSizes({ width: 400, height: 330 });
    expect(narrow.button * 5).toBeLessThanOrEqual(400);
  });

  it("returns the same set of sizes as controlSizes", () => {
    expect(Object.keys(wideControlSizes(phone)).sort()).toEqual(Object.keys(controlSizes(phone.width)).sort());
  });
});

describe("gestureOutcome", () => {
  const swipes: Swipe[] = ["next", "previous", "tap", null];
  const origins: GestureOrigin[] = ["free", "control", "locked"];

  it("a gesture that starts on the seek bar never changes the channel or taps the picture", () => {
    for (const swipe of swipes) expect(gestureOutcome("locked", swipe)).toEqual({ step: null, pictureTap: false, swallowClick: false });
  });

  it("a vertical swipe changes the channel from the free stage, without swallowing any click", () => {
    expect(gestureOutcome("free", "next")).toEqual({ step: 1, pictureTap: false, swallowClick: false });
    expect(gestureOutcome("free", "previous")).toEqual({ step: -1, pictureTap: false, swallowClick: false });
  });

  it("a vertical swipe that starts on a button or card changes the channel AND swallows the click that follows", () => {
    expect(gestureOutcome("control", "next")).toEqual({ step: 1, pictureTap: false, swallowClick: true });
    expect(gestureOutcome("control", "previous")).toEqual({ step: -1, pictureTap: false, swallowClick: true });
  });

  it("a tap is the stage's tap only when it began on the free stage; on a control it is left to the control's own onClick", () => {
    expect(gestureOutcome("free", "tap")).toEqual({ step: null, pictureTap: true, swallowClick: false });
    expect(gestureOutcome("control", "tap")).toEqual({ step: null, pictureTap: false, swallowClick: false });
  });

  it("a sideways drift does nothing, wherever it began", () => {
    for (const origin of origins) expect(gestureOutcome(origin, null)).toEqual({ step: null, pictureTap: false, swallowClick: false });
  });
});
