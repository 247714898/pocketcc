# mobile — 口袋控制中心 手机壳（Android，内部工程）

把 [extension](../extension/) 的壳与远程体注入游戏页（`warh5.rivergame.net`）的 WebView 宿主，产出**自用 APK**。本工程是**内部工程**：不上架应用商店、不随扩展分发，仓库内仅作为 `extension/` 的移动端宿主存在。

- 上级索引：[根 README](../README.md)
- 协议主体：[extension/README.md](../extension/README.md)
- 报文录制参考：[dashcam/README.md](../dashcam/README.md)

## 目录

- [定位](#定位)
- [架构与注入时序](#架构与注入时序)
- [目录结构](#目录结构)
- [构建与运行](#构建与运行)
- [JS ↔ 原生契约](#js--原生契约)
- [已知边界](#已知边界)
- [许可证](#许可证)

## 定位

路线选择见根 README 的工程构成。简单说：Android 没有「支持任意扩展的官方 Chromium WebView」，而《口袋奇兵》本身就是 H5 页游，所以本工程**不 fork 浏览器内核**，而是自己当宿主：

- 复用扩展的三份产物：`anti-throttle.js`（反节流）、`shell.js`（薄壳）、`remote.js`（远程体基线）；
- 唯一新增的 JS 是 `bridge-mobile.js`——`extension/src/bridge.js` 的移动端对端实现，**`postMessage` 协议（`__ns` / `dir` / `id` / `op`）与桌面版逐字段一致**，因此 `shell.js` 与远程体在 App 内原样运行，不需要移动端分支；
- 宿主只补三件事：WebView 容器、原生桥（asset 读取 / dashcam 落盘）、前台保活。

## 架构与注入时序

```
MainActivity（WebView）
  ├─ document_start：pcc/anti-throttle.js     —— 游戏脚本之前挂节流补丁
  ├─ document_start：pcc/bridge-mobile.js     —— 替代 ISOLATED 世界的 bridge.js
  │     storage        → IndexedDB
  │     update-bundle  → 缓存远程体（IndexedDB）> 包内基线（assets/pcc/remote.js）
  │     update-cmd     → quarantine 清缓存；check 暂为 no-op
  │     dashcam-flush  → 原生桥 appendRecord → files/dashcam/<kind>/*.ndjson
  └─ document_idle（onPageFinished）：pcc/shell.js —— 取远程体并在页面世界执行
```

要点：

1. **顺序固定**：`bridge-mobile.js` 必须先于 `shell.js` 就绪，否则壳的 `update-bundle` 请求无人应答；
2. **不伪造 `chrome`**：`shell.js` 用 `chrome.runtime.getURL` 做世界自检（有则让位），shim 只监听 `postMessage`，不定义 `chrome.*`；
3. `extension/src/page-boot.js` 的四级兜底在 App 内**不需要**——`evaluateJavascript` 不受页面 CSP 约束，也不存在 MAIN/ISOLATED 世界之分。

## 目录结构

```
mobile/
├─ js/bridge-mobile.js        页面世界协议 shim（唯一跨工程源码依赖：import core/constants.js 的 NS）
├─ scripts/build.mjs          打包 shim + 从 extension/dist 同步壳产物到 assets
└─ android/                   Gradle 工程（rootProject: pocketcc-mobile）
   └─ app/src/main/
      ├─ assets/pcc/          生成物：anti-throttle.js / shell.js / remote.js / bridge-mobile.js / build-info.json
      ├─ java/com/pocketcc/mobile/
      │  ├─ MainActivity.kt   WebView 宿主与注入时序
      │  ├─ PccBridge.kt      window.__pccNative（getAsset / appendRecord / getVersion / toast）
      │  └─ KeepAliveService.kt 前台服务 + PARTIAL_WAKE_LOCK
      └─ AndroidManifest.xml
```

## 构建与运行

前置：Node ≥ 18；Android Studio（或 Android SDK 35 + JDK 17）。

```bash
# 1) 仓库根：先构建扩展产物（shell/anti-throttle/remote 由它产出）
npm run build

# 2) mobile：打包 shim 并同步资产（会读取扩展本次构建的通道，保证 NS 同值）
cd mobile
npm install          # 首次；若根 node_modules 已有 esbuild 可跳过
npm run build        # 产物落 android/app/src/main/assets/pcc/

# 3) 构建 APK：Android Studio 打开 mobile/android，或
cd android && ./gradlew assembleDebug
```

`npm run build` 会校验 `extension/dist` 三件产物存在——扩展未构建时直接报错，避免打出「没有功能」的壳。通道（dev/snapshot/release）由根 `esbuild.config.mjs --print-update-config` 读取并注入 shim 的 `__PCC_CHANNEL__`，与壳产物保持同一 `NS`。

## JS ↔ 原生契约

页面世界通过 `window.__pccNative`（`@JavascriptInterface` 注入）访问原生能力，只暴露以下四个方法：

| 方法 | 说明 |
|---|---|
| `getAsset(path): string` | 读 `assets/pcc/<path>`；用于 `remote.js` 基线与 `build-info.json` |
| `appendRecord(payload): boolean` | dashcam 批次落盘：`{kind:'rec'\|'log', session\|run, uid, ndjson}` → `files/dashcam/<kind>/<name>-u<uid>.ndjson`（追加） |
| `getVersion(): string` | App 版本号（壳/远程体版本口径以 `build-info.json` 为准） |
| `toast(message)` | 原生提示（调试用） |

`bridge-mobile.js` 的 `update-bundle` 返回 `{ver, from, text}`：`ready` 优先取 IndexedDB 缓存的远程体，缺失时回落 `assets/pcc/remote.js`；`quarantine` 只清缓存。

## 已知边界

- **远程升级通道（OSS）尚未接到原生 HTTP**：当前 `update-cmd: check` 为 no-op，玩法更新需重跑 `sync` 重建 APK；接入时改为原生 `httpGet` + 复用 `__UPDATE_KEY__` 的 HMAC 校验（WebView 页面 fetch 受 CORS 限制）。
- **后台冻结**：前台服务 + WakeLock 只能维持进程；熄屏/切后台后 WebView 定时器仍可能被系统降频，长挂机建议屏幕常亮。
- **登录方式待实测**：Google/Facebook OAuth 在 WebView 中被服务方拒绝（`disallowed_useragent`）；若游戏登录跳第三方域名，需要在 `MainActivity` 的 `shouldOverrideUrlLoading` 放行或改用外部浏览器登录后导 cookie。
- **UA 未覆写**：当前用 WebView 默认 UA（含 `; wv`）。若游戏按 UA 分流且桌面版才是完整形态，再在 `MainActivity` 里改 `settings.userAgentString`。
- **凭证导入导出（popup）**：尚未移植；暂通过面板/存储代理完成，后续做原生页或 App 内本地 HTML。
- **iOS**：同构方案（`WKWebView` + `WKUserScript` + `WKScriptMessageHandler`）已评估可行，本工程先做 Android。

## 许可证

与仓库一致：[GNU GPLv3](../LICENSE)。
