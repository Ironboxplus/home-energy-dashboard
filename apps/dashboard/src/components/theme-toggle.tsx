"use client";

import * as React from "react";
import { Moon, Sun } from "lucide-react";
import { Button } from "@/components/ui/button";
import { isNightAtInstant } from "@/domain/daylight";
import {
  parseThemePreference,
  resolveTheme,
  themeToggleLabel,
  toggleThemePreference,
  THEME_ATTRIBUTE,
  THEME_STORAGE_KEY,
  type AppliedTheme,
  type SystemColorScheme,
} from "@/domain/theme";

// PLAN_UI_FIX_5 §4: "no signal" is its own state, distinct from either
// concrete preference. A browser that supports the media feature but has no
// OS-level choice answers `false` to *both* queries below, and so does a
// browser that does not support the feature at all (`matchMedia` reports
// `matches: false` for an unsupported query rather than throwing) -- either
// way that is "no-preference", never silently treated as "light".
function systemColorScheme(): SystemColorScheme {
  if (window.matchMedia("(prefers-color-scheme: dark)").matches) return "dark";
  if (window.matchMedia("(prefers-color-scheme: light)").matches) return "light";
  return "no-preference";
}

// The same two sunrise/sunset instants the root layout's pre-paint script
// reads off `<html data-sunrise-iso>`/`data-sunset-iso` (see layout.tsx) --
// read here rather than fetched again, so the toggle only ever agrees with
// the theme the page already painted instead of racing its own request.
function isNight(): boolean {
  const dataset = document.documentElement.dataset;
  return isNightAtInstant(new Date().toISOString(), dataset.sunriseIso ?? null, dataset.sunsetIso ?? null);
}

function storedPreference() {
  try {
    return parseThemePreference(window.localStorage.getItem(THEME_STORAGE_KEY));
  } catch {
    // Private-mode Safari throws on localStorage access rather than returning
    // null. The theme still works for the session; only the memory is lost.
    return "system" as const;
  }
}

/**
 * One button, and one press always changes the screen — see
 * toggleThemePreference for why that is not the same as flipping the stored
 * preference.
 *
 * `applied` starts null and is filled on mount rather than read during
 * render: the server has no way to know this device's theme, so rendering an
 * icon before mount would either mismatch hydration or force the page to be
 * client-rendered. The button keeps its size throughout, so nothing shifts
 * when the icon appears. The theme itself is already correct before first
 * paint — the inline script in layout.tsx sets the attribute this reads.
 */
export function ThemeToggle() {
  const [applied, setApplied] = React.useState<AppliedTheme | null>(null);

  React.useEffect(() => {
    setApplied(resolveTheme(storedPreference(), systemColorScheme(), isNight()));
  }, []);

  // A device that is still on "system" must keep following it when the phone
  // flips to night mode with the page open. Once the household has chosen for
  // themselves, their choice wins and this does nothing.
  React.useEffect(() => {
    const query = window.matchMedia("(prefers-color-scheme: dark)");
    const onChange = () => {
      if (storedPreference() !== "system") return;
      const next = resolveTheme("system", systemColorScheme(), isNight());
      document.documentElement.setAttribute(THEME_ATTRIBUTE, next);
      setApplied(next);
    };
    query.addEventListener("change", onChange);
    return () => query.removeEventListener("change", onChange);
  }, []);

  const onClick = React.useCallback(() => {
    const preference = toggleThemePreference(storedPreference(), systemColorScheme(), isNight());
    const next = resolveTheme(preference, systemColorScheme(), isNight());
    document.documentElement.setAttribute(THEME_ATTRIBUTE, next);
    setApplied(next);
    try {
      window.localStorage.setItem(THEME_STORAGE_KEY, preference);
    } catch {
      // See storedPreference: losing the memory is acceptable, throwing is not.
    }
  }, []);

  const label = applied === null ? "切换深浅色" : themeToggleLabel(applied);
  return (
    <Button
      variant="secondary"
      size="icon"
      onClick={onClick}
      aria-label={label}
      title={label}
      data-testid="theme-toggle"
    >
      {applied === "dark" ? <Sun className="size-5" aria-hidden="true" /> : applied === "light" ? <Moon className="size-5" aria-hidden="true" /> : null}
    </Button>
  );
}
