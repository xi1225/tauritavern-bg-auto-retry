/**
 * Fallback recovery & visibility-resume layer for TauriTavern & SillyTavern.
 *
 * Key TauriTavern invariants:
 * - ALWAYS inspect chat messages via `context.chat`, NEVER via DOM `.mes` queries
 *   (TauriTavern uses `@tanstack/virtual` Virtual DOM which unmounts off-screen messages).
 * - Persist pending generation/failure intent in `localStorage` (`tt_bg_auto_retry_pending_v1`)
 *   so that if Android Chromium WebView freezes JS after >1 min in background, returning
 *   to foreground immediately recovers the broken/empty/missing reply.
 */

import { inspectRenderedMessage, isTauriSyntheticErrorText } from './error-detector.js';

export const PENDING_STORAGE_KEY = 'tt_bg_auto_retry_pending_v1';
export const PENDING_EXPIRY_MS = 10 * 60 * 1000; // 10 minutes
const LEASE_GENERATION = 'st-generation';
const LEASE_HANDOFF = 'fallback-handoff';
const HANDOFF_RELEASE_DELAY_MS = 150;

/**
 * Find the latest non-system message in `context.chat`.
 *
 * @param {Array<object>} chat
 * @returns {{ msg: object, index: number } | null}
 */
function getLastNonSystemMessage(chat) {
    if (!Array.isArray(chat) || chat.length === 0) return null;
    for (let i = chat.length - 1; i >= 0; i -= 1) {
        const msg = chat[i];
        if (!msg || msg.is_system) continue;
        return { msg, index: i };
    }
    return null;
}

/**
 * Resolve a stable chat identifier from ST context without relying on DOM.
 *
 * @param {object} context
 * @returns {string}
 */
function getCurrentChatId(context) {
    try {
        if (typeof context?.getCurrentChatId === 'function') {
            const id = context.getCurrentChatId();
            if (id !== undefined && id !== null) return String(id);
        }
    } catch {
        // ignore
    }
    if (context?.chatId !== undefined && context?.chatId !== null) {
        return String(context.chatId);
    }
    if (context?.groupId !== undefined && context?.groupId !== null) {
        return `group:${context.groupId}`;
    }
    if (context?.characterId !== undefined && context?.characterId !== null) {
        return `char:${context.characterId}`;
    }
    return '';
}

/**
 * Create the fallback recovery & visibility-resume controller.
 *
 * @param {object} options
 * @param {object} options.context - SillyTavern.getContext()
 * @param {() => object} options.getSettings
 * @param {object} [options.keepAlive]
 * @param {(level: string, message: string, detail?: any) => void} [options.log]
 * @param {(status: object) => void} [options.onStatusChange]
 * @param {(key: string, fallback?: string) => string} [options.i18nTranslate]
 * @param {typeof globalThis} [options.targetWindow]
 * @param {Document | null} [options.targetDocument]
 */
export function createFallbackRecovery({
    context,
    getSettings,
    keepAlive,
    log = () => {},
    onStatusChange = () => {},
    i18nTranslate,
    targetWindow = globalThis,
    targetDocument = globalThis.document,
} = {}) {
    let installed = false;
    let isGenerating = false;
    let sawGenerationStarted = false;
    let userStopped = false;
    let isTriggeringRetry = false;
    let lastGenType = 'normal';

    let fallbackAttempts = 0;
    let visibilityRescueCount = 0;

    let pendingMidStreamFailure = null;
    let pendingFetchExhausted = null;
    let recentHiddenFailure = null;

    let retryTimer = null;
    let handoffReleaseTimer = null;
    let visibilityDebounceTimer = null;
    let triggerSafetyReleaseTimer = null;

    let inMemoryPending = null;

    const getStorage = () => {
        try {
            // Avoid Node.js 22+ ExperimentalWarning when accessing globalThis.localStorage without browser window
            if (targetWindow === globalThis && typeof globalThis.window === 'undefined') {
                return null;
            }
            const ls = targetWindow?.localStorage;
            if (ls && typeof ls.getItem === 'function' && typeof ls.setItem === 'function') {
                return ls;
            }
            return null;
        } catch {
            return null;
        }
    };

    const isPageHidden = () => {
        try {
            return targetDocument?.visibilityState === 'hidden';
        } catch {
            return false;
        }
    };

    const safeGetSettings = () => {
        try {
            return (typeof getSettings === 'function' ? getSettings() : null) || {};
        } catch {
            return {};
        }
    };

    function clearTimers() {
        if (retryTimer !== null) {
            clearTimeout(retryTimer);
            retryTimer = null;
        }
        if (handoffReleaseTimer !== null) {
            clearTimeout(handoffReleaseTimer);
            handoffReleaseTimer = null;
        }
        if (visibilityDebounceTimer !== null) {
            clearTimeout(visibilityDebounceTimer);
            visibilityDebounceTimer = null;
        }
        if (triggerSafetyReleaseTimer !== null) {
            clearTimeout(triggerSafetyReleaseTimer);
            triggerSafetyReleaseTimer = null;
        }
    }

    function persistPendingState(state) {
        const record = {
            timestamp: Date.now(),
            chatId: getCurrentChatId(context),
            lastMessageIndex: getLastNonSystemMessage(context?.chat)?.index ?? -1,
            reason: '',
            category: 'in_flight',
            attemptsUsed: fallbackAttempts,
            expectedAssistantReply: true,
            ...state,
        };
        inMemoryPending = record;
        const storage = getStorage();
        if (storage) {
            try {
                storage.setItem(PENDING_STORAGE_KEY, JSON.stringify(record));
            } catch {
                // ignore quota/private mode errors
            }
        }
        return record;
    }

    function clearPendingState() {
        inMemoryPending = null;
        const storage = getStorage();
        if (storage) {
            try {
                storage.removeItem(PENDING_STORAGE_KEY);
            } catch {
                // ignore
            }
        }
    }

    function getPendingState() {
        let state = inMemoryPending;
        const storage = getStorage();
        if (storage) {
            try {
                const raw = storage.getItem(PENDING_STORAGE_KEY);
                if (raw) {
                    const parsed = JSON.parse(raw);
                    if (parsed && typeof parsed === 'object') {
                        state = parsed;
                    }
                }
            } catch {
                clearPendingState();
                return null;
            }
        }

        if (!state || typeof state !== 'object') return null;

        const ts = Number(state.timestamp);
        if (!Number.isFinite(ts) || Date.now() - ts > PENDING_EXPIRY_MS) {
            clearPendingState();
            return null;
        }
        return state;
    }

    function computeFallbackDelayMs(attempt, settings) {
        const firstDelay = Math.max(150, Number(settings.firstRetryDelayMs ?? 600));
        const baseDelay = Math.max(200, Number(settings.baseDelayMs ?? 1500));
        const maxDelay = Math.max(baseDelay, Number(settings.maxDelayMs ?? 8000));
        if (attempt <= 1) return firstDelay;
        const exp = Math.min(maxDelay, Math.round(baseDelay * Math.pow(1.6, attempt - 2)));
        return Math.max(150, exp);
    }

    async function triggerRetry(info = {}) {
        const settings = safeGetSettings();
        if (!settings.enabled || userStopped || isGenerating || isTriggeringRetry) {
            return false;
        }

        isTriggeringRetry = true;
        retryTimer = null;
        keepAlive?.acquire?.(LEASE_HANDOFF);

        // Safety timer so LEASE_HANDOFF can never leak if ST fails to emit GENERATION_STARTED
        if (triggerSafetyReleaseTimer !== null) {
            clearTimeout(triggerSafetyReleaseTimer);
        }
        triggerSafetyReleaseTimer = setTimeout(() => {
            triggerSafetyReleaseTimer = null;
            if (!isGenerating) {
                keepAlive?.release?.(LEASE_HANDOFF);
            }
        }, 3000);

        const lastNonSys = getLastNonSystemMessage(context?.chat);
        const hasAssistantLast = Boolean(lastNonSys && !lastNonSys.msg.is_user);
        const action = settings.fallbackAction === 'swipe' ? 'swipe' : 'regenerate';

        log(
            'info',
            `执行兜底自动重试 (${info.fromVisibility ? '切回前台补偿' : `第 ${fallbackAttempts}/${settings.maxRetries} 次`}): ${info.reason || info.category || 'unknown'}`,
        );

        onStatusChange({
            phase: 'retrying',
            source: info.fromVisibility ? 'visibility' : 'fallback',
            attempt: fallbackAttempts,
            maxRetries: settings.maxRetries,
            category: info.category || 'fallback',
            reason: info.reason || '自动重新生成',
        });

        try {
            if (!hasAssistantLast) {
                if (typeof context?.Generate === 'function') {
                    await context.Generate('normal');
                    return true;
                }
                return false;
            }

            if (action === 'swipe') {
                if (typeof context?.swipe?.right === 'function') {
                    await context.swipe.right();
                    return true;
                }
                const swipeBtn = targetDocument?.querySelector?.('#chat .last_mes .swipe_right');
                if (swipeBtn && typeof swipeBtn.click === 'function') {
                    swipeBtn.click();
                    return true;
                }
            }

            if (typeof context?.Generate === 'function') {
                await context.Generate('regenerate');
                return true;
            }
            return false;
        } catch (err) {
            log('warn', '兜底触发重新生成失败', String(err?.message || err));
            keepAlive?.release?.(LEASE_HANDOFF);
            return false;
        } finally {
            isTriggeringRetry = false;
        }
    }

    function scheduleRetry(failureInfo, settings) {
        if (retryTimer !== null) {
            clearTimeout(retryTimer);
            retryTimer = null;
        }

        const delayMs = computeFallbackDelayMs(fallbackAttempts, settings);

        // Hold handoff lease BEFORE releasing generation lease so keep-alive never flickers
        keepAlive?.acquire?.(LEASE_HANDOFF);
        persistPendingState({
            status: 'scheduled',
            reason: failureInfo.reason,
            category: failureInfo.category,
            attemptsUsed: fallbackAttempts,
            expectedAssistantReply: true,
        });

        onStatusChange({
            phase: 'retrying',
            source: 'fallback',
            attempt: fallbackAttempts,
            maxRetries: settings.maxRetries,
            delayMs,
            category: failureInfo.category,
            reason: failureInfo.reason,
        });

        log(
            'info',
            `检测到失败 (${failureInfo.category}: ${failureInfo.reason})，${delayMs}ms 后执行兜底重试 (${fallbackAttempts}/${settings.maxRetries})`,
        );

        retryTimer = setTimeout(() => {
            retryTimer = null;
            triggerRetry(failureInfo);
        }, delayMs);
    }

    function releaseGenerationLeaseDeferred(immediate) {
        if (handoffReleaseTimer !== null) {
            clearTimeout(handoffReleaseTimer);
            handoffReleaseTimer = null;
        }
        if (immediate) {
            keepAlive?.release?.(LEASE_GENERATION);
            return;
        }
        handoffReleaseTimer = setTimeout(() => {
            handoffReleaseTimer = null;
            keepAlive?.release?.(LEASE_GENERATION);
        }, HANDOFF_RELEASE_DELAY_MS);
    }

    function inspectLatestReply(settings) {
        const lastNonSys = getLastNonSystemMessage(context?.chat);
        if (!lastNonSys) {
            return {
                hasAssistantLast: false,
                ok: true,
                retryable: false,
                category: 'empty_chat',
                reason: '',
            };
        }

        if (lastNonSys.msg.is_user) {
            return {
                hasAssistantLast: false,
                ok: false,
                retryable: true,
                category: 'missing_reply',
                reason: '生成结束但未产生助手回复',
            };
        }

        const text = typeof lastNonSys.msg.mes === 'string' ? lastNonSys.msg.mes : '';
        const inspection = inspectRenderedMessage(text, settings, i18nTranslate);
        return {
            hasAssistantLast: true,
            ...inspection,
            isTauriError: isTauriSyntheticErrorText(text, i18nTranslate),
        };
    }

    const onGenerationStarted = (type, _params, dryRun) => {
        const settings = safeGetSettings();
        if (dryRun === true) return;
        if (type === 'quiet' && !settings.retryQuietRequests) return;

        if (retryTimer !== null) {
            clearTimeout(retryTimer);
            retryTimer = null;
        }
        if (handoffReleaseTimer !== null) {
            clearTimeout(handoffReleaseTimer);
            handoffReleaseTimer = null;
        }
        if (triggerSafetyReleaseTimer !== null) {
            clearTimeout(triggerSafetyReleaseTimer);
            triggerSafetyReleaseTimer = null;
        }

        isGenerating = true;
        sawGenerationStarted = true;
        userStopped = false;
        lastGenType = typeof type === 'string' && type ? type : 'normal';
        pendingMidStreamFailure = null;
        pendingFetchExhausted = null;
        recentHiddenFailure = null;

        keepAlive?.acquire?.(LEASE_GENERATION);
        // Safe to release handoff lease now that generation lease is active
        keepAlive?.release?.(LEASE_HANDOFF);

        persistPendingState({
            status: 'in_flight',
            reason: 'generation_in_flight',
            category: 'in_flight',
            attemptsUsed: fallbackAttempts,
            expectedAssistantReply: lastGenType !== 'impersonate',
            genType: lastGenType,
        });

        onStatusChange({
            phase: 'generating',
            fallbackAttempts,
            genType: lastGenType,
        });
    };

    const onGenerationStopped = () => {
        userStopped = true;
        isGenerating = false;
        sawGenerationStarted = false;
        pendingMidStreamFailure = null;
        pendingFetchExhausted = null;
        recentHiddenFailure = null;
        fallbackAttempts = 0;
        visibilityRescueCount = 0;

        clearTimers();
        clearPendingState();
        keepAlive?.release?.(LEASE_GENERATION);
        keepAlive?.release?.(LEASE_HANDOFF);

        log('info', '检测到用户主动停止生成，已取消所有待执行重试');
        onStatusChange({
            phase: 'idle',
            reason: 'user_stopped',
            fallbackAttempts: 0,
        });
    };

    const onGenerationEnded = () => {
        const wasTracked = sawGenerationStarted;
        isGenerating = false;
        sawGenerationStarted = false;

        const settings = safeGetSettings();
        const midStream = pendingMidStreamFailure;
        const fetchExhausted = pendingFetchExhausted;
        pendingMidStreamFailure = null;
        pendingFetchExhausted = null;

        if (userStopped || !settings.enabled || !wasTracked || lastGenType === 'impersonate') {
            if (userStopped) {
                clearPendingState();
            }
            releaseGenerationLeaseDeferred(true);
            keepAlive?.release?.(LEASE_HANDOFF);
            onStatusChange({ phase: 'idle', fallbackAttempts });
            return;
        }

        const inspection = inspectLatestReply(settings);

        // If fetch layer already exhausted all retries for this turn:
        // - If hidden, preserve pending state so returning to foreground immediately rescues it.
        // - If visible, do NOT double-retry synchronously on top of fetch retries.
        if (fetchExhausted && !midStream) {
            if (fetchExhausted.retryable !== false && isPageHidden()) {
                recentHiddenFailure = fetchExhausted;
                persistPendingState({
                    status: 'failed',
                    reason: fetchExhausted.reason || '后台请求重试耗尽，等待切回前台补偿',
                    category: fetchExhausted.category || 'fetch_exhausted',
                    attemptsUsed: fetchExhausted.attemptsUsed ?? settings.maxRetries,
                    expectedAssistantReply: true,
                });
            } else {
                fallbackAttempts = 0;
                clearPendingState();
            }
            releaseGenerationLeaseDeferred(true);
            keepAlive?.release?.(LEASE_HANDOFF);
            onStatusChange({ phase: 'idle', fallbackAttempts: 0 });
            return;
        }

        let failure = null;

        if (midStream) {
            if (midStream.retryable !== false) {
                failure = {
                    category: midStream.category || 'mid_stream_failure',
                    reason: midStream.reason || '流式输出中途中断或出错',
                };
            }
        } else if (inspection.hasAssistantLast) {
            if (!inspection.ok) {
                if (inspection.retryable) {
                    failure = {
                        category: inspection.category,
                        reason: inspection.reason,
                    };
                } else {
                    log('warn', `检测到不可重试错误 (${inspection.category})，快速失败：${inspection.reason}`);
                }
            }
        } else if (
            !inspection.hasAssistantLast &&
            settings.retryEmptyReplies &&
            (lastGenType === 'normal' || lastGenType === 'regenerate')
        ) {
            // Last message is still the user's message: generation produced zero assistant reply
            failure = {
                category: 'missing_reply',
                reason: '生成结束但未收到助手回复',
            };
        }

        const maxRetries = Math.max(0, Number(settings.maxRetries ?? 5));

        if (failure && fallbackAttempts < maxRetries) {
            fallbackAttempts += 1;
            scheduleRetry(failure, settings);
            // Keep-alive handoff: release st-generation after 150ms while fallback-handoff holds active lease
            releaseGenerationLeaseDeferred(false);
            return;
        }

        // Either succeeded cleanly, hit non-retryable error, or exhausted fallback budget
        if (!failure && inspection.hasAssistantLast && inspection.ok) {
            const recoveredCount = fallbackAttempts;
            fallbackAttempts = 0;
            visibilityRescueCount = 0;
            recentHiddenFailure = null;
            clearPendingState();
            if (recoveredCount > 0) {
                onStatusChange({
                    phase: 'recovered',
                    source: 'fallback',
                    attemptsUsed: recoveredCount,
                });
            } else {
                onStatusChange({ phase: 'idle', fallbackAttempts: 0 });
            }
        } else if (failure && isPageHidden()) {
            // Exhausted while hidden -> preserve for foreground visibility recovery
            recentHiddenFailure = failure;
            persistPendingState({
                status: 'failed',
                reason: failure.reason,
                category: failure.category,
                attemptsUsed: fallbackAttempts,
                expectedAssistantReply: true,
            });
            onStatusChange({ phase: 'idle', fallbackAttempts });
        } else {
            fallbackAttempts = 0;
            clearPendingState();
            onStatusChange({ phase: 'idle', fallbackAttempts: 0 });
        }

        releaseGenerationLeaseDeferred(true);
        keepAlive?.release?.(LEASE_HANDOFF);
    };

    const onChatChanged = () => {
        clearTimers();
        isGenerating = false;
        sawGenerationStarted = false;
        userStopped = false;
        fallbackAttempts = 0;
        visibilityRescueCount = 0;
        pendingMidStreamFailure = null;
        pendingFetchExhausted = null;
        recentHiddenFailure = null;
        keepAlive?.release?.(LEASE_GENERATION);
        keepAlive?.release?.(LEASE_HANDOFF);
    };

    function evaluateVisibilityRecovery() {
        const settings = safeGetSettings();
        if (!settings.enableVisibilityRecovery || !settings.enabled) return;
        if (isGenerating || userStopped || retryTimer !== null || isTriggeringRetry) return;
        if (targetDocument && targetDocument.visibilityState === 'hidden') return;

        const pending = getPendingState();
        const hiddenFailure = recentHiddenFailure;
        if (!pending && !hiddenFailure) return;

        // Guard against retrying in a different chat after user switched chats
        const currentChatId = getCurrentChatId(context);
        if (pending?.chatId && currentChatId && pending.chatId !== currentChatId) {
            clearPendingState();
            recentHiddenFailure = null;
            return;
        }

        const inspection = inspectLatestReply(settings);

        if (inspection.hasAssistantLast) {
            if (!inspection.ok && !inspection.retryable) {
                // Non-retryable error (e.g. 401 invalid API key) -> fail fast & clear
                clearPendingState();
                recentHiddenFailure = null;
                return;
            }
            if (inspection.ok && !hiddenFailure && pending?.status !== 'failed') {
                // Generation completed cleanly while we were in background!
                clearPendingState();
                fallbackAttempts = 0;
                visibilityRescueCount = 0;
                return;
            }
        } else if (pending?.expectedAssistantReply === false) {
            clearPendingState();
            recentHiddenFailure = null;
            return;
        }

        const maxRetries = Math.max(0, Number(settings.maxRetries ?? 5));
        if (maxRetries === 0 || visibilityRescueCount >= Math.min(2, maxRetries)) {
            clearPendingState();
            recentHiddenFailure = null;
            return;
        }

        visibilityRescueCount += 1;
        fallbackAttempts = Math.min(maxRetries, Math.max(1, fallbackAttempts + 1));
        recentHiddenFailure = null;

        const reason =
            hiddenFailure?.reason ||
            (!inspection.ok ? inspection.reason : '') ||
            pending?.reason ||
            '切回前台检测到后台生成异常/中断';

        const category =
            hiddenFailure?.category ||
            (!inspection.ok ? inspection.category : '') ||
            pending?.category ||
            'visibility_recovery';

        persistPendingState({
            status: 'scheduled',
            reason,
            category,
            attemptsUsed: fallbackAttempts,
            expectedAssistantReply: true,
        });

        triggerRetry({
            category,
            reason,
            fromVisibility: true,
        });
    }

    const onVisibilityOrFocus = () => {
        if (targetDocument && targetDocument.visibilityState === 'hidden') return;
        if (visibilityDebounceTimer !== null) {
            clearTimeout(visibilityDebounceTimer);
        }
        visibilityDebounceTimer = setTimeout(() => {
            visibilityDebounceTimer = null;
            evaluateVisibilityRecovery();
        }, 250);
    };

    function notifyMidStreamFailure(info = {}) {
        const wasHidden = isPageHidden();
        pendingMidStreamFailure = {
            ...info,
            timestamp: Date.now(),
            wasHidden,
        };
        if (wasHidden && info?.retryable !== false) {
            recentHiddenFailure = pendingMidStreamFailure;
            persistPendingState({
                status: 'failed',
                reason: info.reason || '后台流式传输中途中断',
                category: info.category || 'mid_stream_failure',
                attemptsUsed: fallbackAttempts,
                expectedAssistantReply: true,
            });
        }
    }

    function notifyFetchExhausted(info = {}) {
        const wasHidden = isPageHidden();
        pendingFetchExhausted = {
            ...info,
            timestamp: Date.now(),
            wasHidden,
        };
        if (wasHidden && info?.retryable !== false) {
            recentHiddenFailure = pendingFetchExhausted;
            persistPendingState({
                status: 'failed',
                reason: info.reason || '后台请求重试耗尽，切回前台后将自动补偿',
                category: info.category || 'fetch_exhausted',
                attemptsUsed: info.attemptsUsed ?? fallbackAttempts,
                expectedAssistantReply: true,
            });
        }
    }

    function notifyUserManualAction() {
        userStopped = false;
        fallbackAttempts = 0;
        visibilityRescueCount = 0;
        pendingMidStreamFailure = null;
        pendingFetchExhausted = null;
        recentHiddenFailure = null;
    }

    function getEventNames() {
        const et = context?.event_types || {};
        return {
            GENERATION_STARTED: et.GENERATION_STARTED || 'generation_started',
            GENERATION_STOPPED: et.GENERATION_STOPPED || 'generation_stopped',
            GENERATION_ENDED: et.GENERATION_ENDED || 'generation_ended',
            CHAT_CHANGED: et.CHAT_CHANGED || 'chat_id_changed',
        };
    }

    function install() {
        if (installed) return;
        installed = true;

        const es = context?.eventSource;
        const events = getEventNames();
        if (es && typeof es.on === 'function') {
            es.on(events.GENERATION_STARTED, onGenerationStarted);
            es.on(events.GENERATION_STOPPED, onGenerationStopped);
            es.on(events.GENERATION_ENDED, onGenerationEnded);
            es.on(events.CHAT_CHANGED, onChatChanged);
        }

        if (targetDocument && typeof targetDocument.addEventListener === 'function') {
            targetDocument.addEventListener('visibilitychange', onVisibilityOrFocus, { passive: true });
        }
        if (targetWindow && typeof targetWindow.addEventListener === 'function') {
            targetWindow.addEventListener('focus', onVisibilityOrFocus, { passive: true });
            targetWindow.addEventListener('pageshow', onVisibilityOrFocus, { passive: true });
        }
    }

    function uninstall() {
        if (!installed) return;
        installed = false;

        clearTimers();
        const es = context?.eventSource;
        const events = getEventNames();
        if (es && typeof es.removeListener === 'function') {
            es.removeListener(events.GENERATION_STARTED, onGenerationStarted);
            es.removeListener(events.GENERATION_STOPPED, onGenerationStopped);
            es.removeListener(events.GENERATION_ENDED, onGenerationEnded);
            es.removeListener(events.CHAT_CHANGED, onChatChanged);
        } else if (es && typeof es.off === 'function') {
            es.off(events.GENERATION_STARTED, onGenerationStarted);
            es.off(events.GENERATION_STOPPED, onGenerationStopped);
            es.off(events.GENERATION_ENDED, onGenerationEnded);
            es.off(events.CHAT_CHANGED, onChatChanged);
        }

        if (targetDocument && typeof targetDocument.removeEventListener === 'function') {
            targetDocument.removeEventListener('visibilitychange', onVisibilityOrFocus);
        }
        if (targetWindow && typeof targetWindow.removeEventListener === 'function') {
            targetWindow.removeEventListener('focus', onVisibilityOrFocus);
            targetWindow.removeEventListener('pageshow', onVisibilityOrFocus);
        }

        keepAlive?.release?.(LEASE_GENERATION);
        keepAlive?.release?.(LEASE_HANDOFF);
    }

    return {
        install,
        uninstall,
        notifyMidStreamFailure,
        notifyFetchExhausted,
        notifyUserManualAction,
        getPendingState,
        clearPendingState,
    };
}
