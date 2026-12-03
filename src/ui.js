/**
 * Touch-friendly Chinese mobile settings panel for TauriTavern & SillyTavern.
 *
 * IMPORTANT: Never place any <audio> element inside `#extensions_settings` HTML,
 * because TauriTavern's Panel Runtime detaches closed settings drawers from the DOM.
 */

const PANEL_ROOT_ID = 'tt-bg-auto-retry-settings';
const MAX_LOG_ITEMS = 20;

function escapeHtml(str) {
    return String(str ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function formatTime(ts) {
    const d = ts ? new Date(ts) : new Date();
    const pad = (n) => String(n).padStart(2, '0');
    return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function buildPanelHtml() {
    return `
<div class="inline-drawer">
  <div class="inline-drawer-toggle inline-drawer-header tt-retry-header">
    <div class="tt-retry-header-title">
      <b>TauriTavern 后台自动重试</b>
      <span class="tt-retry-header-badge tt-badge-idle" data-tt-header-badge>待机</span>
    </div>
    <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
  </div>

  <div class="inline-drawer-content tt-retry-content">
    <!-- 顶部实时状态栏 -->
    <div class="tt-retry-status-bar">
      <div class="tt-retry-status-main">
        <span class="tt-retry-status-pill tt-badge-idle" data-tt-status-pill>待机</span>
        <span class="tt-retry-status-detail" data-tt-status-detail>准备就绪</span>
      </div>
      <div class="tt-retry-status-metrics">
        <span>本次会话自动挽救：<strong data-tt-rescued-count>0</strong> 次</span>
        <span class="tt-retry-keepalive-chip" data-tt-keepalive-chip>保活：未激活</span>
      </div>
    </div>

    <!-- 手机后台防杀自检卡片 -->
    <div class="tt-retry-card tt-retry-selfcheck">
      <div class="tt-retry-card-title">📱 手机后台防杀自检</div>
      <div class="tt-retry-check-list">
        <div class="tt-retry-check-item" data-tt-check-env>检测运行环境中…</div>
        <div class="tt-retry-check-item" data-tt-check-audio>检测静音保活状态中…</div>
      </div>
      <div class="tt-retry-tips">
        <div class="tt-retry-tips-title">⚡ 手机切后台稳定重试必做 2 步：</div>
        <ol class="tt-retry-tips-list">
          <li>在 <b>TauriTavern 设置</b> 中开启 <b>「生成通知」</b>（拉起 Android 前台服务，防止系统杀进程）</li>
          <li>在手机系统设置中将 TauriTavern 电池策略设为 <b>「无限制 / 允许后台高耗电」</b> 并锁定后台卡片</li>
        </ol>
      </div>
    </div>

    <!-- 核心重试策略 -->
    <div class="tt-retry-card">
      <div class="tt-retry-card-title">⚙️ 核心重试策略</div>

      <label class="tt-retry-toggle-row">
        <span class="tt-retry-toggle-label">
          <b>启用后台自动重试</b>
          <small>拦截网络/接口报错、安全审查与空回，并自动重试</small>
        </span>
        <input type="checkbox" data-tt-setting="enabled" />
      </label>

      <div class="tt-retry-grid">
        <label class="tt-retry-field">
          <span>最大重试次数 (0-20)</span>
          <input type="number" min="0" max="20" step="1" inputmode="numeric" data-tt-setting="maxRetries" />
        </label>

        <label class="tt-retry-field">
          <span>首次重试延迟 (ms)</span>
          <input type="number" min="0" max="60000" step="100" inputmode="numeric" data-tt-setting="firstRetryDelayMs" />
          <small>默认 600ms，防 Android 前台服务间隙断开</small>
        </label>

        <label class="tt-retry-field">
          <span>基础退避间隔 (ms)</span>
          <input type="number" min="0" max="60000" step="100" inputmode="numeric" data-tt-setting="baseDelayMs" />
        </label>

        <label class="tt-retry-field">
          <span>最大退避间隔 (ms)</span>
          <input type="number" min="0" max="60000" step="500" inputmode="numeric" data-tt-setting="maxDelayMs" />
          <small>默认 15000ms，自动适配 Gemini 429 等待秒数</small>
        </label>

        <label class="tt-retry-field">
          <span>首 Token 超时 (ms)</span>
          <input type="number" min="5000" max="300000" step="1000" inputmode="numeric" data-tt-setting="streamFirstTokenTimeoutMs" />
          <small>默认 60000ms，兼容长思考与云端反代重试</small>
        </label>

        <label class="tt-retry-field">
          <span>流中断空闲超时 (ms)</span>
          <input type="number" min="5000" max="300000" step="1000" inputmode="numeric" data-tt-setting="streamIdleTimeoutMs" />
        </label>
      </div>

      <label class="tt-retry-field tt-retry-field-full">
        <span>兜底重试动作（流中途中断 / 切回前台补偿）</span>
        <select data-tt-setting="fallbackAction">
          <option value="regenerate">覆盖重生成（regenerate，推荐，不产生废楼）</option>
          <option value="swipe">新增滑动回复（swipe，保留原消息）</option>
        </select>
      </label>
    </div>

    <!-- 错误检测开关 -->
    <div class="tt-retry-card">
      <div class="tt-retry-card-title">🛡️ 错误与空回检测</div>

      <label class="tt-retry-toggle-row">
        <span class="tt-retry-toggle-label">
          <b>HTTP 临时错误</b>
          <small>500 / 502 / 503 / 504 / 429 限流 / 520-524 / 529（自动跳过 401/403 密钥错误）</small>
        </span>
        <input type="checkbox" data-tt-setting="retryHttpErrors" />
      </label>

      <label class="tt-retry-toggle-row">
        <span class="tt-retry-toggle-label">
          <b>网络断开 / 流式中断</b>
          <small>拦截 Failed to fetch、连接重置、首 Token 或流中断超时</small>
        </span>
        <input type="checkbox" data-tt-setting="retryNetworkErrors" />
      </label>

      <label class="tt-retry-toggle-row">
        <span class="tt-retry-toggle-label">
          <b>TauriTavern [API 错误] 拦截</b>
          <small>专治 TauriTavern 正常对话报错返回 HTTP 200 合成错误消息</small>
        </span>
        <input type="checkbox" data-tt-setting="retryTauriApiError" />
      </label>

      <label class="tt-retry-toggle-row">
        <span class="tt-retry-toggle-label">
          <b>拦截 PG/反代内嵌报错（AI Studio 内部错误/过载横幅等）</b>
          <small>识别浏览器/Playground 反代返回的 HTTP 200 报错横幅与 HTML 错误页（短文本锚定防误杀）</small>
        </span>
        <input type="checkbox" data-tt-setting="retryProxyInlineErrors" />
      </label>

      <label class="tt-retry-toggle-row">
        <span class="tt-retry-toggle-label">
          <b>安全审查 / 内容过滤</b>
          <small>拦截 SAFETY / PROHIBITED_CONTENT / MODEL_ARMOR / content_filter / refusal 等</small>
        </span>
        <input type="checkbox" data-tt-setting="retrySafetyBlocks" />
      </label>

      <label class="tt-retry-toggle-row">
        <span class="tt-retry-toggle-label">
          <b>空白回复 / 占位符 ...</b>
          <small>拦截模型返回空文本或残留占位符</small>
        </span>
        <input type="checkbox" data-tt-setting="retryEmptyReplies" />
      </label>

      <label class="tt-retry-toggle-row">
        <span class="tt-retry-toggle-label">
          <b>仅思考无正文</b>
          <small>拦截只有 reasoning / thought / &lt;think&gt; 思考过程但正文为空的回复</small>
        </span>
        <input type="checkbox" data-tt-setting="retryReasoningOnly" />
      </label>

      <label class="tt-retry-toggle-row">
        <span class="tt-retry-toggle-label">
          <b>重试后台静默请求 (quiet)</b>
          <small>通常保持关闭，避免对总结/世界书等后台小请求重复重试</small>
        </span>
        <input type="checkbox" data-tt-setting="retryQuietRequests" />
      </label>

      <label class="tt-retry-toggle-row">
        <span class="tt-retry-toggle-label">
          <b>自定义拒答正则拦截</b>
          <small>仅在回复长度短于下方保护阈值时触发，避免误杀长正文</small>
        </span>
        <input type="checkbox" data-tt-setting="retryCustomRefusalRegex" />
      </label>

      <div class="tt-retry-subbox" data-tt-custom-regex-box>
        <label class="tt-retry-field tt-retry-field-full">
          <span>拒答正则（多条用 | 分隔，不区分大小写）</span>
          <textarea rows="2" data-tt-setting="customRefusalPatterns"></textarea>
        </label>
        <label class="tt-retry-field tt-retry-field-full">
          <span>最大字符保护阈值 (20-2000)</span>
          <input type="number" min="20" max="2000" step="10" inputmode="numeric" data-tt-setting="customRefusalMaxChars" />
        </label>
      </div>
    </div>

    <!-- 手机后台专项 -->
    <div class="tt-retry-card">
      <div class="tt-retry-card-title">🔋 手机后台保活与提示</div>

      <label class="tt-retry-toggle-row">
        <span class="tt-retry-toggle-label">
          <b>生成期静音保活（防 1 分钟冻结）</b>
          <small>仅在生成/重试期间内存播放不可听静音流，完成后立即停止零耗电；注意：生成期可能短暂暂停后台音乐</small>
        </span>
        <input type="checkbox" data-tt-setting="enableAudioKeepAlive" />
      </label>

      <label class="tt-retry-toggle-row">
        <span class="tt-retry-toggle-label">
          <b>屏幕唤醒锁 (Wake Lock)</b>
          <small>页面位于前台生成时尽量防止自动熄屏</small>
        </span>
        <input type="checkbox" data-tt-setting="enableWakeLock" />
      </label>

      <label class="tt-retry-toggle-row">
        <span class="tt-retry-toggle-label">
          <b>切回前台自动补偿恢复</b>
          <small>若后台仍被系统挂起，切回应用时自动补救失败或未完成回复</small>
        </span>
        <input type="checkbox" data-tt-setting="enableVisibilityRecovery" />
      </label>

      <label class="tt-retry-toggle-row">
        <span class="tt-retry-toggle-label">
          <b>显示重试提示弹窗 (Toast)</b>
          <small>自动重试与挽救成功时显示轻量提示</small>
        </span>
        <input type="checkbox" data-tt-setting="showToasts" />
      </label>

      <label class="tt-retry-toggle-row">
        <span class="tt-retry-toggle-label">
          <b>控制台调试日志</b>
          <small>在开发者控制台输出详细拦截与保活日志</small>
        </span>
        <input type="checkbox" data-tt-setting="debugLog" />
      </label>
    </div>

    <!-- 操作按钮 -->
    <div class="tt-retry-actions">
      <button type="button" class="menu_button tt-retry-btn tt-retry-btn-primary" data-tt-action="test-keepalive">
        🔊 测试静音保活解锁
      </button>
      <button type="button" class="menu_button tt-retry-btn" data-tt-action="clear-log">
        🗑️ 清空日志
      </button>
      <button type="button" class="menu_button tt-retry-btn tt-retry-btn-danger" data-tt-action="reset-settings">
        ↺ 恢复默认设置
      </button>
    </div>
    <div class="tt-retry-action-feedback" data-tt-action-feedback hidden></div>

    <!-- 可折叠近期重试日志 -->
    <details class="tt-retry-log-details">
      <summary class="tt-retry-log-summary">
        <span>📋 近期重试日志（最近 20 条）</span>
        <span class="tt-retry-log-count" data-tt-log-count>0 条</span>
      </summary>
      <div class="tt-retry-log-list" data-tt-log-list>
        <div class="tt-retry-log-empty">暂无重试记录</div>
      </div>
    </details>
  </div>
</div>
`;
}

/**
 * Mount the extension settings UI inside `#extensions_settings` (or `#extensions_settings2`).
 *
 * @param {object} options
 * @param {object} options.context
 * @param {() => object} options.getSettings
 * @param {(patch: object) => object} options.updateSettings
 * @param {() => object} options.resetSettings
 * @param {() => object} [options.getRuntimeState]
 * @param {() => Promise<object>} [options.onTestKeepAlive]
 * @param {() => void} [options.onClearLog]
 * @param {typeof globalThis} [options.targetWindow]
 * @param {Document | null} [options.targetDocument]
 */
export function mountSettingsUi({
    context,
    getSettings,
    updateSettings,
    resetSettings,
    getRuntimeState,
    onTestKeepAlive,
    onClearLog,
    targetWindow = globalThis,
    targetDocument = targetWindow?.document ?? globalThis.document,
} = {}) {
    const doc = targetDocument ?? null;
    const win = targetWindow || globalThis.window || globalThis;
    const logs = [];

    if (!doc) {
        return {
            refreshStatus() {},
            appendLog(entry) {
                logs.unshift(entry);
                if (logs.length > MAX_LOG_ITEMS) logs.length = MAX_LOG_ITEMS;
            },
        };
    }

    const container =
        doc.getElementById('extensions_settings') ||
        doc.getElementById('extensions_settings2');

    if (!container) {
        return {
            refreshStatus() {},
            appendLog() {},
        };
    }

    // Remove existing mount if re-mounted to keep idempotency
    const existing = doc.getElementById(PANEL_ROOT_ID);
    if (existing && existing.parentNode) {
        existing.parentNode.removeChild(existing);
    }

    const root = doc.createElement('div');
    root.id = PANEL_ROOT_ID;
    root.className = 'tt-retry-panel';
    root.innerHTML = buildPanelHtml();
    container.appendChild(root);

    const headerBadgeEl = root.querySelector('[data-tt-header-badge]');
    const statusPillEl = root.querySelector('[data-tt-status-pill]');
    const statusDetailEl = root.querySelector('[data-tt-status-detail]');
    const rescuedCountEl = root.querySelector('[data-tt-rescued-count]');
    const keepAliveChipEl = root.querySelector('[data-tt-keepalive-chip]');
    const checkEnvEl = root.querySelector('[data-tt-check-env]');
    const checkAudioEl = root.querySelector('[data-tt-check-audio]');
    const customRegexBoxEl = root.querySelector('[data-tt-custom-regex-box]');
    const actionFeedbackEl = root.querySelector('[data-tt-action-feedback]');
    const logCountEl = root.querySelector('[data-tt-log-count]');
    const logListEl = root.querySelector('[data-tt-log-list]');

    function safeGetSettings() {
        try {
            return (typeof getSettings === 'function' ? getSettings() : null) || {};
        } catch {
            return {};
        }
    }

    function safeGetRuntimeState() {
        try {
            return (typeof getRuntimeState === 'function' ? getRuntimeState() : null) || {};
        } catch {
            return {};
        }
    }

    function syncControlsFromSettings() {
        const settings = safeGetSettings();
        const inputs = root.querySelectorAll('[data-tt-setting]');
        for (const input of inputs) {
            const key = input.getAttribute('data-tt-setting');
            if (!key || !(key in settings)) continue;
            const value = settings[key];
            if (input.type === 'checkbox') {
                input.checked = Boolean(value);
            } else {
                input.value = value === undefined || value === null ? '' : String(value);
            }
        }
        if (customRegexBoxEl) {
            customRegexBoxEl.classList.toggle('is-dimmed', !settings.retryCustomRefusalRegex);
        }
    }

    function renderSelfCheck(state) {
        const settings = safeGetSettings();
        const isTauri = Boolean(win?.__TAURITAVERN__);
        const ka = state?.keepAlive || {};

        if (checkEnvEl) {
            checkEnvEl.className = `tt-retry-check-item ${isTauri ? 'is-ok' : 'is-info'}`;
            checkEnvEl.textContent = isTauri
                ? '✅ 运行环境：已识别 TauriTavern（已启用 [API 错误] 专杀拦截）'
                : 'ℹ️ 运行环境：标准 SillyTavern / 浏览器环境（全功能兼容）';
        }

        if (checkAudioEl) {
            if (!settings.enableAudioKeepAlive) {
                checkAudioEl.className = 'tt-retry-check-item is-info';
                checkAudioEl.textContent = '⏸️ 静音保活：已手动关闭（后台超过 1 分钟可能被 WebView 冻结）';
            } else if (ka.audioUnlocked) {
                checkAudioEl.className = 'tt-retry-check-item is-ok';
                checkAudioEl.textContent = ka.audioActive
                    ? '✅ 静音保活：已解锁且正在保活中（防 WebView 冻结）'
                    : '✅ 静音保活：音频已解锁（空闲零耗电，生成时自动激活）';
            } else if (ka.audioSupported === false) {
                checkAudioEl.className = 'tt-retry-check-item is-warn';
                checkAudioEl.textContent = '⚠️ 静音保活：当前 WebView 不支持 Audio API';
            } else {
                checkAudioEl.className = 'tt-retry-check-item is-warn';
                checkAudioEl.textContent = '⚠️ 静音保活：尚未解锁（发送消息或点击下方「测试静音保活解锁」）';
            }
        }
    }

    function refreshStatus(overrideState) {
        const settings = safeGetSettings();
        const state = overrideState || safeGetRuntimeState();
        const ka = state?.keepAlive || {};
        const phase = !settings.enabled ? 'disabled' : (state?.phase || 'idle');
        const rescued = Number(state?.rescuedCount ?? 0);

        let badgeText = '待机';
        let badgeClass = 'tt-badge-idle';
        let detailText = state?.detail || '监听中，等待生成请求';

        if (phase === 'disabled') {
            badgeText = '已停用';
            badgeClass = 'tt-badge-disabled';
            detailText = '自动重试总开关已关闭';
        } else if (phase === 'retrying') {
            const attempt = state?.attempt || 1;
            const max = state?.maxRetries ?? settings.maxRetries ?? 5;
            badgeText = `重试中 ${attempt}/${max}`;
            badgeClass = 'tt-badge-retrying';
            detailText = state?.detail || '正在执行自动重试…';
        } else if (phase === 'generating' || ka.audioActive) {
            badgeText = ka.audioActive ? '保活已激活' : '运行中';
            badgeClass = 'tt-badge-active';
            detailText = state?.detail || '正在监测流式响应与后台状态';
        } else if (phase === 'recovered') {
            badgeText = '已自动挽救';
            badgeClass = 'tt-badge-ok';
            detailText = state?.detail || '刚刚成功挽救了一次异常回复';
        }

        if (headerBadgeEl) {
            headerBadgeEl.textContent = badgeText;
            headerBadgeEl.className = `tt-retry-header-badge ${badgeClass}`;
        }
        if (statusPillEl) {
            statusPillEl.textContent = badgeText;
            statusPillEl.className = `tt-retry-status-pill ${badgeClass}`;
        }
        if (statusDetailEl) {
            statusDetailEl.textContent = detailText;
        }
        if (rescuedCountEl) {
            rescuedCountEl.textContent = String(rescued);
        }
        if (keepAliveChipEl) {
            if (ka.audioActive) {
                keepAliveChipEl.textContent = ka.wakeLockActive
                    ? '保活：静音流 + 唤醒锁运行中'
                    : '保活：静音流运行中';
                keepAliveChipEl.className = 'tt-retry-keepalive-chip is-active';
            } else if (ka.wakeLockActive) {
                keepAliveChipEl.textContent = '保活：唤醒锁运行中';
                keepAliveChipEl.className = 'tt-retry-keepalive-chip is-active';
            } else {
                keepAliveChipEl.textContent = '保活：待机（零耗电）';
                keepAliveChipEl.className = 'tt-retry-keepalive-chip';
            }
        }

        renderSelfCheck(state);
    }

    function renderLogs() {
        if (logCountEl) {
            logCountEl.textContent = `${logs.length} 条`;
        }
        if (!logListEl) return;

        if (logs.length === 0) {
            logListEl.innerHTML = '<div class="tt-retry-log-empty">暂无重试记录</div>';
            return;
        }

        logListEl.innerHTML = logs
            .map((entry) => {
                const level = escapeHtml(entry.level || 'info');
                const time = escapeHtml(formatTime(entry.timestamp));
                const text = escapeHtml(entry.message || '');
                return `<div class="tt-retry-log-item tt-log-${level}"><span class="tt-retry-log-time">${time}</span><span class="tt-retry-log-msg">${text}</span></div>`;
            })
            .join('');
    }

    function appendLog(entry) {
        if (!entry) return;
        const normalized =
            typeof entry === 'string'
                ? { timestamp: Date.now(), level: 'info', message: entry }
                : {
                      timestamp: entry.timestamp || Date.now(),
                      level: entry.level || 'info',
                      message: entry.message || '',
                  };
        logs.unshift(normalized);
        if (logs.length > MAX_LOG_ITEMS) {
            logs.length = MAX_LOG_ITEMS;
        }
        renderLogs();
    }

    function showFeedback(message, isError = false) {
        if (!actionFeedbackEl) return;
        actionFeedbackEl.hidden = false;
        actionFeedbackEl.textContent = message;
        actionFeedbackEl.className = `tt-retry-action-feedback ${isError ? 'is-error' : 'is-ok'}`;
    }

    // Bind setting input changes via delegation on root
    root.addEventListener('change', (event) => {
        const target = event.target;
        if (!target || typeof target.getAttribute !== 'function') return;
        const key = target.getAttribute('data-tt-setting');
        if (!key) return;

        let value;
        if (target.type === 'checkbox') {
            value = Boolean(target.checked);
        } else if (target.type === 'number') {
            const parsed = Number(target.value);
            value = Number.isFinite(parsed) ? parsed : 0;
        } else {
            value = target.value;
        }

        if (typeof updateSettings === 'function') {
            updateSettings({ [key]: value });
        }
        syncControlsFromSettings();
        refreshStatus();
    });

    // Bind action buttons
    root.addEventListener('click', async (event) => {
        const btn = event.target?.closest?.('[data-tt-action]');
        if (!btn) return;
        const action = btn.getAttribute('data-tt-action');

        if (action === 'test-keepalive') {
            btn.disabled = true;
            try {
                if (typeof onTestKeepAlive === 'function') {
                    const res = await onTestKeepAlive();
                    showFeedback(res?.message || (res?.ok ? '静音保活解锁成功' : '解锁失败'), !res?.ok);
                }
            } catch (err) {
                showFeedback(`测试异常：${err?.message || err}`, true);
            } finally {
                btn.disabled = false;
                refreshStatus();
            }
        } else if (action === 'clear-log') {
            logs.length = 0;
            renderLogs();
            if (typeof onClearLog === 'function') onClearLog();
            showFeedback('已清空近期日志');
        } else if (action === 'reset-settings') {
            if (typeof resetSettings === 'function') {
                resetSettings();
            }
            syncControlsFromSettings();
            refreshStatus();
            showFeedback('已恢复为移动端推荐默认设置');
        }
    });

    // Initial sync
    syncControlsFromSettings();
    refreshStatus();
    renderLogs();

    return {
        refreshStatus,
        appendLog,
        syncControlsFromSettings,
        root,
    };
}
