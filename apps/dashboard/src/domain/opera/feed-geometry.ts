/**
 * The 换台 screen can be turned by hand, independently of the device: an
 * elderly viewer often has the tablet standing upright on a stand or a bed
 * table, rotation locked, and lies on their side to watch -- the device never
 * learns which way "up" is for them. So the whole stage is rotated in CSS by
 * a quarter turn at a time, and everything that reads a finger position has
 * to be translated back into the stage's own frame. That translation lives
 * here, where it can be tested without a browser.
 *
 * Two states only, 0 or 90 degrees clockwise: as the device holds it, or the
 * other way round -- 横着看 / 竖着看. A third (270, the same turn the other
 * way) was one more thing to tap through and explain (2026-10-07).
 */
export type StageRotation = 0 | 90;

export const STAGE_ROTATIONS: readonly StageRotation[] = [0, 90];

/** 转过来 toggles between the two. */
export function nextRotation(current: StageRotation): StageRotation {
  return current === 0 ? 90 : 0;
}

/** "270", stored before there were only two states, is turned too. */
export function parseRotation(value: string | null): StageRotation {
  return value === "90" || value === "270" ? 90 : 0;
}

/**
 * Inline style for a `position: fixed; top: 0; left: 0` stage that fills the
 * viewport after being turned. A turned stage swaps its width and height,
 * then is rotated about its top-left corner and shifted back on screen.
 *
 * In pixels, measured by the caller (window.innerWidth/innerHeight), not in
 * `dvw`/`dvh`: those need Chrome 108, and the Honor 9X's WebView is far older
 * (the CSS target is Chrome 74) -- there the stage had no size at all.
 */
export function stageStyle(rotation: StageRotation, viewport: { width: number; height: number }): { width: string; height: string; transform?: string; transformOrigin?: string } {
  const width = `${Math.max(0, Math.round(viewport.width))}px`;
  const height = `${Math.max(0, Math.round(viewport.height))}px`;
  if (rotation === 0) return { width, height };
  return { width: height, height: width, transformOrigin: "top left", transform: "rotate(90deg) translateY(-100%)" };
}

/** The 16:9 picture's box inside a stage: full width when tall, as large as fits when wide. */
export function pictureBox(stage: { width: number; height: number }, wide: boolean): { width: number; height: number } {
  if (stage.width <= 0 || stage.height <= 0) return { width: 0, height: 0 };
  const width = wide ? Math.min(stage.width, (stage.height * 16) / 9) : stage.width;
  return { width: Math.round(width), height: Math.round((width * 9) / 16) };
}

/**
 * The 换台 controls' sizes, in pixels, from the stage's own width -- what the
 * old `clamp(…, 17cqw, …)` classes did, computed here because container units
 * (Chrome 105) and clamp() (Chrome 79) do not exist on the Honor 9X.
 */
export function controlSizes(stageWidth: number): { button: number; primary: number; icon: number; label: number; gap: number; title: number; play: number } {
  const between = (low: number, value: number, high: number) => Math.round(Math.min(high, Math.max(low, value)));
  return {
    // Five across a 320px phone, labels included.
    button: between(44, stageWidth * 0.13, 64),
    primary: between(52, stageWidth * 0.16, 80),
    icon: between(22, stageWidth * 0.065, 32),
    label: between(13, stageWidth * 0.038, 18),
    gap: between(4, stageWidth * 0.025, 24),
    title: between(24, stageWidth * 0.065, 44),
    play: between(72, stageWidth * 0.2, 112),
  };
}

/** The seek bar's hit area (px): 56 in the tall layout, a little less over a wide picture where every pixel of height is the picture's. */
export const TALL_SEEK_BAR_HEIGHT = 56;
export const WIDE_SEEK_BAR_HEIGHT = 44;
/** BigButton's label line-height, shared so the overlay budget below matches what is drawn. */
const BUTTON_LABEL_LINE = 1.3;
/** Wide top overlay: padding above the single heading line (the safe-area inset comes on top). */
const WIDE_TOP_PADDING = 10;
/** Wide bottom overlay: bar -> buttons gap, and the padding under the buttons. */
const WIDE_BAR_TO_BUTTONS = 4;
const WIDE_BOTTOM_PADDING = 8;

/**
 * The wide 换台 controls' sizes, from the stage's HEIGHT (capped by its width).
 * `controlSizes(stage.width)` is right for a tall phone, where width is the
 * scarce side; on a phone held sideways (say 780x360) the width is generous
 * and the height is all there is, and sizing from width gave 64px buttons, an
 * 80px primary and a two-line 44px title -- overlays that covered the picture.
 * Same shape as controlSizes so the call sites swap one for the other.
 */
export function wideControlSizes(stage: { width: number; height: number }): ReturnType<typeof controlSizes> {
  const between = (low: number, value: number, high: number) => Math.round(Math.min(high, Math.max(low, value)));
  const { width, height } = stage;
  const button = between(32, Math.min(height * 0.092, width * 0.1), 56);
  return {
    button,
    primary: button + 4,
    icon: between(16, height * 0.05, 28),
    label: between(11, height * 0.032, 16),
    gap: between(4, width * 0.02, 20),
    title: between(16, height * 0.055, 28),
    play: between(56, height * 0.2, 112),
  };
}

/**
 * How much of a wide stage's height the two overlays occupy (px), counting the
 * solid content and not the gradient fades, which are transparent at their far
 * edge: top = padding + one heading line; bottom = seek bar + buttons with
 * their labels. Safe-area insets come on top. Kept next to wideControlSizes so
 * the budget the layout is built to (about 40% of a 360px-tall stage) is
 * checkable without a browser.
 */
export function wideOverlayHeights(stage: { width: number; height: number }): { top: number; bottom: number } {
  const sizes = wideControlSizes(stage);
  const top = WIDE_TOP_PADDING + Math.ceil(sizes.title * 1.25);
  const bottom = WIDE_SEEK_BAR_HEIGHT + WIDE_BAR_TO_BUTTONS + sizes.primary + 2 + Math.ceil(sizes.label * BUTTON_LABEL_LINE) + WIDE_BOTTOM_PADDING;
  return { top, bottom };
}

/** A finger's movement on the screen, expressed in the turned stage's own frame. */
export function screenToStage(dx: number, dy: number, rotation: StageRotation): { dx: number; dy: number } {
  // `0 - x` rather than `-x`: no -0 leaking out of a movement that had none.
  return rotation === 90 ? { dx: dy, dy: 0 - dx } : { dx, dy };
}

export type Swipe = "next" | "previous" | "tap" | null;

/** Travel below this is a tap, not a swipe (px). */
export const TAP_SLOP = 12;
/** Travel along the stage's vertical axis that changes the channel (px). */
export const SWIPE_DISTANCE = 64;

/**
 * Up (in the stage's frame) is the next performance, down the previous one,
 * as on a short-video feed. A mostly sideways movement is neither, so a
 * finger resting on the picture and drifting does not change the channel.
 */
export function classifySwipe(dx: number, dy: number, rotation: StageRotation): Swipe {
  const stage = screenToStage(dx, dy, rotation);
  if (Math.hypot(stage.dx, stage.dy) < TAP_SLOP) return "tap";
  if (Math.abs(stage.dy) < SWIPE_DISTANCE || Math.abs(stage.dy) < Math.abs(stage.dx) * 1.5) return null;
  return stage.dy < 0 ? "next" : "previous";
}

/** Where a gesture began: on the free picture, on a button/link/card, or on something that must own the drag. */
export type GestureOrigin = "free" | "control" | "locked";

/**
 * What a finger's gesture does, by where it started and how it classified.
 *
 * - "locked" (the seek bar): never changes the channel, never toggles the
 *   picture -- a drag there is a seek.
 * - "control" (buttons, links, 为您推荐 cards): a vertical swipe changes the
 *   channel, and the click the browser would still fire on that element after
 *   pointerup is swallowed (`swallowClick`); a tap is left entirely to the
 *   element's own onClick, so it must not also pause the picture.
 * - "free": a swipe changes the channel; a tap is a tap on the stage
 *   (`pictureTap`: the feed then decides whether it landed on the picture,
 *   which pauses, or beside it, which only brings the controls back).
 * A sideways drift (null) does nothing anywhere.
 */
export function gestureOutcome(startedOn: GestureOrigin, swipe: Swipe): { step: 1 | -1 | null; pictureTap: boolean; swallowClick: boolean } {
  const none = { step: null, pictureTap: false, swallowClick: false };
  if (startedOn === "locked" || swipe === null) return none;
  if (swipe === "tap") return startedOn === "free" ? { step: null, pictureTap: true, swallowClick: false } : none;
  return { step: swipe === "next" ? 1 : -1, pictureTap: false, swallowClick: startedOn === "control" };
}

/**
 * Where along a horizontal (in the stage's frame) bar a finger is, 0..1,
 * from the bar's on-screen bounding box. Turned, the bar's start is at the
 * top of the screen.
 */
export function fractionAlongBar(
  clientX: number,
  clientY: number,
  rect: { left: number; top: number; width: number; height: number },
  rotation: StageRotation,
): number {
  let fraction: number;
  if (rotation === 90) fraction = rect.height > 0 ? (clientY - rect.top) / rect.height : 0;
  else fraction = rect.width > 0 ? (clientX - rect.left) / rect.width : 0;
  return Math.min(1, Math.max(0, fraction));
}

/** Wide enough (in the stage's own frame) for the picture to fill the stage with the controls laid over it. */
export function isWideStage(width: number, height: number): boolean {
  return height > 0 && width / height >= 1.2;
}
