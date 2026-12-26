package exec

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/AlexxIT/go2rtc/internal/streams"
	"gopkg.in/yaml.v3"
)

// PLAN_ENCODER_REBUILD.MD WP-D 的静态闸门。
//
// 与 Init() 的启动闸门不是同一个机制，不能互相替代：启动闸门在 `.11` 上、在
// 部署之后、在进程起来的那一刻生效；这一条在 CI 里、在提交那一刻生效。前者
// 拦的是「已经装上去的坏配置」，后者拦的是「正要合进来的坏配置」。两者共用
// 同一个判定函数（findSubprocessFFmpegSources），所以不存在两套口径。
//
// **必须解析 YAML，不许对文件正文做文本匹配。** 这不是洁癖，是这个文件本身
// 就能证伪的一条：go2rtc.yaml.example 里有一整段解释「为什么禁止
// `ffmpeg:...#video=h264...`」的注释，正文里就带着这个模式；顶层还有一个
// `ffmpeg: bin: "ffmpeg-bin/ffmpeg.exe"` 的**设置键**（不是 stream source）。
// 一个按文本匹配的闸门会把这两处都判成违规，然后有人为了让 CI 变绿去删那段
// 解释——误报的代价和漏报同级。下面 TestExampleConfig_TextGrepWouldFalsePositive
// 把这件事变成一条会红的断言，而不是一句注释里的主张。
//
// 取 source 的方式复用 streams.NewStream(item).Sources()，即运行时 Init() 用的
// **同一个**解释器，而不是在测试里另写一遍「怎么把 yaml 节点变成源列表」。
// 另写一遍就等于再造一套口径，而口径分叉正是这条约束最初被绕过的方式。

func repoFile(t *testing.T, rel string) string {
	t.Helper()
	// 包目录是 <repo>/apps/go2rtc/internal/exec，往上四层是仓库根。
	path := filepath.Join("..", "..", "..", "..", rel)
	if _, err := os.Stat(path); err != nil {
		t.Fatalf("找不到 %s（%v）—— 仓库结构变了就改这里，不要把测试删掉", rel, err)
	}
	return path
}

// parsedStreamSources 按 internal/streams.Init() 的做法读一份 go2rtc 配置：
// 只认顶层 `streams:` 键，每个条目交给 NewStream 解释。
func parsedStreamSources(t *testing.T, yamlText string) map[string][]string {
	t.Helper()
	var cfg struct {
		Streams map[string]any `yaml:"streams"`
	}
	if err := yaml.Unmarshal([]byte(yamlText), &cfg); err != nil {
		t.Fatalf("配置解析失败: %v", err)
	}
	if len(cfg.Streams) == 0 {
		t.Fatal("解析出 0 条流 —— 空的流表会让下面每一条断言都空过，这本身就是失败")
	}
	sources := make(map[string][]string, len(cfg.Streams))
	for name, item := range cfg.Streams {
		sources[name] = streams.NewStream(item).Sources()
	}
	return sources
}

const exampleConfigRel = "deploy/camera-go2rtc/go2rtc.yaml.example"

func readExampleConfig(t *testing.T) string {
	t.Helper()
	raw, err := os.ReadFile(repoFile(t, exampleConfigRel))
	if err != nil {
		t.Fatalf("读不到 %s: %v", exampleConfigRel, err)
	}
	return string(raw)
}

// 仓库里提交的这份 example 配置不许含任何做编码的 ffmpeg 子进程源。
func TestExampleConfig_HasNoSubprocessFFmpegEncoder(t *testing.T) {
	got := findSubprocessFFmpegSources(parsedStreamSources(t, readExampleConfig(t)))
	if len(got) == 0 {
		return
	}
	var lines []string
	for _, o := range got {
		lines = append(lines, o.stream+" -> "+o.source+"（"+o.reason+"）")
	}
	t.Fatalf("%s 里有 %d 条做编码的 ffmpeg 子进程源，违反硬约束 7：\n  %s",
		exampleConfigRel, len(got), strings.Join(lines, "\n  "))
}

// 闸门必须真的能拒。没被证明拒过东西的守卫还不算守卫（同 tests/integration/
// go2rtc-stream-parity.test.ts 的 mutation checks 的理由）。
// 在**解析后**的流表上注入，而不是改 yaml 文本：注入文本会同时测到 yaml 解析，
// 把两件事混在一条用例里，失败时分不清是谁坏了。
func TestExampleConfig_GateRejectsAnEncodingSourceAddedToIt(t *testing.T) {
	base := parsedStreamSources(t, readExampleConfig(t))

	for _, tc := range []struct {
		name   string
		source string
		reason string
	}{
		{"scaled ffmpeg 转码", "ffmpeg:rtsp://127.0.0.1:8554/cam158#video=h264#width=1280#height=720", "video"},
		{"只有 hardware=cuda", "ffmpeg:rtsp://127.0.0.1:8554/cam158#hardware=cuda", "hardware"},
		{"绕过 ffmpeg: 直接写 exec:", "exec:ffmpeg -i rtsp://x/y -c:v h264_nvenc -f rtsp {output}", "spawns ffmpeg"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			mutated := make(map[string][]string, len(base)+1)
			for k, v := range base {
				mutated[k] = v
			}
			mutated["cam158_injected"] = []string{tc.source}

			got := findSubprocessFFmpegSources(mutated)
			if len(got) != 1 {
				t.Fatalf("期望正好抓到 1 条违规，实际 %d 条: %+v", len(got), got)
			}
			if got[0].stream != "cam158_injected" {
				t.Errorf("抓到的是 %q，期望 cam158_injected —— 抓错了对象说明它在误伤别的流", got[0].stream)
			}
			if !strings.Contains(got[0].reason, tc.reason) {
				t.Errorf("原因是 %q，期望含 %q", got[0].reason, tc.reason)
			}
		})
	}
}

// 回放档 2 的 `-c copy` 纯封装转换必须放行。它会 spawn ffmpeg，但一帧都不编码。
// 误伤它等于为了执行一条约束去弄坏一个在用的功能——这正是 PLAN 里要求闸门
// 「能区分两者」的那一句。
func TestExampleConfig_GateAllowsRemuxOnlyFFmpeg(t *testing.T) {
	base := parsedStreamSources(t, readExampleConfig(t))
	mutated := make(map[string][]string, len(base)+1)
	for k, v := range base {
		mutated[k] = v
	}
	mutated["playback_remux"] = []string{"ffmpeg:D:/rec/2026-09-10.mp4#video=copy#raw=-ss 00:01:23"}

	if got := findSubprocessFFmpegSources(mutated); len(got) != 0 {
		t.Fatalf("闸门误伤了纯封装转换的回放源: %+v", got)
	}
}

// 这条用例是「必须解析 YAML」那句要求的证据本身。
//
// 它断言两件同时成立的事：example 配置的**正文**里确实存在会被文本匹配命中的
// 内容（注释里的 `ffmpeg:...#video=h264`、顶层的 `ffmpeg:` 设置键），而**解析后**
// 的流表是干净的。所以「换成 grep 实现」不是风格问题，是会立刻产生两条误报。
//
// 如果哪天有人把闸门改成 grep，这条用例不会红（它没在测闸门），但它会作为
// 现场证据留在这里；真正会红的是上面 TestExampleConfig_HasNoSubprocessFFmpegEncoder。
func TestExampleConfig_TextGrepWouldFalsePositive(t *testing.T) {
	text := readExampleConfig(t)

	if !strings.Contains(text, "ffmpeg:...#video=h264") {
		t.Error("正文里那段解释「为什么禁止 ffmpeg 编码」的注释不见了 —— " +
			"它是本用例的取样点。如果是有意删的，连这条用例一起改，别只删注释")
	}
	if !strings.Contains(text, `bin: "ffmpeg-bin/ffmpeg.exe"`) {
		t.Error("顶层 ffmpeg.bin 设置键不见了 —— 它是「设置键不是 stream source」这条区分的取样点")
	}

	if got := findSubprocessFFmpegSources(parsedStreamSources(t, text)); len(got) != 0 {
		t.Fatalf("解析后的流表本应是干净的，却抓到: %+v", got)
	}
}
