# 家庭能源 Android WebView：长期稳定薄壳

此目录是固定身份的内部 WebView 薄壳：包名/namespace `com.rnarket.homeenergy`，应用名 `家庭能源`，canonical origin `https://home.rnarket.com/`。它不保存 Home Assistant 凭据、家庭数据或业务逻辑；业务 UI、API、计算、PWA 和 Service Worker 都留在 Web origin。不要新增 native bridge、后台能源任务、HA 凭据存储或非必要权限。

正式壳不把启动委托给 Chrome、Brave 或其他 Custom Tabs/TWA provider。`MainActivity` 只允许 HTTPS 的 `home.rnarket.com`，禁用明文、文件/内容访问、第三方 Cookie、调试和外域跳转；网络、HTTP 或 TLS 失败时显示中文错误页与“重新加载”。这避免不同手机因缺少兼容浏览器或首次浏览器选择弹窗而卡在启动首屏。WebView Cookie 仅保存在本应用沙箱，首次安装需做一次设备配对，原地升级会保留会话。

`dashboard.rnarket.com` 仅可作为普通浏览器灰度域名，不能被承诺为 DAL 或 Cookie 迁移目标。

## 版本与构建隔离

Android 使用 `distribution` flavor，candidate 与 production 是不同的明确 Gradle 变体：

| 变体 | Gradle task | versionName / versionCode | 签名输入 | 用途 |
| --- | --- | --- | --- | --- |
| Candidate | `:app:assembleCandidateRelease` | `0.1.0-rc.2` / `2` | 现有候选 properties，显式传入 | 仅 ADB 候选验证 |
| Production final | `:app:assembleProductionRelease` | `1.0.0` / `1000000` | 仓库外 production properties，显式传入 | 长期正式版本 |
| Production upgrade preflight | 同上，加 `-PproductionUpgradePreflight=true` | `0.9.0` / `900000` | 与 final 完全同一 production 签名 | 一次性升级演练 |

production code 的长期规则是：`major * 1,000,000 + minor * 100,000 + patch * 1,000 + build`。因此 `0.9.0 = 900000`、`1.0.0 = 1000000`；同一正式签名以后的补丁/构建号保持严格递增。脚本只允许上述 final 或明确的 preflight 对，不能随意覆盖版本参数。

普通 `assembleRelease` 会包含 production release，因此生产 properties 缺失时**必定 fail closed**；它绝不会静默回退到 candidate 或 debug key。production 和 candidate 的 APK 输出路径、DAL 模板和 artifacts 名称也彼此隔离。

## 工具链

只能使用已核验的工具链：

```text
JAVA_HOME=E:\JETB\pythons\agricuture\tools\jdk17\jdk-17.0.20+8
ANDROID_SDK_ROOT=E:\JETB\pythons\agricuture\tools\android-sdk
```

脚本会显式设置 `JAVA_HOME`、`ANDROID_HOME`、`ANDROID_SDK_ROOT`，使用 build-tools `36.0.0` 的 `apksigner.bat`、`aapt2.exe` 与 cmdline-tools 的 `apkanalyzer.bat`。不要让系统 BiglyBT Java 25、Bubblewrap 或另一套 SDK/JDK 参与构建，也不要安装新的工具链。

## 候选 rc.2

候选构建只重用已经存在的候选签名材料；`build-release-candidate.ps1` 不再生成 keystore、口令或 properties。它的默认位置仍是被忽略的 `.local-secrets/release-candidate.properties`，也可显式传入现有 properties 文件。候选脚本只将 properties 路径交给 Gradle，不输出或解析口令，并在产物完成后仅输出 APK 路径、公开证书 SHA-256 与 APK SHA-256。

```powershell
.scripts\build-release-candidate.ps1 `
  -JavaHome E:\JETB\pythons\agricuture\tools\jdk17\jdk-17.0.20+8 `
  -AndroidSdkRoot E:\JETB\pythons\agricuture\tools\android-sdk
```

候选 APK 仍为 `artifacts/android/home-energy-0.1.0-rc.2-release-candidate.apk`。它可用于 ADB 测试，但不是生产/Play/长期签名声明。

`assetlinks.candidate.template.json` 仅用于生成候选 `assetlinks.release-candidate.json`，不得部署到公网。通用 `assetlinks.json.template` 只含 `PRODUCTION_CERT_SHA256`，仅供 production 证书生成正式 DAL 输入。当前 WebView 渲染本身不依赖 DAL，但公网仍只保留冻结的 production 包名/证书关系，避免候选签名继续获得域名关联权限。

## 正式 production 签名初始化、备份与恢复

生产签名目录必须在 Git 顶层 `E:\JETB\pythons` 外。推荐的首次初始化位置是主线程指定的：

```powershell
.scripts\initialize-production-signing.ps1 `
  -PrimaryDirectory E:\JETB\private\home-energy-signing\production-v1 `
  -BackupDirectory D:\Backups\home-energy-signing\production-v1 `
  -JavaHome E:\JETB\pythons\agricuture\tools\jdk17\jdk-17.0.20+8
```

该脚本只应由获授权的主线程执行一次。它会拒绝覆盖任一目标文件，使用 .NET `RandomNumberGenerator` 生成 properties-safe 口令，创建 RSA-4096 / PKCS12 / 别名 `home-energy-production` / validity 36500 天的 production key，并将 ACL 限制为当前用户、SYSTEM、Administrators。它生成可携带的相对 `storeFile=home-energy-production.p12`，复制全部签名材料到第二目录，并验证两处 SHA-256 与公开证书指纹一致；不会输出口令或私钥。

签名目录布局固定为：

```text
production-v1/
  home-energy-production.p12
  production-signing.properties
  production-signing-manifest.json
```

`production-signing.properties` 中的 `storeFile` 必须是相对文件名 `home-energy-production.p12`；因此把整个目录复制到 D: 后无需把 E: 的绝对路径写死。仅做只读恢复校验：

```powershell
.scripts\initialize-production-signing.ps1 `
  -ValidateRestore `
  -RestoreDirectory D:\Backups\home-energy-signing\production-v1 `
  -JavaHome E:\JETB\pythons\agricuture\tools\jdk17\jdk-17.0.20+8
```

## 正式构建与 APK 校验

production 脚本只接受明确且位于 Git 根外的 `SigningDirectory` 或 `SigningPropertiesPath`，并要求 properties 与预期 PKCS12 keystore 已存在。它构建后用真实 `apksigner verify --verbose --print-certs`、`aapt2 dump badging` 和 `apkanalyzer dex packages` 校验签名、包名、版本、Manifest 启动入口以及 DEX 中真实存在的 `MainActivity`；失败即退出。它不会生成、读取或打印口令/私钥。仅在 Manifest 中出现类名不算通过，这条门禁用于防止“安装成功但启动闪退”。

默认 final 构建：

```powershell
.scripts\build-production-release.ps1 `
  -SigningDirectory E:\JETB\private\home-energy-signing\production-v1 `
  -JavaHome E:\JETB\pythons\agricuture\tools\jdk17\jdk-17.0.20+8 `
  -AndroidSdkRoot E:\JETB\pythons\agricuture\tools\android-sdk
```

它的唯一 final artifact 名称是 `artifacts/android/home-energy-1.0.0-production.apk`，并生成 `assetlinks.production.json`。在 deployment 阶段，只有 final production certificate 的 JSON 才可发布到 `https://home.rnarket.com/.well-known/assetlinks.json`。

为真实升级演练，主线程可显式构建而不是默认构建 preflight：

```powershell
.scripts\build-production-release.ps1 -UpgradePreflight <其余相同 production 参数>
```

它产出名称明确的 `home-energy-0.9.0-production-upgrade-preflight.apk` 与 `assetlinks.production-upgrade-preflight.json`；preflight DAL 不得部署为正式站点 DAL。

## 设备升级链与 Web 更新

生产验收必须由主线程在设备上执行，且最终设备停留在 final `1.0.0`：

1. 卸载 rc.2 candidate 一次。candidate 与 production 签名不同，不能承诺直接覆盖升级。
2. 安装 production-signed `0.9.0` preflight：`adb install <preflight.apk>`。
3. 用相同 production 签名覆盖升级到 `1.0.0`：`adb install -r <final.apk>`。
4. 以确定内部 WebView Activity 验收：`adb shell am start -W -n com.rnarket.homeenergy/.MainActivity`；`dumpsys activity activities` 的 `topResumedActivity` 必须仍属于本包，不能是 Brave/Chrome Custom Tab。
5. 用 UIAutomator 或截图确认：未配对时直接显示配对页；配对后显示真实国网/小米数据；升级后 Cookie 会话保留；日志中无本包 `FATAL EXCEPTION`。

之后的 native 升级必须保持同一冻结 production 签名，并使用严格递增 versionCode。绝大多数 Web/UI/API/PWA 修复只部署 Web，不升级 APK。不要以 `monkey` 或“安装成功”作为最终启动证据。

正式下载地址固定为 `https://home.rnarket.com/apk`，返回 attachment `home-energy-latest.apk`。发布时必须先在真机完成上述检查，再原子替换服务器 `/srv/home-energy/android/home-energy-latest.apk`，最后从公网重新下载并核对 SHA-256、签名、包版本、DEX `MainActivity` 与 ETag/304。没有已验收正式包时该路径应 fail closed 返回 404。

As of the 2026 Android Developer Verification policy, pure ADB installation does not require Developer Verification. This does not grant production distribution approval. Broader certified-Android sideload verification is expected in 2027; a household/friends deployment of at most 20 devices can evaluate limited distribution, while the 1.0.0 production certificate/package record and Android Developer Console registration path are frozen and retained offline.
