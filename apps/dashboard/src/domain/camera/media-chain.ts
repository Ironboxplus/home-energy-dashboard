// PLAN_CAM_NEXT.md WP-5 (#10, PLAN_REF.MD §5.5): the media chain diagram's
// node list and per-node health judgment, read ONLY from the domain modules
// this file names as its dependencies -- domain/camera/encoder-facts.ts's
// CameraEncoderFacts/CameraEncoderRates AND CameraSourceFacts/
// CameraSourceRates (WP-4's own server-side encoder + raw-passthrough facts),
// domain/camera/webrtc-stats.ts's WebrtcRawStatsSample (the client's own
// getStats() reading, already unit/freshness-wrapped), and this file's own
// BackendVideoStatus (the server's whitelisted Agent DVR reading). No fetch,
// no React, no DOM, no timer -- every judgment below is a pure function of
// buildMediaChain's arguments.
//
// SCOPE NOTE (superseded 2026-09-11, team-lead review) -- an EARLIER version
// of this file omitted "相机源" and "后端视频状态" as chain stages, reasoning
// that neither had an existing client-facing data layer in this codebase.
// That conclusion was wrong, and the right question was not the one it
// asked: "有没有一个已经在跑的客户端/快照能回答这个事实", not "有没有一个
// 函数名叫 getObjects". Team-lead's review identified an existing layer for
// each:
//   - "相机源": the go2rtc /api/streams snapshot the observability route
//     ALREADY fetches for the encoder node, switched from filtered (this
//     session's own quality tier) to unfiltered (every configured stream by
//     name), answers the raw "cam158" passthrough producer's own facts with
//     ZERO new round trips. domain/camera/encoder-facts.ts's
//     parseCameraSourceFacts/cameraSourceRates read it.
//   - "后端视频状态": server/agent-dvr/client.ts's existing AgentDvrClient
//     (already used for getEvents) gained one more method, getObjects,
//     mirroring getEvents's own transport/timeout/auth/error shape --
//     "§1 的规矩是'不许写第二份'，不是'不许加方法'" (team-lead's own words).
//     Every field the real upstream response carries beyond a fixed
//     whitelist (connected/online/recording/detected/width/height) is
//     dropped before it ever leaves the server -- Agent DVR's `fn`
//     (filename) must never reach the browser, and a whitelist is the only
//     way to actually guarantee that, not just avoid mentioning it.
// This file now builds the full SEVEN stages PLAN_REF.MD §5.5's node table
// lists, per-node judgment documented at each builder below -- including one
// deliberate, evidence-backed deviation from the literal review instruction
// for "相机源"'s online/offline test, documented at buildCameraSourceNode
// itself rather than silently substituted.

import type { CameraEncoderFacts, CameraEncoderRates, CameraSourceFacts, CameraSourceRates } from "./encoder-facts";
import { metric, type WebrtcMetric, type WebrtcRawStatsSample } from "./webrtc-stats";

/**
 * PLAN_CAM_NEXT.md WP-5's "后端视频状态" node: the whitelisted subset of
 * Agent DVR's getObjects response this diagram is allowed to see. Defined
 * HERE (not imported from server/agent-dvr/client.ts's AgentDvrObjectStatus)
 * because this is a domain module -- no fetch/DOM/timer AND no dependency on
 * the server layer either, exactly like this file already keeps its own
 * MediaChainNode shape rather than importing route.ts's response type.
 * Structurally identical to AgentDvrObjectStatus and to the contract's
 * cameraBackendVideoStatusSchema -- callers on both sides pass the same
 * shape through without a converter, the one wire shape in this whole file
 * that needs no snake_case/camelCase adapter.
 */
export type BackendVideoStatus = {
  readonly connected: boolean;
  readonly online: boolean;
  readonly recording: boolean;
  readonly detected: boolean;
  readonly width: number;
  readonly height: number;
};

export type MediaChainNodeState = "ok" | "degraded" | "unknown";

export type MediaChainNode = {
  readonly id: string;
  /** §0's human-language headline -- what even this debug-only diagram shows
   * FIRST. Never a term (candidateType/h264/NVDEC/access_units/...), never a
   * raw number. This whole component only ever renders inside the
   * observability badge's panel (a debug surface), but §0's two-language
   * split still applies inside it: elderLabel is the plain-language fact,
   * debugLabel/metrics are where the vocabulary and raw numbers belong. */
  readonly elderLabel: string;
  /** The debug-layer detail line: raw numbers, unit-qualified, in the
   * vocabulary this project's other debug surfaces already use (source.go's
   * own stats field names, go2rtc's candidateType strings). */
  readonly debugLabel: string;
  readonly state: MediaChainNodeState;
  readonly metrics: readonly WebrtcMetric[];
};

/**
 * §0/§10③'s three-state judgment for this diagram, applied uniformly: a
 * node is "unknown" whenever the ONE rate/reading its state depends on has
 * never been measured (old binary missing a field, or only one sample has
 * arrived so far so no rate can be diffed yet) -- never defaulted to "ok".
 * This is the literal case PLAN_CAM_NEXT.md WP-4 fact 3 already established
 * for the encoder-health line ("旧二进制下必须显示尚无实测数据，不是画面正
 * 常") applied per-segment instead of once for the whole encoder: on a
 * pre-BUG-7 `.11` binary, camera-input and decode-nvdec (below) read
 * "unknown" FOREVER (input_packets/decoded_frames do not exist in that
 * binary's stats at all), while encode-nvenc (access_units existed already)
 * can still read "ok"/"degraded" -- a real, meaningful split this diagram is
 * supposed to show, not an inconsistency to paper over.
 */

function formatRate(value: number | null, unit: string): string {
  return value === null ? "不可用" : `${value.toFixed(1)} ${unit}`;
}

function formatBitrate(value: number | null): string {
  return value === null ? "不可用" : `${Math.round(value / 1_000)} kbps`;
}

// --- 相机源：encoder-facts.ts's parseCameraSourceFacts/cameraSourceRates,
// reading go2rtc's raw "cam158" passthrough producer directly -- an EARLIER
// vantage point than camera-input below: camera-input's inputPacketsPerSecond
// is OUR nvenc encoder's own ingest counter (pkg/nvenc.Producer's stats),
// while this reads the untouched rtsp passthrough stream go2rtc exposes for
// the same physical camera, independent of whether our encoder pipeline is
// even running.
//
// State judgment deviates from the literal review instruction on ONE point,
// documented here rather than silently: the instruction was to use "this
// producer has a `stats` field" as the online/offline test, mirroring
// pkg/nvenc.Producer's own MarshalJSON convention. Measured against the real
// fixture (tests/fixtures/go2rtc-streams-real-capture.json's "cam158"
// entry), that test is factually wrong for THIS producer: an rtsp-format
// producer never emits a `stats` field at all (only pkg/nvenc.Producer's
// MarshalJSON does, per encoder-facts.ts's own "fact 1"), even while its
// video receiver's packet/byte counters are actively climbing -- so the
// literal instruction would make this node permanently "unknown", the exact
// "decoration, not a judgment" failure mode this file's own SCOPE NOTE above
// already rejects for a placeholder node. Substituted instead: the SAME
// rate-based criterion every other node in this file already uses (real
// measured 0 = degraded, null = unknown/never measured, positive = ok),
// diffing the video receiver's cumulative `packets` counter via
// cameraSourceRates -- the one fact this producer DOES expose on every real
// capture taken, and the one every sibling node already trusts over a
// presence/absence guess. Resolution is deliberately never read here (no
// existing layer measures it without a new ONVIF/negotiation round trip --
// see PLAN_CAM_NEXT.md's own §6 "不许新增取数通路"): the debug line below
// says so honestly rather than showing a fabricated number or a config value
// standing in for a measurement. -----------------------------------------

function buildCameraSourceNode(facts: CameraSourceFacts | null, rates: CameraSourceRates | null): MediaChainNode {
  const rate = rates?.videoPacketsPerSecond ?? null;
  const state: MediaChainNodeState = rate === null ? "unknown" : rate === 0 ? "degraded" : "ok";
  const sampleAt = rates?.sampleAt ?? facts?.sampleAt ?? 0;
  const codec = facts?.codec ?? "不可用";
  const debugLabel = rate === null
    ? `codec=${codec} · packets：尚无速率（还没有第二个采样点）· 分辨率：本节点不读取（未做 ONVIF/协商探测，不拿配置值冒充实测）`
    : `codec=${codec} · source ${formatRate(rate, "pkt/s")} · 分辨率：本节点不读取（未做 ONVIF/协商探测，不拿配置值冒充实测）`;

  return {
    id: "camera-source",
    elderLabel: "摄像头信号",
    debugLabel,
    state,
    metrics: [metric(rate, "pkt/s", sampleAt)],
  };
}

// --- 摄像头 → 我们：encoder-facts.ts's inputPacketsPerSecond -------------

function buildCameraInputNode(encoderRates: CameraEncoderRates | null, encoderSampleAt: number): MediaChainNode {
  const rate = encoderRates?.inputPacketsPerSecond ?? null;
  const state: MediaChainNodeState = rate === null ? "unknown" : rate === 0 ? "degraded" : "ok";
  return {
    id: "camera-input",
    elderLabel: "接收摄像头画面",
    debugLabel: rate === null ? "input_packets：尚无速率（旧二进制无此字段，或还没有第二个采样点）" : `input ${formatRate(rate, "pkt/s")}`,
    state,
    metrics: [metric(rate, "pkt/s", encoderSampleAt)],
  };
}

// --- 解码（NVDEC）：decodedFramesPerSecond；与摄像头输入速率背离或真实丢包
// = 解码丢帧。"背离" 取的是可以无阈值判断的极端情形 -- 输入仍在流动
// (inputPacketsPerSecond > 0) 而解码速率恰好是测得的 0，即完全停摆 --
// 而不是发明一个任意的"相差多少个百分点算背离"的门槛，因为 input_packets
// 是包计数、decoded_frames 是帧计数，二者的正常比值本身依赖于分辨率/GOP，
// 没有一个不臆造的通用比例。真实的部分丢帧改由 droppedPacketsPerSecond
// (source.go 自己的丢帧计数器，WP-4 的 classifyEncoderHealth 已经用同一个
// 字段判定 healthy/degraded) 直接表达，不靠猜的比例。 --------------------

function buildDecodeNode(encoderRates: CameraEncoderRates | null, encoderSampleAt: number): MediaChainNode {
  const decoded = encoderRates?.decodedFramesPerSecond ?? null;
  const input = encoderRates?.inputPacketsPerSecond ?? null;
  const dropped = encoderRates?.droppedPacketsPerSecond ?? null;

  let state: MediaChainNodeState;
  if (decoded === null) {
    state = "unknown";
  } else if ((dropped !== null && dropped > 0) || (input !== null && input > 0 && decoded === 0)) {
    state = "degraded";
  } else {
    state = "ok";
  }

  const debugLabel = decoded === null
    ? "decoded_frames：尚无速率（旧二进制无此字段，或还没有第二个采样点）"
    : `decode ${formatRate(decoded, "fps")} · drop ${formatRate(dropped, "pkt/s")}`;

  return {
    id: "decode-nvdec",
    elderLabel: "画面解码",
    debugLabel,
    state,
    metrics: [metric(decoded, "fps", encoderSampleAt), metric(dropped, "pkt/s", encoderSampleAt)],
  };
}

// --- 缩放 + 编码（NVENC）：accessUnitsPerSecond（一个 access unit 就是一帧
// 编码输出，WP-4 fact 3 里连旧二进制都已经有这个字段）+ requestedBitrateBps
// （码率控制环的实时值，只作为附带展示，不参与 state 判定）。------------

function buildEncodeNode(encoder: CameraEncoderFacts | null, encoderRates: CameraEncoderRates | null, encoderSampleAt: number): MediaChainNode {
  const accessUnitsPerSecond = encoderRates?.accessUnitsPerSecond ?? null;
  const requestedBitrateBps = encoder?.requestedBitrateBps ?? null;
  const state: MediaChainNodeState = accessUnitsPerSecond === null ? "unknown" : accessUnitsPerSecond === 0 ? "degraded" : "ok";

  const debugLabel = accessUnitsPerSecond === null
    ? "access_units：尚无速率（还没有第二个采样点）"
    : `encode ${formatRate(accessUnitsPerSecond, "fps")} · requested ${formatBitrate(requestedBitrateBps)}`;

  return {
    id: "encode-nvenc",
    elderLabel: "画质编码",
    debugLabel,
    state,
    metrics: [metric(accessUnitsPerSecond, "fps", encoderSampleAt), metric(requestedBitrateBps, "bps", encoderSampleAt)],
  };
}

// --- 后端视频状态：Agent DVR 自己对这个摄像头对象的 connected/online/
// recording/detected/width/height 快照（server/agent-dvr/client.ts's
// getObjects，已白名单化 -- fn/filename 等字段从不到达这里，也从不到达浏览
// 器）。判据是 team-lead review 的原话："connected && online 为 ok；能取到
// 但断了为 degraded；取不到（上游不可达/字段缺失）为 unknown" -- 与本文件
// 其余节点"null=unknown、真实测得的坏值=degraded"同一口径，只是这里的
// "坏值"是布尔组合而不是速率为 0。recording/detected/width/height 不参与
// state 判定，只作为 debug 行的附带展示（这条 API 没有 sample_at 字段，
// 因此没有可信时间戳可挂在 metrics 上 -- 宁可不编一个，也不把它们塞进
// WebrtcMetric）。------------------------------------------------------

function buildBackendVideoStatusNode(status: BackendVideoStatus | null): MediaChainNode {
  const state: MediaChainNodeState = status === null ? "unknown" : status.connected && status.online ? "ok" : "degraded";
  const debugLabel = status === null
    ? "getObjects：尚无数据（Agent DVR 未配置、不可达，或缺少白名单字段）"
    : `connected=${status.connected} · online=${status.online} · recording=${status.recording} · detected=${status.detected} · ${status.width}x${status.height}`;

  return {
    id: "backend-video-status",
    elderLabel: "后台录像状态",
    debugLabel,
    state,
    metrics: [],
  };
}

// --- 传输：webrtc-stats.ts 的 transportPath + roundTripTime。§5.2 现场知识
// (PLAN_REF.MD)：Chromium 一旦选中 relay，即使后来直连打通也常常不会重新
// 提名；叠加硬约束 3（降级后固定 COTURN，无切换开关），relay 因此不是一个
// "临时的坏消息"，而是"本次会话回不去了"的一个持续状态 -- 这里把它判成
// "degraded"（能看，但已不是最优路径，且不会自愈），与 unknown（还没选出
// 候选对）严格分开，不合并成一种"连接有问题"。丢包（丢包率）在
// domain/camera/webrtc-stats.ts 当前的 WebrtcRawStatsSample 里没有对应字段
// （仓库里唯一读 packetsLost 的地方是 rung-selection.ts 自己的一套採样，
// 不在 WP-5 声明的依赖范围内），因此不在这里参与判定 -- 不新增取数通路。------

function buildTransportNode(rawStatsSample: WebrtcRawStatsSample | null): MediaChainNode {
  const sampleAt = rawStatsSample?.sampleAt ?? 0;
  const path = rawStatsSample?.transportPath ?? "unknown";
  const state: MediaChainNodeState = path === "unknown" ? "unknown" : path === "relay" ? "degraded" : "ok";
  const rtt = rawStatsSample?.roundTripTime ?? metric(null, "ms", sampleAt);

  const debugLabel = rawStatsSample === null
    ? "transportPath：尚无实测数据"
    : `${path}（local=${rawStatsSample.localCandidateType ?? "不可用"}, remote=${rawStatsSample.remoteCandidateType ?? "不可用"}）` +
      `${path === "relay" ? " · 已降级为中转，本次会话不会自动恢复直连" : ""} · RTT ${rtt.value === null ? "不可用" : `${Math.round(rtt.value)}ms`}`;

  return {
    id: "transport",
    elderLabel: "网络传输",
    debugLabel,
    state,
    metrics: [rtt],
  };
}

// --- 浏览器解码：videoReceiveBitrate + jitterBufferDelayPerFrame +
// framesDecodedPerSecond（同一个 NVDEC 节点用过的"输入还在流动但输出速率
// 恰好为 0 = 完全停摆"判据，搬到浏览器这一端）。---------------------------

function buildBrowserDecodeNode(rawStatsSample: WebrtcRawStatsSample | null): MediaChainNode {
  const sampleAt = rawStatsSample?.sampleAt ?? 0;
  const receiveBitrate = rawStatsSample?.videoReceiveBitrate ?? metric(null, "bps", sampleAt);
  const framesDecodedPerSecond = rawStatsSample?.framesDecodedPerSecond ?? metric(null, "fps", sampleAt);
  const jitterBufferDelayPerFrame = rawStatsSample?.jitterBufferDelayPerFrame ?? metric(null, "ms", sampleAt);

  let state: MediaChainNodeState;
  if (receiveBitrate.value === null) {
    state = "unknown";
  } else if (receiveBitrate.value === 0 || framesDecodedPerSecond.value === 0) {
    state = "degraded";
  } else {
    state = "ok";
  }

  const debugLabel = receiveBitrate.value === null
    ? "videoReceiveBitrate：尚无实测数据"
    : `recv ${formatBitrate(receiveBitrate.value)} · decode ${formatRate(framesDecodedPerSecond.value, "fps")}`;

  return {
    id: "browser-decode",
    elderLabel: "画面显示",
    debugLabel,
    state,
    metrics: [receiveBitrate, framesDecodedPerSecond, jitterBufferDelayPerFrame],
  };
}

/**
 * The whole chain, camera to viewer, in display order -- PLAN_REF.MD §5.5's
 * own node table order: 相机源 → 摄像头→我们 → 解码（NVDEC） →
 * 缩放+编码（NVENC） → 后端视频状态 → 传输 → 浏览器解码. Always returns the
 * SAME seven nodes (by id) regardless of input completeness -- the diagram's
 * shape is constant, only each node's state/metrics vary, exactly like
 * classifyEncoderHealth's own "unmeasured" branch never removes the 编码器
 * 健康 line, it just changes what it says.
 */
export function buildMediaChain(
  cameraSourceFacts: CameraSourceFacts | null,
  cameraSourceRates: CameraSourceRates | null,
  encoder: CameraEncoderFacts | null,
  encoderRates: CameraEncoderRates | null,
  backendVideoStatus: BackendVideoStatus | null,
  rawStatsSample: WebrtcRawStatsSample | null,
): MediaChainNode[] {
  const encoderSampleAt = encoderRates?.sampleAt ?? encoder?.sampleAt ?? 0;
  return [
    buildCameraSourceNode(cameraSourceFacts, cameraSourceRates),
    buildCameraInputNode(encoderRates, encoderSampleAt),
    buildDecodeNode(encoderRates, encoderSampleAt),
    buildEncodeNode(encoder, encoderRates, encoderSampleAt),
    buildBackendVideoStatusNode(backendVideoStatus),
    buildTransportNode(rawStatsSample),
    buildBrowserDecodeNode(rawStatsSample),
  ];
}
