import type { Metadata } from "next";
import "@/app/globals.css";
import { ServiceWorkerRegister } from "@/components/service-worker-register";
import { THEME_ATTRIBUTE, THEME_STORAGE_KEY } from "@/domain/theme";
import { readTodayDaylightInstants } from "@/server/services/get-solar-forecast";
import { legacyBrowserScript } from "@/domain/legacy-browser";

export const metadata: Metadata = { title: "家庭能源", description: "只读家庭能源数据看板" };

// Runs before the first paint, which is the whole point: React cannot set the
// theme until it hydrates, and a dark-mode household would get a full-screen
// white flash on every navigation in the meantime.
//
// It restates domain/theme.ts's rules instead of importing them because
// nothing is loaded yet at this moment — no bundle, no React. The three share
// the constants below so at least the storage key and attribute name cannot
// drift apart, and the logic it repeats is one comparison chain, kept
// deliberately trivial. Wrapped in try/catch because a browser with storage
// disabled must still render a readable page.
//
// PLAN_UI_FIX_5 §4: extended with the daylight fallback -- resolveTheme's
// third rule, restated here in plain JS. `sunrise`/`sunset` are read off the
// same `data-sunrise-iso`/`data-sunset-iso` attributes set on <html> below
// (already parsed by the time this <head> script runs, since they live on an
// ancestor element), so the two conversions from wall clock to instant never
// have to be duplicated: readTodayDaylightInstants does it once, server-side.
const themeScript = `try{
var el=document.documentElement;
var p=localStorage.getItem(${JSON.stringify(THEME_STORAGE_KEY)});
var theme;
if(p==="light"||p==="dark"){theme=p;}
else if(matchMedia("(prefers-color-scheme: dark)").matches){theme="dark";}
else if(matchMedia("(prefers-color-scheme: light)").matches){theme="light";}
else{
var sunrise=el.dataset.sunriseIso,sunset=el.dataset.sunsetIso;
var now=new Date().toISOString();
theme=(sunrise&&sunset&&(now<sunrise||now>=sunset))?"dark":"light";
}
el.setAttribute(${JSON.stringify(THEME_ATTRIBUTE)},theme)
}catch(e){}`;

export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  // Best-effort and synchronous (better-sqlite3, not fetch) -- see
  // readTodayDaylightInstants's own comment for why a missing solar config or
  // database must degrade to "no signal" rather than fail this layout, which
  // every route in the app renders through.
  const { sunriseIso, sunsetIso } = readTodayDaylightInstants();
  return (
    <html lang="zh-CN" suppressHydrationWarning data-sunrise-iso={sunriseIso ?? undefined} data-sunset-iso={sunsetIso ?? undefined}>
      <head><script dangerouslySetInnerHTML={{ __html: legacyBrowserScript + themeScript }} /></head>
      <body><ServiceWorkerRegister />{children}</body>
    </html>
  );
}
