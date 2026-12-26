/**
 * The page sw.js falls back to when a navigation fetch REJECTS (a real
 * network-level failure -- not a 4xx/5xx, those resolve and never land here).
 *
 * Until 2026-09-11 this was three lines of static text ending in "网络恢复后请
 * 重新打开看板", and that sentence was the entire recovery story: no retry, no
 * button, no way back except the user reopening the app themselves. Verified
 * against production that day -- loaded /offline in a real browser with the
 * network up and the server answering 200, and nine seconds later it was still
 * sitting there (`navigatedAwayByItself: false`, `onlineNow: true`). One blip
 * -- a wifi↔4G handover, a lock screen, launching the installed PWA a moment
 * before the phone has associated -- and the household's dashboard is a dead
 * end wearing a confident "暂时离线" sign.
 *
 * Two properties this page has to keep, which is why the recovery is written
 * the way it is:
 *
 *  1. **It must work with no JS chunk available.** By definition this page is
 *     shown when the network is gone. sw.js precaches `/offline` itself, but
 *     NOT the `/_next/static/chunks/*` a client component would need -- those
 *     are only cached after being fetched once, and these particular ones
 *     would only ever be fetched while offline, i.e. never. So the retry loop
 *     is an inline <script> that ships inside this very HTML, and the manual
 *     way out is a plain <a href="/"> that needs no JS at all.
 *  2. **It must never show stale energy data.** Unchanged: nothing here reads
 *     or renders cached readings. The loop only asks "is the server reachable
 *     again" and, when it is, navigates -- the real page then fetches real,
 *     current data or shows its own error.
 */

/**
 * Probes the one endpoint that answers without auth and without touching the
 * database (`/api/v1/health/live`), with `cache: "no-store"` and via a path
 * sw.js passes straight to the network (its fetch handler forwards anything
 * under `/api/` untouched) -- so a success here means the network genuinely
 * came back, never a cache hit replaying an old success.
 *
 * Backoff 2s → 15s: fast enough that the usual blip resolves before the user
 * has finished reading the sentence, slow enough not to sit in a tight loop on
 * a phone that is going to stay offline for an hour.
 */
const RECOVERY_SCRIPT = `(function () {
  var delay = 2000;
  var timer = null;
  // Looked up on every write, never cached in a variable at startup: React
  // hoists this inline script, so it executes BEFORE the <p> below exists in
  // the document. Caching the element here yields null forever, and the
  // failure is silent and convincing -- the retry loop still runs and still
  // recovers, while the page sits on its server-rendered "正在重试…" and never
  // tells the reader anything true again. Caught by the e2e spec below, not by
  // reading the code.
  function say(text) {
    var status = document.getElementById("offline-retry-status");
    if (status) { status.textContent = text; }
  }
  function schedule() {
    say("还连不上，正在继续重试。网络一恢复就会自己回到看板。");
    if (timer) { clearTimeout(timer); }
    timer = setTimeout(probe, delay);
    delay = Math.min(delay * 2, 15000);
  }
  function probe() {
    say("正在重试…");
    fetch("/api/v1/health/live", { cache: "no-store" }).then(function (response) {
      if (response.ok) { window.location.replace("/"); } else { schedule(); }
    }).catch(schedule);
  }
  window.addEventListener("online", function () { delay = 2000; probe(); });
  probe();
})();`;

export default function OfflinePage() {
  return (
    <main className="mx-auto max-w-xl px-6 py-16">
      <h1 className="text-4xl font-bold">暂时离线</h1>
      <p className="mt-4 text-xl">为保护家庭数据，离线时不会显示或缓存旧用电信息。</p>
      {/*
        Written by the inline script below. The server-rendered text is the
        honest state before the first probe answers -- never "已恢复", and never
        a spinner with no words, because this page is read by the household's
        oldest user first.
      */}
      <p id="offline-retry-status" data-testid="offline-retry-status" className="mt-4 text-xl">
        正在重试…
      </p>
      {/*
        The zero-JS way out, and deliberately a link rather than a button: a
        link navigates even if the inline script above never ran at all (an old
        cached copy of this page, JS disabled, a script error). Sized for a
        thumb, not a mouse.
      */}
      <a
        href="/"
        data-testid="offline-retry-link"
        className="mt-8 inline-flex min-h-14 items-center rounded-[var(--radius-control)] bg-[var(--surface-strong)] px-8 text-xl font-semibold"
      >
        立即重试
      </a>
      <script dangerouslySetInnerHTML={{ __html: RECOVERY_SCRIPT }} />
    </main>
  );
}
