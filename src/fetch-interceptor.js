import { DEFAULT_SETTINGS } from './config.js';
import {
    classifyHttpStatus,
    classifyNetworkError,
    extractRetryDelayMsFromText,
    inspectNonStreamJson,
    inspectRenderedMessage,
    isHtmlErrorPage,
    parseRetryAfterMs,
} from './error-detector.js';
import { createGatedSseProxy } from './stream-proxy.js';

export const TARGET_GENERATION_PATHS = Object.freeze([
    '/api/backends/chat-completions/generate',
    '/api/backends/text-completions/generate',
    '/api/backends/kobold/generate',
    '/api/backends/koboldhorde/generate',
    '/api/novelai/generate',
]);

function createAbortError(reason) {
    if (reason instanceof Error && reason.name === 'AbortError') {
        return reason;
    }
    const err = new Error(typeof reason === 'string' && reason ? reason : 'The operation was aborted.');
    err.name = 'AbortError';
    return err;
}

function createTimeoutError(message) {
    const err = new Error(message);
    err.name = 'TimeoutError';
    return err;
}

function extractUrlString(input) {
    if (typeof input === 'string') {
        return input;
    }
    if (typeof URL !== 'undefined' && input instanceof URL) {
        return input.href;
    }
    if (input && typeof input === 'object' && typeof input.url === 'string') {
        return input.url;
    }
    return '';
}

function extractPathname(urlStr) {
    if (!urlStr) return '';
    try {
        return new URL(urlStr, 'http://localhost').pathname;
    } catch {
        return urlStr.split('?')[0];
    }
}

function isTargetGenerationPath(pathname) {
    if (!pathname) return false;
    return TARGET_GENERATION_PATHS.some((target) => pathname === target || pathname.endsWith(target));
}

async function inspectRequestPayload(input, init) {
    let rawBody = null;
    if (typeof init?.body === 'string') {
        rawBody = init.body;
    } else if (typeof Request !== 'undefined' && input instanceof Request) {
        try {
            rawBody = await input.clone().text();
        } catch {
            rawBody = null;
        }
    }

    if (!rawBody) {
        return { isQuiet: false, isStream: null };
    }

    try {
        const parsed = JSON.parse(rawBody);
        if (parsed && typeof parsed === 'object') {
            return {
                isQuiet: parsed.type === 'quiet',
                isStream: typeof parsed.stream === 'boolean' ? parsed.stream : null,
            };
        }
    } catch {
        // Non-JSON body; treat as non-quiet.
    }
    return { isQuiet: false, isStream: null };
}

function computeBackoffDelayMs(attempt, settings, retryAfterMs = null) {
    const firstDelay = Math.max(0, Number(settings.firstRetryDelayMs ?? DEFAULT_SETTINGS.firstRetryDelayMs));
    const baseDelay = Math.max(0, Number(settings.baseDelayMs ?? DEFAULT_SETTINGS.baseDelayMs));
    const maxDelay = Math.max(0, Number(settings.maxDelayMs ?? DEFAULT_SETTINGS.maxDelayMs));

    let rawDelay;
    if (attempt <= 1) {
        rawDelay = firstDelay;
    } else {
        rawDelay = Math.min(maxDelay, baseDelay * Math.pow(1.8, attempt - 2));
    }

    // +/- 15% jitter
    const jitterMultiplier = 0.85 + Math.random() * 0.30;
    let delay = Math.round(rawDelay * jitterMultiplier);
    delay = Math.max(0, Math.min(maxDelay, delay));

    if (typeof retryAfterMs === 'number' && Number.isFinite(retryAfterMs) && retryAfterMs >= 0) {
        delay = Math.max(delay, Math.min(maxDelay, Math.round(retryAfterMs)));
    }

    return delay;
}

function sleepWithAbort(ms, signal) {
    if (signal?.aborted) {
        return Promise.reject(createAbortError(signal.reason));
    }
    if (ms <= 0) {
        return Promise.resolve();
    }

    return new Promise((resolve, reject) => {
        let timerId = null;

        function onAbort() {
            if (timerId !== null) {
                clearTimeout(timerId);
                timerId = null;
            }
            reject(createAbortError(signal.reason));
        }

        if (signal) {
            signal.addEventListener('abort', onAbort, { once: true });
        }

        timerId = setTimeout(() => {
            timerId = null;
            if (signal) {
                signal.removeEventListener('abort', onAbort);
            }
            resolve();
        }, ms);
    });
}

function buildReplaySseResponse(sourceResponse, bufferedChunks) {
    const chunks = Array.isArray(bufferedChunks) ? bufferedChunks : [];
    const encoder = new TextEncoder();
    const stream = new ReadableStream({
        start(controller) {
            if (chunks.length > 0) {
                for (const chunk of chunks) {
                    controller.enqueue(chunk);
                }
            } else {
                controller.enqueue(encoder.encode('data: [DONE]\n\n'));
            }
            controller.close();
        },
    });
    const headers = new Headers(sourceResponse.headers);
    headers.delete('content-length');
    return new Response(stream, {
        status: sourceResponse.status,
        statusText: sourceResponse.statusText,
        headers,
    });
}

function safeCancelBody(response) {
    try {
        const res = response?.body?.cancel?.();
        if (res && typeof res.catch === 'function') {
            res.catch(() => {});
        }
    } catch {
        // Ignore body cancel errors.
    }
}

export function createFetchInterceptor({
    getSettings,
    i18nTranslate,
    onLifecycleEvent,
    onMidStreamFailure,
    targetWindow = globalThis,
    originalFetch,
} = {}) {
    let installed = false;
    let previousFetch = null;
    let underlyingFetch = null;
    let requestCounter = 0;

    const stats = {
        totalRequests: 0,
        interceptedRequests: 0,
        totalRetries: 0,
        recoveredRequests: 0,
        failedRequests: 0,
        abortedRequests: 0,
        midStreamFailures: 0,
        activeRequests: 0,
    };

    function emitLifecycle(event) {
        try {
            onLifecycleEvent?.(event);
        } catch {
            // Never let observer callbacks crash fetch interception.
        }
    }

    function readSettings() {
        try {
            return (typeof getSettings === 'function' ? getSettings() : null) || DEFAULT_SETTINGS;
        } catch {
            return DEFAULT_SETTINGS;
        }
    }

    async function invokeUnderlyingFetch(input, init, attemptSignal) {
        const isRequestObj = typeof Request !== 'undefined' && input instanceof Request;
        if (isRequestObj) {
            const cloned = input.clone();
            const attemptInit = init ? { ...init, signal: attemptSignal } : { signal: attemptSignal };
            return underlyingFetch.call(targetWindow, cloned, attemptInit);
        }
        const attemptInit = { ...(init || {}), signal: attemptSignal };
        return underlyingFetch.call(targetWindow, input, attemptInit);
    }

    async function wrappedFetch(input, init) {
        stats.totalRequests += 1;

        const urlStr = extractUrlString(input);
        const pathname = extractPathname(urlStr);
        const initialSettings = readSettings();

        if (!initialSettings.enabled || !isTargetGenerationPath(pathname)) {
            return underlyingFetch.call(targetWindow, input, init);
        }

        const { isQuiet, isStream } = await inspectRequestPayload(input, init);
        if (isQuiet && !initialSettings.retryQuietRequests) {
            return underlyingFetch.call(targetWindow, input, init);
        }

        const callerSignal = init?.signal
            || (typeof Request !== 'undefined' && input instanceof Request ? input.signal : undefined);

        const requestId = `req-${++requestCounter}-${Date.now()}`;
        stats.interceptedRequests += 1;
        stats.activeRequests += 1;

        let terminalEmitted = false;

        function finalizeTerminal(type, payload = {}) {
            if (terminalEmitted) return;
            terminalEmitted = true;
            stats.activeRequests = Math.max(0, stats.activeRequests - 1);
            if (type === 'request_success') {
                if ((payload.retriesUsed || 0) > 0) {
                    stats.recoveredRequests += 1;
                }
            } else if (type === 'request_failed') {
                stats.failedRequests += 1;
            } else if (type === 'request_aborted') {
                stats.abortedRequests += 1;
            }
            emitLifecycle({
                type,
                requestId,
                url: pathname,
                isQuiet,
                ...payload,
            });
        }

        if (callerSignal?.aborted) {
            finalizeTerminal('request_aborted', { reason: 'Aborted before request start', retriesUsed: 0 });
            throw createAbortError(callerSignal.reason);
        }

        const maxRetries = Math.max(0, Math.floor(Number(initialSettings.maxRetries ?? DEFAULT_SETTINGS.maxRetries)));

        emitLifecycle({
            type: 'request_start',
            requestId,
            url: pathname,
            isQuiet,
            maxRetries,
        });

        try {
            for (let retryCount = 0; retryCount <= maxRetries; retryCount += 1) {
                const settings = readSettings();
                const attemptController = new AbortController();
                let callerAbortListenerAttached = false;

                const onCallerAbort = () => {
                    attemptController.abort(createAbortError(callerSignal?.reason));
                };

                function detachCallerAbortListener() {
                    if (callerAbortListenerAttached && callerSignal) {
                        callerSignal.removeEventListener('abort', onCallerAbort);
                        callerAbortListenerAttached = false;
                    }
                }

                if (callerSignal) {
                    if (callerSignal.aborted) {
                        finalizeTerminal('request_aborted', { reason: 'Aborted by user', retriesUsed: retryCount });
                        throw createAbortError(callerSignal.reason);
                    }
                    callerSignal.addEventListener('abort', onCallerAbort, { once: true });
                    callerAbortListenerAttached = true;
                }

                let keepListenerForStream = false;
                let scheduleRetryInfo = null;

                try {
                    let response;
                    try {
                        response = await invokeUnderlyingFetch(input, init, attemptController.signal);
                    } catch (err) {
                        if (callerSignal?.aborted) {
                            finalizeTerminal('request_aborted', { reason: 'Aborted by user', retriesUsed: retryCount });
                            throw createAbortError(callerSignal.reason);
                        }
                        const classified = classifyNetworkError(err);
                        if (classified.isAbort) {
                            finalizeTerminal('request_aborted', { reason: classified.reason, retriesUsed: retryCount });
                            throw err;
                        }

                        const retryableBySetting = classified.retryable && Boolean(settings.retryNetworkErrors);
                        if (retryableBySetting && retryCount < maxRetries) {
                            scheduleRetryInfo = {
                                category: classified.category,
                                reason: classified.reason,
                                retryAfterMs: null,
                            };
                        } else {
                            finalizeTerminal('request_failed', {
                                category: classified.category,
                                reason: classified.reason,
                                retriesUsed: retryCount,
                                retryableExhausted: retryableBySetting && retryCount >= maxRetries,
                            });
                            throw err;
                        }
                    }

                    if (!scheduleRetryInfo && response) {
                        // 1. Non-2xx HTTP status
                        if (!response.ok) {
                            let bodyPreview = '';
                            try {
                                bodyPreview = await response.clone().text();
                            } catch {
                                bodyPreview = '';
                            }
                            const classified = classifyHttpStatus(response.status, bodyPreview);
                            const retryAfterMs = parseRetryAfterMs(
                                response.headers?.get?.('retry-after'),
                                settings.maxDelayMs,
                            ) ?? extractRetryDelayMsFromText(bodyPreview, settings.maxDelayMs);
                            const retryableBySetting = classified.retryable && Boolean(settings.retryHttpErrors);

                            if (retryableBySetting && retryCount < maxRetries) {
                                safeCancelBody(response);
                                scheduleRetryInfo = {
                                    category: classified.category,
                                    reason: classified.reason,
                                    retryAfterMs,
                                };
                            } else {
                                finalizeTerminal('request_failed', {
                                    category: classified.category,
                                    reason: classified.reason,
                                    status: response.status,
                                    retriesUsed: retryCount,
                                    retryableExhausted: retryableBySetting && retryCount >= maxRetries,
                                });
                                return response;
                            }
                        } else {
                            const contentType = (response.headers?.get?.('content-type') || '').toLowerCase();
                            const isStreamingResponse = contentType.includes('text/event-stream')
                                || contentType.includes('application/x-ndjson')
                                || (isStream === true
                                    && !contentType.includes('application/json')
                                    && !contentType.includes('+json')
                                    && !contentType.includes('text/html'));

                            // 2. HTTP 2xx Streaming SSE / NDJSON (first-valid-token gated proxy)
                            if (isStreamingResponse) {
                                const proxyResult = await createGatedSseProxy(response, {
                                    settings,
                                    i18nTranslate,
                                    attemptAbortController: attemptController,
                                    onMidStreamFailure: (info) => {
                                        stats.midStreamFailures += 1;
                                        try {
                                            onMidStreamFailure?.({
                                                requestId,
                                                url: pathname,
                                                ...info,
                                            });
                                        } catch {
                                            // Ignore callback errors.
                                        }
                                    },
                                    onStreamSettled: (outcome, detail) => {
                                        detachCallerAbortListener();
                                        if (outcome === 'success') {
                                            finalizeTerminal('request_success', {
                                                retriesUsed: retryCount,
                                                streaming: true,
                                            });
                                        } else if (outcome === 'aborted') {
                                            finalizeTerminal('request_aborted', {
                                                reason: detail?.message || 'Stream aborted',
                                                retriesUsed: retryCount,
                                                streaming: true,
                                            });
                                        } else {
                                            finalizeTerminal('request_failed', {
                                                category: 'mid_stream_failure',
                                                reason: detail?.message || 'Mid-stream failure',
                                                retriesUsed: retryCount,
                                                streaming: true,
                                                retryableExhausted: false,
                                            });
                                        }
                                    },
                                });

                                if (proxyResult.decision === 'abort' || callerSignal?.aborted) {
                                    finalizeTerminal('request_aborted', {
                                        reason: proxyResult.reason || 'Aborted',
                                        retriesUsed: retryCount,
                                        streaming: true,
                                    });
                                    throw createAbortError(callerSignal?.reason);
                                }

                                if (proxyResult.decision === 'pass') {
                                    keepListenerForStream = true;
                                    return proxyResult.response;
                                }

                                if (proxyResult.decision === 'fail_fast') {
                                    finalizeTerminal('request_failed', {
                                        category: proxyResult.category,
                                        reason: proxyResult.reason,
                                        retriesUsed: retryCount,
                                        streaming: true,
                                        retryableExhausted: false,
                                    });
                                    return buildReplaySseResponse(response, proxyResult.bufferedChunks);
                                }

                                // decision === 'retry'
                                if (retryCount < maxRetries) {
                                    const sseRetryAfterMs = (
                                        typeof proxyResult.retryAfterMs === 'number'
                                        && Number.isFinite(proxyResult.retryAfterMs)
                                    )
                                        ? proxyResult.retryAfterMs
                                        : (parseRetryAfterMs(
                                            response.headers?.get?.('retry-after'),
                                            settings.maxDelayMs,
                                        ) ?? extractRetryDelayMsFromText(proxyResult.reason, settings.maxDelayMs));
                                    scheduleRetryInfo = {
                                        category: proxyResult.category,
                                        reason: proxyResult.reason,
                                        retryAfterMs: sseRetryAfterMs,
                                    };
                                } else {
                                    finalizeTerminal('request_failed', {
                                        category: proxyResult.category,
                                        reason: proxyResult.reason,
                                        retriesUsed: retryCount,
                                        streaming: true,
                                        retryableExhausted: true,
                                    });
                                    if (
                                        proxyResult.category === 'timeout'
                                        && (!proxyResult.bufferedChunks || proxyResult.bufferedChunks.length === 0)
                                    ) {
                                        throw createTimeoutError(proxyResult.reason || 'Stream timed out');
                                    }
                                    return buildReplaySseResponse(response, proxyResult.bufferedChunks);
                                }
                            } else {
                                // 3. HTTP 2xx Non-streaming JSON / text response
                                let textBody = '';
                                try {
                                    textBody = await response.clone().text();
                                } catch {
                                    textBody = '';
                                }

                                let inspection;
                                if (isHtmlErrorPage(textBody, contentType)) {
                                    inspection = {
                                        ok: false,
                                        retryable: settings.retryHttpErrors !== false,
                                        category: 'html_error_page',
                                        reason: 'Upstream returned HTML error page instead of API response',
                                    };
                                } else {
                                    let parsedJson = null;
                                    let isJson = false;
                                    if (textBody.trim()) {
                                        try {
                                            parsedJson = JSON.parse(textBody);
                                            isJson = parsedJson !== null && typeof parsedJson === 'object';
                                        } catch {
                                            isJson = false;
                                        }
                                    }

                                    inspection = isJson
                                        ? inspectNonStreamJson(parsedJson, settings, i18nTranslate)
                                        : (contentType.includes('application/json') || contentType.includes('+json')
                                            ? {
                                                ok: false,
                                                retryable: Boolean(settings.retryEmptyReplies),
                                                category: 'empty_reply',
                                                reason: 'Empty or invalid JSON response body',
                                            }
                                            : inspectRenderedMessage(textBody, settings, i18nTranslate));
                                }

                                if (inspection.ok) {
                                    finalizeTerminal('request_success', {
                                        retriesUsed: retryCount,
                                        streaming: false,
                                    });
                                    return response;
                                }

                                if (inspection.retryable && retryCount < maxRetries) {
                                    safeCancelBody(response);
                                    const bodyRetryAfterMs = parseRetryAfterMs(
                                        response.headers?.get?.('retry-after'),
                                        settings.maxDelayMs,
                                    ) ?? extractRetryDelayMsFromText(textBody, settings.maxDelayMs)
                                      ?? extractRetryDelayMsFromText(inspection.reason, settings.maxDelayMs);
                                    scheduleRetryInfo = {
                                        category: inspection.category,
                                        reason: inspection.reason,
                                        retryAfterMs: bodyRetryAfterMs,
                                    };
                                } else {
                                    finalizeTerminal('request_failed', {
                                        category: inspection.category,
                                        reason: inspection.reason,
                                        retriesUsed: retryCount,
                                        streaming: false,
                                        retryableExhausted: Boolean(inspection.retryable) && retryCount >= maxRetries,
                                    });
                                    return response;
                                }
                            }
                        }
                    }
                } finally {
                    if (!keepListenerForStream) {
                        detachCallerAbortListener();
                    }
                }

                // Perform retry backoff sleep before next attempt
                if (scheduleRetryInfo) {
                    const nextAttempt = retryCount + 1;
                    const delayMs = computeBackoffDelayMs(nextAttempt, settings, scheduleRetryInfo.retryAfterMs);
                    stats.totalRetries += 1;

                    emitLifecycle({
                        type: 'retry_scheduled',
                        requestId,
                        url: pathname,
                        isQuiet,
                        attempt: nextAttempt,
                        maxRetries,
                        delayMs,
                        category: scheduleRetryInfo.category,
                        reason: scheduleRetryInfo.reason,
                    });

                    try {
                        await sleepWithAbort(delayMs, callerSignal);
                    } catch (abortErr) {
                        finalizeTerminal('request_aborted', {
                            reason: 'Aborted during retry backoff',
                            retriesUsed: retryCount,
                        });
                        throw abortErr;
                    }
                }
            }
        } catch (err) {
            if (!terminalEmitted) {
                const classified = classifyNetworkError(err);
                if (classified.isAbort || callerSignal?.aborted) {
                    finalizeTerminal('request_aborted', { reason: classified.reason });
                } else {
                    finalizeTerminal('request_failed', {
                        category: classified.category,
                        reason: classified.reason,
                        retryableExhausted: false,
                    });
                }
            }
            throw err;
        }

        // Unreachable defensively; emit failure if loop somehow exited cleanly.
        finalizeTerminal('request_failed', {
            category: 'unknown',
            reason: 'Retry loop ended unexpectedly',
            retryableExhausted: true,
        });
        throw new Error('Retry loop ended unexpectedly');
    }

    function install() {
        if (installed) {
            return false;
        }
        previousFetch = targetWindow.fetch;
        underlyingFetch = originalFetch || previousFetch;
        if (typeof underlyingFetch !== 'function') {
            throw new TypeError('No valid fetch implementation available to wrap.');
        }
        targetWindow.fetch = wrappedFetch;
        installed = true;
        return true;
    }

    function uninstall() {
        if (!installed) {
            return false;
        }
        if (targetWindow.fetch === wrappedFetch) {
            targetWindow.fetch = previousFetch;
        }
        installed = false;
        return true;
    }

    function isInstalled() {
        return installed;
    }

    function getStats() {
        return { ...stats };
    }

    return {
        install,
        uninstall,
        isInstalled,
        getStats,
    };
}
