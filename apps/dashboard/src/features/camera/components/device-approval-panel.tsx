"use client";

import * as React from "react";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { cn } from "@/lib/cn";

// PLAN_CAMERA.md §7.3's approval surface, moved 2026-09-09 from its own page
// (/pair, features/pair/components/device-approval-client.tsx -- both
// deleted) into the camera dialog itself. The user's own words: "老人根本就
// 不要批准，能走直连就能直接拿到凭证" -- for the cases that still need a
// click (endorsement 'elsewhere' or 'unknown'; see domain/
// device-authorization.ts's RegistrationEndorsement), that click should not
// require leaving the page the person who can make it is already looking at.
//
// Rendered by camera-live-preview.tsx only when the current session's own
// access probe most recently reported can_approve_devices: true -- this
// component does not re-check that itself; see its own 401 handling below
// for what happens if that stops being true mid-session.
//
// The asymmetry from the original page carries over unchanged: the elderly
// viewer's device never sees this list and is never asked for anything -- it
// registers silently and waits (or, since PLAN_CAMERA_MEDIA.md §4 S3's "直连
// 即凭证", is granted directly the moment its egress matches home's, with no
// entry here to click at all). The user reaches this panel by typing the
// password, from wherever they actually are.

type PendingDevice = {
  readonly device_id: string;
  readonly registered_at: string;
  readonly label: string;
  readonly previously_revoked: boolean;
  readonly endorsement: "home-network" | "elsewhere" | "unknown";
};

// Shown to help the user judge, never to decide for them. "unknown" says
// unknown: home broadband addresses move, so most of the time there is
// nothing to compare against, and dressing that up as either answer would be
// worse than saying nothing (domain/device-authorization.ts's own reasoning
// for RegistrationEndorsement).
const ENDORSEMENT_TEXT: Record<PendingDevice["endorsement"], string | null> = {
  "home-network": "来自家里的网络",
  elsewhere: "不是从家里的网络打开的",
  unknown: null,
};

type ApprovedDevice = {
  readonly device_id: string;
  readonly approved_at: string;
};

type DeviceList = {
  readonly pending: readonly PendingDevice[];
  readonly hidden_by_cap: number;
  readonly flood_suspected: boolean;
  readonly approved: readonly ApprovedDevice[];
};

/**
 * Same cadence the standalone /pair page used: fast enough that an entry the
 * user is waiting for (they just asked someone at home to open the
 * dashboard) appears within a few seconds, without hammering the endpoint.
 */
const POLL_INTERVAL_MS = 4_000;

function shortId(deviceId: string): string {
  return deviceId.slice(0, 8);
}

function relativeTime(iso: string, nowMs: number): string {
  const seconds = Math.max(0, Math.round((nowMs - Date.parse(iso)) / 1000));
  if (seconds < 60) return `${seconds} 秒前`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} 分钟前`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} 小时前`;
  return `${Math.round(hours / 24)} 天前`;
}

export function DeviceApprovalPanel({ onSessionLost }: { onSessionLost: () => void }) {
  const [devices, setDevices] = React.useState<DeviceList | null>(null);
  const [listError, setListError] = React.useState<string | null>(null);
  const [busyDevice, setBusyDevice] = React.useState<string | null>(null);
  const [nowMs, setNowMs] = React.useState(() => Date.now());

  const loadDevices = React.useCallback(async () => {
    let response: Response;
    try {
      response = await fetch("/api/v1/camera/devices", { cache: "no-store" });
    } catch {
      // Distinct from a bad status below: one means the request never
      // arrived at all, the other means it arrived and the server said no --
      // the same distinction camera-password-prompt.tsx draws, for the same
      // house rule (never collapse two different faults into one sentence).
      setListError("网络不通，暂时读不到设备列表。");
      return;
    }
    if (response.status === 401) {
      // The session this panel depends on is gone -- expired, or revoked
      // from elsewhere. There is nothing left for this component to show;
      // the parent drops can_approve_devices and this panel unmounts.
      onSessionLost();
      return;
    }
    if (!response.ok) {
      // A list that silently stays empty when the server is unwell reads as
      // "nothing is waiting", which is the one wrong thing it could say here.
      setListError("暂时读不到设备列表。");
      return;
    }
    setListError(null);
    setDevices((await response.json()) as DeviceList);
  }, [onSessionLost]);

  React.useEffect(() => {
    void loadDevices();
  }, [loadDevices]);

  React.useEffect(() => {
    const timer = setInterval(() => {
      setNowMs(Date.now());
      void loadDevices();
    }, POLL_INTERVAL_MS);
    return () => clearInterval(timer);
  }, [loadDevices]);

  async function act(deviceId: string, action: "approve" | "revoke") {
    setBusyDevice(deviceId);
    try {
      const response = await fetch("/api/v1/camera/devices", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ device_id: deviceId, action }),
      });
      if (response.status === 401) {
        onSessionLost();
        return;
      }
      await loadDevices();
    } catch {
      setListError("网络不通，这次操作可能没有生效，请稍后确认。");
    } finally {
      setBusyDevice(null);
    }
  }

  const pending = devices?.pending ?? [];
  const approved = devices?.approved ?? [];

  return (
    <Card className="flex flex-col gap-5 p-4 sm:p-5">
      <div>
        <h2 className="text-lg font-bold">批准设备</h2>
        <p className="mt-1 text-sm text-muted-foreground">
          让家里人打开看板，这里就会出现一条待批准记录。批准之后那台设备不需要做任何操作。
        </p>
      </div>

      {listError ? <p role="alert" className="text-sm font-medium text-destructive">{listError}</p> : null}

      <section className="flex flex-col gap-3">
        <h3 className="text-base font-semibold">待批准</h3>
        {/* Never a silent cap: a truncated list that reports itself as
            complete reads as "this is everything" when it is not. */}
        {devices && devices.hidden_by_cap > 0 ? (
          <p role="alert" className="text-sm font-medium text-destructive">
            还有 {devices.hidden_by_cap} 条没有显示。列表异常，先不要批准。
          </p>
        ) : null}
        {devices?.flood_suspected ? (
          <p role="alert" className="text-sm font-medium text-destructive">
            待批准的设备比平常多。正常情况下应该只有一条——先确认这些都是家里的设备再批准。
          </p>
        ) : null}
        {pending.length === 0 ? (
          <p className="text-sm text-muted-foreground">现在没有等待批准的设备。</p>
        ) : (
          <ul className="flex flex-col gap-3">
            {pending.map((device) => (
              <li key={device.device_id}>
                <Card className={cn("flex flex-col gap-2 p-3", device.previously_revoked && "border-destructive")}>
                  <div className="flex flex-col gap-1">
                    <span className="text-base font-medium">{device.label}</span>
                    <span className="text-xs text-muted-foreground">
                      编号 {shortId(device.device_id)} · {relativeTime(device.registered_at, nowMs)}
                    </span>
                    {/* Without this, a device the user just revoked returns as
                        a pristine new entry and access can be handed straight
                        back without them noticing. */}
                    {ENDORSEMENT_TEXT[device.endorsement] ? (
                      <span className={cn("text-xs", device.endorsement === "elsewhere" && "font-medium text-destructive")}>
                        {ENDORSEMENT_TEXT[device.endorsement]}
                      </span>
                    ) : null}
                    {device.previously_revoked ? (
                      <span className="text-xs font-medium text-destructive">这台设备之前被你撤销过。</span>
                    ) : null}
                  </div>
                  <Button
                    onClick={() => void act(device.device_id, "approve")}
                    disabled={busyDevice === device.device_id}
                    size="sm"
                  >
                    {busyDevice === device.device_id ? "处理中…" : "批准"}
                  </Button>
                </Card>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="flex flex-col gap-3">
        <h3 className="text-base font-semibold">已授权的设备</h3>
        {approved.length === 0 ? (
          <p className="text-sm text-muted-foreground">还没有已授权的设备。</p>
        ) : (
          <ul className="flex flex-col gap-3">
            {approved.map((device) => (
              <li key={device.device_id}>
                <Card className="flex items-center justify-between gap-3 p-3">
                  <div className="flex flex-col gap-1">
                    <span className="text-base font-medium">编号 {shortId(device.device_id)}</span>
                    <span className="text-xs text-muted-foreground">
                      {relativeTime(device.approved_at, nowMs)}授权
                    </span>
                  </div>
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => void act(device.device_id, "revoke")}
                    disabled={busyDevice === device.device_id}
                  >
                    {busyDevice === device.device_id ? "处理中…" : "撤销"}
                  </Button>
                </Card>
              </li>
            ))}
          </ul>
        )}
      </section>
    </Card>
  );
}
