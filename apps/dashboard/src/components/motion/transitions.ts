/**
 * The single shared motion vocabulary for the whole app. Every tween in the
 * codebase resolves its duration/ease through this module instead of
 * hand-writing `{ type: "tween", duration: 0.3, ease: [...] }` locally, so
 * there is exactly one place that defines what a morph or reveal feels like.
 *
 * The values are taken verbatim from the energy-domain morph that shipped in
 * dashboard-overview.tsx / energy-domain-card.tsx, so the newer surfaces (the
 * scrolling multi-month calendar, animated numeric values, chart and status
 * reveals) match the language already on screen rather than introducing a
 * second one.
 */

/** The shared tween duration, in milliseconds. */
export const MOTION_TWEEN_MS = 300;

/** The shared easing curve — a gentle deceleration ("ease-out-ish") tween. */
export const MOTION_EASE: readonly [number, number, number, number] = [0.22, 1, 0.36, 1];

export type MotionTransition = { duration: 0 } | { type: "tween"; duration: number; ease: readonly [number, number, number, number] };

/**
 * The one shared tween used by every morph/reveal animation; collapses to an
 * instant snap under reduced motion. `reducedMotion` is resolved by the caller
 * (e.g. via `useReducedMotion()` from "motion/react") because this module has
 * no React dependency and must stay usable from plain logic too.
 */
export function motionTransition(reducedMotion: boolean): MotionTransition {
  if (reducedMotion) return { duration: 0 };
  return { type: "tween", duration: MOTION_TWEEN_MS / 1000, ease: MOTION_EASE };
}

// Per-index delay for revealing a list of blocks or cells (month blocks, day
// cells, status rows, chart bars) one after another.
//
// The unit is SECONDS, matching Motion's own `transition.delay`, so call sites
// pass the result straight through with no conversion. A caller that needs
// milliseconds for a CSS custom property must multiply by 1000 explicitly at
// that one site rather than changing this contract — three packages
// independently implemented this helper during parallel development and two
// of the three chose seconds; the mismatch was silent because both units are
// plain numbers.
//
// Capped so a long list (a 31-day month) never produces an absurdly long tail
// delay. Always 0 under reduced motion.
const STAGGER_STEP_SECONDS = 0.03;
const STAGGER_CAP_SECONDS = 0.48;

export function staggerDelay(index: number, reducedMotion: boolean): number {
  if (reducedMotion) return 0;
  return Math.min(index * STAGGER_STEP_SECONDS, STAGGER_CAP_SECONDS);
}
