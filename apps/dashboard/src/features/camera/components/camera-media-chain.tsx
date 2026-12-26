"use client";

import * as React from "react";
import { ArrowRight } from "lucide-react";
import { motion } from "motion/react";
import { Badge, type badgeVariants } from "@/components/ui/badge";
import type { VariantProps } from "class-variance-authority";
import { AnimatedNumber } from "@/components/motion/animated-number";
import { motionTransition } from "@/components/motion/transitions";
import {
  cameraSourceRates as computeCameraSourceRates,
  encoderRates as computeEncoderRates,
  type CameraEncoderFacts,
  type CameraEncoderRates,
  type CameraSourceFacts,
  type CameraSourceRates,
} from "@/domain/camera/encoder-facts";
import { buildMediaChain, type MediaChainNode, type MediaChainNodeState } from "@/domain/camera/media-chain";
import type { WebrtcMetric, WebrtcRawStatsSample } from "@/domain/camera/webrtc-stats";
import type { CameraObservabilityResponse } from "@/contracts/camera-observability";

/**
 * PLAN_CAM_NEXT.md WP-5 (#10) / PLAN_REF.MD §5.5: the media chain diagram --
 * camera source → our encoder pipeline → backend recording status →
 * transport → browser decode -- rendered inside the SAME observability badge
 * panel WP-1 shipped (not the main page: the whole thing is debug-layer
 * content, see camera-observability-panel.tsx's own §0 doc comment). Every
 * fact comes from domain/camera/media-chain.ts's buildMediaChain -- this
 * component only (a) adapts the wire-shaped encoder/camera-source responses
 * into the domain's own CameraEncoderFacts/CameraSourceFacts shapes (the
 * exact same inline snake_case->camelCase read camera-device-info-section.tsx
 * already does for the identical field, not a shared converter this codebase
 * has no other user for -- `backend_video`'s wire shape needs no such
 * converter, its field names already match BackendVideoStatus's 1:1), and
 * (b) remembers the PREVIOUS poll's encoder AND camera-source samples so it
 * can call encoder-facts.ts's own encoderRates(previous, current) /
 * cameraSourceRates(previous, current) -- WP-4 shipped both functions but
 * neither had a second caller across two live polls until this component.
 */

type WireEncoderFacts = NonNullable<CameraObservabilityResponse["encoder"]>;
type WireCameraSourceFacts = NonNullable<CameraObservabilityResponse["camera_source"]>;
type WireBackendVideoStatus = CameraObservabilityResponse["backend_video"];

function toDomainEncoderFacts(wire: WireEncoderFacts): CameraEncoderFacts {
  return {
    sampleAt: wire.sample_at,
    streamName: wire.stream_name,
    codec: wire.codec,
    requestedBitrateBps: wire.requested_bitrate_bps,
    accessUnits: wire.access_units,
    bytes: wire.bytes,
    inputPackets: wire.input_packets,
    decodedFrames: wire.decoded_frames,
    droppedPackets: wire.dropped_packets,
  };
}

function toDomainCameraSourceFacts(wire: WireCameraSourceFacts): CameraSourceFacts {
  return {
    sampleAt: wire.sample_at,
    streamName: wire.stream_name,
    codec: wire.codec,
    videoPackets: wire.video_packets,
    videoBytes: wire.video_bytes,
  };
}

/**
 * Diffs consecutive encoder samples into a rate, the same evidence/decision
 * split every other stats poll in this feature already uses (statsWindowRef
 * in camera-live-preview.tsx, the WebrtcStatsSeries store): the DOMAIN layer
 * (encoderRates) stays a pure two-argument function, and remembering "what
 * was the previous sample" is this hook's job alone. Resets silently to "no
 * rate yet" (not an error) whenever the stream name changes (a quality-tier
 * switch swaps to a different producer with its own counters starting at
 * 0 -- comparing across that boundary would manufacture a nonsense rate, the
 * same reasoning encoder-facts.ts's own nonNegativeDelta guard applies
 * WITHIN one producer's counters, applied here one level up across producers).
 */
function useEncoderRates(wire: WireEncoderFacts | null): { encoder: CameraEncoderFacts | null; rates: CameraEncoderRates | null } {
  const previousRef = React.useRef<CameraEncoderFacts | null>(null);
  const [rates, setRates] = React.useState<CameraEncoderRates | null>(null);
  const current = wire ? toDomainEncoderFacts(wire) : null;

  React.useEffect(() => {
    const previous = previousRef.current;
    previousRef.current = current;
    if (!current) {
      setRates(null);
      return;
    }
    if (!previous || previous.streamName !== current.streamName) {
      setRates(null);
      return;
    }
    setRates(computeEncoderRates(previous, current));
    // Only re-runs when the wire sample actually changed identity (a new
    // poll landed) -- `current` is a fresh object every render otherwise,
    // but React only re-invokes this effect when its OWN dependency (the
    // wire object reference from props) changes, which is exactly once per
    // real poll tick from use-camera-observability-server-view.ts.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [wire]);

  return { encoder: current, rates };
}

/**
 * Mirrors useEncoderRates above exactly, one level down: the SAME
 * evidence/decision split (cameraSourceRates stays a pure two-argument
 * domain function; remembering "what was the previous sample" is this hook's
 * job alone), the SAME silent reset on a stream-name change (this always
 * reads the fixed "cam158" passthrough stream today, per
 * route.ts's CAMERA_SOURCE_STREAM, but the guard costs nothing and stays
 * correct if that ever changes).
 */
function useCameraSourceRates(wire: WireCameraSourceFacts | null): { facts: CameraSourceFacts | null; rates: CameraSourceRates | null } {
  const previousRef = React.useRef<CameraSourceFacts | null>(null);
  const [rates, setRates] = React.useState<CameraSourceRates | null>(null);
  const current = wire ? toDomainCameraSourceFacts(wire) : null;

  React.useEffect(() => {
    const previous = previousRef.current;
    previousRef.current = current;
    if (!current) {
      setRates(null);
      return;
    }
    if (!previous || previous.streamName !== current.streamName) {
      setRates(null);
      return;
    }
    setRates(computeCameraSourceRates(previous, current));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [wire]);

  return { facts: current, rates };
}

const STATE_BADGE_VARIANT: Record<MediaChainNodeState, VariantProps<typeof badgeVariants>["variant"]> = {
  ok: "success",
  degraded: "warning",
  unknown: "neutral",
};
const STATE_BADGE_LABEL: Record<MediaChainNodeState, string> = { ok: "正常", degraded: "异常", unknown: "暂无数据" };

function metricDecimals(unit: WebrtcMetric["unit"]): number {
  return unit === "pkt/s" || unit === "fps" ? 1 : 0;
}

function MediaChainMetric({ metric }: { metric: WebrtcMetric }): React.ReactElement {
  return (
    <span className="tabular-nums text-xs text-[var(--muted)]">
      <AnimatedNumber value={metric.value} unit={metric.unit} decimals={metricDecimals(metric.unit)} />
    </span>
  );
}

function MediaChainNodeCard({ node, reducedMotion }: { node: MediaChainNode; reducedMotion: boolean }): React.ReactElement {
  const transition = motionTransition(reducedMotion);
  return (
    <motion.div
      // Remounting on a state change (not just on id) replays the
      // initial->animate fade specifically on the segment that just
      // changed -- PLAN_REF.MD §5.5's "动画不是装饰...要让人看见变化发生在
      // 哪一段" made concrete: a node whose STATE is unchanged never
      // re-plays this, so the one that actually flipped is the one that
      // visibly moves. layoutId (independent of the key/remount) is what
      // keeps this the SAME tracked element across that remount for
      // position purposes, per PLAN_CAM_NEXT.md WP-5's "节点用 layoutId 做
      // 位置过渡" -- Motion FLIP-animates the new instance from the old
      // one's last known position/size rather than popping in place.
      key={`${node.id}:${node.state}`}
      layoutId={`camera-media-chain-node-${node.id}`}
      layout
      initial={reducedMotion ? false : { opacity: 0, y: 6 }}
      animate={{ opacity: 1, y: 0 }}
      transition={transition}
      data-testid="camera-media-chain-node"
      data-node-id={node.id}
      data-state={node.state}
      className="flex min-w-[9.5rem] flex-col gap-1.5 rounded-2xl border border-[var(--border)] bg-[var(--surface-muted)] p-3"
    >
      <div className="flex items-center justify-between gap-2">
        <span className="text-sm font-semibold" data-testid="camera-media-chain-node-label">
          {node.elderLabel}
        </span>
        <Badge variant={STATE_BADGE_VARIANT[node.state]} data-testid="camera-media-chain-node-state">
          {STATE_BADGE_LABEL[node.state]}
        </Badge>
      </div>
      <p className="text-xs text-[var(--muted)]" data-testid="camera-media-chain-node-debug">
        {node.debugLabel}
      </p>
      {node.metrics.length > 0 ? (
        <div className="flex flex-wrap gap-x-3 gap-y-1">
          {node.metrics.map((metric, index) => (
            <MediaChainMetric key={index} metric={metric} />
          ))}
        </div>
      ) : null}
    </motion.div>
  );
}

export function CameraMediaChain({
  encoderWire,
  cameraSourceWire,
  backendVideo,
  rawSample,
  reducedMotion = false,
}: {
  encoderWire: WireEncoderFacts | null;
  cameraSourceWire: WireCameraSourceFacts | null;
  backendVideo: WireBackendVideoStatus;
  rawSample: WebrtcRawStatsSample | null;
  reducedMotion?: boolean;
}): React.ReactElement {
  const { encoder, rates } = useEncoderRates(encoderWire);
  const { facts: cameraSourceFacts, rates: cameraSourceRates } = useCameraSourceRates(cameraSourceWire);
  const nodes = React.useMemo(
    () => buildMediaChain(cameraSourceFacts, cameraSourceRates, encoder, rates, backendVideo, rawSample),
    [cameraSourceFacts, cameraSourceRates, encoder, rates, backendVideo, rawSample],
  );

  return (
    <div className="flex flex-wrap items-center gap-2" data-testid="camera-media-chain">
      {nodes.map((node, index) => (
        <React.Fragment key={node.id}>
          {index > 0 ? <ArrowRight className="size-4 shrink-0 text-[var(--muted)]" aria-hidden="true" /> : null}
          <MediaChainNodeCard node={node} reducedMotion={reducedMotion} />
        </React.Fragment>
      ))}
    </div>
  );
}
