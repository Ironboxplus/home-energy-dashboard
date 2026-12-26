package exec

import (
	"strings"
	"testing"
)

// PLAN_GO2RTC.md 硬约束 7 的守卫本身要有测试，理由和守卫存在的理由一样：
// 上一版闸门（internal/ffmpeg 的 RedirectFunc）看起来把事情办了，实际留了
// 一条 `exec:ffmpeg ...` 的旁路。一个漏判的守卫和没有守卫是同一件事，而且
// 更糟——它会让人以为已经堵住了。
//
// 这里只测 isFFmpegBinary 这个纯函数。panic 本身的行为不在这里测：那需要
// 真的走到 execHandle 并 spawn，而 spawn 正是这条约束禁止的事情，为测试而
// 造一个假的可执行文件来触发它，等于用一个 fake 执行器去证明「禁止执行器」
// 生效了。真正的端到端证据在 .11 上：改配置之后 go2rtc 起不来即为证明。
func TestIsFFmpegBinary(t *testing.T) {
	forbidden := []string{
		"ffmpeg",
		"ffmpeg.exe",
		"FFmpeg.EXE",
		// .11 的 go2rtc.yaml 真实写法：显式指到自带的新版，避开 PATH 上
		// 那个 2021 年的过期 gyan.dev 构建。裸前缀匹配会漏掉这一条。
		"ffmpeg-bin/ffmpeg.exe",
		`ffmpeg-bin\ffmpeg.exe`,
		"D:/cctv/ff6stage/ffmpeg.exe",
		`D:\uD\ffmpeg.exe`,
		"/usr/bin/ffmpeg",
	}
	for _, bin := range forbidden {
		if !isFFmpegBinary(bin) {
			t.Errorf("isFFmpegBinary(%q) = false, want true -- 这条路径能绕过硬约束 7", bin)
		}
	}

	allowed := []string{
		// 名字里含 ffmpeg 但不是 ffmpeg 本身的程序不该被误伤。
		"ffmpeg-wrapper",
		"ffmpeg-bin/ffprobe.exe",
		"ffprobe",
		"my-ffmpeg-tool.exe",
		// 目录叫 ffmpeg，可执行文件不是。
		"ffmpeg/ffplay.exe",
		"python.exe",
		"",
	}
	for _, bin := range allowed {
		if isFFmpegBinary(bin) {
			t.Errorf("isFFmpegBinary(%q) = true, want false -- 误伤了非 ffmpeg 的可执行文件", bin)
		}
	}
}

// TestSubprocessFFmpegReason is the startup gate's own test. The gate exists
// because the runtime panic's loudness depends on which goroutine happens to
// trigger it (net/http recovers one path, the other kills the process) --
// see Init's comment. A gate that runs before anything is served has no such
// dependency, so it is the one that has to be right.
//
// The allowed half matters as much as the forbidden half: `ffmpeg:` is not
// itself banned, only ENCODING is, and the playback tier really does ship an
// `ffmpeg:` remux source. A gate that failed the process on those would be
// worse than no gate -- it would break a working feature while looking like
// it was enforcing a rule.
func TestSubprocessFFmpegReason(t *testing.T) {
	forbidden := map[string]string{
		// `.11`'s real pre-migration config, the thing this whole rule exists
		// because of.
		"ffmpeg:rtsp://127.0.0.1:8554/cam158#video=h264#width=1280#height=720#bitrate=1500k": "video",
		"ffmpeg:rtsp://127.0.0.1:8554/cam158#video=h264#hardware=cuda":                       "video",
		// #hardware alone: only ever used to pick an encoder.
		"ffmpeg:rtsp://x/y#hardware=cuda": "hardware",
		// Scaling implies re-encode even with no explicit #video.
		"ffmpeg:rtsp://x/y#width=854#height=480": "scales",
		"ffmpeg:rtsp://x/y#bitrate=800k":         "bitrate",
		// The bypass the runtime guard was added for: writing exec: directly.
		"exec:ffmpeg -i rtsp://x/y -c:v h264_nvenc -f rtsp {output}":             "spawns ffmpeg",
		`exec:ffmpeg-bin\ffmpeg.exe -i rtsp://x/y -c:v libx264 -f rtsp {output}`: "spawns ffmpeg",
	}
	for source, want := range forbidden {
		got := subprocessFFmpegReason(source)
		if got == "" {
			t.Errorf("subprocessFFmpegReason(%q) = \"\" -- 这条配置能绕过启动闸门", source)
			continue
		}
		if !strings.Contains(got, want) {
			t.Errorf("subprocessFFmpegReason(%q) = %q, 期望原因里含 %q", source, got, want)
		}
	}

	allowed := []string{
		// Pure remux. Spawns ffmpeg, encodes nothing.
		"ffmpeg:rtsp://x/y#video=copy#audio=copy",
		// F3 回放档 2 的真实形状（domain/camera/playback-encoded-source.ts）:
		// 只做封装转换与定位,没有任何编码参数。误伤它等于弄坏一个能用的功能。
		"ffmpeg:D:/rec/2026-09-10.mp4#raw=-ss 00:01:23",
		"ffmpeg:D:/rec/2026-09-10.mp4#video=copy#raw=-ss 00:01:23",
		// 非 ffmpeg 的 exec: 源不该被这条规则碰到。
		"exec:ffprobe -i rtsp://x/y",
		"exec:python3 my-source.py",
		// 与本规则无关的 scheme。
		"nvenc:rtsp://127.0.0.1:8554/cam158#bitrate=1500000#codec=h264#width=1280#height=720",
		"onvif://user:pass@192.168.4.158",
		"rtsp://192.168.4.158/stream1",
		"",
	}
	for _, source := range allowed {
		if got := subprocessFFmpegReason(source); got != "" {
			t.Errorf("subprocessFFmpegReason(%q) = %q, want \"\" -- 误伤了一条合法的源", source, got)
		}
	}
}

// TestFindSubprocessFFmpegSources_ProductionConfigPasses pins `.11`'s ACTUAL
// deployed stream map (D:\tools\camera-go2rtc\go2rtc.yaml, read 2026-09-11,
// post-migrate-to-nvenc.ps1) against the gate.
//
// This test exists because of the gate's failure mode, not because the config
// is hard to read: the gate calls log.Fatal, so a false positive does not
// degrade a feature, it stops go2rtc from starting at all -- taking the
// passthrough view the family actually uses down with it, at the exact moment
// nobody is watching the deploy. "I read the yaml and no line starts with
// ffmpeg:" is the same class of evidence that produced BUG-1 through BUG-4:
// true, and still not a check that runs.
//
// Note what is deliberately NOT in this map: the config's top-level
// `ffmpeg: bin: "ffmpeg-bin/ffmpeg.exe"` key. That is a settings key, not a
// stream source, and GetAllSources never returns it -- a gate that grepped
// the yaml text instead of reading the parsed stream map would fail the
// process on it.
func TestFindSubprocessFFmpegSources_ProductionConfigPasses(t *testing.T) {
	got := findSubprocessFFmpegSources(map[string][]string{
		"cam158":       {"onvif://${CAM158_USER}:${CAM158_PASS}@192.168.4.158"},
		"cam158_1080":  {"nvenc:rtsp://127.0.0.1:8554/cam158#bitrate=3000000#codec=h264#fps=15#width=1920#height=1080"},
		"cam158_720":   {"nvenc:rtsp://127.0.0.1:8554/cam158#bitrate=1500000#codec=h264#fps=15#width=1280#height=720"},
		"cam158_480":   {"nvenc:rtsp://127.0.0.1:8554/cam158#bitrate=800000#codec=h264#fps=15#width=854#height=480"},
		"cam158_nvenc": {"nvenc:rtsp://127.0.0.1:8554/cam158#bitrate=1500000#codec=h264"},
	})
	if len(got) != 0 {
		t.Fatalf("启动闸门会拒绝 `.11` 当前的生产配置，go2rtc 将起不来: %+v", got)
	}
}

// TestFindSubprocessFFmpegSources_SortedAndComplete: the fatal log must list
// EVERY offender, not stop at the first, and must list them in a stable
// order -- map iteration would otherwise make two identical failures print
// differently and read as two different problems.
func TestFindSubprocessFFmpegSources_SortedAndComplete(t *testing.T) {
	got := findSubprocessFFmpegSources(map[string][]string{
		"cam158_720":  {"ffmpeg:rtsp://127.0.0.1:8554/cam158#video=h264#width=1280#height=720"},
		"cam158_1080": {"ffmpeg:rtsp://127.0.0.1:8554/cam158#video=h264#width=1920#height=1080"},
		"cam158":      {"onvif://user:pass@192.168.4.158", "ffmpeg:rtsp://x/y#video=copy"},
		"cam158_480":  {"exec:ffmpeg -i rtsp://x/y -c:v libx264 -f rtsp {output}"},
	})

	if len(got) != 3 {
		t.Fatalf("找到 %d 条违规，期望 3（cam158 的两条源都是合法的，不该计入）: %+v", len(got), got)
	}
	want := []string{"cam158_1080", "cam158_480", "cam158_720"}
	for i, name := range want {
		if got[i].stream != name {
			t.Errorf("第 %d 条是 %q，期望 %q —— 顺序不稳定的话，同一个故障两次会打印成两个样子", i, got[i].stream, name)
		}
	}
}
