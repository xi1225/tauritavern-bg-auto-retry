# TauriTavern 后台防断自动重试助手 (`tauritavern-bg-auto-retry`)

专为 **TauriTavern（Android 移动端 / 桌面端）** 与 **标准 SillyTavern** 设计的原生零依赖自动重试扩展。解决手机切后台生成回复时，因 API 502/503/429、网络波动、安全审查、空回或 Android WebView 冻结导致的生成中断问题。

---

## 为什么普通酒馆重试插件在 TauriTavern 手机后台会失效？

很多在电脑端或 Termux 酒馆上可用的重试插件，装到 Android 版 TauriTavern 后经常“毫无反应”或切后台就卡死，根源来自三个底层机制：

1. **TauriTavern 没有 Node.js 服务端插件环境**
   TauriTavern 用原生 **Rust（Tauri v2）** 完全替代了 SillyTavern 的 Node.js/Express 后端，明确不支持 `plugins/` 目录下的服务端插件；同时在 `mobile-safe` 模式下，酒馆助手（JS-Slash-Runner）的卡片沙盒 iframe 会被积极挂起，因此**原生第三方面板前端扩展**才是可靠方案。
2. **TauriTavern 正常对话报错默认返回 HTTP `200` 合成 `[API 错误]`**
   在正常对话（非 `quiet` 请求）中，当 Rust 后端遇到上游 502/503/429、超时或断网时，TauriTavern **不会**向 `window.fetch` 抛出 HTTP 502 状态码，而是返回 **HTTP `200`** 的合成助手消息/SSE 分片（包含 `tauritavern-error-*` ID 与本地化文本 `[API 错误]` / `[API Error]` / `[API 錯誤]` / `[Ошибка API]`）。只检查 `!res.ok` 或监听 `toastr.error` 的传统插件会完全漏拦。
3. **Android Chromium WebView 切后台 1 分钟即冻结 JS**
   自 Chromium M143 起，Android WebView 在页面隐藏且无媒体播放 **1 分钟** 后就会冻结整页任务队列（`setTimeout`、Promise、新 `fetch` 全部暂停）。即便 TauriTavern 的 Android 前台服务（`AiGenerationForegroundService`）保住了 App 进程和正在运行的 Rust 连接，只要第一次请求失败，已被冻结的 WebView JS 也无法发起第二次重试。

---

## 核心特性

- **双层防护，零污染聊天记录**
  - **外层 `window.fetch` 首 Token 零延迟流式拦截**：严格挂载在 TauriTavern `patchedFetch` 外层。对于 SSE 流式输出，**仅缓冲到首个有效可见正文 Token**即刻切换零延迟直通（彻底告别老插件读取整段流导致无法流式打字的问题）；首 Token 之前发生异常则静默重试，不会写入残缺报错消息或产生垃圾滑动（Swipe）。
  - **切回前台自动补偿恢复**：监听 `visibilitychange` / `focus` / `pageshow` 与酒馆生成事件；即便在未开启音频保活或遭遇极端系统挂起的情况下，切回 App 的瞬间即可识别未完成的异常/空回/`[API 错误]`并自动补救。
- **移动端生成期内存静音保活**
  - 完全在 JS 内存中管理 `AudioContext` / `Audio`（绝不依赖 `#extensions_settings` DOM 节点，避免抽屉关闭后被 TauriTavern 面板运行时卸载），仅在生成与重试期间按需激活、生成结束即刻释放，对抗 Chromium 1 分钟冻结；同步支持 Screen Wake Lock。
- **全场景异常精准分类（智能防误杀）**
  - **自动重试**：HTTP `408 / 429`（非欠费限流）/ `500 / 502 / 503 / 504 / 520–524 / 529`、网络断开、首 Token 超时、流中途停滞、TauriTavern HTTP 200 合成 `[API 错误]`、安全审查/内容过滤（Gemini `SAFETY`/`PROHIBITED_CONTENT`/`RECITATION`/`promptFeedback.blockReason`、OpenAI `content_filter`、Claude `refusal` 等）、空回复、**仅思考无正文（Reasoning-Only）**，以及可选的短文本自定义拒答正则。
  - **快速失败**：明确识别 `401 / 402 / 403 / 404 / 413 / 422`、API Key 无效、余额/配额耗尽、上下文超长等不可重试错误，不浪费重试次数；点击酒馆「停止生成」按钮会通过联动 `AbortSignal` 立即终止当前请求与等待倒计时。
- **附带可选 Cloudflare Worker 零 WebView 依赖反代**
  - 边切后台听歌边等回复、不想启用静音保活的用户，可 3 分钟免费部署 `optional-proxy/cloudflare-worker.js`，让重试逻辑完全脱离手机 WebView 运行。
- **零外部依赖，双端兼容**
  - 纯 ES2020 模块，同时兼容 **TauriTavern（Android / 桌面端）** 与 **标准 SillyTavern**。

---

## 安装方法

### 方式一：一键 Git URL 安装（推荐）

1. 打开 **TauriTavern** 或 **SillyTavern**，进入顶部 **扩展（Extensions）** 面板。
2. 点击 **安装扩展（Install Extension）**。
3. 粘贴本仓库的公开 `https://` 根地址（`https://github.com/xi1225/tauritavern-bg-auto-retry`），点击确认安装。
4. 安装完成后刷新页面或重启应用，即可在扩展面板中看到 **「后台防断自动重试」** 折叠卡片。

> **TauriTavern 提示**：内置 `gitoxide` 安装器仅支持匿名公开的 `http(s)` 仓库根地址，请勿粘贴带 `/tree/main` 后缀或 SSH 格式的链接。

### 方式二：手动放置文件夹

将本项目完整文件夹（确保根目录包含 `manifest.json`、`index.js`、`style.css`、`src/`）复制到以下目录之一，然后重启应用：

| 运行环境 | 推荐安装路径 |
| --- | --- |
| **TauriTavern（用户本地优先）** | `data/default-user/extensions/tauritavern-bg-auto-retry/` |
| **TauriTavern（全局扩展）** | `data/extensions/third-party/tauritavern-bg-auto-retry/` |
| **标准 SillyTavern** | `public/scripts/extensions/third-party/tauritavern-bg-auto-retry/` |

---

## Gemini + Playground (PG) 反代专项适配（全面支持 Gemini 2.5 / 3 / 4）

针对国内酒馆玩家高频使用的 **Google Gemini 官方接口（AI Studio / Vertex AI，完整适配最新 Gemini 4 `Argon` / `Neon` / `Hydrogen` 与 Gemini 2.5 / 3，全程零硬编码模型名）** 以及各类 **Playground 浏览器反代 / 中转渠道**（如 `AIstudioProxyAPI`、`AIStudioBuildProxy`、`gemini-balance`、`gcli2api`、`one-api` / `new-api`、HuggingFace Spaces / Deno / Playwright / Camoufox 反代等），本插件与可选 Cloudflare Worker 均已开箱内置专项识别与退避逻辑：

| 常见 PG / Gemini 故障类型 | 传统插件表现 | 本插件处理方式 |
| --- | --- | --- |
| **Gemini 429 `RESOURCE_EXHAUSTED` / Gemini 4 容量过载** | 误判为“账号欠费”直接放弃重试，或 0.6s 内盲目撞墙 | 精准区分每分钟 RPM/TPM 与容量高峰限流（`MODEL_CAPACITY_EXHAUSTED`、`No capacity available`、`This model is currently experiencing high demand`、`Resource has been exhausted`、`PerMinute`、`Please retry in Xs`、`retryDelay`、`model is overloaded`）与真实零额度/欠费（`limit: 0` 无等待提示或 OpenAI 欠费）；**自动解析报错正文中的 `Please retry in Xs` / `"retryDelay"` 秒数精准退避** |
| **AI Studio 浏览器反代 HTTP 200 报错横幅** | 后端以 HTTP 200 输出 `An internal error has occurred.`、`Something went wrong.`、`This model is currently experiencing high demand`、`Service unavailable`、`[Proxy Error]` 等，被当成正常回复写入聊天 | 默认开启 **`retryProxyInlineErrors`**，对去除思考标签后 **≤ 320 字** 的首尾锚定报错横幅精准拦截并重试（绝不误杀长篇角色扮演正文；若内含 401/Key 无效等硬错误仍会快速失败） |
| **Gemini 2.5 / 3 / 4 思考流、`thoughtSignature` 仅签名分片与仅思考无正文** | 首字收到 `<think>` 就以为正文已出；或只收到 `thoughtSignature` 签名分片导致首 Token 超时误杀 / 当成有效空回 | 流式首 Token 闸门自动识别 `<think>` / `<thought>` / `<thinking>` / `<reasoning>`、OpenAI 兼容 `delta.thinking` / `delta.thought` / `reasoning_details` 与 Gemini 原生 `thoughtSignature` / `thought_signature` 仅签名分片——思考及签名传输期自动刷新超时并保持闸门不误放行；若流结束仍无正文，自动按 `reasoning_only` / 空回重试 |
| **Gemini 2.5 / 3 / 4 / Vertex 审查与异常 `finishReason`** | 只认旧版 `SAFETY`，漏拦新版截断码 | 完整覆盖 `PROHIBITED_CONTENT`、`MODEL_ARMOR`、`JAILBREAK`、`IMAGE_PROHIBITED_CONTENT`、`IMAGE_RECITATION`、`MALFORMED_FUNCTION_CALL`、`UNEXPECTED_TOOL_CALL`、`TOO_MANY_TOOL_CALLS`、`NO_IMAGE`、`LANGUAGE`、`MISSING_THOUGHT_SIGNATURE` 等，自动忽略无害的 `BLOCK_REASON_UNSPECIFIED` / `NONE`（且不误判 Gemini 4 长输出 `CONTINUATION`） |
| **Cloudflare / HF Spaces / Deno HTML 502/503 错误页与截断 JSON** | HTTP 200 返回 HTML 错误页或半截 JSON，被当成正文或卡死 | 自动识别 `text/html` / `<!doctype html>` / `<html` 错误页与以 `{`/`[` 开头的截断 JSON，立即归类重试 |
| **Gemini 数组格式报错包 & 非标准 PG JSON** | 无法解析 `[{"error": ...}]`、`[{"candidates": ...}]` 或 `{ success: false }` / `{ status: "error" }` / `{ code: 500 }` | 自动解包数组响应并提取非标准错误字段，同时兼容 snake_case（`finish_reason` / `prompt_feedback`）、未声明 `text/event-stream` 的 SSE 流与 `event: error` 帧 |
| **Playwright / Camoufox 瞬态 HTTP `400` 崩溃** | 见 `400` 一刀切放弃 | 自动放行可恢复的浏览器/反代瞬态 400（如 `page crash`、`target closed`、`browser closed`、`execution context`、`websocket`、`navigation timeout`、`MODEL_CAPACITY_EXHAUSTED`、`PROXY_GENERATION_DISABLED`、`model_armor` 等），同时继续快速失败真正的参数/鉴权错误 |

### PG / Gemini（含 Gemini 4 Argon / Neon / Hydrogen）用户推荐设置

- **默认即开箱即用**：已针对 Gemini 429 等待周期与长思考模型，将默认 `maxDelayMs` 调整为 **`15000` ms**、`streamFirstTokenTimeoutMs` 调整为 **`60000` ms**，并默认开启 **`retryProxyInlineErrors`**、**`retryReasoningOnly`** 与 **`retrySafetyBlocks`**。
- **高频限流 / Gemini 4 重度思考模型**：如使用 **Gemini 4（Argon / Neon / Hydrogen）** 或 2.5/3 Pro 深度思考，或叠加上游 Cloudflare Worker 重试，建议将 `maxRetries` 设为 `5–6`、`maxDelayMs` 设为 `15000–25000`、`streamFirstTokenTimeoutMs` 设为 `60000–90000`。
- **反复触发「仅思考无正文（`reasoning_only`）」排查建议**：在 Gemini 4 等重度思考模型上，如果连续多次重试仍只输出思考过程而无正文，通常是单次输出额度全部耗尽在思考链上（`MAX_TOKENS`），建议在酒馆预设中**适当调高 `max_tokens`（最大回复长度）**或**调低 `thinking_level` / 思考预算**。
- **切后台挂机抽卡 / 写长文**：按下方「手机后台稳定重试必做 3 步」开启 TauriTavern「生成通知」+ 电池无限制 + 静音保活（或搭配下方 Cloudflare Worker 零 WebView 反代）。

---

## 手机后台稳定重试必做 3 步设置（重点！）

在 Android 上使用 TauriTavern 时，请务必完成以下 3 步配置，否则系统省电策略或 WebView 冻结仍会打断后台重试：

### 第 1 步：在 TauriTavern 设置中开启「生成通知」
- 打开 **TauriTavern 设置 → 通知 / 生成通知**，确保将其设为 **开启**（非关闭状态）。
- **原因**：TauriTavern 仅在开启「生成通知」时，才会启动 Android 原生前台服务 `AiGenerationForegroundService`（状态栏常驻生成通知），防止切换 App 后系统直接杀掉进程与 Rust 网络连接。

### 第 2 步：将系统电池策略设为「无限制」并锁定后台卡片
- 打开手机 **系统设置 → 应用管理 → TauriTavern → 电池 / 耗电管理**：
  - 将策略改为 **「无限制」**（不同品牌可能称作「允许后台高耗电」「允许完全后台行为」「取消电池优化」）。
  - 如有「自启动 / 关联启动」或「后台弹出/休眠白名单」，建议一并允许。
- 呼出手机多任务视图，下拉或点击 TauriTavern 卡片右上角 **「锁定」**（小锁图标），防止一键清理内存时被误杀。

### 第 3 步：在本插件面板保持「生成期静音保活」开启
- 展开扩展面板中的本插件设置，确认 **「生成期静音保活（防 WebView 冻结）」** 处于开启状态。
- 首次使用时，可点击面板中的 **「测试静音保活解锁」** 按钮（或直接点击一次正常发送消息触发用户手势），确认上方自检卡片显示音频已解锁。

> **边玩边听歌用户的替代方案**：开启静音保活可能会在生成回复期间短暂抢占 Android 音频焦点（导致音乐 App 暂停）。如果你习惯切后台听歌且经常离开超过 1 分钟，可以**关闭本插件的「生成期静音保活」**，并改用下方 **「可选方案：部署 Cloudflare Worker 重试反代」**。

### 三种后台运行策略对比

| 方案组合 | 后台 `< 1 分钟` 自动重试 | 后台 `> 1 分钟` 自动重试 | 是否影响后台听歌 | 额外配置 |
| --- | :---: | :---: | :---: | --- |
| **纯插件 + 开启静音保活**（默认推荐） | 支持 | 支持 | 生成期可能短暂暂停音乐 | 仅需完成上述 3 步 |
| **纯插件 + 关闭静音保活** | 支持 | 切回前台瞬间自动补偿重试 | 不影响 | 零额外配置 |
| **纯插件（关保活）+ Cloudflare Worker 反代** | 支持 | **100% 脱离 WebView 持续重试** | **完全不影响** | 3 分钟免费部署 Worker |

---

## 配置项详解表

所有设置均保存在 `extensionSettings['tt-bg-auto-retry']` 中，支持在移动端面板实时调整或一键恢复默认。

| 配置项（面板名称） | 参数键名 | 默认值 | 允许范围 | 作用说明与移动端推荐值 |
| --- | --- | --- | --- | --- |
| 总开关 | `enabled` | `true` | 开关 | 启用/停用整个自动重试插件 |
| 最大重试次数 | `maxRetries` | `5` | `0–20` | 单次生成的最大重试上限（移动端建议 `4–6`） |
| 首次重试延迟 (ms) | `firstRetryDelayMs` | `600` | `0–60000` | 第 1 次重试前的短等待。**默认 600ms 专为 TauriTavern 优化**，尽量缩短两次请求空窗，降低 `AiGenerationForegroundService` 退出后被系统杀进程的风险 |
| 基础退避延迟 (ms) | `baseDelayMs` | `1500` | `0–60000` | 第 2 次及之后重试的指数退避基数（叠加随机抖动，并优先遵守上游 `Retry-After`） |
| 最大退避延迟 (ms) | `maxDelayMs` | `15000` | `0–60000` | 单次重试等待上限（默认 `15000ms`，自动覆盖常见 Gemini 429 `Please retry in Xs` 等待窗口） |
| 首 Token 超时 (ms) | `streamFirstTokenTimeoutMs` | `60000` | `5000–300000` | 流式请求发出后等待首个可见/思考分片的超时时间（默认 `60000ms`，兼容 Gemini 长思考与云端反代重试；超慢模型可调至 `90000`） |
| 流中途空闲超时 (ms) | `streamIdleTimeoutMs` | `30000` | `5000–300000` | 流式输出开始后连续无数据到达的卡死判定阈值 |
| 重试 HTTP 错误 | `retryHttpErrors` | `true` | 开关 | 重试 `408/429(含 Gemini RPM/TPM)/500/502/503/504/520–524/529` 与反代瞬态 `400`；自动跳过 `401/403/404/413/422` 与欠费错误 |
| 重试网络与流中断 | `retryNetworkErrors` | `true` | 开关 | 重试 `Failed to fetch`、断网、连接重置与中途断流 |
| 拦截 TauriTavern `[API 错误]` | `retryTauriApiError` | `true` | 开关 | **TauriTavern 必开**：识别 HTTP 200 合成的 `tauritavern-error-*` 与 `[API 错误]`/`[API Error]`（内部若为 401 Key 错误等仍会快速失败） |
| 拦截 PG/反代内嵌报错 | `retryProxyInlineErrors` | `true` | 开关 | **PG/Gemini 反代必开**：拦截 AI Studio 内部错误/过载横幅、反代 HTTP 200 内嵌报错文本与 HTML 错误页（短文本 ≤320 字锚定，防误杀正文） |
| 重试安全审查/拦截 | `retrySafetyBlocks` | `true` | 开关 | 重试 Gemini `SAFETY`/`PROHIBITED_CONTENT`/`MODEL_ARMOR`/`MALFORMED_FUNCTION_CALL`/`blockReason`、OpenAI `content_filter`、Claude `refusal` 等 |
| 重试空回复 | `retryEmptyReplies` | `true` | 开关 | 当返回体无任何可见正文且无工具调用/图片载荷时自动重试 |
| 重试仅思考无正文 | `retryReasoningOnly` | `true` | 开关 | 针对 DeepSeek/Gemini/Claude 思考模型（含内联 `<think>`/`<thought>` 标签）：若只输出了思考过程而正文为空，自动重试 |
| 自定义拒答正则开关 | `retryCustomRefusalRegex` | `false` | 开关 | 开启后，对短回复额外匹配下方拒答关键词正则（默认关闭以防角色扮演误判） |
| 自定义拒答正则 | `customRefusalPatterns` | `I cannot fulfill\|I am unable to comply\|as an AI language model\|违反.*安全政策\|无法满足该请求` | 正则字符串 | 仅在开启上方开关时生效，支持用 `\|` 分隔多个正则 |
| 拒答检测最大字符数 | `customRefusalMaxChars` | `240` | `20–2000` | 仅当回复长度不超过此字数时才应用自定义拒答正则，避免误伤长文剧情 |
| 重试静默后台请求 | `retryQuietRequests` | `false` | 开关 | 是否对总结/记忆/插件发起的 `quiet` 请求启用重试（默认关闭，免干扰后台辅助工具） |
| 兜底重试动作模式 | `fallbackAction` | `'regenerate'` | `'regenerate'` / `'swipe'` | 仅在流已输出部分文字后中途中断，或切回前台补偿恢复时生效：`regenerate` 覆盖重生成（不留垃圾楼层），`swipe` 新增一条滑动 |
| 生成期静音保活 | `enableAudioKeepAlive` | `true` | 开关 | 生成/重试期间通过内存极低幅音频防止 Android Chromium 1 分钟后冻结 WebView（听歌用户可关闭并改用下方反代） |
| 屏幕唤醒锁 | `enableWakeLock` | `true` | 开关 | 前台生成期间尝试申请 `navigator.wakeLock` 防止亮屏自动息屏断流 |
| 切回前台自动补偿恢复 | `enableVisibilityRecovery` | `true` | 开关 | 回到前台时自动检查持久化挂起状态与最新消息，发现失败/`[API 错误]`/空回立即自动补发 |
| 显示重试提示弹窗 | `showToasts` | `true` | 开关 | 在重试触发与挽救成功时显示轻量 `toastr` 通知 |
| 调试日志 | `debugLog` | `false` | 开关 | 在浏览器控制台输出详细分类与状态机日志，用于排查问题 |

---

## 可选方案：3 分钟免费部署「云端重试反代」（傻瓜式 4 步）

> **先说前提：这一步不是必做的！**
> - 如果你只装了本插件、开着默认的 **「生成期静音保活」** 已经能稳定后台重试，**直接跳过这一节即可**。
> - 只有当你**想切后台听歌/刷视频（不想被静音保活暂停声音）**，或者手机系统特别激进杀后台时，才需要部署这个免费反代。
> - **一句话原理**：以前是 `手机酒馆 → 你的 PG 反代`；部署后变成 `手机酒馆 → 你的免费 Cloudflare 壳子 → 你的 PG 反代`。遇到 502/503/429/空回/安全审查时，云端壳子会自己帮你重刷，**手机不用醒着也能拿到正常回复**。

### 只需 4 步（全程网页点鼠标，不用装任何软件）

#### 第 1 步：打开 Cloudflare 新建一个免费 Worker
1. 注册并登录 [Cloudflare 官网](https://dash.cloudflare.com/)（完全免费，每天 10 万次请求额度）。
2. 左侧菜单点击 **Workers 和 Pages（Workers & Pages）** → **创建（Create）** → **创建 Worker（Create Worker）**。
3. 随便起个名字（例如 `my-pg-retry`），点右下角 **部署（Deploy）**。

#### 第 2 步：把反代代码复制粘贴进去
1. 点 **编辑代码（Edit code）**。
2. 打开本仓库的 [`optional-proxy/cloudflare-worker.js`](./optional-proxy/cloudflare-worker.js)，**全选复制**里面所有代码。
3. 回到 Cloudflare 编辑器，把原来的示例全删掉，**粘贴进去**，点右上角 **部署（Deploy）**。

#### 第 3 步：只填 1 个环境变量（你的 PG 反代地址）
1. 退出代码页，进入这个 Worker 的 **设置（Settings）→ 变量和机密（Variables and Secrets）** → 点 **添加（Add）**。
2. 类型选 **文本（Text）**，只填下面这一项即可，然后点 **部署（Deploy）** 保存：
   - **变量名称**：`UPSTREAM_BASE_URL`
   - **值**：填你**原来在酒馆里填的 PG 反代地址**（例如 `https://xxx.hf.space` 或 `https://你的反代域名`，**末尾不要加 `/v1` 也不要加斜杠**）
   > 其他变量（如 `MAX_RETRIES` 默认重试 4 次）**全部不用填**，新手先别管。

#### 第 4 步：把酒馆里的 API 地址换成新的 Worker 地址
1. 在 Worker 概览页复制分配给你的网址，长得像 `https://my-pg-retry.你的用户名.workers.dev`。
2. 打开手机 **TauriTavern → API 连接设置**：
   - **反代地址 / 自定义端点**：把原来的 PG 反代地址，替换成上面复制的新网址（如果你的 PG 反代原本以 `/v1` 结尾，这里就填 `https://my-pg-retry.你的用户名.workers.dev/v1`）。
   - **API Key、模型名（如 `gemini-4-neon`）**：**全部保持原样不用改**！
3. 如果你用这套云端反代，就可以在插件设置里把 **「生成期静音保活」关掉**，从此后台随便听歌，报错照样自动重试。

<details>
<summary>进阶选项（可选，普通用户无需展开：改重试次数 / 多渠道切换 / CLI 部署）</summary>

- **自定义默认重试次数**：在 Worker 环境变量里加一项 `MAX_RETRIES`，值填 `1`～`10`（默认 `4`）。
- **一个 Worker 代理多个反代地址**：在 Worker 环境变量里新增 Secret `PROXY_ACCESS_TOKEN`（自定义密码），然后在酒馆「自定义请求头」填 `X-Proxy-Token: 你的密码` 和 `X-Target-Base-Url: https://目标反代域名`。
- **单次覆盖重试次数**：请求头加 `X-Max-Retries: 6`。
- **国内直连提示**：部分地区直连 `*.workers.dev` 可能需要开梯子，或在 Cloudflare Worker 里绑定一个自己的域名（Settings → Domains & Routes）。
- **Wrangler CLI 部署**：
  ```bash
  wrangler init tt-retry-proxy
  cp optional-proxy/cloudflare-worker.js tt-retry-proxy/src/index.js
  cd tt-retry-proxy
  wrangler deploy --var UPSTREAM_BASE_URL:https://你的PG反代域名 --var MAX_RETRIES:4
  ```
</details>

---

## 调试与测试

- **运行时调试句柄**：在开发者工具控制台可通过 `window.__TT_BG_AUTO_RETRY__` 查看状态与统计：
  - `window.__TT_BG_AUTO_RETRY__.getStatus()`：查看运行状态、保活租约与配置
  - `window.__TT_BG_AUTO_RETRY__.getStats()`：查看本次会话拦截与挽救统计
  - `window.__TT_BG_AUTO_RETRY__.uninstall()`：临时卸载外层 `fetch` 拦截器
- **本地单元测试**（Node.js 20+，零依赖）：
  ```bash
  npm test
  ```

---

## 致谢与参考

- **[Darkatse/TauriTavern](https://github.com/Darkatse/TauriTavern)**：本插件深入适配了 TauriTavern 的 Rust 后端架构、`window.__TAURITAVERN__` 扩展环境、HTTP 200 合成 `[API 错误]` 响应格式、Android `AiGenerationForegroundService` 生命周期、虚拟列表与设置面板动态卸载机制。
- 感谢以下优秀社区开源项目提供的思路启发，本插件针对它们的已知局限做了面向 TauriTavern 与手机后台场景的重构改进：
  - **[Hikarushmz/fetch-retry](https://github.com/Hikarushmz/fetch-retry)**：改进了其对 `text/event-stream` 调用 `clonedResponse.text()` 导致整段流被缓冲、无法识别 TauriTavern `[API 错误]` 以及 Android 后台 `setTimeout` 冻结的问题。
  - **[juzipimao/ST-API-Retry-Plugin](https://github.com/juzipimao/ST-API-Retry-Plugin)**：改进了其等待完整响应体破坏流式输出、无差别重试 `400/401/403` 及缺乏移动端后台保活与安全拦截识别的局限。
  - **[starlitcode/Lumiverse-Auto-Retry](https://github.com/starlitcode/Lumiverse-Auto-Retry)**：借鉴了其统一重试预算、快速跳过认证/配置错误、仅思考无正文空回识别以及点击停止按钮立即取消重试并重置计数的交互设计。
