package exec

import (
	"bufio"
	"crypto/md5"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"sort"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/AlexxIT/go2rtc/internal/app"
	"github.com/AlexxIT/go2rtc/internal/rtsp"
	"github.com/AlexxIT/go2rtc/internal/streams"
	"github.com/AlexxIT/go2rtc/pkg/core"
	"github.com/AlexxIT/go2rtc/pkg/magic"
	"github.com/AlexxIT/go2rtc/pkg/pcm"
	pkg "github.com/AlexxIT/go2rtc/pkg/rtsp"
	"github.com/AlexxIT/go2rtc/pkg/shell"
	"github.com/rs/zerolog"
)

func Init() {
	var cfg struct {
		Mod struct {
			AllowPaths []string `yaml:"allow_paths"`
		} `yaml:"exec"`
	}

	app.LoadConfig(&cfg)

	allowPaths = cfg.Mod.AllowPaths

	rtsp.HandleFunc(func(conn *pkg.Conn) bool {
		waitersMu.Lock()
		waiter := waiters[conn.URL.Path]
		waitersMu.Unlock()

		if waiter == nil {
			return false
		}

		// unblocking write to channel
		select {
		case waiter <- conn:
			return true
		default:
			return false
		}
	})

	streams.HandleFunc("exec", execHandle)
	streams.MarkInsecure("exec")

	log = app.GetLogger("exec")

	// PLAN_GO2RTC.md 硬约束 7 的启动闸门。execHandle 下面那道运行时守卫是
	// 兜底,这里才是主判据。
	//
	// 为什么需要两道:运行时那道 panic 的响度取决于**它在哪个 goroutine 上
	// 被触发**,而那件事不由我们决定。
	//   - 首次 dial 走 stream.AddConsumer -> Producer.Dial -> GetProducer,
	//     整条在 net/http 的 handler goroutine 上,net/http 自己 recover(),
	//     于是 panic 只表现为"这条流起不来"加一段栈 —— 恰恰是那道守卫的注释
	//     说要避免的结局(全仓库 grep recover() 在 apps/go2rtc 下零命中,所以
	//     唯一的 recover 就是 net/http 的)。
	//   - 重连走 Producer.reconnect(),裸 goroutine,panic 直接杀进程,把还在
	//     正常出画的直通档一起带走。
	// 同一个违规两种后果,而更响的那种恰好对家人最坏。
	//
	// 启动闸门没有这个问题:它在任何人被服务之前跑,结果只取决于配置内容,
	// 不取决于哪条路径先碰到它。而且它能一次列出所有违规,不是撞上一个报一个。
	//
	// 依赖 main.go 的模块顺序:streams.Init 在表里排第 3,exec.Init 排在
	// 主要 source 之后,所以这里读到的 GetAllSources() 已经是完整的 YAML 配置。
	if offenders := findSubprocessFFmpegSources(streams.GetAllSources()); len(offenders) > 0 {
		for _, o := range offenders {
			log.Error().Str("stream", o.stream).Str("source", o.source).Msg("[exec] " + o.reason)
		}
		// ASCII only, deliberately, and this is the one message in this file
		// that has to be: it is the LAST thing printed before the process
		// exits, so it is read out of a log file on `.11` by whoever is
		// looking at a camera that will not start. That file is written
		// through a PowerShell stdout redirect, which encodes in the console
		// codepage (cp936 here) -- the first version said
		// "PLAN_GO2RTC.md 硬约束 7" and came out of the real shadow run as
		// "PLAN_GO2RTC.md 硬约�?7", i.e. the pointer to WHY was the one part
		// that got destroyed. Every other log line in this package can stay
		// Chinese; this one names the constraint in a form no codepage can
		// mangle. (Measured 2026-09-11 on the shadow instance, not assumed.)
		log.Fatal().Msgf(
			"go2rtc: %d configured source(s) would spawn an ffmpeg subprocess for encoding; "+
				"PLAN_GO2RTC.md hard constraint 7 permanently forbids that. Encoding must happen "+
				"in-process through the FFmpeg libraries (the `nvenc:` source, internal/nvenc), which "+
				"is also the only form the TWCC/GCC bitrate control loop in internal/nvenc/loop.go can "+
				"steer. Refusing to start rather than serving a stream that violates it.", len(offenders))
	}
}

// ffmpegOffender is one configured source that violates 硬约束 7.
type ffmpegOffender struct {
	stream string
	source string
	reason string
}

// findSubprocessFFmpegSources reports every configured source that would end
// up spawning an ffmpeg subprocess to ENCODE.
//
// The rule is deliberately narrow, and the narrowness is the point: `ffmpeg:`
// itself is not forbidden, only encoding is. A pure remux
// (`ffmpeg:...#video=copy`, and the playback tier's
// `ffmpeg:{path}#raw=-ss {ts}` -- apps/dashboard/src/domain/camera/
// playback-encoded-source.ts) spawns ffmpeg too and is allowed, so a check
// that merely looked for the substring "ffmpeg" would break a working
// feature while claiming to enforce the rule. Flagged instead:
//   - any `exec:` whose binary is ffmpeg (isFFmpegBinary, same basename
//     match the runtime guard uses -- `.11`'s config really does say
//     `ffmpeg-bin/ffmpeg.exe`);
//   - `#video=` with anything but `copy`;
//   - `#hardware=` (that flag exists only to pick an ENCODER);
//   - `#width=`/`#height=` (scaling implies re-encode);
//   - `#bitrate=` (only an encoder has one).
func findSubprocessFFmpegSources(sources map[string][]string) []ffmpegOffender {
	var out []ffmpegOffender
	for stream, urls := range sources {
		for _, rawURL := range urls {
			if reason := subprocessFFmpegReason(rawURL); reason != "" {
				out = append(out, ffmpegOffender{stream: stream, source: rawURL, reason: reason})
			}
		}
	}
	// Sorted so the fatal log reads the same way on every start -- map
	// iteration order would otherwise shuffle the list between runs and make
	// two identical failures look like different ones.
	sort.Slice(out, func(i, j int) bool {
		if out[i].stream != out[j].stream {
			return out[i].stream < out[j].stream
		}
		return out[i].source < out[j].source
	})
	return out
}

// subprocessFFmpegReason returns "" when rawURL is allowed, or a human
// reason when it is not. Split out from the map walk above so it can be
// table-tested directly.
func subprocessFFmpegReason(rawURL string) string {
	base, rawQuery, _ := strings.Cut(rawURL, "#")

	if strings.HasPrefix(base, "exec:") {
		cmd := strings.Fields(base[len("exec:"):])
		if len(cmd) > 0 && isFFmpegBinary(cmd[0]) {
			return "exec: source spawns ffmpeg directly"
		}
		return ""
	}

	if !strings.HasPrefix(base, "ffmpeg:") {
		return ""
	}

	query := streams.ParseQuery(rawQuery)
	if v := query.Get("video"); v != "" && v != "copy" {
		return "ffmpeg: source transcodes video (#video=" + v + ")"
	}
	if query.Get("hardware") != "" {
		return "ffmpeg: source selects a hardware encoder (#hardware=)"
	}
	if query.Get("width") != "" || query.Get("height") != "" {
		return "ffmpeg: source scales, which implies re-encoding (#width=/#height=)"
	}
	if query.Get("bitrate") != "" {
		return "ffmpeg: source sets an encoder bitrate (#bitrate=)"
	}
	return ""
}

var allowPaths []string

// isFFmpegBinary 判断一个将要被 spawn 的可执行文件是不是 ffmpeg。
//
// 按**基名**判断,不是按整串前缀匹配:实际配置里出现过
// `ffmpeg-bin/ffmpeg.exe`(.11 的 go2rtc.yaml,为了避开 PATH 上那个
// 2021 年的过期 gyan.dev 构建而显式指到自带的新版),裸前缀匹配会漏掉它。
// 大小写不敏感、去掉 .exe 后缀,两者都是 Windows 上真实会出现的写法。
func isFFmpegBinary(bin string) bool {
	name := strings.ToLower(filepath.Base(strings.ReplaceAll(bin, "\\", "/")))
	name = strings.TrimSuffix(name, ".exe")
	return name == "ffmpeg"
}

func execHandle(rawURL string) (prod core.Producer, err error) {
	rawURL, rawQuery, _ := strings.Cut(rawURL, "#")
	query := streams.ParseQuery(rawQuery)

	var path string

	// RTSP flow should have `{output}` inside URL
	// pipe flow may have `#{params}` inside URL
	if i := strings.Index(rawURL, "{output}"); i > 0 {
		if rtsp.Port == "" {
			return nil, errors.New("exec: rtsp module disabled")
		}

		sum := md5.Sum([]byte(rawURL))
		path = "/" + hex.EncodeToString(sum[:])
		rawURL = rawURL[:i] + "rtsp://127.0.0.1:" + rtsp.Port + path + rawURL[i+8:]
	}

	cmd := shell.NewCommand(rawURL[5:]) // remove `exec:`
	cmd.Stderr = &logWriter{
		buf:   make([]byte, 512),
		debug: log.Debug().Enabled(),
	}

	// PLAN_GO2RTC.md 硬约束 7:「禁止用子进程 ffmpeg 编码。永久禁用。」
	// panic,不是 return err。这是用户明确指定的形式,而且理由和这次事故
	// 的性质完全对应:上一版的闸门只堵了 internal/ffmpeg 的 `ffmpeg:` →
	// `exec:` 翻译路径,但配置里**直接写 `exec:ffmpeg ...` 就能绕过它** ——
	// 又是一条"能正常出画的违规"。这里是所有路径的共同咽喉:无论 URL 写成
	// `ffmpeg:`、`exec:`,还是将来任何新的重定向,只要最终要 spawn 一个
	// ffmpeg 进程,都必须经过这一行。
	//
	// 一个返回 error 的守卫会被上游的重连逻辑吞掉、退化成"这条流起不来"
	// 的日志噪音,和它替代的那个静默失败没有本质区别。panic 不会被吞。
	if isFFmpegBinary(cmd.Args[0]) {
		_ = cmd.Close()
		// Logged BEFORE panicking, because on the first-dial path this panic
		// is raised on a net/http handler goroutine and net/http recovers it
		// -- the process survives and the only trace would be a stack in
		// whatever net/http's ErrorLog points at. See Init's startup gate for
		// the full account of that asymmetry. This line makes the violation
		// legible in go2rtc's own log either way.
		log.Error().Str("bin", cmd.Args[0]).Str("source", rawURL).
			Msg("[exec] refusing to spawn an ffmpeg subprocess (PLAN_GO2RTC.md 硬约束 7)")
		panic("go2rtc: refusing to spawn an ffmpeg subprocess (" + cmd.Args[0] + "): " +
			"PLAN_GO2RTC.md 硬约束 7 permanently forbids subprocess ffmpeg. " +
			"Encoding must happen in-process through the FFmpeg libraries (see internal/nvenc, " +
			"the `nvenc:` source), which is also the only form the TWCC/GCC bitrate control " +
			"loop in internal/nvenc/loop.go can actually steer. Offending source: " + rawURL)
	}

	if allowPaths != nil && !slices.Contains(allowPaths, cmd.Args[0]) {
		_ = cmd.Close()
		return nil, errors.New("exec: bin not in allow_paths: " + cmd.Args[0])
	}

	if s := query.Get("killsignal"); s != "" {
		sig := syscall.Signal(core.Atoi(s))
		cmd.Cancel = func() error {
			log.Debug().Msgf("[exec] kill with signal=%d", sig)
			return cmd.Process.Signal(sig)
		}
	}

	if s := query.Get("killtimeout"); s != "" {
		cmd.WaitDelay = time.Duration(core.Atoi(s)) * time.Second
	}

	if query.Get("backchannel") == "1" {
		return pcm.NewBackchannel(cmd, query.Get("audio"))
	}

	var timeout time.Duration
	if s := query.Get("starttimeout"); s != "" {
		timeout = time.Duration(core.Atoi(s)) * time.Second
	} else {
		timeout = 30 * time.Second
	}

	if path == "" {
		prod, err = handlePipe(rawURL, cmd)
	} else {
		prod, err = handleRTSP(rawURL, cmd, path, timeout)
	}

	if err != nil {
		_ = cmd.Close()
	}

	return
}

func handlePipe(source string, cmd *shell.Command) (core.Producer, error) {
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return nil, err
	}

	rd := struct {
		io.Reader
		io.Closer
	}{
		// add buffer for pipe reader to reduce syscall
		bufio.NewReaderSize(stdout, core.BufferSize),
		// stop cmd on close pipe call
		cmd,
	}

	log.Debug().Strs("args", cmd.Args).Msg("[exec] run pipe")

	ts := time.Now()

	if err = cmd.Start(); err != nil {
		return nil, err
	}

	prod, err := magic.Open(rd)
	if err != nil {
		return nil, fmt.Errorf("exec/pipe: %w\n%s", err, cmd.Stderr)
	}

	if info, ok := prod.(core.Info); ok {
		info.SetProtocol("pipe")
		setRemoteInfo(info, source, cmd.Args)
	}

	log.Debug().Stringer("launch", time.Since(ts)).Msg("[exec] run pipe")

	return prod, nil
}

func handleRTSP(source string, cmd *shell.Command, path string, timeout time.Duration) (core.Producer, error) {
	if log.Trace().Enabled() {
		cmd.Stdout = os.Stdout
	}

	waiter := make(chan *pkg.Conn, 1)

	waitersMu.Lock()
	waiters[path] = waiter
	waitersMu.Unlock()

	defer func() {
		waitersMu.Lock()
		delete(waiters, path)
		waitersMu.Unlock()
	}()

	log.Debug().Strs("args", cmd.Args).Msg("[exec] run rtsp")

	ts := time.Now()

	if err := cmd.Start(); err != nil {
		log.Error().Err(err).Str("source", source).Msg("[exec]")
		return nil, err
	}

	timer := time.NewTimer(timeout)
	defer timer.Stop()

	select {
	case <-timer.C:
		// haven't received data from app in timeout
		log.Error().Str("source", source).Msg("[exec] timeout")
		return nil, errors.New("exec: timeout")
	case <-cmd.Done():
		// app fail before we receive any data
		return nil, fmt.Errorf("exec/rtsp\n%s", cmd.Stderr)
	case prod := <-waiter:
		// app started successfully
		log.Debug().Stringer("launch", time.Since(ts)).Msg("[exec] run rtsp")
		setRemoteInfo(prod, source, cmd.Args)
		prod.OnClose = cmd.Close
		return prod, nil
	}
}

// internal

var (
	log       zerolog.Logger
	waiters   = make(map[string]chan *pkg.Conn)
	waitersMu sync.Mutex
)

type logWriter struct {
	buf   []byte
	debug bool
	n     int
}

func (l *logWriter) String() string {
	if l.n == len(l.buf) {
		return string(l.buf) + "..."
	}
	return string(l.buf[:l.n])
}

func (l *logWriter) Write(p []byte) (n int, err error) {
	if l.n < cap(l.buf) {
		l.n += copy(l.buf[l.n:], p)
	}
	n = len(p)
	if l.debug {
		if p = trimSpace(p); p != nil {
			log.Debug().Msgf("[exec] %s", p)
		}
	}
	return
}

func trimSpace(b []byte) []byte {
	start := 0
	stop := len(b)
	for ; start < stop; start++ {
		if b[start] >= ' ' {
			break // trim all ASCII before 0x20
		}
	}
	for ; ; stop-- {
		if stop == start {
			return nil // skip empty output
		}
		if b[stop-1] > ' ' {
			break // trim all ASCII before 0x21
		}
	}
	return b[start:stop]
}

func setRemoteInfo(info core.Info, source string, args []string) {
	info.SetSource(source)

	if i := core.Index(args, "-i"); i > 0 && i < len(args)-1 {
		rawURL := args[i+1]
		if u, err := url.Parse(rawURL); err == nil && u.Host != "" {
			info.SetRemoteAddr(u.Host)
			info.SetURL(rawURL)
		}
	}
}
