// Theme selection, kept as pure functions so the rules are testable without a
// browser and so the inline pre-paint script, the toggle button and the CSS
// all agree on one definition of "which theme is showing".

export type ThemePreference = "system" | "light" | "dark";
export type AppliedTheme = "light" | "dark";

// PLAN_UI_FIX_5 §4: distinct from AppliedTheme -- a browser can report having
// no OS-level colour-scheme opinion at all (`matchMedia` fails both the
// "dark" and the "light" query), which a two-value boolean cannot express.
// That state is the one place the daylight fallback below is allowed to act.
export type SystemColorScheme = "dark" | "light" | "no-preference";

/** The localStorage key and the `data-theme` attribute the CSS keys off. */
export const THEME_STORAGE_KEY = "home-energy-theme";
export const THEME_ATTRIBUTE = "data-theme";

/**
 * Anything unrecognised means "system".
 *
 * This reads localStorage, which is shared with every extension and every
 * older version of this app that ever ran on the device, so the stored value
 * is untrusted input. It must not throw: a corrupt entry has to degrade to
 * the default theme, not to a blank page.
 */
export function parseThemePreference(raw: string | null | undefined): ThemePreference {
  return raw === "light" || raw === "dark" || raw === "system" ? raw : "system";
}

/**
 * Three-way precedence, user-decided (PLAN_UI_FIX_5 §4): a manual choice
 * always wins; failing that, a real system preference wins; only when the
 * system has no opinion at all does the household ever see the daylight
 * fallback. `isNight` is computed by the caller (domain/daylight.ts) from
 * today's sunrise/sunset -- this function only orders the three signals.
 */
export function resolveTheme(preference: ThemePreference, system: SystemColorScheme, isNight: boolean): AppliedTheme {
  if (preference === "light" || preference === "dark") return preference;
  if (system === "dark" || system === "light") return system;
  return isNight ? "dark" : "light";
}

/**
 * What one press of the toggle should store.
 *
 * Deliberately the opposite of what is *currently on screen*, not the
 * opposite of the stored preference. Those differ whenever the stored
 * preference is "system", and that is exactly where the naive version
 * misbehaves: a phone set to dark (or, since PLAN_UI_FIX_5 §4, a phone with
 * no system preference at all but a dark sky outside) shows dark under the
 * "system" default, and flipping the preference to "dark" would leave the
 * screen unchanged — the household presses the button, nothing happens, and
 * the button looks broken. One press must always change the screen.
 */
export function toggleThemePreference(preference: ThemePreference, system: SystemColorScheme, isNight: boolean): ThemePreference {
  return resolveTheme(preference, system, isNight) === "dark" ? "light" : "dark";
}

/** The button's own label: it names the destination, not the current state. */
export function themeToggleLabel(applied: AppliedTheme): string {
  return applied === "dark" ? "切换到浅色" : "切换到深色";
}
