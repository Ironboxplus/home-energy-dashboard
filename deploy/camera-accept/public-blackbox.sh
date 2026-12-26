#!/bin/sh
# public-blackbox.sh -- 从一个真正在公网上的第三方位置，对已部署的看板做黑盒验收。
#
# 为什么不能在开发机上跑（这条踩过）：
#   1. 开发机在 EasyTier 上（10.100.100.233/24），能直连 10.10.10.11，
#      生产的 .88 永远连不到——它拥有生产没有的连通性。
#   2. 更隐蔽的一条：开发机上有 v2rayN 代理（127.0.0.1:10808）劫持全部
#      HTTP/HTTPS。`curl https://home.example.com` 在那儿测出来
#      remote_ip=127.0.0.1，看着是 200，实际根本没走公网。
#      **状态码不能证明请求走了哪条路。**
#   推荐取值点：txcloud（203.0.113.10，腾讯云国内节点，本项目 COTURN 所在）。
#   它既不是入口本身（不会 hairpin），也不在任何内网覆盖里，最接近家人手机。
#
# 纪律（deploy/camera-accept 与 ENV.md 的既有规矩，不是本文件新发明的）：
#   - 断言真数据。**401 只证明门锁着，不证明门能开。**
#   - 探服务用 curl 判状态码，不用裸 TCP connect。
#   - 「未端到端验证，卡在 X」是可接受结论；「应该可以了」不是。
#
# 用法：
#   CAMERA_PASSWORD_FILE=/path/to/pw sh public-blackbox.sh [BASE_URL]
# 密码只以文件路径传入，**绝不出现在命令行、shell 历史或本脚本的输出里**。

set -u

BASE="${1:-https://home.example.com}"
JAR="$(mktemp)"
TMP="$(mktemp -d)"
PASS=""
if [ -n "${CAMERA_PASSWORD_FILE:-}" ] && [ -f "${CAMERA_PASSWORD_FILE}" ]; then
    PASS="$(cat "${CAMERA_PASSWORD_FILE}")"
fi

pass_count=0
fail_count=0
skip_count=0

cleanup() { rm -rf "$TMP" "$JAR"; }
trap cleanup EXIT

ok()   { pass_count=$((pass_count+1)); printf '  PASS  %s\n' "$1"; }
bad()  { fail_count=$((fail_count+1)); printf '  FAIL  %s\n' "$1"; }
skip() { skip_count=$((skip_count+1)); printf '  SKIP  %s\n' "$1"; }

# 每次请求都记录实际连到的 IP。这是这个脚本存在的核心理由之一：
# 证明流量真的出到了公网，而不是被本地代理/hosts/内网覆盖短路。
req() {
    # req <method> <path> <outfile> [extra curl args...]
    _m="$1"; _p="$2"; _o="$3"; shift 3
    curl -s -X "$_m" -b "$JAR" -c "$JAR" \
        -o "$_o" -w '%{http_code} %{remote_ip}' \
        --max-time 25 "$@" "${BASE}${_p}" 2>/dev/null
}

printf '=== public blackbox: %s ===\n' "$BASE"
printf '    取值点: %s\n' "$(hostname 2>/dev/null || echo unknown)"
printf '\n'

# --- 0. 这条路真的是公网吗 -------------------------------------------------
r="$(req GET / "$TMP/index.html")"
code="${r%% *}"; ip="${r##* }"
printf '  首页 http=%s remote_ip=%s\n' "$code" "$ip"
case "$ip" in
    127.*|10.*|192.168.*|172.1[6-9].*|172.2*.*|172.3[01].*|"")
        bad "remote_ip=$ip 是回环/私网地址 —— 这次测量没有走公网，结果全部作废"
        printf '\n--- 作废 ---\n'
        exit 1 ;;
esac
[ "$code" = "200" ] && ok "首页 200，且确实经由公网 IP $ip" || bad "首页 http=$code"

# --- 1. F1 首页封面：要有真实的摄像头快照，不是占位图 -----------------------
# 断言真数据：JPEG 魔数 + 合理体积。200 + 0 字节是「门开着但里面没东西」。
r="$(req GET "/api/v1/camera/snapshot?w=1280&h=720" "$TMP/cover.jpg")"
code="${r%% *}"
sz=$(wc -c < "$TMP/cover.jpg" 2>/dev/null || echo 0)
magic=$(head -c 2 "$TMP/cover.jpg" 2>/dev/null | od -An -tx1 | tr -d ' \n')
if [ "$code" = "200" ] && [ "$magic" = "ffd8" ] && [ "$sz" -gt 20000 ]; then
    ok "F1 封面：真 JPEG，${sz} 字节"
elif [ "$code" = "401" ] || [ "$code" = "403" ]; then
    skip "F1 封面：需要鉴权（http=$code），留到登录之后再测"
else
    bad "F1 封面：http=$code size=${sz} magic=${magic}（期望 200 / ffd8 / >20000）"
fi

# --- 2. 鉴权门：先证明它是锁着的 --------------------------------------------
r="$(req GET /api/v1/camera/access "$TMP/access0.json")"
code="${r%% *}"
if [ "$code" = "401" ] || [ "$code" = "403" ]; then
    ok "远程设备默认被拦（http=$code）"
elif [ "$code" = "200" ]; then
    # 不一定是错：局域网设备免密是设计。但从公网测到 200 就要看清楚它给了什么。
    if grep -q '"authorized":true' "$TMP/access0.json" 2>/dev/null; then
        bad "公网未登录就 authorized:true —— 鉴权门没关"
    else
        ok "未登录返回 200 但未授权（内容已核对，不是放行）"
    fi
else
    bad "鉴权门 http=$code，既不是拦也不是放"
fi

# --- 3. 登录，然后证明门能开（这才是有价值的那一半） ------------------------
if [ -z "$PASS" ]; then
    skip "未提供 CAMERA_PASSWORD_FILE，登录后的项目全部跳过（门能不能开未验证）"
else
    printf '{"password":"%s"}' "$PASS" > "$TMP/login.json"
    r="$(req POST /api/v1/camera/login "$TMP/login-resp.json" \
         -H 'Content-Type: application/json' --data-binary "@$TMP/login.json")"
    rm -f "$TMP/login.json"
    code="${r%% *}"
    if [ "$code" != "200" ]; then
        bad "登录 http=$code —— 后续项目无法验证"
    else
        ok "登录 200"

        # 3a. F5 事件日志：要有真事件，且**绝不许**出现 Agent DVR 的文件名字段
        #
        # 参数形状不是猜的，是从 recordings/route.ts 读的：必须给 start 与 end
        # （ISO 8601），单次最多 7 天。第一版这里写的是 `?days=2`，接口回 503，
        # 我差点把它当成「生产的录像索引坏了」——**夹具传错参数，症状会指向
        # 被测对象**。这一课这个项目已经交过三次学费（ffprobe 路径、影子实例
        # 没有 cam158、这次），所以参数写死在这里并注明出处。
        END_ISO="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
        START_ISO="$(date -u -d '2 days ago' +%Y-%m-%dT%H:%M:%SZ 2>/dev/null \
                     || date -u -v-2d +%Y-%m-%dT%H:%M:%SZ)"
        r="$(req GET "/api/v1/camera/recordings?start=${START_ISO}&end=${END_ISO}" "$TMP/rec.json")"
        code="${r%% *}"
        n=$(grep -o '"start"' "$TMP/rec.json" 2>/dev/null | wc -l | tr -d ' ')
        if [ "$code" = "200" ] && [ "$n" -gt 0 ]; then
            ok "F5 录像索引：$n 条真实条目"
        else
            bad "F5 录像索引：http=$code，条目数=$n（期望 >0）"
        fi
        if grep -qE '"(fn|filename)"' "$TMP/rec.json" 2>/dev/null; then
            bad "❗ 响应里出现了 fn/filename —— Agent DVR 文件名泄漏到浏览器"
        else
            ok "响应中无 fn/filename（硬性纪律）"
        fi

        # 3b. F4 千问视觉消息：要有真句子，不是空串。
        # `date=YYYY-MM-DD` 是必填（narrative/daily/route.ts:24,27），同上一条的教训。
        # 用上海时区的今天——这个家在上海，看板别处也按上海日界。
        TODAY="$(TZ=Asia/Shanghai date +%Y-%m-%d)"
        r="$(req GET "/api/v1/camera/narrative/daily?date=${TODAY}" "$TMP/nar.json")"
        code="${r%% *}"
        if [ "$code" = "200" ] && [ "$(wc -c < "$TMP/nar.json")" -gt 40 ]; then
            ok "F4 AI 视觉消息：有内容（$(wc -c < "$TMP/nar.json") 字节）"
        elif [ "$code" = "200" ]; then
            # 200 但内容极短：可能今天真的还没有叙事。不算生产缺陷，但也不算验证过。
            skip "F4 AI 视觉消息：200 但内容很短（${TODAY} 可能还没有叙事），未验证"
        else
            bad "F4 AI 视觉消息：http=$code"
        fi

        # 3c. WP-1 可观测性路由。
        #
        # **这条 curl 测不到它的正常返回，这是设计使然，不是缺陷。** 该路由是
        # 按会话的（route.ts:77 读 `sessionId`），而 sessionId 只有真的建立过
        # 一次 WebRTC 直播会话才会存在——一个只会发 HTTP 的脚本造不出来。
        # 第一版这里不带任何参数就去要 200，测出 400 之后我差点又当成生产缺陷
        # （这是本项目同一类错误的第四次：ffprobe 路径、影子实例没有 cam158、
        # recordings 的 days= 参数、这次）。**夹具传错参数，症状会打在被测对象
        # 身上。**
        #
        # 所以这里改成断言它**真实存在且契约正确地拒绝**：缺 sessionId 必须是
        # 400（validation_error），不能是 404（没部署）、不能是 500、更不能是
        # 200（那意味着它在没有会话的情况下也吐了拓扑信息给未授权调用方）。
        # 带会话的那一半留给 Playwright，本脚本明确标注未覆盖。
        r="$(req GET /api/v1/camera/observability "$TMP/obs.json")"
        code="${r%% *}"
        if [ "$code" = "404" ]; then
            bad "WP-1 可观测性：404，该路由没部署"
        elif [ "$code" = "400" ] && grep -q 'sessionId' "$TMP/obs.json"; then
            ok "WP-1 可观测性：路由在，且缺 sessionId 时按契约 400"
        elif [ "$code" = "200" ]; then
            bad "❗ 可观测性：没给 sessionId 也返回 200 —— 未授权调用方拿到了拓扑信息"
        else
            bad "WP-1 可观测性：http=$code（期望 400 validation_error）"
        fi
        skip "WP-1 可观测性：带真实会话的返回体（decision/observed/encoder/链路图）本脚本覆盖不到，需真实浏览器"
        if grep -qE '"(fn|filename)"' "$TMP/obs.json" 2>/dev/null; then
            bad "❗ 可观测性响应里出现 fn/filename"
        fi

        # 3d. F1 封面（登录后重测，覆盖上面 SKIP 的情况）
        r="$(req GET "/api/v1/camera/snapshot?w=1280&h=720" "$TMP/cover2.jpg")"
        code="${r%% *}"
        sz=$(wc -c < "$TMP/cover2.jpg" 2>/dev/null || echo 0)
        magic=$(head -c 2 "$TMP/cover2.jpg" 2>/dev/null | od -An -tx1 | tr -d ' \n')
        if [ "$code" = "200" ] && [ "$magic" = "ffd8" ] && [ "$sz" -gt 20000 ]; then
            ok "F1 封面（已登录）：真 JPEG，${sz} 字节"
        else
            bad "F1 封面（已登录）：http=$code size=${sz} magic=${magic}"
        fi
    fi
fi

# --- 4. 健康与版本 -----------------------------------------------------------
for p in /api/v1/health/live /api/v1/health/ready /api/v1/version; do
    r="$(req GET "$p" "$TMP/h.json")"; code="${r%% *}"
    [ "$code" = "200" ] && ok "$p 200" || bad "$p http=$code"
done

# --- 5. 结论 -----------------------------------------------------------------
printf '\n--- %d 通过 / %d 失败 / %d 跳过 ---\n' "$pass_count" "$fail_count" "$skip_count"
if [ "$skip_count" -gt 0 ]; then
    printf '注意：SKIP 不是 PASS。跳过的项目属于「未端到端验证」，不能当作已验证交付。\n'
fi
[ "$fail_count" -eq 0 ] || exit 1
