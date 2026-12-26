"use client";

import * as React from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";

// PLAN_CAMERA.md §7.3, extended 2026-09-09 per the user's own words: "你这设
// 计的不行，不能直接等待批准，需要输入密码你就弹窗输入密码，把pair页面删
// 掉" -- and, more directly, "老人根本就不要批准，能走直连就能直接拿到凭
// 证". This is the "弹窗输入密码" half: a shortcut offered ALONGSIDE the
// resting 等待授权 state (camera-live-preview.tsx renders both together in
// its awaiting-approval branch), never a replacement for it.
//
// This control is a SHORTCUT for whoever can type a password, never a gate
// everyone must pass -- the elderly viewer's device cannot type one and
// nobody can reach it to try, so the silent-registration + remote-approval
// path (§7.3) has to keep working underneath, unweakened, for exactly that
// device. Two things enforce that here:
//   - the password field does not exist in the DOM until this control is
//     clicked (no CSS-hidden input sitting there for a script, or a screen
//     reader, to trip over);
//   - once revealed, the field is never auto-focused.
// Both together are what tests/e2e/camera-live-preview.spec.ts's
// `input[type="password"]).toHaveCount(0)` assertion, made against the
// untouched awaiting-approval screen, continues to hold.
const CAMERA_LOGIN_URL = "/api/v1/camera/login";

type PasswordPromptFault =
  | { readonly kind: "wrong-password"; readonly message: string }
  | { readonly kind: "rate-limited"; readonly message: string }
  | { readonly kind: "network"; readonly message: string }
  | { readonly kind: "server-error"; readonly message: string };

/**
 * Distinguishes every way this POST can fail into its own sentence -- the
 * house rule stated at the top of camera-live-preview.tsx (the guessed
 * "请确认在家中 Wi-Fi 下查看" message this whole feature exists to have
 * removed came from collapsing exactly this kind of distinction away).
 *
 * - 429: server/services/device-access.ts's consumePasswordAttempt -- 5 per
 *   10 minutes per caller, plus a global 30/hour. Not a wrong password;
 *   saying so would tell the one person who actually knows the password that
 *   they mistyped it when they did not.
 * - 401: verifyCameraPassword returned false. The one honest "wrong
 *   password" case -- it also covers "no password configured on this
 *   deployment", which login/route.ts deliberately answers identically (see
 *   that route's own comment on why that pair must stay indistinguishable
 *   from outside).
 * - any other non-2xx: a real server fault (e.g. 503 "凭证存储尚未配置"),
 *   not a guess about the password at all.
 * - thrown before a response ever arrives: the request never reached the
 *   server, or the reply never came back -- a network fault, not an
 *   authentication verdict.
 */
async function submitCameraPassword(password: string): Promise<{ ok: true } | { ok: false; fault: PasswordPromptFault }> {
  let response: Response;
  try {
    response = await fetch(CAMERA_LOGIN_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      // The password lives in the POST body only -- never a query string,
      // never any part of a URL, and (see the caller) never anywhere but a
      // local variable that is cleared the instant this call is made, so
      // there is nothing left to log, cache, or write to localStorage.
      body: JSON.stringify({ password }),
    });
  } catch {
    return { ok: false, fault: { kind: "network", message: "网络不通，请检查网络后再试一次。" } };
  }
  if (response.ok) return { ok: true };
  if (response.status === 429) {
    return { ok: false, fault: { kind: "rate-limited", message: "尝试次数太多了，请过一会儿再试。" } };
  }
  if (response.status === 401) {
    return { ok: false, fault: { kind: "wrong-password", message: "密码不对，请再输入一次。" } };
  }
  return { ok: false, fault: { kind: "server-error", message: "暂时无法验证密码，请稍后再试。" } };
}

/**
 * Rendered inline inside camera-live-preview.tsx's awaiting-approval overlay,
 * beside the unchanged 等待授权 sentence -- never in place of it, and never
 * behind a page navigation. There used to be a whole separate page for this
 * (/pair); PLAN_CAMERA.md §7.3 no longer has one, and this component is why.
 *
 * On success, the caller (`onAuthenticated`) is responsible for re-running
 * the access probe and proceeding to connect -- this component does not
 * reload the page and does not know how the connection itself works.
 *
 * PLAN_REF.MD §12.1/§12.4, 2026-09-10: the reveal control, the field, and the
 * submit control used to be a hand-rolled `<button>`/`<input>`/`<button>`
 * trio with no shared component behind any of them -- converted to the
 * shared `Button`/`Input` primitives (Input is new, added in this same
 * change -- see components/ui/input.tsx's own doc comment for why). No new
 * motion here: this file's target in PLAN_REF.MD §12.1's table is "shadcn
 * input/button/card", not "+ motion" the way the quality selector and live
 * preview are -- a reveal/submit form has no state-comprehension gap a
 * crossfade would close (§0), so none is added. Colours stay the literal
 * white/slate values, not the app's `--foreground`/`--surface` tokens: this
 * renders on a fixed dark video scrim (camera-live-preview.tsx's
 * `bg-slate-950/45` overlay), not the app's own light/dark surface, so
 * following the theme tokens here would make the field vanish against its
 * own background in the light theme. Every prop the two Buttons need --
 * `type="submit"`, `disabled` -- passes through Base UI's Button unchanged
 * (verified against its own source: `mergeProps` puts the caller's own props
 * last, so they win over the primitive's internal `type: "button"` default).
 */
export function CameraPasswordPrompt({ onAuthenticated }: { onAuthenticated: () => void }) {
  const [revealed, setRevealed] = React.useState(false);
  const [password, setPassword] = React.useState("");
  const [submitting, setSubmitting] = React.useState(false);
  const [fault, setFault] = React.useState<PasswordPromptFault | null>(null);

  async function handleSubmit(event: React.FormEvent) {
    event.preventDefault();
    setSubmitting(true);
    setFault(null);
    const attempted = password;
    // Cleared immediately, win or lose: the password must never sit in this
    // component's state for longer than the single request it is used for.
    setPassword("");
    const result = await submitCameraPassword(attempted);
    setSubmitting(false);
    if (result.ok) {
      onAuthenticated();
      return;
    }
    setFault(result.fault);
  }

  return (
    <div className="flex w-full max-w-xs flex-col items-center gap-3 text-center">
      <p className="text-base font-semibold text-white">等待授权。已经通知家人，稍后会自动开始。</p>
      {!revealed ? (
        <Button
          type="button"
          variant="ghost"
          onClick={() => setRevealed(true)}
          className="min-h-10 rounded-full px-4 text-sm font-semibold text-white underline decoration-white/50 underline-offset-4 hover:bg-white/10 hover:text-white focus-visible:ring-offset-0"
        >
          我知道密码
        </Button>
      ) : (
        <form onSubmit={(event) => void handleSubmit(event)} className="flex w-full flex-col gap-2">
          <Input
            type="password"
            value={password}
            onChange={(event) => setPassword(event.target.value)}
            autoComplete="current-password"
            aria-label="密码"
            placeholder="密码"
            className="border-white/35 bg-white/10 text-white placeholder:text-white/60 focus-visible:ring-offset-0"
          />
          <Button
            type="submit"
            disabled={submitting || password.length === 0}
            className="w-full bg-white text-slate-950 hover:bg-white/90 focus-visible:ring-offset-0 disabled:opacity-50"
          >
            {submitting ? "正在验证…" : "登录"}
          </Button>
        </form>
      )}
      {fault ? (
        <p role="alert" className="text-sm font-semibold text-red-300">
          {fault.message}
        </p>
      ) : null}
    </div>
  );
}
