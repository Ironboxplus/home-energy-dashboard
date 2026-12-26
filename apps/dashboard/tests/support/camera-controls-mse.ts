// A deterministic transport boundary for browser component tests. No media decoding or production connection.
import type { MseStreamHandlers } from "@/features/camera/playback/mse-stream-player";
import type { MediaDataSession } from "@/features/media/data-session";
import type { StreamPlayRequest } from "@/domain/opera/protocol";
export async function preferredVariant() { return "h264"; }
export class MseStreamPlayer {
  private response:typeof window.cameraControlsTest.respond=null;
  constructor(_video: HTMLVideoElement, _session: MediaDataSession, private handlers: MseStreamHandlers) {}
  mediaSeconds() { return window.cameraControlsTest.seconds; }
  restart(request: StreamPlayRequest) {
    if(!request.key || !_validStart(request.startMs))throw new Error("invalid simulated PLAY request");
    window.cameraControlsTest.requests.push(request);
    window.cameraControlsTest.seconds = 0;
    this.response = (response) => {
      if(window.cameraControlsTest.respond===this.response)window.cameraControlsTest.respond = null;
      if(response!=="frame"){this.handlers.onError(response);return;}
      this.handlers.onMime('video/mp4; codecs="avc1.42E01E"');
      this.handlers.onPart({ index: 0, key: request.key!, mediaStartMs: 0, sourceStartMs: request.startMs });
      this.handlers.onFirstFrame();
    };
    window.cameraControlsTest.respond=this.response;
  }
  destroy() { if(window.cameraControlsTest.respond===this.response)window.cameraControlsTest.respond = null; }
}
function _validStart(start:number){return Number.isFinite(start)&&start>=0;}
