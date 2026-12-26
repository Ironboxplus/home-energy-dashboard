"use client";

import * as React from "react";
import Link from "next/link";
import { AnimatePresence, motion, useIsPresent } from "motion/react";
import { House, ListVideo, Loader2, Pause, Play, RotateCcw, RotateCw, Smartphone, Undo2, X } from "lucide-react";
import type { OperaCatalogItem } from "@/contracts/opera";
import { describePlaybackLoadStep } from "@/domain/camera/media-loading-status";
import { classifySwipe, controlSizes, gestureOutcome, isWideStage, nextRotation, parseRotation, pictureBox, stageStyle, TALL_SEEK_BAR_HEIGHT, WIDE_SEEK_BAR_HEIGHT, wideControlSizes, type GestureOrigin, type StageRotation } from "@/domain/opera/feed-geometry";
import { isNextPart } from "@/domain/opera/play-parts";
import { recommend, type Recommendation } from "@/domain/opera/recommend";
import { MediaLoadingStatus } from "@/features/camera/components/media-loading-status";
import { useMediaSession, useSessionImage } from "@/features/media/media-session-host";
import { OperaSeekBar } from "@/features/opera/components/opera-seek-bar";
import { formatDuration, POSTER_WIDTH, resumePoint, useOperaShell } from "@/features/opera/opera-shell";
import { noteWatched, readWatchHistory } from "@/features/opera/opera-watch-history";
import { useOperaPlayback } from "@/features/opera/use-opera-playback";

const ROTATION_STORAGE_KEY = "opera-stage-rotation";
const LAST_ITEM_STORAGE_KEY = "opera-last-item";
/** How long the controls stay up over a wide picture after the last touch. */
const CONTROLS_IDLE_MS = 4_000;
/** How long "换到了……" stays up after a channel change. */
const ANNOUNCE_MS = 3_500;
/** How long after a performance ends before the next one starts by itself. */
const AUTO_NEXT_SECONDS = 8;
/** Posters fetched ahead, either side of the one on screen. */
const POSTER_NEIGHBOURS = [1, -1, 2, -2] as const;
const GOLD = "#d9b26a";

type Channel = { readonly item: OperaCatalogItem; readonly category: string };
type Size = { readonly width: number; readonly height: number };
type Tap = { readonly seq: number; readonly onPicture: boolean };

/**
 * 换台: the /opera screen, built for an elderly viewer on a tablet (and a
 * phone). One performance fills the screen; swiping up is the next one and
 * down the previous one, in 剧种 → 合集 → 上/下 order, like changing channels
 * on a television. Each performance keeps its own place, so a swipe by
 * mistake loses nothing: swipe back, or tap 回到上一出, and it carries on.
 *
 * - The first ▶ is a real tap (browsers only let sound start from one); after
 *   that every channel starts by itself. A tap on the picture pauses and
 *   continues, as on a television remote's one big button.
 * - 横着看 / 竖着看 turns the whole screen a quarter, independent of the
 *   device, for watching lying on one's side with the tablet upright
 *   (domain/opera/feed-geometry.ts). Remembered on this device.
 * - Wide (landscape, or turned): the picture fills the screen and the
 *   controls float over it, hiding after a few seconds; a tap brings them
 *   back. Tall (portrait): the picture on top, title, controls and 为您推荐
 *   below.
 * - Sized in pixels measured here, never in dvh/cq/clamp()/aspect-ratio or
 *   flex gap: the Honor 9X's WebView (CSS target Chrome 74) has none of them,
 *   and the stage had no size at all there.
 * - Only the posters on and next to the screen are fetched ahead (the
 *   performance itself only streams while it is showing).
 */
export function OperaFeed({ initialId }: { initialId: string | null }) {
  const { catalog } = useOperaShell();
  const media = useMediaSession();
  const channels = React.useMemo<Channel[]>(
    () => (catalog.kind === "ready" ? catalog.catalog.categories.flatMap((category) => category.items.map((item) => ({ item, category: category.name }))) : []),
    [catalog],
  );
  const [currentId, setCurrentId] = React.useState<string | null>(initialId);
  const [armed, setArmed] = React.useState(false);
  const [rotation, setRotation] = React.useState<StageRotation>(0);
  const [direction, setDirection] = React.useState<1 | -1>(1);
  const [announce, setAnnounce] = React.useState<{ id: string; previousId: string; continued: boolean } | null>(null);
  const [viewport, setViewport] = React.useState<Size>({ width: 0, height: 0 });

  React.useEffect(() => {
    try {
      setRotation(parseRotation(window.localStorage.getItem(ROTATION_STORAGE_KEY)));
    } catch {
      // Private mode: upright.
    }
  }, []);

  React.useLayoutEffect(() => {
    const measure = () => setViewport((current) => (current.width === window.innerWidth && current.height === window.innerHeight ? current : { width: window.innerWidth, height: window.innerHeight }));
    measure();
    window.addEventListener("resize", measure);
    window.addEventListener("orientationchange", measure);
    return () => {
      window.removeEventListener("resize", measure);
      window.removeEventListener("orientationchange", measure);
    };
  }, []);
  // The stage in its own frame: turned, its width is the screen's height.
  const stage: Size = rotation === 0 ? viewport : { width: viewport.height, height: viewport.width };
  const wide = isWideStage(stage.width, stage.height);

  // Which performance to show when the address does not say: the one last
  // watched on this device, else something left half-way, else the first.
  const index = React.useMemo(() => {
    if (channels.length === 0) return -1;
    const at = (id: string | null) => (id ? channels.findIndex((channel) => channel.item.id === id) : -1);
    const named = at(currentId);
    if (named >= 0) return named;
    let last: string | null = null;
    try {
      last = window.localStorage.getItem(LAST_ITEM_STORAGE_KEY);
    } catch {
      last = null;
    }
    const remembered = at(last);
    if (remembered >= 0) return remembered;
    const continuing = channels.findIndex((channel) => resumePoint(channel.item) !== null);
    return continuing >= 0 ? continuing : 0;
  }, [channels, currentId]);
  const current = index >= 0 ? channels[index] ?? null : null;

  React.useEffect(() => {
    if (!current) return;
    try {
      window.localStorage.setItem(LAST_ITEM_STORAGE_KEY, current.item.id);
    } catch {
      // Private mode: forgotten on reload, nothing else.
    }
    const url = `/opera?id=${encodeURIComponent(current.item.id)}`;
    if (window.location.pathname + window.location.search !== url) window.history.replaceState(null, "", url);
  }, [current]);

  // The neighbours' posters, so a swipe lands on a picture rather than black.
  const { image } = media;
  React.useEffect(() => {
    if (index < 0 || media.status !== "ready") return;
    for (const offset of POSTER_NEIGHBOURS) {
      const neighbour = channels[index + offset];
      if (neighbour) void image(`poster:${neighbour.item.id}`, POSTER_WIDTH, "prefetch").catch(() => undefined);
    }
  }, [channels, index, image, media.status]);

  const goTo = React.useCallback((target: number, from: number, continued = false) => {
    const next = channels[target];
    const previous = channels[from];
    if (!next || !previous || target === from) return;
    setDirection(target > from ? 1 : -1);
    setCurrentId(next.item.id);
    setAnnounce({ id: next.item.id, previousId: previous.item.id, continued });
  }, [channels]);
  const step = React.useCallback((delta: 1 | -1, continued = false) => goTo(index + delta, index, continued), [goTo, index]);

  React.useEffect(() => {
    if (!announce) return;
    const timer = window.setTimeout(() => setAnnounce(null), ANNOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [announce]);

  const turn = () => {
    setRotation((value) => {
      const next = nextRotation(value);
      try {
        window.localStorage.setItem(ROTATION_STORAGE_KEY, String(next));
      } catch {
        // Private mode: this visit only.
      }
      return next;
    });
  };

  // Channel changes by finger (in the turned frame), by keyboard or remote, and by wheel.
  //
  // Where a gesture starts decides what it may do (gestureOutcome): the seek
  // bar (`data-swipe-lock`) owns its drag outright, but buttons, links and
  // 为您推荐 cards (`data-no-swipe`) are soft -- a swipe that starts on one
  // still changes the channel (user: swiping up from a card or a big button did
  // nothing), and the click the browser would then fire on that element is
  // swallowed so the swipe does not also open the card or press the button.
  const pointerStart = React.useRef<{ x: number; y: number; id: number; origin: GestureOrigin } | null>(null);
  const suppressClickUntil = React.useRef(0);
  const [tap, setTap] = React.useState<Tap>({ seq: 0, onPicture: false });
  const onPointerDown = (event: React.PointerEvent) => {
    const target = event.target as HTMLElement;
    if (target.closest("[data-swipe-lock]")) return;
    const origin: GestureOrigin = target.closest("[data-no-swipe]") ? "control" : "free";
    pointerStart.current = { x: event.clientX, y: event.clientY, id: event.pointerId, origin };
  };
  const onPointerUp = (event: React.PointerEvent) => {
    const start = pointerStart.current;
    pointerStart.current = null;
    if (!start || start.id !== event.pointerId) return;
    const outcome = gestureOutcome(start.origin, classifySwipe(event.clientX - start.x, event.clientY - start.y, rotation));
    if (outcome.step !== null) step(outcome.step);
    if (outcome.swallowClick) suppressClickUntil.current = performance.now() + 500;
    if (outcome.pictureTap) {
      const onPicture = (event.target as HTMLElement).closest("[data-picture]") !== null;
      setTap((value) => ({ seq: value.seq + 1, onPicture }));
    }
  };
  // Capture phase, so it also stops a <Link>'s navigation and a button's onClick
  // before they see the click that follows a swipe.
  const onClickCapture = (event: React.MouseEvent) => {
    if (performance.now() >= suppressClickUntil.current) return;
    suppressClickUntil.current = 0;
    event.preventDefault();
    event.stopPropagation();
  };
  const lastWheel = React.useRef(0);
  const onWheel = (event: React.WheelEvent) => {
    if (Math.abs(event.deltaY) < 40 || Date.now() - lastWheel.current < 800) return;
    lastWheel.current = Date.now();
    step(event.deltaY > 0 ? 1 : -1);
  };
  React.useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if ((event.target as HTMLElement | null)?.closest?.("[data-no-swipe], [data-swipe-lock]")) return;
      if (event.key === "ArrowDown" || event.key === "PageDown") { event.preventDefault(); step(1); }
      if (event.key === "ArrowUp" || event.key === "PageUp") { event.preventDefault(); step(-1); }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [step]);

  // Re-read when the channel changes: what was just watched counts at once.
  const recommendations = React.useMemo(
    () => (index >= 0 ? recommend(channels, index, { history: readWatchHistory(), now: Date.now(), halfWatched: (item) => resumePoint(item) !== null }) : []),
    [channels, index],
  );

  const announced = announce ? channels.find((channel) => channel.item.id === announce.id) ?? null : null;
  const upNext = index >= 0 ? channels[index + 1] ?? null : null;

  return (
    <div className="fixed inset-0 overflow-hidden bg-black text-white">
      <div
        data-testid="opera-feed"
        data-rotation={rotation}
        data-layout={wide ? "wide" : "tall"}
        className="touch-none select-none overflow-hidden bg-black"
        style={{ position: "fixed", left: 0, top: 0, ...stageStyle(rotation, viewport) }}
        onPointerDown={onPointerDown}
        onPointerUp={onPointerUp}
        onPointerCancel={() => { pointerStart.current = null; }}
        onClickCapture={onClickCapture}
        onWheel={onWheel}
      >
        {catalog.kind !== "ready" || !current ? (
          <FeedMessage kind={catalog.kind === "ready" ? "empty" : catalog.kind} />
        ) : (
          <AnimatePresence initial={false} custom={direction}>
            <motion.div
              key={current.item.id}
              custom={direction}
              variants={{
                enter: (dir: 1 | -1) => ({ y: `${dir * 100}%` }),
                center: { y: "0%" },
                exit: (dir: 1 | -1) => ({ y: `${dir * -100}%` }),
              }}
              initial="enter"
              animate="center"
              exit="exit"
              transition={{ type: "tween", duration: 0.32, ease: "easeOut" }}
              className="absolute inset-0"
            >
              <OperaChannel
                channel={current}
                upNext={upNext}
                stage={stage}
                wide={wide}
                rotation={rotation}
                armed={armed}
                onArm={() => setArmed(true)}
                onTurn={turn}
                onEnded={(continued) => step(1, continued)}
                tap={tap}
                channels={channels}
                recommendations={recommendations}
                onPick={(target) => goTo(target, index)}
              />
            </motion.div>
          </AnimatePresence>
        )}
        <AnimatePresence>
          {announced && announce ? (
            <motion.div
              key={announce.id}
              initial={{ opacity: 0, y: -12 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0 }}
              data-no-swipe=""
              data-testid="opera-announce"
              className="absolute inset-x-0 top-0 z-30 flex justify-center px-4"
              style={{ paddingTop: "calc(16px + env(safe-area-inset-top))" }}
            >
              <div className="flex max-w-full items-center rounded-full py-2 pl-5 pr-2 shadow-[var(--shadow-overlay)]" style={{ background: "rgba(20, 6, 6, 0.85)", border: `1px solid ${GOLD}66` }}>
                <span className="min-w-0 truncate text-xl font-bold">{announce.continued ? "接着播 " : ""}{announced.item.title}</span>
                <button
                  type="button"
                  aria-label="回到上一出"
                  data-testid="opera-announce-back"
                  onClick={() => {
                    const back = channels.findIndex((channel) => channel.item.id === announce.previousId);
                    if (back >= 0) goTo(back, index);
                  }}
                  className="ml-3 flex h-12 shrink-0 items-center rounded-full bg-white/15 px-4 text-base font-semibold outline-none hover:bg-white/25 focus-visible:ring-3 focus-visible:ring-[var(--focus-ring)]"
                >
                  <Undo2 className="mr-1 size-5" aria-hidden="true" />
                  回上一出
                </button>
              </div>
            </motion.div>
          ) : null}
        </AnimatePresence>
      </div>
    </div>
  );
}

function FeedMessage({ kind }: { kind: "loading" | "unauthorized" | "unavailable" | "empty" }) {
  const { reload } = useOperaShell();
  return (
    <div data-testid={`opera-feed-${kind}`} className="flex size-full flex-col items-center justify-center p-6 text-center [&>*+*]:mt-5">
      {kind === "loading" ? <Loader2 className="size-12 animate-spin text-white/70" aria-hidden="true" /> : null}
      {kind === "unauthorized" ? (
        <>
          <p className="text-2xl font-bold">这台设备还没有获得观看权限</p>
          <Link href="/" className="rounded-full bg-[var(--opera)] px-6 py-3 text-xl font-bold">回到首页授权</Link>
        </>
      ) : null}
      {kind === "unavailable" ? (
        <>
          <p className="text-2xl font-bold">戏曲服务暂时不可用</p>
          <button type="button" onClick={reload} aria-label="再试一次" className="flex size-20 items-center justify-center rounded-full bg-[var(--opera)]">
            <RotateCw className="size-9" aria-hidden="true" />
          </button>
        </>
      ) : null}
      {kind === "empty" ? <p className="text-2xl font-bold">片库里还没有戏</p> : null}
      {kind !== "loading" ? (
        <Link href="/" aria-label="回到首页" className="flex h-14 items-center rounded-full bg-white/15 px-5 text-lg font-semibold">
          <House className="mr-2 size-6" aria-hidden="true" />
          回首页
        </Link>
      ) : null}
    </div>
  );
}

/**
 * One channel: the picture, and around or over it the title and the big
 * controls. Mounted per performance (keyed by the feed), so leaving it
 * stops the stream and saves the place.
 *
 * ONE tree for both layouts, the picture always its first child: the stream
 * is bound to the <video> it was started on, and a wide/tall switch (转画面,
 * or the device turning) that swapped the tree would leave it playing into a
 * video no longer on screen -- sound, black picture.
 */
function OperaChannel({
  channel,
  upNext,
  stage,
  wide,
  rotation,
  armed,
  onArm,
  onTurn,
  onEnded,
  tap,
  channels,
  recommendations,
  onPick,
}: {
  channel: Channel;
  upNext: Channel | null;
  stage: Size;
  wide: boolean;
  rotation: StageRotation;
  armed: boolean;
  onArm: () => void;
  onTurn: () => void;
  // `continued`: the next part of the same play, gone on to without a countdown.
  onEnded: (continued: boolean) => void;
  tap: Tap;
  channels: readonly Channel[];
  recommendations: readonly Recommendation[];
  onPick: (index: number) => void;
}) {
  const { item, category } = channel;
  const video = React.useRef<HTMLVideoElement>(null);
  const playback = useOperaPlayback(item, video);
  const { media, view, paused, start, togglePause, seeking } = playback;
  const { url: posterUrl } = useSessionImage(`poster:${item.id}`, POSTER_WIDTH);
  const resume = resumePoint(item);
  const started = React.useRef(false);
  const present = useIsPresent();
  // Tall: the width is the scarce side. Wide: the height is (see wideControlSizes).
  const sizes = wide ? wideControlSizes(stage) : controlSizes(stage.width);
  const picture = pictureBox(stage, wide);

  const begin = React.useCallback(() => {
    if (started.current) return;
    started.current = true;
    void start(resume ?? 0);
  }, [start, resume]);

  // After the first ▶, every channel starts by itself once home is reachable.
  React.useEffect(() => {
    if (armed && media.status === "ready" && view.kind === "idle") begin();
  }, [armed, media.status, view.kind, begin]);

  // This device's history, for 为您推荐.
  React.useEffect(() => {
    if (view.kind === "playing") noteWatched(item.id, false);
    if (view.kind === "ended") noteWatched(item.id, true);
  }, [view.kind, item.id]);

  const firstTap = () => {
    // One tap both reconnects and plays: armed, the channel starts by itself once home is reachable (the effect above).
    if (media.status === "failed") media.retry();
    onArm();
    // Fullscreen hides the browser's own bars; asked for from the tap itself,
    // the only moment a browser allows it. A refusal (an iPhone) changes nothing.
    void document.documentElement.requestFullscreen?.().catch(() => undefined);
    if (media.status === "ready") begin();
  };

  // Controls over a wide picture: up on arrival and on every tap, down after a
  // quiet spell -- but never while paused, ended or failed.
  const [controlsUp, setControlsUp] = React.useState(true);
  React.useEffect(() => {
    setControlsUp(true);
    if (view.kind !== "playing" || paused) return;
    const timer = window.setTimeout(() => setControlsUp(false), CONTROLS_IDLE_MS);
    return () => window.clearTimeout(timer);
  }, [tap.seq, view.kind, paused]);

  // A tap on the picture pauses or continues, with the symbol flashing in the
  // middle so it is plain what the tap did. Only taps after this channel came
  // on screen, and not while it slides away.
  const [flash, setFlash] = React.useState<{ seq: number; paused: boolean } | null>(null);
  const seenTap = React.useRef(tap.seq);
  const toggleRef = React.useRef({ togglePause, playing: false, paused });
  toggleRef.current = { togglePause, playing: view.kind === "playing" && !seeking, paused };
  React.useEffect(() => {
    if (tap.seq === seenTap.current) return;
    seenTap.current = tap.seq;
    const { togglePause: toggle, playing, paused: wasPaused } = toggleRef.current;
    if (!present || !tap.onPicture || !playing) return;
    toggle();
    setFlash({ seq: tap.seq, paused: !wasPaused });
  }, [tap, present]);
  React.useEffect(() => {
    if (!flash) return;
    const timer = window.setTimeout(() => setFlash(null), 700);
    return () => window.clearTimeout(timer);
  }, [flash]);

  // At the end: the next one after a short countdown, unless told not to.
  const [countdown, setCountdown] = React.useState<number | null>(null);
  // The parts of one play (上/中/下, 1/2/3) go on at once: no countdown, no
  // 不换了 (user: 「一个戏的上下2出是一定要连续播放」).
  const continuesPlay = upNext !== null && isNextPart(
    { category: channel.category, collection: item.collection ?? "", title: item.title },
    { category: upNext.category, collection: upNext.item.collection ?? "", title: upNext.item.title },
  );
  React.useEffect(() => {
    if (view.kind !== "ended" || !upNext || continuesPlay) { setCountdown(null); return; }
    setCountdown(AUTO_NEXT_SECONDS);
    const timer = window.setInterval(() => setCountdown((value) => (value === null ? null : value - 1)), 1_000);
    return () => window.clearInterval(timer);
  }, [view.kind, upNext, continuesPlay]);
  // Once only: this channel lingers on screen while it slides away, and must
  // not change the channel a second time from there.
  const movedOn = React.useRef(false);
  React.useEffect(() => {
    if (countdown === null || countdown > 0 || movedOn.current) return;
    movedOn.current = true;
    onEnded(false);
  }, [countdown, onEnded]);
  React.useEffect(() => {
    if (view.kind !== "ended" || !continuesPlay || movedOn.current) return;
    movedOn.current = true;
    onEnded(true);
  }, [view.kind, continuesPlay, onEnded]);
  const [waitingSince] = React.useState(() => Date.now());

  const showPoster = view.kind === "idle" || view.kind === "connecting";
  const pictureStyle: React.CSSProperties = wide
    ? { position: "absolute", left: Math.round((stage.width - picture.width) / 2), top: Math.round((stage.height - picture.height) / 2), width: picture.width, height: picture.height }
    : { position: "relative", width: picture.width, height: picture.height, flexShrink: 0 };
  const pictureElement = (
    <div key="picture" data-picture="" className="overflow-hidden bg-black" style={pictureStyle}>
      <video ref={video} playsInline className="block size-full bg-black object-contain" aria-label={`${item.title} 画面`} />
      {showPoster && posterUrl ? <img src={posterUrl} alt="" className="absolute inset-0 size-full object-cover" /> : null}
      {view.kind === "idle" && !armed ? (
        // Only the round button and its words take the tap; the rest of the
        // picture still swipes to another channel before anything has played.
        <div className="absolute inset-0 grid place-items-center bg-black/35">
          <button
            type="button"
            data-no-swipe=""
            data-testid="opera-play"
            data-state={media.status}
            aria-label={media.status === "failed" ? "重新连接家里的电脑" : resume !== null ? `从 ${formatDuration(resume)} 继续播放` : "从头播放"}
            onClick={firstTap}
            disabled={media.status !== "ready" && media.status !== "failed"}
            className="flex flex-col items-center rounded-[28px] p-2 outline-none focus-visible:ring-3 focus-visible:ring-[var(--focus-ring)]"
          >
            <motion.span
              whileTap={{ scale: 0.92 }}
              className="relative flex items-center justify-center rounded-full text-white shadow-[var(--shadow-overlay)]"
              style={{ width: sizes.play, height: sizes.play, background: "radial-gradient(circle at 35% 30%, #e0524a, var(--opera) 70%)", border: `3px solid ${GOLD}`, opacity: media.status === "ready" || media.status === "failed" ? 1 : 0.6 }}
            >
              {media.status === "ready" ? (
                <motion.span
                  aria-hidden="true"
                  className="pointer-events-none absolute rounded-full"
                  style={{ left: -3, top: -3, right: -3, bottom: -3, border: `3px solid ${GOLD}` }}
                  animate={{ scale: [1, 1.35], opacity: [0.7, 0] }}
                  transition={{ duration: 1.8, repeat: Infinity, ease: "easeOut" }}
                />
              ) : null}
              {media.status === "ready" ? (
                <Play aria-hidden="true" className="fill-current" style={{ width: sizes.play / 2, height: sizes.play / 2, marginLeft: sizes.play / 14 }} />
              ) : media.status === "failed" ? (
                <RotateCw aria-hidden="true" style={{ width: sizes.play / 2, height: sizes.play / 2 }} />
              ) : (
                <Loader2 aria-hidden="true" className="animate-spin" style={{ width: sizes.play / 2, height: sizes.play / 2 }} />
              )}
            </motion.span>
            <span className="mt-3 whitespace-nowrap rounded-full bg-black/60 px-5 py-2 text-2xl font-bold tabular-nums">
              {media.status === "failed" ? "连不上家里的电脑" : resume !== null ? `继续 ${formatDuration(resume)}` : "从头播放"}
            </span>
          </button>
        </div>
      ) : null}
      {view.kind === "connecting" || (view.kind === "idle" && armed) ? (
        <div className="absolute inset-0 grid place-items-center bg-black/40 px-6 text-center">
          <MediaLoadingStatus headline="正在打开…" detail={view.kind === "connecting" ? describePlaybackLoadStep(view.step) : "连接家里的电脑"} startedAt={view.kind === "connecting" ? view.startedAt : waitingSince} testId="opera-player-connecting" />
        </div>
      ) : null}
      {view.kind === "playing" && seeking ? (
        <div className="absolute inset-0 grid place-items-center bg-black/30 px-6 text-center">
          <MediaLoadingStatus headline={`正在跳到 ${formatDuration(seeking.seconds)}`} detail="读取那一刻的画面" startedAt={seeking.startedAt} testId="opera-player-seeking" />
        </div>
      ) : null}
      <AnimatePresence>
        {view.kind === "playing" && paused && !seeking ? (
          // Paused: a big ▶ in the middle says so, and is itself a way back in.
          <motion.div key="paused" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} transition={{ duration: 0.2 }} className="pointer-events-none absolute inset-0 grid place-items-center bg-black/30">
            <button
              type="button"
              data-no-swipe=""
              data-testid="opera-paused-play"
              aria-label="继续播放"
              onClick={togglePause}
              className="pointer-events-auto flex flex-col items-center rounded-[28px] p-2 outline-none focus-visible:ring-3 focus-visible:ring-[var(--focus-ring)]"
            >
              <motion.span whileTap={{ scale: 0.92 }} className="flex items-center justify-center rounded-full bg-black/55 text-white" style={{ width: sizes.play, height: sizes.play, border: `3px solid ${GOLD}` }}>
                <Play aria-hidden="true" className="fill-current" style={{ width: sizes.play / 2, height: sizes.play / 2, marginLeft: sizes.play / 14 }} />
              </motion.span>
              <span className="mt-2 rounded-full bg-black/60 px-4 py-1 text-xl font-bold">已暂停，点一下继续</span>
            </button>
          </motion.div>
        ) : null}
      </AnimatePresence>
      <AnimatePresence>
        {flash && !flash.paused ? (
          <motion.span
            key={flash.seq}
            aria-hidden="true"
            className="pointer-events-none absolute flex items-center justify-center rounded-full bg-black/50 text-white"
            style={{ left: "50%", top: "50%", width: sizes.play, height: sizes.play, marginLeft: -sizes.play / 2, marginTop: -sizes.play / 2 }}
            initial={{ opacity: 0.9, scale: 0.7 }}
            animate={{ opacity: 0, scale: 1.25 }}
            transition={{ duration: 0.6, ease: "easeOut" }}
          >
            <Play className="fill-current" style={{ width: sizes.play / 2, height: sizes.play / 2, marginLeft: sizes.play / 14 }} />
          </motion.span>
        ) : null}
      </AnimatePresence>
      {view.kind === "failed" ? (
        <div className="absolute inset-0 flex flex-col items-center justify-center bg-black/65 px-6 text-center">
          <p data-testid="opera-player-error" role="alert" className="max-w-md text-xl leading-8 text-rose-100">{view.message}</p>
          <button
            type="button"
            data-no-swipe=""
            aria-label="再试一次"
            onClick={() => { if (media.status === "failed") media.retry(); started.current = false; playback.reset(); if (armed && media.status === "ready") begin(); }}
            className="mt-4 flex h-16 items-center rounded-full bg-[var(--opera)] px-6 text-xl font-bold outline-none focus-visible:ring-3 focus-visible:ring-[var(--focus-ring)]"
          >
            <RotateCw className="mr-2 size-7" aria-hidden="true" />
            再试一次
          </button>
        </div>
      ) : null}
      {view.kind === "ended" && upNext && countdown !== null ? (
        <div data-testid="opera-up-next" className="absolute inset-0 flex flex-col items-center justify-center bg-black/75 px-6 text-center">
          <CountdownRing seconds={countdown} total={AUTO_NEXT_SECONDS} />
          <p className="mt-3 text-lg text-white/75">秒后换到</p>
          <p className="mt-1 text-3xl font-bold leading-tight" style={{ maxWidth: "90%" }}>{upNext.item.title}</p>
          <button
            type="button"
            data-no-swipe=""
            aria-label="不换，留在这一出"
            onClick={() => setCountdown(null)}
            className="mt-4 flex h-14 items-center rounded-full bg-white/15 px-5 text-lg font-semibold outline-none focus-visible:ring-3 focus-visible:ring-[var(--focus-ring)]"
          >
            <X className="mr-1 size-6" aria-hidden="true" />
            不换了
          </button>
        </div>
      ) : null}
    </div>
  );

  const canControl = view.kind === "playing" || view.kind === "ended";
  const controls = (
    <div>
      {canControl && playback.duration > 0 ? <OperaSeekBar item={item} playback={playback} rotation={rotation} height={wide ? WIDE_SEEK_BAR_HEIGHT : TALL_SEEK_BAR_HEIGHT} /> : null}
      {/* Buttons are soft (a swipe starting on one still changes the channel);
          only the seek bar above locks its drag. */}
      <motion.div
        className={`mx-auto flex items-start justify-center ${wide ? "mt-1" : "mt-2"}`}
        style={{ maxWidth: 5 * Math.max(sizes.primary, sizes.label * 4.5) + 8 * sizes.gap }}
        initial="hidden"
        animate="shown"
        variants={{ hidden: {}, shown: { transition: { staggerChildren: 0.05 } } }}
      >
        <BigButton sizes={sizes} compact={wide} label={view.kind === "ended" ? "再看一遍" : paused ? "继续" : "暂停"} ariaLabel={view.kind === "ended" ? "从头再看" : paused ? "继续播放" : "暂停"} testId="opera-pause-toggle" onClick={togglePause} disabled={!canControl} primary>
          {view.kind === "ended" ? <RotateCcw /> : paused ? <Play className="fill-current" style={{ marginLeft: 3 }} /> : <Pause className="fill-current" />}
        </BigButton>
        <BigButton sizes={sizes} compact={wide} label="从头看" testId="opera-restart" onClick={() => void start(0)} disabled={!canControl}>
          <RotateCcw />
        </BigButton>
        <BigButton sizes={sizes} compact={wide} label={wide ? "竖着看" : "横着看"} ariaLabel={wide ? "把画面竖过来" : "把画面横过来"} testId="opera-turn" onClick={onTurn}>
          <Smartphone style={{ transform: wide ? undefined : "rotate(90deg)" }} />
        </BigButton>
        <BigButton sizes={sizes} compact={wide} label="选戏" ariaLabel="剧目" testId="opera-list" href="/opera/list">
          <ListVideo />
        </BigButton>
        <BigButton sizes={sizes} compact={wide} label="回首页" ariaLabel="回到首页" testId="opera-home" href="/">
          <House />
        </BigButton>
      </motion.div>
    </div>
  );

  // Wide: ONE line -- 剧种 chip, the title (truncated), and the 合集 name after
  // it in the muted colour only if there is room. The cloud ornament and the
  // second title line are dropped: on a phone held sideways they, plus the
  // bottom controls, covered the picture.
  const wideHeading = (
    <motion.div key="heading" className="flex min-w-0 items-center" initial="hidden" animate="shown" variants={{ hidden: {}, shown: { transition: { staggerChildren: 0.08, delayChildren: 0.1 } } }}>
      <motion.span
        variants={RISE}
        className="shrink-0 rounded-[6px] px-2 py-0.5 text-sm font-bold"
        style={{ color: "#ffe9c4", background: "var(--opera)", border: `1.5px solid ${GOLD}`, boxShadow: "inset 0 0 0 2px rgba(0,0,0,0.25)" }}
      >
        {category}
      </motion.span>
      <motion.h1 variants={RISE} data-testid="opera-title" className="ml-2 min-w-0 truncate font-bold leading-tight" style={{ fontSize: sizes.title, letterSpacing: "0.02em" }}>
        {item.title}
      </motion.h1>
      {/* flexShrink 100: when the line is too long it is the 合集 that gives way first. */}
      {item.collection ? <motion.span variants={RISE} className="ml-2 min-w-0 truncate text-base" style={{ flexShrink: 100, color: "rgba(255, 233, 196, 0.75)" }}>{item.collection}</motion.span> : null}
    </motion.div>
  );

  const heading = (
    <motion.div
      key="heading"
      className="min-w-0"
      initial="hidden"
      animate="shown"
      variants={{ hidden: {}, shown: { transition: { staggerChildren: 0.08, delayChildren: 0.1 } } }}
    >
      <motion.div variants={RISE} className="flex items-center">
        <span
          className="shrink-0 rounded-[6px] px-2 py-0.5 text-base font-bold"
          style={{ color: "#ffe9c4", background: "var(--opera)", border: `1.5px solid ${GOLD}`, boxShadow: "inset 0 0 0 2px rgba(0,0,0,0.25)" }}
        >
          {category}
        </span>
        {item.collection ? <span className="ml-2 min-w-0 truncate text-lg" style={{ color: "rgba(255, 233, 196, 0.75)" }}>{item.collection}</span> : null}
      </motion.div>
      <motion.h1 variants={RISE} data-testid="opera-title" className="mt-1 line-clamp-2 font-bold leading-tight" style={{ fontSize: sizes.title, letterSpacing: "0.02em" }}>
        {item.title}
      </motion.h1>
      <motion.div variants={RISE} aria-hidden="true" className="mt-2 flex items-center">
        <CloudMark />
        <span className="ml-2 block h-px flex-1" style={{ background: `linear-gradient(90deg, ${GOLD}, rgba(217, 178, 106, 0))` }} />
      </motion.div>
    </motion.div>
  );

  if (wide) {
    // Title along the top, controls along the bottom, like a television's
    // caption: the middle stays clear for ▶ even on a phone held sideways.
    // Both are sized from the stage's height (wideControlSizes) so together
    // they take about 40% of a 360px-tall stage (wideOverlayHeights).
    const overlay = controlsUp || view.kind !== "playing" || paused;
    const fade = { initial: { opacity: 0 }, animate: { opacity: 1 }, exit: { opacity: 0 }, transition: { duration: 0.2 } };
    return (
      <div className="relative size-full">
        {pictureElement}
        <AnimatePresence>
          {overlay ? (
            <motion.div
              key="top"
              {...fade}
              className="pointer-events-none absolute inset-x-0 top-0"
              style={{ background: "linear-gradient(to bottom, rgba(0,0,0,0.85), rgba(0,0,0,0))", padding: "calc(10px + env(safe-area-inset-top)) calc(20px + env(safe-area-inset-right)) 24px calc(20px + env(safe-area-inset-left))" }}
            >
              <div className="mx-auto max-w-5xl">{wideHeading}</div>
            </motion.div>
          ) : null}
          {overlay ? (
            <motion.div
              key="bottom"
              {...fade}
              className="pointer-events-none absolute inset-x-0 bottom-0"
              style={{ background: "linear-gradient(to top, rgba(0,0,0,0.85), rgba(0,0,0,0))", padding: "24px calc(20px + env(safe-area-inset-right)) calc(8px + env(safe-area-inset-bottom)) calc(20px + env(safe-area-inset-left))" }}
            >
              <div className="pointer-events-auto mx-auto max-w-5xl">{controls}</div>
            </motion.div>
          ) : null}
        </AnimatePresence>
      </div>
    );
  }

  return (
    <div
      className="relative flex size-full flex-col"
      style={{ paddingTop: "env(safe-area-inset-top)", background: "radial-gradient(ellipse at 50% 0%, #3a0d0d 0%, #140505 55%, #000 100%)" }}
    >
      {pictureElement}
      <div className="flex min-h-0 flex-1 flex-col px-4 pt-4" style={{ paddingBottom: "calc(16px + env(safe-area-inset-bottom))" }}>
        {heading}
        <div className="mt-4">{controls}</div>
        {upNext ? (
          <p data-testid="opera-next-hint" className="mt-4 flex items-center justify-center truncate text-lg text-white/60">
            <motion.span aria-hidden="true" className="mr-2 inline-block" animate={{ y: [0, -5, 0] }} transition={{ duration: 1.6, repeat: Infinity, ease: "easeInOut" }}>↑</motion.span>
            <span className="truncate">上滑看下一出：{upNext.item.title}</span>
          </p>
        ) : null}
        <OperaRecommendations channels={channels} recommendations={recommendations} width={stage.width - 32} onPick={onPick} />
      </div>
    </div>
  );
}

const RISE = { hidden: { opacity: 0, y: 10 }, shown: { opacity: 1, y: 0, transition: { duration: 0.3, ease: "easeOut" } } } as const;

/** A small 祥云 (auspicious cloud), the opera stage's own ornament. */
function CloudMark() {
  return (
    <svg width="34" height="16" viewBox="0 0 34 16" fill="none" stroke={GOLD} strokeWidth="1.6" strokeLinecap="round">
      <path d="M2 13h22c3 0 5-2 5-4.5S27 4 24.5 4c-.6-2-2.6-3.3-4.7-3-1.8.2-3.2 1.4-3.8 3-1.2-.9-3-.9-4.2.1-1.3 1-1.6 2.8-.8 4.2" />
      <path d="M11 8.3c.9 1.1 2.6 1.3 3.7.4 1-.8 1-2.2.2-3" />
      <path d="M31 13h2M26 15.5h5" />
    </svg>
  );
}

/** "8" inside a ring that empties over the countdown. */
function CountdownRing({ seconds, total }: { seconds: number; total: number }) {
  const radius = 34;
  const circumference = 2 * Math.PI * radius;
  return (
    <div className="relative" style={{ width: 80, height: 80 }}>
      <svg width="80" height="80" viewBox="0 0 80 80" aria-hidden="true" style={{ transform: "rotate(-90deg)" }}>
        <circle cx="40" cy="40" r={radius} stroke="rgba(255,255,255,0.2)" strokeWidth="6" fill="none" />
        <motion.circle
          cx="40"
          cy="40"
          r={radius}
          stroke={GOLD}
          strokeWidth="6"
          strokeLinecap="round"
          fill="none"
          strokeDasharray={circumference}
          initial={{ strokeDashoffset: 0 }}
          animate={{ strokeDashoffset: circumference }}
          transition={{ duration: total, ease: "linear" }}
        />
      </svg>
      <span className="absolute inset-0 flex items-center justify-center text-3xl font-bold tabular-nums">{Math.max(0, seconds)}</span>
    </div>
  );
}

const REASON_TEXT: Record<Recommendation["reason"], (category: string, item: OperaCatalogItem) => string> = {
  continue: (_category, item) => `接着看 ${formatDuration(resumePoint(item) ?? 0)}`,
  favorite: () => "收藏",
  "same-kind": (category) => `同是${category}`,
  "liked-kind": (category) => `常看的${category}`,
  "new-kind": (category) => `换换口味 · ${category}`,
};
const CARD_GAP = 12;
/** A card's caption below its poster: the reason and a one-line title. */
const CARD_CAPTION = 50;

/**
 * 为您推荐 (domain/opera/recommend.ts), in the room left under the controls
 * on a tall screen: two across, as many rows as fit whole -- the stage does
 * not scroll, so a half-cut row would only be in the way.
 */
function OperaRecommendations({ channels, recommendations, width, onPick }: { channels: readonly Channel[]; recommendations: readonly Recommendation[]; width: number; onPick: (index: number) => void }) {
  const box = React.useRef<HTMLDivElement>(null);
  const [height, setHeight] = React.useState(0);
  React.useLayoutEffect(() => {
    const element = box.current;
    if (!element) return;
    const measure = () => setHeight(element.clientHeight);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  const cardWidth = Math.max(0, Math.floor((width - CARD_GAP) / 2));
  const cardHeight = Math.round((cardWidth * 9) / 16) + CARD_CAPTION;
  const rows = Math.min(2, Math.max(0, Math.floor((height - 36) / (cardHeight + CARD_GAP))));
  const shown = recommendations.slice(0, rows * 2);
  return (
    <div ref={box} className="relative mt-4 min-h-0 flex-1 overflow-hidden">
      {shown.length > 0 ? (
        <section data-testid="opera-recommendations" aria-label="为您推荐">
          <h2 className="flex items-center text-lg font-bold" style={{ color: "#ffe9c4" }}>
            <span aria-hidden="true" className="mr-2 inline-block rounded-full" style={{ width: 6, height: 18, background: "var(--opera)" }} />
            为您推荐
          </h2>
          <ul className="mt-2 flex flex-wrap" style={{ marginRight: -CARD_GAP }}>
            {shown.map((pick, order) => {
              const target = channels[pick.index];
              if (!target) return null;
              return (
                <motion.li
                  key={target.item.id}
                  initial={{ opacity: 0, y: 12 }}
                  animate={{ opacity: 1, y: 0 }}
                  transition={{ duration: 0.3, delay: 0.15 + order * 0.06 }}
                  style={{ width: cardWidth, marginRight: CARD_GAP, marginBottom: CARD_GAP }}
                >
                  <RecommendationCard channel={target} reason={REASON_TEXT[pick.reason](target.category, target.item)} width={cardWidth} onPick={() => onPick(pick.index)} />
                </motion.li>
              );
            })}
          </ul>
        </section>
      ) : null}
    </div>
  );
}

function RecommendationCard({ channel, reason, width, onPick }: { channel: Channel; reason: string; width: number; onPick: () => void }) {
  const { url } = useSessionImage(`poster:${channel.item.id}`, POSTER_WIDTH);
  const progress = resumePoint(channel.item) !== null && channel.item.durationSeconds > 0 ? Math.min(1, channel.item.positionSeconds / channel.item.durationSeconds) : null;
  return (
    <motion.button
      type="button"
      data-no-swipe=""
      data-testid="opera-recommendation"
      aria-label={`${reason}：${channel.item.title}`}
      onClick={onPick}
      whileTap={{ scale: 0.96 }}
      className="block w-full rounded-[14px] text-left outline-none focus-visible:ring-3 focus-visible:ring-[var(--focus-ring)]"
    >
      <span className="relative block overflow-hidden rounded-[12px] bg-white/10" style={{ height: Math.round((width * 9) / 16), border: "1px solid rgba(217, 178, 106, 0.35)" }}>
        {url ? <img src={url} alt="" className="absolute inset-0 size-full object-cover" /> : null}
        {progress !== null ? (
          <span aria-hidden="true" className="absolute inset-x-0 bottom-0 block h-1 bg-black/40">
            <span className="block h-full bg-[var(--opera)]" style={{ width: `${progress * 100}%` }} />
          </span>
        ) : null}
      </span>
      <span className="mt-1 block truncate text-sm" style={{ color: GOLD }}>{reason}</span>
      <span className="block truncate text-base font-semibold">{channel.item.title}</span>
    </motion.button>
  );
}

function BigButton({
  sizes,
  label,
  ariaLabel,
  testId,
  onClick,
  href,
  disabled = false,
  primary = false,
  compact = false,
  children,
}: {
  sizes: ReturnType<typeof controlSizes>;
  label: string;
  ariaLabel?: string;
  testId: string;
  onClick?: () => void;
  href?: string;
  disabled?: boolean;
  primary?: boolean;
  // Wide layout: no vertical padding and a tighter label, to stay inside the
  // overlay budget (wideOverlayHeights).
  compact?: boolean;
  children: React.ReactElement<{ style?: React.CSSProperties; className?: string }>;
}) {
  const circle = primary ? sizes.primary : sizes.button;
  const icon = React.cloneElement(children, {
    "aria-hidden": true,
    style: { width: sizes.icon, height: sizes.icon, ...children.props.style },
  } as React.HTMLAttributes<SVGElement>);
  const face = (
    <>
      <span
        className="flex items-center justify-center rounded-full text-white"
        style={{
          width: circle,
          height: circle,
          background: primary ? "radial-gradient(circle at 35% 30%, #e0524a, var(--opera) 70%)" : "rgba(255, 255, 255, 0.14)",
          border: primary ? `2px solid ${GOLD}` : "1px solid rgba(255, 255, 255, 0.18)",
          boxShadow: primary ? "0 4px 14px rgba(160, 30, 30, 0.45)" : undefined,
        }}
      >
        {icon}
      </span>
      <span className={`${compact ? "mt-0.5" : "mt-1"} block whitespace-nowrap text-center font-semibold`} style={{ fontSize: sizes.label, lineHeight: 1.3, color: primary ? "#ffe9c4" : "rgba(255,255,255,0.85)" }}>
        {label}
      </span>
    </>
  );
  const className = `flex flex-col items-center rounded-[16px] px-1 ${compact ? "py-0" : "py-1"} outline-none focus-visible:ring-3 focus-visible:ring-[var(--focus-ring)]`;
  return (
    <motion.div
      variants={RISE}
      whileTap={disabled ? undefined : { scale: 0.9 }}
      className="flex min-w-0 flex-1 justify-center"
      style={{ marginLeft: sizes.gap / 2, marginRight: sizes.gap / 2, opacity: disabled ? 0.4 : 1 }}
    >
      {href ? (
        <Link href={href} aria-label={ariaLabel ?? label} data-testid={testId} data-no-swipe="" className={className}>{face}</Link>
      ) : (
        <button type="button" aria-label={ariaLabel ?? label} data-testid={testId} data-no-swipe="" onClick={onClick} disabled={disabled} className={className}>
          {face}
        </button>
      )}
    </motion.div>
  );
}
