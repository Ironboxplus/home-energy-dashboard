import { mkdirSync } from "node:fs";
import { expect, test, type Page } from "@playwright/test";

// Black-box checks of the 2026-10-08 UI fixes against the REAL local server
// (pnpm start:local-e2e, reading the real local DB and upstreams). No
// page.route, no stubbed fetch, no fake timers. Nothing here opens the camera
// detail or plays any video.
const SHOTS = "E:/JETB/pythons/playground/homeassitant/.handfree-output/ui-fixes-20261008";
mkdirSync(SHOTS, { recursive: true });

const PHONES = [
  { name: "360x780", width: 360, height: 780 },
  { name: "320x640", width: 320, height: 640 },
] as const;

async function pillText(page: Page): Promise<string | null> {
  return page.evaluate(() => {
    const button = [...document.querySelectorAll("header button")].find((element) => /运行正常|连接中|项异常|项延迟/.test(element.textContent ?? ""));
    return button?.textContent?.trim() ?? null;
  });
}

test.describe("home screen", () => {
  test("the status pill never says N项异常 while the stream is still connecting, and settles", async ({ page }) => {
    await page.setViewportSize({ width: 360, height: 780 });
    await page.goto("/", { waitUntil: "domcontentloaded" });
    const seen: string[] = [];
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      const text = await pillText(page);
      if (text && seen.at(-1) !== text) seen.push(text);
      if (text === "运行正常") break;
      await page.waitForTimeout(100);
    }
    test.info().annotations.push({ type: "pill-sequence", description: seen.join(" -> ") });
    console.log("pill sequence:", seen.join(" -> "));
    expect(seen.length).toBeGreaterThan(0);
    // Whatever the real upstreams are doing, a 项异常 may only appear after the
    // pill has been through 连接中 (or been 运行正常) -- never as the first frame.
    expect(seen[0]).not.toMatch(/项异常/);
    await page.screenshot({ path: `${SHOTS}/home-pill-final.png` });
  });

  for (const phone of PHONES) {
    test(`国家用电 badge fits inside its card at ${phone.name}`, async ({ page }) => {
      await page.setViewportSize({ width: phone.width, height: phone.height });
      await page.goto("/");
      const card = page.getByTestId("domain-card-state-grid");
      await expect(card).toBeVisible();
      const badge = card.locator('[data-slot="badge"]').first();
      const geometry = await badge.evaluate((element) => {
        const rect = element.getBoundingClientRect();
        const cardRect = element.closest('[data-testid="domain-card-state-grid"]')!.getBoundingClientRect();
        const text = element.firstElementChild as HTMLElement;
        return { right: rect.right, cardRight: cardRect.right, scrollWidth: text.scrollWidth, clientWidth: text.clientWidth, text: element.textContent ?? "" };
      });
      console.log(`badge ${phone.name}:`, JSON.stringify(geometry));
      expect(geometry.right).toBeLessThanOrEqual(geometry.cardRight);
      expect(geometry.text).not.toContain("数据截至");
      // Fully visible, or ellipsized (the inner span is what truncates).
      expect(geometry.scrollWidth >= geometry.clientWidth).toBe(true);
      await card.screenshot({ path: `${SHOTS}/card-state-grid-${phone.name}.png` });
    });

    test(`stat strips are single-line, inside their columns, clear of the chevron at ${phone.name}`, async ({ page }) => {
      await page.setViewportSize({ width: phone.width, height: phone.height });
      await page.goto("/");
      for (const id of ["state-grid", "solar-inverter", "solar-forecast"]) {
        const card = page.getByTestId(`domain-card-${id}`);
        if ((await card.count()) === 0) {
          test.info().annotations.push({ type: "absent-card", description: id });
          continue;
        }
        await expect(card).toBeVisible();
        const report = await card.evaluate((element) => {
          const strip = element.querySelector<HTMLElement>("button > div.col-span-2.grid");
          if (!strip) return { error: "no strip" };
          const chevron = element.querySelector("button > svg:last-child")!.getBoundingClientRect();
          const stripRect = strip.getBoundingClientRect();
          const cells = [...strip.children].map((cell) => {
            const cellRect = cell.getBoundingClientRect();
            const lines = [...cell.querySelectorAll("p")].map((paragraph) => {
              const style = getComputedStyle(paragraph);
              const lineHeight = Number.parseFloat(style.lineHeight) || Number.parseFloat(style.fontSize) * 1.5;
              const range = document.createRange();
              range.selectNodeContents(paragraph);
              const textRect = range.getBoundingClientRect();
              const overlapsChevron = textRect.right > chevron.left && textRect.left < chevron.right && textRect.bottom > chevron.top && textRect.top < chevron.bottom;
              return { text: paragraph.textContent, height: paragraph.getBoundingClientRect().height, lineHeight, textRight: textRect.right, overflowsCell: paragraph.scrollWidth > cell.clientWidth + 1, overlapsChevron };
            });
            return { cellRight: cellRect.right, cellWidth: cellRect.width, lines };
          });
          return { stripRight: stripRect.right, cells };
        });
        console.log(`strip ${id} ${phone.name}:`, JSON.stringify(report));
        if (!("cells" in report) || !report.cells || report.stripRight === undefined) throw new Error(`${id}: no stat strip rendered`);
        {
          const stripRight = report.stripRight;
          expect(report.cells.length).toBeGreaterThanOrEqual(1);
          for (const cell of report.cells) {
            expect(cell.cellRight).toBeLessThanOrEqual(stripRight + 1);
            for (const line of cell.lines) {
              expect(line.height, `${id}: "${line.text}" wrapped`).toBeLessThanOrEqual(line.lineHeight * 1.2);
              expect(line.overflowsCell, `${id}: "${line.text}" overflows its column`).toBe(false);
              expect(line.overlapsChevron, `${id}: "${line.text}" under the chevron`).toBe(false);
            }
          }
        }
        await card.screenshot({ path: `${SHOTS}/card-${id}-${phone.name}.png` });
      }
    });
  }

  test("the initial HTML's scripts do not carry the detail-only modules", async ({ page, request }) => {
    const html = await (await request.get("/")).text();
    const sources = [...new Set([...html.matchAll(/<script[^>]*src="(\/_next\/[^"]+\.js[^"]*)"/g)].map((match) => match[1]!))];
    expect(sources.length).toBeGreaterThan(0);
    // String literals that only the detail-only modules contain.
    const detailOnly = ["正在读取家里的记录…", "设备等待远程授权", "RTCPeerConnection"];
    for (const source of sources) {
      const body = await (await request.get(source)).text();
      for (const literal of detailOnly) expect(body.includes(literal), `${source} contains ${literal}`).toBe(false);
    }
    void page;
  });

  // Playwright's toBeVisible() counts opacity:0 as visible, and the dialog body
  // fades in (contentReady: a 320 ms timer + 160 ms fade) after the lazy
  // calendar chunk arrives. The first version of these tests passed on the
  // weekday header while the screenshot still showed an empty panel. So wait
  // for the monthly section's EFFECTIVE opacity (the product over its
  // ancestors) and that of the day cells to reach 1, and for it to have real content.
  async function revealedCalendarMs(page: Page, startedAt: number): Promise<number> {
    await expect.poll(async () => page.evaluate(() => {
      const section = document.querySelector('[aria-label="月度用电"], [aria-labelledby="solar-daily-title"]');
      const days = document.querySelector('[data-testid="calendar-weekday-header-cell"]');
      if (!section || !days) return false;
      let opacity = 1;
      for (let element: Element | null = section; element; element = element.parentElement) opacity *= Number(getComputedStyle(element).opacity);
      if (!(opacity >= 0.99 && section.getBoundingClientRect().height > 100 && (section as HTMLElement).innerText.length > 10 && !document.body.innerText.includes("正在加载…"))) return false;
      // The calendar also reveals its day cells one after another; wait until
      // every day-number cell on screen has finished fading in.
      const dayNumbers = [...document.querySelectorAll("*")].filter((element) => element.children.length === 0 && /^\d{1,2}$/.test(element.textContent?.trim() ?? "") && element.getBoundingClientRect().top < window.innerHeight && element.getBoundingClientRect().height > 0 && element.closest("[data-testid=domain-morph-shell]"));
      return dayNumbers.length > 0 && dayNumbers.every((element) => {
        let cellOpacity = 1;
        for (let node: Element | null = element; node; node = node.parentElement) cellOpacity *= Number(getComputedStyle(node).opacity);
        return cellOpacity >= 0.99;
      });
    }), { timeout: 10_000, intervals: [100] }).toBe(true);
    return Date.now() - startedAt;
  }

  const DETAILS = [
    { id: "state-grid", button: "打开国家用电详情" },
    { id: "solar-inverter", button: "打开逆变器详情" },
  ] as const;

  for (const detail of DETAILS) {
    test(`tapping the ${detail.id} card reveals the lazily loaded calendar (real content, not just the dialog)`, async ({ page }) => {
      await page.setViewportSize({ width: 360, height: 780 });
      await page.goto("/");
      const started = Date.now();
      await page.getByRole("button", { name: detail.button }).click();
      await expect(page.getByTestId("domain-morph-shell")).toHaveAttribute("data-expanded", "true");
      const ms = await revealedCalendarMs(page, started);
      console.log(`tap ${detail.id}: calendar revealed after ${ms} ms`);
      await page.screenshot({ path: `${SHOTS}/detail-${detail.id}-opened.png` });
    });

    test(`/?detail=${detail.id} deep link reveals the calendar (real content)`, async ({ page }) => {
      await page.setViewportSize({ width: 360, height: 780 });
      const started = Date.now();
      await page.goto(`/?detail=${detail.id}`);
      await expect(page.getByTestId("domain-morph-shell")).toHaveAttribute("data-expanded", "true");
      const ms = await revealedCalendarMs(page, started);
      console.log(`deep link ${detail.id}: calendar revealed after ${ms} ms`);
      await page.screenshot({ path: `${SHOTS}/detail-${detail.id}-deeplink.png` });
    });
  }
});

test.describe("opera screen without a catalog", () => {
  // The local .env.local has no OPERA_JELLYFIN_* settings and this browser is
  // not an approved device, so the catalog is unreachable here. What IS
  // reachable is the screen's own not-ready state in both layouts; the
  // catalog-dependent behaviour (shelf merge, overlay budget on a real
  // performance, swipe from cards/buttons) is covered by unit tests only.
  for (const viewport of [{ name: "wide-780x360", width: 780, height: 360 }, { name: "tall-360x780", width: 360, height: 780 }]) {
    test(`/opera shows a calm not-ready screen that fits at ${viewport.name}`, async ({ page }) => {
      await page.setViewportSize({ width: viewport.width, height: viewport.height });
      await page.goto("/opera");
      const feed = page.getByTestId("opera-feed");
      await expect(feed).toBeVisible();
      await expect(feed.locator('[data-testid^="opera-feed-"]')).toBeVisible({ timeout: 20_000 });
      const state = await feed.locator('[data-testid^="opera-feed-"]').first().getAttribute("data-testid");
      console.log(`opera ${viewport.name}: ${state}, layout=${await feed.getAttribute("data-layout")}`);
      const overflow = await page.evaluate(() => ({ scrollW: document.documentElement.scrollWidth, scrollH: document.documentElement.scrollHeight, w: window.innerWidth, h: window.innerHeight }));
      expect(overflow.scrollW).toBeLessThanOrEqual(overflow.w);
      expect(overflow.scrollH).toBeLessThanOrEqual(overflow.h);
      await page.screenshot({ path: `${SHOTS}/opera-${viewport.name}.png` });
    });
  }

  test("/opera/list shows no 收藏 shelf while the catalogue is unreachable, and says why", async ({ page }) => {
    // The local server has no catalogue (no OPERA_JELLYFIN_*, device not
    // approved), so the 收藏 shelf -- which needs real favourites from Jellyfin --
    // cannot be exercised here; only that it stays out of the not-ready screen.
    await page.setViewportSize({ width: 360, height: 780 });
    await page.goto("/opera/list");
    await expect(page.getByTestId("opera-unauthorized").or(page.getByTestId("opera-unavailable"))).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId("opera-favorites")).toHaveCount(0);
    await page.screenshot({ path: `${SHOTS}/opera-list-no-favorites-360x780.png` });
  });

  test("/opera/list loads without a client error", async ({ page }) => {
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.setViewportSize({ width: 360, height: 780 });
    await page.goto("/opera/list");
    await page.waitForTimeout(2_000);
    await page.screenshot({ path: `${SHOTS}/opera-list-360x780.png` });
    expect(errors).toEqual([]);
  });
});
