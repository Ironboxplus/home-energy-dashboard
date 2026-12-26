"""Golden check: our numpy letterbox + decode + NMS against ultralytics' own predictions.

usage:  python golden_check.py <frames-dir> <model.onnx> <model.pt> [--canvas HxW] [--imgsz N]

Frames are the 640-wide RGB frames the pipeline feeds the model (ffmpeg
`scale=640:-2`), as PNG. For each frame both paths run on the same pixels:

  ours:         yolo_core.letterbox -> onnxruntime -> decode_output
  ultralytics:  YOLO(model.pt).predict(frame, conf=0.30, iou=0.7, imgsz=640)

Pass bar (plan §3.2): same classes, box IoU >= 0.9, confidence difference <= 0.02.
Needs ultralytics + onnxruntime + Pillow (the throwaway venv, not the deploy one).
Exits non-zero when any detection fails the bar. Real frames stay out of git.
"""
import glob
import json
import os
import sys

import numpy as np
from PIL import Image

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))
import yolo_core as yc  # noqa: E402

CONF = 0.30
IOU_BAR = 0.9
CONF_BAR = 0.02


def main() -> int:
    frames_dir, onnx_path, pt_path = sys.argv[1:4]
    canvas = None
    if "--canvas" in sys.argv:
        h, w = sys.argv[sys.argv.index("--canvas") + 1].split("x")
        canvas = (int(h), int(w))
    imgsz = int(sys.argv[sys.argv.index("--imgsz") + 1]) if "--imgsz" in sys.argv else 640
    import onnxruntime as ort
    from ultralytics import YOLO

    session = ort.InferenceSession(onnx_path, providers=["CPUExecutionProvider"])
    input_name = session.get_inputs()[0].name
    reference = YOLO(pt_path)
    results = []
    failures = 0
    for path in sorted(glob.glob(os.path.join(frames_dir, "*.png"))):
        rgb = np.asarray(Image.open(path).convert("RGB"))
        height, width = rgb.shape[:2]
        tensor, info = yc.letterbox(rgb, size=imgsz, canvas=canvas)
        ours = yc.decode_output(session.run(None, {input_name: tensor})[0], info, conf_threshold=CONF, iou_threshold=0.7)
        # ultralytics treats a numpy array as BGR (OpenCV convention)
        theirs_result = reference.predict(rgb[:, :, ::-1].copy(), conf=CONF, iou=0.7, imgsz=imgsz, verbose=False, device="cpu")[0]
        theirs = []
        for box, conf, cls in zip(theirs_result.boxes.xyxy.numpy(), theirs_result.boxes.conf.numpy(), theirs_result.boxes.cls.numpy()):
            theirs.append(yc.Detection(int(cls), float(conf), (box[0] / width, box[1] / height, box[2] / width, box[3] / height)))
        unmatched_theirs = list(theirs)
        pairs = []
        for d in sorted(ours, key=lambda d: -d.conf):
            best, best_iou = None, 0.0
            for t in unmatched_theirs:
                if t.cls != d.cls:
                    continue
                value = yc.iou(d.box, t.box)
                if value > best_iou:
                    best, best_iou = t, value
            if best is not None:
                unmatched_theirs.remove(best)
            pairs.append((d, best, best_iou))
        frame_ok = len(ours) == len(theirs)
        worst_iou = min([p[2] for p in pairs] or [1.0])
        worst_conf = max([abs(p[0].conf - p[1].conf) for p in pairs if p[1] is not None] or [0.0])
        frame_ok = frame_ok and all(p[1] is not None for p in pairs) and not unmatched_theirs and worst_iou >= IOU_BAR and worst_conf <= CONF_BAR
        failures += 0 if frame_ok else 1
        results.append({
            "frame": os.path.basename(path), "ours": len(ours), "ultralytics": len(theirs), "classes": sorted({d.cls for d in ours}),
            "worst_iou": round(float(worst_iou), 4), "worst_conf_diff": round(float(worst_conf), 4), "pass": frame_ok,
        })
    print(json.dumps({"canvas": canvas, "imgsz": imgsz, "bar": {"iou": IOU_BAR, "conf_diff": CONF_BAR}, "frames": results, "failures": failures}, ensure_ascii=False, indent=1))
    return 1 if failures or not results else 0


if __name__ == "__main__":
    raise SystemExit(main())
