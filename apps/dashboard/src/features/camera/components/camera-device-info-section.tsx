"use client";

import type * as React from "react";
import { AnimatedNumber } from "@/components/motion/animated-number";
import type { CameraObservabilityResponse } from "@/contracts/camera-observability";
import { classifyEncoderHealth, summarizeEncoderHealthForElder } from "@/domain/camera/encoder-facts";
import { summarizeResolutionForElder, summarizeTransportPathForElder } from "@/domain/camera/webrtc-stats";
import type { latestRawSample, summarizeTransportNow } from "@/domain/camera/camera-observability-presentation";

type CameraObservabilityEncoderWire = NonNullable<CameraObservabilityResponse["encoder"]>;

/**
 * PLAN_CAM_NEXT.md WP-4 (#6) / PLAN_REF.MD §5.4: the camera detail view's
 * elder-facing device info -- a SINGLE summary line, not a stats table.
 * §5.4's own worked example ("客厅摄像头 · 正常 · 最近一次动静 16:09") is a
 * few short segments joined by "·", none of them a labeled field -- a
 * grid of "画质:" / "连接:" / "画面情况:" cells (this component's first
 * draft) reads as a debug stats panel, which is exactly what §0/§5.4
 * reserve for features/camera/observability/camera-observability-panel.tsx.
 * The three segments below are still the SAME three already-decided elder
 * phrases WP-4's own wording table specifies (summarizeTransportPathForElder /
 * summarizeResolutionForElder / summarizeEncoderHealthForElder) -- what
 * changed is the LAYOUT (one line, unlabeled), not the vocabulary. Every
 * technical term (relay/srflx/turn:/h264/access_units/...) and every raw
 * number (resolution in pixels, bitrate, packet/frame counters) belongs only
 * in that debug panel, never here -- this component never branches on a raw
 * candidateType/codec/counter itself.
 *
 * Shown inside the badge panel's 媒体全链路 section (user, 2026-09-27: "把设备
 * 信息放到那个媒体链路页面里面去"), no longer on the detail view itself. It
 * takes the panel's own readings as props -- the client stats series'
 * summaries and the encoder facts from the panel's one observability poll --
 * rather than running a second poll of the same route.
 *
 * `AnimatedNumber` is reused here purely for its shared "missing renders as
 * '—', never 0/fabricated" convention (components/ui/detail-section.tsx's
 * own reuse-table entry) -- every value handed to it below is a plain
 * Chinese label string (or null), never something meant to animate between
 * numbers; AnimatedNumber passes a non-numeric string through verbatim and
 * only substitutes "—" for a genuine `null`, which is exactly the behaviour
 * wanted for "no real reading yet" without a hand-written ternary per segment.
 */
export function CameraDeviceInfoSection({ transportNow, rawSample, encoderWire }: {
  transportNow: ReturnType<typeof summarizeTransportNow>;
  rawSample: ReturnType<typeof latestRawSample>;
  /** The server's encoder facts from the panel's own poll; null until one has loaded. */
  encoderWire: CameraObservabilityEncoderWire | null;
}): React.ReactElement {

  // 画质: bucketed from the REAL received frame height (client-side
  // inbound-rtp), never the configured/requested tier -- WP-4 fact 2: what
  // this viewer actually receives is more honest than a setpoint.
  const resolutionLabel = summarizeResolutionForElder(rawSample?.frameHeight.value ?? null);

  // 连接: null (renders "—") until at least one real getStats() sample has
  // been recorded -- summarizeTransportNow already returns null for exactly
  // that case, so there is nothing further to decide here.
  const connectionLabel = transportNow ? summarizeTransportPathForElder(transportNow.transportPath) : null;

  // 画面情况: the server's own encoder facts, read once per poll tick.
  // `encoderWire` is null whenever nothing has been probed yet (no session,
  // still loading, or the server itself reports encoder: null) --
  // classifyEncoderHealth's own "unmeasured" branch is what "尚无实测数据"
  // renders, which is the SAME state a genuinely-old go2rtc binary (fact 3)
  // produces, so this component does not need to special-case "no session"
  // separately from "session exists but the binary can't report loss yet".
  const encoderHealth = classifyEncoderHealth({
    inputPackets: encoderWire?.input_packets ?? null,
    decodedFrames: encoderWire?.decoded_frames ?? null,
    droppedPackets: encoderWire?.dropped_packets ?? null,
  });
  const encoderHealthLabel = summarizeEncoderHealthForElder(encoderHealth);

  return (
    <div className="space-y-1" data-testid="camera-device-info-section">
      <h4 className="text-base font-semibold text-[var(--muted)]">设备信息</h4>
      <p className="text-base font-bold" data-testid="camera-device-info-summary">
        <span data-testid="camera-device-info-connection"><AnimatedNumber value={connectionLabel} /></span>
        <span className="mx-1.5 text-[var(--muted)]" aria-hidden="true">·</span>
        <span data-testid="camera-device-info-resolution"><AnimatedNumber value={resolutionLabel} /></span>
        <span className="mx-1.5 text-[var(--muted)]" aria-hidden="true">·</span>
        <span data-testid="camera-device-info-encoder-health"><AnimatedNumber value={encoderHealthLabel} /></span>
      </p>
    </div>
  );
}
