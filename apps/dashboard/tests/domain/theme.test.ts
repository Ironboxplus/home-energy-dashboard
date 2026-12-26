import { describe, expect, it } from "vitest";
import {
  parseThemePreference,
  resolveTheme,
  themeToggleLabel,
  toggleThemePreference,
  type SystemColorScheme,
  type ThemePreference,
} from "@/domain/theme";

describe("theme selection", () => {
  it("follows a real system preference when there is no manual choice", () => {
    expect(resolveTheme("system", "dark", false)).toBe("dark");
    expect(resolveTheme("system", "light", true)).toBe("light");
  });

  it("overrides both the system and the daylight fallback once the household has chosen explicitly", () => {
    expect(resolveTheme("light", "dark", true)).toBe("light");
    expect(resolveTheme("dark", "light", false)).toBe("dark");
  });

  // PLAN_UI_FIX_5 §4: the daylight fallback only ever acts when the system
  // itself has no opinion -- a real system preference always outranks it.
  describe("no-preference falls back to daylight, but only then", () => {
    it("ignores isNight when the system has a real preference", () => {
      expect(resolveTheme("system", "dark", false)).toBe("dark");
      expect(resolveTheme("system", "light", true)).toBe("light");
    });

    it("uses isNight only when the system reports no-preference", () => {
      expect(resolveTheme("system", "no-preference", true)).toBe("dark");
      expect(resolveTheme("system", "no-preference", false)).toBe("light");
    });
  });

  it("reads back the three real stored values", () => {
    expect(parseThemePreference("light")).toBe("light");
    expect(parseThemePreference("dark")).toBe("dark");
    expect(parseThemePreference("system")).toBe("system");
  });

  // localStorage is shared with every extension and every older build that
  // ever ran on the device, so this is untrusted input: it degrades to the
  // default rather than throwing on a page that has not painted yet.
  it("degrades anything unrecognised to 'system' instead of throwing", () => {
    for (const raw of [null, undefined, "", "DARK", "true", "{}", "system "]) {
      expect(parseThemePreference(raw)).toBe("system");
    }
  });

  const PREFERENCES: ThemePreference[] = ["system", "light", "dark"];
  const SYSTEM_SCHEMES: SystemColorScheme[] = ["dark", "light", "no-preference"];
  const NIGHT_VALUES = [true, false];

  // The property that matters to the household: one press always changes what
  // is on screen. The naive "flip the stored preference" version fails this
  // for a device already showing dark under the "system" default (whether
  // that came from a real system preference or, since PLAN_UI_FIX_5 §4, the
  // daylight fallback).
  it("always changes the visible theme in one press, from every starting point", () => {
    for (const preference of PREFERENCES) {
      for (const system of SYSTEM_SCHEMES) {
        for (const isNight of NIGHT_VALUES) {
          const before = resolveTheme(preference, system, isNight);
          const after = resolveTheme(toggleThemePreference(preference, system, isNight), system, isNight);
          expect(after).not.toBe(before);
        }
      }
    }
  });

  it("returns to the original theme on a second press", () => {
    for (const preference of PREFERENCES) {
      for (const system of SYSTEM_SCHEMES) {
        for (const isNight of NIGHT_VALUES) {
          const before = resolveTheme(preference, system, isNight);
          const once = toggleThemePreference(preference, system, isNight);
          const twice = toggleThemePreference(once, system, isNight);
          expect(resolveTheme(twice, system, isNight)).toBe(before);
        }
      }
    }
  });

  it("names the destination on the button, not the state it is already in", () => {
    expect(themeToggleLabel("dark")).toBe("切换到浅色");
    expect(themeToggleLabel("light")).toBe("切换到深色");
  });
});
