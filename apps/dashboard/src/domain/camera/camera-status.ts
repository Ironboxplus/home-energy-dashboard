import type { CameraStatus } from "@/contracts/camera-status";

export type CameraStatusPresentation = {
  key: "checking" | "unauthorized" | "unknown" | "offline" | "recording" | "online";
  label: string;
  detail: string;
  variant: "neutral" | "success" | "warning" | "danger";
};

export function presentCameraStatus(status: CameraStatus | null, access: "checking" | "ok" | "unauthorized" | "unavailable", now: number): CameraStatusPresentation {
  if (access === "unauthorized") return { key: "unauthorized", label: "待授权", detail: "这台设备批准后会自动显示摄像头状态。", variant: "neutral" };
  if (access === "checking") return { key: "checking", label: "检查中", detail: "正在读取摄像头状态。", variant: "neutral" };
  if (access !== "ok" || !status?.device || now - Date.parse(status.checkedAt) > 30_000) {
    return { key: "unknown", label: "状态未知", detail: "暂时连不上录像服务，无法确认摄像头和本地录像的状态。", variant: "warning" };
  }
  const d = status.device;
  if (!d.online || !d.connected) return { key: "offline", label: "摄像头离线", detail: "录像服务已响应，但摄像头没有连接。正在等待它恢复。", variant: "danger" };
  if (d.recording) return { key: "recording", label: "录像中", detail: "摄像头在线，录像服务报告正在录制。", variant: "success" };
  return { key: "online", label: "在线", detail: "摄像头在线，正在等待运动触发录像。没有运动时不录像属于正常状态。", variant: "success" };
}
