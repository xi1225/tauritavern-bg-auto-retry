/**
 * TauriTavern / SillyTavern Mobile Background Auto-Retry Extension
 *
 * Entrypoint:
 * - Installs outer `window.fetch` interceptor immediately on load
 *   (strictly outside TauriTavern's `patchedFetch`).
 * - Wires generation-scoped in-memory silent-audio keep-alive (anti Blink 1-min freeze).
 * - Wires event-based & visibility-resume fallback recovery (`context.chat` only).
 * - Mounts touch-friendly Chinese mobile settings UI in `#extensions_settings`.
 */

import {
    EXTENSION_NAME,
    DEFAULT_SETTINGS,
    getSettings,
    updateSettings,
    resetSettings,
} from './src/config.js';
import {
    inspectRenderedMessage,
    isTauriSyntheticErrorText,
} from './src/error-detector.js';
import { createFetchInterceptor } from './src/fetch-interceptor.js';
import { createBackgroundKeepAlive } from './src/background-keepalive.js';
import { createFallbackRecovery } from './src/fallback-recovery.js';
import { mountSettingsUi } from './src/ui.js';

const MAX_RECENT_LOGS = 20;
const TOAST_MIN_INTERVAL_MS = 1200;

/**
 * Initialize and wire the extension on a given window/global environment.
 * Idempotent: calling twice on the same window returns the existing handle.
 *
 * @param {typeof globalThis} [targetWindow]
 */
export function bootstrapExtension(targetWindow = globalThis) {
    if (targetWindow.__TT_BG_AUTO_RETRY__?.installed) {
        return targetWindow.__TT_BG_AUTO_RETRY__;
    }

    const targetDocument = targetWindow.document ?? null;
    const recentLogs = [];

    let isActive = true;
    let uiHandle = null;
    let uiMounted = false;
    let fallbackRecovery = null;
    let fallbackInstalled = false;
    let manualActionListenerAttached = false;
    let domReadyListener = null;
    const registeredContextListeners = [];
    let lastToastAt = 0;
    let lastToastText = '';

    const runtimeState = {
        phase: 'idle', // 'idle' | 'generating' | 'retrying' | 'recovered'
        attempt: 0,
        maxRetries: DEFAULT_SETTINGS.maxRetries,
        detail: '监听中，等待生成请求',
        rescuedCount: 0,
        activeFetchLeases: 0,
        lastUpdatedAt: Date.now(),
    };

    function resolveContext() {
        try {
            if (typeof targetWindow.SillyTavern?.getContext === 'function') {
                return targetWindow.SillyTavern.getContext();
            }
        } catch {
            // ignore
        }
        return null;
    }

    function getCurrentSettings() {
        const ctx = resolveContext();
        if (ctx) {
            return getSettings(ctx);
        }
        return { ...DEFAULT_SETTINGS };
    }

    const i18nTranslate = (key, fallback) => {
        try {
            return targetWindow.SillyTavern?.i18n?.translate?.(key, fallback) ?? fallback ?? key;
        } catch {
            return fallback ?? key;
        }
    };

    function log(level, message, detail) {
        const settings = getCurrentSettings();
        const entry = {
            timestamp: Date.now(),
            level: level || 'info',
            message: detail ? `${message} (${detail})` : String(message),
        };

        if (level !== 'debug') {
            recentLogs.unshift(entry);
            if (recentLogs.length > MAX_RECENT_LOGS) {
                recentLogs.length = MAX_RECENT_LOGS;
            }
            uiHandle?.appendLog?.(entry);
        }

        if (level === 'error' || level === 'warn' || settings.debugLog) {
            const prefix = `[${EXTENSION_NAME}]`;
            const consoleFn =
                level === 'error'
                    ? console.error
                    : level === 'warn'
                      ? console.warn
                      : console.debug || console.log;
            try {
                if (detail !== undefined) {
                    consoleFn(prefix, message, detail);
                } else {
                    consoleFn(prefix, message);
                }
            } catch {
                // ignore
            }
        }
    }

    function showToast(level, message) {
        const settings = getCurrentSettings();
        if (!settings.showToasts) return;
        const toastr = targetWindow.toastr;
        if (!toastr || typeof toastr[level] !== 'function') return;

        const now = Date.now();
        if (level === 'info' && now - lastToastAt < TOAST_MIN_INTERVAL_MS && message === lastToastText) {
            return;
        }
        if (level === 'info' && now - lastToastAt < 800) {
            return;
        }
        lastToastAt = now;
        lastToastText = message;

        try {
            toastr[level](message, '后台自动重试', {
                preventDuplicates: true,
                timeOut: level === 'warning' ? 4500 : 3000,
            });
        } catch {
            // ignore
        }
    }

    const keepAlive = createBackgroundKeepAlive({
        getSettings: getCurrentSettings,
        log,
        targetWindow,
    });

    function getRuntimeSnapshot() {
        return {
            ...runtimeState,
            keepAlive: keepAlive.getStatus(),
            pendingFallback: fallbackRecovery?.getPendingState?.() ?? null,
        };
    }

    function refreshUi() {
        uiHandle?.refreshStatus?.(getRuntimeSnapshot());
    }

    function setRuntimePhase(patch) {
        Object.assign(runtimeState, patch, { lastUpdatedAt: Date.now() });
        refreshUi();
    }

    function handleLifecycleEvent(arg1, arg2) {
        const type = typeof arg1 === 'string' ? arg1 : (arg1?.type || arg1?.event || '');
        const payload = typeof arg1 === 'string' ? (arg2 || {}) : (arg1 || {});
        const requestId = payload.requestId ?? payload.id ?? 'default';
        const isQuiet = Boolean(payload.isQuiet ?? payload.quiet);
        const leaseId = `fetch-${requestId}`;

        if (type === 'request_start') {
            if (!isQuiet) {
                runtimeState.activeFetchLeases += 1;
                keepAlive.acquire(leaseId);
                setRuntimePhase({
                    phase: 'generating',
                    attempt: 0,
                    detail: '正在监听流式/接口响应…',
                });
            }
            return;
        }

        if (type === 'retry_scheduled') {
            const attempt = Number(payload.attempt ?? 1);
            const maxRetries = Number(payload.maxRetries ?? getCurrentSettings().maxRetries ?? 5);
            const delayMs = Number(payload.delayMs ?? 0);
            const reason = payload.reason || payload.category || '临时错误';
            const msg = `第 ${attempt}/${maxRetries} 次自动重试（${delayMs}ms 后）：${reason}`;

            log('info', msg);
            setRuntimePhase({
                phase: 'retrying',
                attempt,
                maxRetries,
                detail: msg,
            });
            showToast('info', msg);
            return;
        }

        if (type === 'request_success') {
            if (!isQuiet) {
                runtimeState.activeFetchLeases = Math.max(0, runtimeState.activeFetchLeases - 1);
                keepAlive.release(leaseId);
            }
            const retriesUsed = Number(
                payload.retriesUsed ??
                    payload.retries ??
                    (Number(payload.attempt) > 1 ? Number(payload.attempt) - 1 : 0),
            );
            if (retriesUsed > 0) {
                runtimeState.rescuedCount += 1;
                const msg = `自动重试成功（共重试 ${retriesUsed} 次，累计挽救 ${runtimeState.rescuedCount} 次）`;
                log('info', msg);
                setRuntimePhase({
                    phase: 'recovered',
                    attempt: 0,
                    detail: msg,
                });
                showToast('success', msg);
            } else if (!isQuiet && runtimeState.activeFetchLeases === 0) {
                setRuntimePhase({
                    phase: 'idle',
                    attempt: 0,
                    detail: '上次请求正常完成',
                });
            }
            return;
        }

        if (type === 'request_failed') {
            if (!isQuiet) {
                runtimeState.activeFetchLeases = Math.max(0, runtimeState.activeFetchLeases - 1);
                keepAlive.release(leaseId);
            }
            const reason = payload.reason || payload.category || '请求失败';
            const retryableExhausted = Boolean(
                payload.retryableExhausted ??
                    (payload.exhausted && payload.retryable !== false),
            );
            log('warn', `请求最终失败：${reason}`);

            if (retryableExhausted) {
                fallbackRecovery?.notifyFetchExhausted?.({
                    category: payload.category || 'fetch_exhausted',
                    reason,
                    retryable: true,
                    attemptsUsed: Number(payload.attemptsUsed ?? payload.retriesUsed ?? payload.attempt ?? 0),
                });
                showToast('warning', `自动重试已达上限：${reason}`);
            }

            setRuntimePhase({
                phase: 'idle',
                attempt: 0,
                detail: `请求失败：${reason}`,
            });
            return;
        }

        if (type === 'request_aborted') {
            if (!isQuiet) {
                runtimeState.activeFetchLeases = Math.max(0, runtimeState.activeFetchLeases - 1);
                keepAlive.release(leaseId);
            }
            log('info', '请求已取消（用户停止生成）');
            setRuntimePhase({
                phase: 'idle',
                attempt: 0,
                detail: '已停止生成',
            });
        }
    }

    const fetchInterceptor = createFetchInterceptor({
        getSettings: getCurrentSettings,
        i18nTranslate,
        onLifecycleEvent: handleLifecycleEvent,
        onMidStreamFailure: (info) => {
            const reason = info?.reason || info?.category || '流式中途中断';
            log('warn', `流式输出中途异常，交由兜底恢复：${reason}`);
            fallbackRecovery?.notifyMidStreamFailure?.(info);
        },
        targetWindow,
    });

    // Install outer fetch wrapper IMMEDIATELY on module load so it wraps TauriTavern's patchedFetch
    fetchInterceptor.install();
    keepAlive.primeFromUserGesture();

    const onManualUserActionClick = (event) => {
        const el = event?.target?.closest?.('#send_but, #option_regenerate, .swipe_right, .mes_regenerate');
        if (!el) return;
        keepAlive.primeFromUserGesture();
        fallbackRecovery?.notifyUserManualAction?.();
    };

    function attachManualActionListener() {
        if (manualActionListenerAttached || !targetDocument) return;
        targetDocument.addEventListener('click', onManualUserActionClick, { passive: true, capture: true });
        manualActionListenerAttached = true;
    }

    function ensureFallbackInstalled(ctx) {
        if (!isActive || fallbackInstalled || !ctx) return;
        fallbackRecovery = createFallbackRecovery({
            context: ctx,
            getSettings: getCurrentSettings,
            keepAlive,
            log,
            onStatusChange: (status) => {
                if (!status) return;
                if (status.phase === 'retrying') {
                    const msg =
                        status.source === 'visibility'
                            ? `切回前台自动补偿：${status.reason || '重新生成'}`
                            : `兜底重试 (${status.attempt}/${status.maxRetries})：${status.reason || status.category}`;
                    setRuntimePhase({
                        phase: 'retrying',
                        attempt: status.attempt || 1,
                        maxRetries: status.maxRetries ?? getCurrentSettings().maxRetries,
                        detail: msg,
                    });
                    showToast('info', msg);
                } else if (status.phase === 'recovered') {
                    runtimeState.rescuedCount += 1;
                    const msg = `兜底恢复成功（累计挽救 ${runtimeState.rescuedCount} 次）`;
                    log('info', msg);
                    setRuntimePhase({
                        phase: 'recovered',
                        attempt: 0,
                        detail: msg,
                    });
                    showToast('success', msg);
                } else if (status.phase === 'generating') {
                    setRuntimePhase({
                        phase: 'generating',
                        detail: '正在生成中（后台防冻结保护已就绪）',
                    });
                } else {
                    setRuntimePhase({
                        phase: 'idle',
                        attempt: 0,
                        detail: status.reason === 'user_stopped' ? '用户已停止生成' : '监听中，等待生成请求',
                    });
                }
            },
            i18nTranslate,
            targetWindow,
            targetDocument,
        });
        fallbackRecovery.install();
        fallbackInstalled = true;
    }

    function ensureUiMounted(ctx) {
        if (!isActive || uiMounted || !targetDocument) return;
        const container =
            targetDocument.getElementById('extensions_settings') ||
            targetDocument.getElementById('extensions_settings2');
        if (!container) return;

        uiHandle = mountSettingsUi({
            context: ctx,
            getSettings: getCurrentSettings,
            updateSettings: (patch) => {
                const liveCtx = resolveContext() || ctx;
                const updated = liveCtx ? updateSettings(liveCtx, patch) : { ...DEFAULT_SETTINGS, ...patch };
                if (updated.enableAudioKeepAlive === false) {
                    keepAlive.releaseAll();
                } else {
                    keepAlive.primeFromUserGesture();
                }
                refreshUi();
                return updated;
            },
            resetSettings: () => {
                const liveCtx = resolveContext() || ctx;
                const reset = liveCtx ? resetSettings(liveCtx) : { ...DEFAULT_SETTINGS };
                refreshUi();
                return reset;
            },
            getRuntimeState: getRuntimeSnapshot,
            onTestKeepAlive: async () => {
                const result = await keepAlive.testAudioUnlock();
                log(result.ok ? 'info' : 'warn', result.message);
                refreshUi();
                return result;
            },
            onClearLog: () => {
                recentLogs.length = 0;
            },
            targetWindow,
            targetDocument,
        });

        // Replay any early logs recorded before UI mount
        for (let i = recentLogs.length - 1; i >= 0; i -= 1) {
            uiHandle?.appendLog?.(recentLogs[i]);
        }

        uiMounted = true;
        refreshUi();
    }

    function bootOnReady() {
        if (!isActive) return;
        const ctx = resolveContext();
        if (ctx) {
            getSettings(ctx);
            ensureFallbackInstalled(ctx);

            const es = ctx.eventSource;
            const et = ctx.event_types || {};
            if (es && typeof es.on === 'function' && registeredContextListeners.length === 0) {
                const settingsLoadedEvent = et.EXTENSION_SETTINGS_LOADED || 'extension_settings_loaded';
                const appReadyEvent = et.APP_READY || 'app_ready';

                const onSettingsLoaded = () => {
                    if (!isActive) return;
                    getSettings(ctx);
                    uiHandle?.syncControlsFromSettings?.();
                    refreshUi();
                };
                const onAppReady = () => {
                    if (!isActive) return;
                    ensureFallbackInstalled(ctx);
                    ensureUiMounted(ctx);
                    refreshUi();
                };

                es.on(settingsLoadedEvent, onSettingsLoaded);
                es.on(appReadyEvent, onAppReady);
                registeredContextListeners.push(
                    { es, event: settingsLoadedEvent, fn: onSettingsLoaded },
                    { es, event: appReadyEvent, fn: onAppReady },
                );
            }
        }

        attachManualActionListener();
        ensureUiMounted(ctx);
        refreshUi();
    }

    if (typeof targetWindow.jQuery === 'function') {
        targetWindow.jQuery(() => {
            bootOnReady();
        });
    } else if (targetDocument) {
        if (targetDocument.readyState === 'loading') {
            domReadyListener = () => {
                domReadyListener = null;
                bootOnReady();
            };
            targetDocument.addEventListener('DOMContentLoaded', domReadyListener, { once: true });
        } else {
            bootOnReady();
        }
    }

    function uninstall() {
        if (!isActive) return;
        isActive = false;

        fetchInterceptor.uninstall();
        fallbackRecovery?.uninstall?.();
        keepAlive.destroy();

        for (const { es, event, fn } of registeredContextListeners) {
            if (typeof es?.removeListener === 'function') {
                es.removeListener(event, fn);
            } else if (typeof es?.off === 'function') {
                es.off(event, fn);
            }
        }
        registeredContextListeners.length = 0;

        if (domReadyListener && targetDocument && typeof targetDocument.removeEventListener === 'function') {
            targetDocument.removeEventListener('DOMContentLoaded', domReadyListener);
            domReadyListener = null;
        }

        if (manualActionListenerAttached && targetDocument) {
            targetDocument.removeEventListener('click', onManualUserActionClick, { capture: true });
            manualActionListenerAttached = false;
        }

        const existingPanel = targetDocument?.getElementById?.('tt-bg-auto-retry-settings');
        if (existingPanel && existingPanel.parentNode) {
            existingPanel.parentNode.removeChild(existingPanel);
        }
        uiMounted = false;
        fallbackInstalled = false;
        uiHandle = null;
    }

    const debugHandle = {
        get installed() {
            return isActive;
        },
        extensionName: EXTENSION_NAME,
        getStatus: () => ({
            installed: isActive,
            fetchInterceptorInstalled: fetchInterceptor.isInstalled(),
            fallbackInstalled,
            uiMounted,
            settings: getCurrentSettings(),
            runtime: getRuntimeSnapshot(),
        }),
        getStats: () => ({
            fetch: fetchInterceptor.getStats(),
            rescuedCount: runtimeState.rescuedCount,
            recentLogs: [...recentLogs],
        }),
        inspectRenderedMessage,
        isTauriSyntheticErrorText,
        uninstall,
    };

    targetWindow.__TT_BG_AUTO_RETRY__ = debugHandle;
    return debugHandle;
}

// Auto-bootstrap when running inside a browser / TauriTavern / SillyTavern WebView
if (typeof globalThis.window !== 'undefined' && typeof globalThis.document !== 'undefined') {
    bootstrapExtension(globalThis.window);
}
