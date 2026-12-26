import { expect, type Locator, type Page } from "@playwright/test";

/**
 * The layout failures a real phone showed on 2026-09-26, turned into checks
 * any spec can run against a subtree:
 *
 * - `overflow`: something reaches past the viewport's left or right edge.
 *   Content inside a deliberate horizontal scroller (a chip row) is judged
 *   against that scroller instead -- being clipped there is the design.
 * - `squeezed`: text wrapped so narrow that it reads one or two characters
 *   per line (the row sentence and the clock flag both did this).
 *
 * Returns human-readable problems so a failure names the element.
 */
export async function auditLayout(root: Locator): Promise<string[]> {
  return root.evaluate((rootNode) => {
    const problems: string[] = [];
    const viewportWidth = document.documentElement.clientWidth;
    const describe = (element: Element) => {
      const id = element.getAttribute("data-testid");
      const text = (element.textContent ?? "").trim().slice(0, 24);
      return `${element.tagName.toLowerCase()}${id ? `[${id}]` : ""} "${text}"`;
    };
    const clippingAncestor = (element: Element): Element | null => {
      for (let current = element.parentElement; current && current !== rootNode.parentElement; current = current.parentElement) {
        const overflowX = getComputedStyle(current).overflowX;
        if (overflowX !== "visible") return current;
      }
      return null;
    };
    for (const element of [rootNode, ...Array.from(rootNode.querySelectorAll("*"))]) {
      const style = getComputedStyle(element);
      if (style.display === "none" || style.visibility === "hidden" || Number(style.opacity) === 0) continue;
      const box = element.getBoundingClientRect();
      if (box.width === 0 || box.height === 0) continue;
      if (element.closest("[aria-hidden='true']") && element.tagName.toLowerCase() !== "span") continue;

      const clip = clippingAncestor(element);
      const bounds = clip ? clip.getBoundingClientRect() : { left: 0, right: viewportWidth };
      // Any horizontal scroller above, not only the nearest clipper: a poster's rounded overflow-hidden frame in a
      // shelf row is off screen until the row is scrolled, which is the design. Only one that really scrolls sideways
      // counts (a vertical scroller computes overflow-x auto too; sideways overflow there is expectNoPageOverflow's).
      let insideScroller = false;
      for (let current = element.parentElement; current && current !== rootNode.parentElement; current = current.parentElement) {
        if (["auto", "scroll"].includes(getComputedStyle(current).overflowX) && current.scrollWidth > current.clientWidth + 1) { insideScroller = true; break; }
      }
      if (!insideScroller && !clip && (box.right > viewportWidth + 1 || box.left < -1)) {
        problems.push(`overflow ${describe(element)} spans ${Math.round(box.left)}..${Math.round(box.right)} of ${viewportWidth}`);
      }
      if (clip && !insideScroller && (bounds.right > viewportWidth + 1 || bounds.left < -1)) {
        problems.push(`overflow (clipper) ${describe(clip)}`);
      }

      // Measured on the text itself (a Range per text node), not the
      // element's box: a box can be tall for other reasons (a tick mark
      // stacked above its label), but text laid out as several lines each
      // only a character or two wide is the failure the phone showed.
      const fontSize = parseFloat(style.fontSize);
      for (const node of Array.from(element.childNodes)) {
        if (node.nodeType !== Node.TEXT_NODE) continue;
        const text = (node.textContent ?? "").trim();
        if (text.length < 2) continue;
        const range = document.createRange();
        range.selectNodeContents(node);
        const rects = Array.from(range.getClientRects()).filter((rect) => rect.width > 0);
        const lineTops = new Set(rects.map((rect) => Math.round(rect.top)));
        const widest = Math.max(0, ...rects.map((rect) => rect.width));
        if (lineTops.size > 1 && widest < fontSize * Math.min(text.length, 4)) {
          problems.push(`squeezed ${describe(element)}: ${lineTops.size} lines, widest ${Math.round(widest)}px at ${fontSize}px`);
        }
      }
    }
    return problems;
  });
}

export async function expectCleanLayout(root: Locator, label: string): Promise<void> {
  const problems = await auditLayout(root);
  expect(problems, `${label}:\n${problems.join("\n")}`).toEqual([]);
}

export async function expectNoPageOverflow(page: Page): Promise<void> {
  const widths = await page.evaluate(() => {
    const scrollers = [document.scrollingElement, ...Array.from(document.querySelectorAll("*")).filter((node) => {
      const overflowY = getComputedStyle(node).overflowY;
      return (overflowY === "auto" || overflowY === "scroll") && !node.classList.contains("overflow-x-auto");
    })].filter((node): node is Element => node !== null);
    return scrollers.map((node) => ({ scroll: node.scrollWidth, client: node.clientWidth, name: node.tagName }));
  });
  for (const width of widths) expect(width.scroll, `horizontal scroll in ${width.name}`).toBeLessThanOrEqual(width.client + 1);
}

export async function boxesIntersect(a: Locator, b: Locator): Promise<boolean> {
  const [first, second] = await Promise.all([a.boundingBox(), b.boundingBox()]);
  if (!first || !second) return false;
  return first.x < second.x + second.width && second.x < first.x + first.width && first.y < second.y + second.height && second.y < first.y + first.height;
}
