"use client";

import * as React from "react";
import { THEME_ATTRIBUTE } from "@/domain/theme";
import type { CampusTheme } from "@/features/campus/campus-ui";

/**
 * The theme <html> is wearing (layout.tsx's pre-paint script writes it), for
 * the map canvas, which cannot read CSS variables in Chrome 74 (they resolve
 * to oklch() only on newer engines) and so takes its colours from a palette.
 */
export function useDocumentTheme(): CampusTheme {
  const [theme, setTheme] = React.useState<CampusTheme>("light");
  React.useEffect(() => {
    const root = document.documentElement;
    const read = () => setTheme(root.getAttribute(THEME_ATTRIBUTE) === "dark" ? "dark" : "light");
    read();
    const observer = new MutationObserver(read);
    observer.observe(root, { attributes: true, attributeFilter: [THEME_ATTRIBUTE] });
    return () => observer.disconnect();
  }, []);
  return theme;
}

/** An element's rendered height in CSS px, kept current as it wraps or grows. */
export function useElementHeight(ref: React.RefObject<HTMLElement | null>): number {
  const [height, setHeight] = React.useState(0);
  React.useEffect(() => {
    const element = ref.current;
    if (!element) return;
    const read = () => setHeight(Math.round(element.getBoundingClientRect().height));
    read();
    if (typeof ResizeObserver !== "function") {
      window.addEventListener("resize", read);
      return () => window.removeEventListener("resize", read);
    }
    const observer = new ResizeObserver(read);
    observer.observe(element);
    return () => observer.disconnect();
  }, [ref]);
  return height;
}
