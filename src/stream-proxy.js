import { DEFAULT_SETTINGS } from './config.js';
import {
    classifyNetworkError,
    extractRetryDelayMsFromText,
    extractVisibleAndReasoningFromJson,
    getTauriErrorPrefixes,
    isHtmlErrorPage,
    isNonRetryableErrorMessage,
    isProxyInlineErrorText,
    isSafetyErrorMessage,
    isSafetyFinishReason,
    isTauriSyntheticErrorText,
    splitInlineThinking,
} from './error-detector.js';

function createAbortError(message = 'Aborted') {
    const err = new Error(message);
    err.name = 'AbortError';
    return err;
}

function createTimeoutError(message) {
    const err = new Error(message);
    err.name = 'TimeoutError';
    return err;
}

function truncateReason(text, maxLen = 180) {
    if (typeof text !== 'string') return '';
    const compact = text.replace(/\s+/g, ' ').trim();
    return compact.length <= maxLen ? compact : `${compact.slice(0, maxLen - 1)}…`;
}

function safeCancel(reader) {
    try {
        const result = reader?.cancel?.();
        if (result && typeof result.catch === 'function') {
            result.catch(() => {});
        }
    } catch {
        // Ignore reader cancel errors.
    }
}

function couldBePartialTauriErrorPrefix(visibleText, prefixes) {
    const trimmed = visibleText.trimStart();
    if (!trimmed || trimmed[0] !== '[') {
        return false;
    }
    if (trimmed.includes('\n') || trimmed.length >= 20) {
        return false;
    }
    return prefixes.some((prefix) => prefix.length > trimmed.length && prefix.startsWith(trimmed));
}

const PROXY_ERROR_HOLD_PREFIXES = Object.freeze([
    '[error]',
    '[proxy error]',
    '[upstream error]',
    '[stream error]',
    'error:',
    'an internal error has occurred',
    'something went wrong',
    'failed to generate content',
    "you've reached your rate limit",
    'you have reached your rate limit',
    'the model is overloaded',
    'this model is overloaded',
    'the model is currently overloaded',
    'this model is currently overloaded',
    'the model is currently experiencing high demand',
    'this model is currently experiencing high demand',
    'the model is currently temporarily unavailable',
    'this model is currently temporarily unavailable',
    'the model is currently at capacity',
    'this model is currently at capacity',
    'model is overloaded',
    'model_capacity_exhausted',
    'resource_exhausted',
    'resource has been exhausted',
    'no capacity available',
    'capacity temporarily unavailable',
    'capacity temporarily exhausted',
    'capacity unavailable',
    'capacity exhausted',
    'service temporarily unavailable',
    'service unavailable',
    'temporarily unavailable',
    'content blocked',
    'blocked by safety',
    'prohibited_content',
    '500 internal server error',
    '502 bad gateway',
    '503 service unavailable',
    '504 gateway timeout',
    '429 too many requests',
    'no response generated',
    'model returned empty',
    'empty response from upstream',
    'proxy_generation_disabled',
    'stream error',
    'upstream error',
    '请求失败',
    '上游错误',
    '模型返回空内容',
    '服务暂时不可用',
    '服务器过载',
]);

const EXPLICIT_PROXY_ERROR_PREFIX_REGEX = /^(?:\[(?:(?:Proxy|Upstream|Stream)\s+)?Error\]|Error\s*[:：]|PROXY_GENERATION_DISABLED\b|[\[【](?:请求失败|上游错误|模型返回空内容|服务暂时不可用|服务器过载)[\]】])/i;

function couldBePartialProxyErrorPrefix(visibleText) {
    const trimmed = visibleText.trimStart();
    if (!trimmed || trimmed.includes('\n') || trimmed.length >= 64) {
        return false;
    }
    const lower = trimmed.toLowerCase();
    const ch = lower[0];
    if (
        ch !== '[' && ch !== '【' && ch !== 'e' && ch !== 'a' && ch !== 's'
        && ch !== 'f' && ch !== 'y' && ch !== 't' && ch !== 'm' && ch !== 'c'
        && ch !== 'b' && ch !== 'p' && ch !== 'n' && ch !== 'u' && ch !== 'r'
        && ch !== '4' && ch !== '5'
        && ch !== '请' && ch !== '上' && ch !== '模' && ch !== '服'
    ) {
        return false;
    }
    if (/^\[(?:(?:proxy|upstream|stream)\s+)?error\]\s*[:：\-–—]?\s*$/i.test(lower)) {
        return true;
    }
    if (/^error\s*[:：]\s*$/i.test(lower)) {
        return true;
    }
    return PROXY_ERROR_HOLD_PREFIXES.some((prefix) => prefix.length > lower.length && prefix.startsWith(lower));
}

function createSseFrameParser(onDataFrame) {
    let lineCarry = '';
    let dataLines = [];
    let eventType = '';

    function dispatch() {
        if (dataLines.length > 0) {
            const payload = dataLines.join('\n');
            const currentEvent = eventType;
            dataLines = [];
            eventType = '';
            onDataFrame(payload, currentEvent);
        } else {
            eventType = '';
        }
    }

    function processLine(rawLine) {
        const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
        if (line === '') {
            dispatch();
            return;
        }
        if (line.startsWith(':')) {
            return;
        }
        if (line.startsWith('event:')) {
            const value = line.slice(6);
            eventType = (value.startsWith(' ') ? value.slice(1) : value).trim().toLowerCase();
            return;
        }
        if (line.startsWith('data:')) {
            const value = line.slice(5);
            dataLines.push(value.startsWith(' ') ? value.slice(1) : value);
            return;
        }
        // Support bare NDJSON / raw JSON lines (e.g., application/x-ndjson)
        if (dataLines.length === 0 && (line.startsWith('{') || line.startsWith('['))) {
            const currentEvent = eventType;
            eventType = '';
            onDataFrame(line, currentEvent);
        }
    }

    return {
        push(textChunk, flush = false) {
            if (textChunk) {
                lineCarry += textChunk;
                let newlineIdx = lineCarry.indexOf('\n');
                while (newlineIdx !== -1) {
                    const line = lineCarry.slice(0, newlineIdx);
                    lineCarry = lineCarry.slice(newlineIdx + 1);
                    processLine(line);
                    newlineIdx = lineCarry.indexOf('\n');
                }
            }
            if (flush) {
                if (lineCarry.length > 0) {
                    const remaining = lineCarry;
                    lineCarry = '';
                    processLine(remaining);
                }
                dispatch();
            }
        },
    };
}

function readNextChunkWithGuard(reader, timeoutMs, signal) {
    if (signal?.aborted) {
        return Promise.resolve({ status: 'aborted' });
    }

    return new Promise((resolve, reject) => {
        let settled = false;
        let timerId = null;

        function cleanup() {
            if (timerId !== null) {
                clearTimeout(timerId);
                timerId = null;
            }
            if (signal) {
                signal.removeEventListener('abort', onAbort);
            }
        }

        function onAbort() {
            if (settled) return;
            settled = true;
            cleanup();
            resolve({ status: 'aborted' });
        }

        if (signal) {
            signal.addEventListener('abort', onAbort, { once: true });
        }

        if (typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0) {
            timerId = setTimeout(() => {
                if (settled) return;
                settled = true;
                cleanup();
                resolve({ status: 'timeout' });
            }, timeoutMs);
        }

        let readPromise;
        try {
            readPromise = reader.read();
        } catch (err) {
            if (!settled) {
                settled = true;
                cleanup();
                reject(err);
            }
            return;
        }

        readPromise.then(
            (chunkResult) => {
                if (settled) return;
                settled = true;
                cleanup();
                resolve({ status: 'ok', result: chunkResult });
            },
            (err) => {
                if (settled) return;
                settled = true;
                cleanup();
                reject(err);
            },
        );
    });
}

function buildPassthroughResponse(sourceResponse, stream) {
    const headers = new Headers(sourceResponse.headers);
    headers.delete('content-length');
    return new Response(stream, {
        status: sourceResponse.status,
        statusText: sourceResponse.statusText,
        headers,
    });
}

export async function createGatedSseProxy(
    response,
    {
        settings = DEFAULT_SETTINGS,
        i18nTranslate,
        attemptAbortController,
        onMidStreamFailure,
        onStreamSettled,
    } = {},
) {
    const cfg = settings || DEFAULT_SETTINGS;
    const signal = attemptAbortController?.signal;

    if (signal?.aborted) {
        return { decision: 'abort', category: 'abort', reason: 'Aborted' };
    }

    if (!response?.body || typeof response.body.getReader !== 'function') {
        if (!cfg.retryEmptyReplies) {
            try {
                onStreamSettled?.('success');
            } catch {
                // Ignore settlement callback errors.
            }
            return {
                decision: 'pass',
                category: 'empty_reply',
                reason: 'Streaming response has no readable body',
                response,
                bufferedChunks: [],
            };
        }
        return {
            decision: 'retry',
            category: 'empty_reply',
            reason: 'Streaming response has no readable body',
            response: undefined,
            bufferedChunks: [],
        };
    }

    const firstTokenTimeoutMs = Number(cfg.streamFirstTokenTimeoutMs) > 0
        ? Number(cfg.streamFirstTokenTimeoutMs)
        : DEFAULT_SETTINGS.streamFirstTokenTimeoutMs;
    const idleTimeoutMs = Number(cfg.streamIdleTimeoutMs) > 0
        ? Number(cfg.streamIdleTimeoutMs)
        : DEFAULT_SETTINGS.streamIdleTimeoutMs;

    const reader = response.body.getReader();
    const decoder = new TextDecoder('utf-8');
    const tauriPrefixes = getTauriErrorPrefixes(i18nTranslate);

    const bufferedChunks = [];
    let accumulatedVisible = '';
    let accumulatedReasoning = '';
    let prevInlineThinkingLen = 0;
    let rawPreGatePreview = '';
    let hasNonTextPayload = false;
    let sawDone = false;
    let gateOpened = false;
    let gateDecision = null;
    let postGateFailure = null;
    let midStreamFailureReported = false;
    let receivedReasoningThisChunk = false;

    function reportMidStreamFailure(info) {
        if (midStreamFailureReported) return;
        midStreamFailureReported = true;
        try {
            onMidStreamFailure?.(info);
        } catch {
            // Never allow observer errors to break stream forwarding.
        }
    }

    function recordPostGateFailure(info) {
        if (gateOpened) {
            reportMidStreamFailure(info);
        } else {
            postGateFailure = postGateFailure || info;
        }
    }

    function handlePlainTextSseError(text, eventType) {
        const isPostGate = gateOpened || gateDecision?.decision === 'pass';
        const isSafety = isSafetyErrorMessage(text);
        const isTauri = isTauriSyntheticErrorText(text, i18nTranslate);
        const isProxyInline = isProxyInlineErrorText(text);
        const nonRetryable = isNonRetryableErrorMessage(text);
        const retryAfterMs = nonRetryable ? null : extractRetryDelayMsFromText(text, cfg.maxDelayMs);

        if (isPostGate) {
            if (isSafety) {
                if (cfg.retrySafetyBlocks) {
                    recordPostGateFailure({ category: 'safety_block', reason: truncateReason(text) });
                }
                return;
            }
            if (isTauri) {
                if (cfg.retryTauriApiError && !nonRetryable) {
                    recordPostGateFailure({ category: 'tauri_api_error', reason: truncateReason(text) });
                }
                return;
            }
            if (isProxyInline) {
                if (cfg.retryProxyInlineErrors !== false && !nonRetryable) {
                    recordPostGateFailure({ category: 'proxy_inline_error', reason: truncateReason(text) });
                }
                return;
            }
            if (eventType === 'error' && cfg.retryHttpErrors && !nonRetryable) {
                recordPostGateFailure({ category: 'sse_error', reason: truncateReason(text) });
            }
            return;
        }

        if (gateDecision) {
            return;
        }

        if (isSafety) {
            gateDecision = cfg.retrySafetyBlocks
                ? { decision: 'retry', category: 'safety_block', reason: truncateReason(text), retryAfterMs }
                : { decision: 'pass' };
            return;
        }

        if (isTauri) {
            if (!cfg.retryTauriApiError) {
                gateDecision = { decision: 'pass' };
                return;
            }
            gateDecision = {
                decision: nonRetryable ? 'fail_fast' : 'retry',
                category: 'tauri_api_error',
                reason: truncateReason(text),
                retryAfterMs,
            };
            return;
        }

        if (isProxyInline) {
            if (cfg.retryProxyInlineErrors === false) {
                gateDecision = { decision: 'pass' };
                return;
            }
            gateDecision = {
                decision: nonRetryable ? 'fail_fast' : 'retry',
                category: 'proxy_inline_error',
                reason: truncateReason(text),
                retryAfterMs,
            };
            return;
        }

        if (eventType === 'error') {
            if (nonRetryable) {
                gateDecision = {
                    decision: 'fail_fast',
                    category: 'sse_error',
                    reason: truncateReason(text),
                };
                return;
            }
            gateDecision = cfg.retryHttpErrors
                ? { decision: 'retry', category: 'sse_error', reason: truncateReason(text), retryAfterMs }
                : { decision: 'pass' };
        }
    }

    function inspectPostGateFrame(parsed, eventType = '') {
        const extracted = extractVisibleAndReasoningFromJson(parsed);

        const isSyntheticId = Boolean(
            extracted.syntheticId
            && (
                extracted.syntheticId.startsWith('tauritavern-error-chunk-')
                || extracted.syntheticId.startsWith('tauritavern-error-')
            ),
        );
        const isSyntheticText = isTauriSyntheticErrorText(extracted.visibleText, i18nTranslate);

        if (isSyntheticId || isSyntheticText) {
            const msg = extracted.visibleText || extracted.errorMessage || 'TauriTavern mid-stream API error';
            if (cfg.retryTauriApiError && !isNonRetryableErrorMessage(msg)) {
                recordPostGateFailure({ category: 'tauri_api_error', reason: truncateReason(msg) });
            }
            return;
        }

        const effectiveErrorMessage = extracted.errorMessage
            || (eventType === 'error'
                ? (
                    (typeof parsed?.message === 'string' && parsed.message)
                    || (typeof parsed?.msg === 'string' && parsed.msg)
                    || (typeof parsed?.detail === 'string' && parsed.detail)
                    || extracted.visibleText
                    || 'SSE error event'
                )
                : null);

        if (effectiveErrorMessage) {
            if (isSafetyErrorMessage(effectiveErrorMessage)) {
                if (cfg.retrySafetyBlocks) {
                    recordPostGateFailure({ category: 'safety_block', reason: truncateReason(effectiveErrorMessage) });
                }
            } else if (cfg.retryHttpErrors && !isNonRetryableErrorMessage(effectiveErrorMessage)) {
                recordPostGateFailure({ category: 'sse_error', reason: truncateReason(effectiveErrorMessage) });
            }
            return;
        }

        if (extracted.blockReason || isSafetyFinishReason(extracted.finishReason)) {
            if (cfg.retrySafetyBlocks) {
                const reason = extracted.blockReason
                    ? `Mid-stream block (${extracted.blockReason})`
                    : `Mid-stream safety finish (${extracted.finishReason})`;
                recordPostGateFailure({ category: 'safety_block', reason });
            }
            return;
        }

        if (
            cfg.retryProxyInlineErrors !== false
            && extracted.visibleText
            && isProxyInlineErrorText(extracted.visibleText)
            && !isNonRetryableErrorMessage(extracted.visibleText)
        ) {
            recordPostGateFailure({
                category: 'proxy_inline_error',
                reason: truncateReason(extracted.visibleText),
            });
        }
    }

    function inspectPreGateFrame(parsed, eventType = '') {
        const extracted = extractVisibleAndReasoningFromJson(parsed);

        if (extracted.reasoningText) {
            accumulatedReasoning += extracted.reasoningText;
            receivedReasoningThisChunk = true;
        }
        if (extracted.hasThoughtMetadata) {
            receivedReasoningThisChunk = true;
        }
        if (extracted.visibleText) {
            accumulatedVisible += extracted.visibleText;
        }
        if (extracted.hasNonTextPayload) {
            hasNonTextPayload = true;
        }

        const inlineSplit = splitInlineThinking(accumulatedVisible);
        if (inlineSplit.inlineThinking.length > prevInlineThinkingLen) {
            prevInlineThinkingLen = inlineSplit.inlineThinking.length;
            receivedReasoningThisChunk = true;
        }
        const visibleOutside = inlineSplit.visibleOutsideThink;
        const visibleOutsideTrimmed = visibleOutside.trim();

        // 1. TauriTavern synthetic error chunk (OpenAI id or localized [API Error]/[API 错误] prefix)
        const isSyntheticId = Boolean(
            extracted.syntheticId
            && (
                extracted.syntheticId.startsWith('tauritavern-error-chunk-')
                || extracted.syntheticId.startsWith('tauritavern-error-')
            ),
        );
        const isSyntheticText = isTauriSyntheticErrorText(accumulatedVisible, i18nTranslate)
            || isTauriSyntheticErrorText(visibleOutside, i18nTranslate)
            || isTauriSyntheticErrorText(extracted.visibleText, i18nTranslate);

        if (isSyntheticId || isSyntheticText) {
            const msg = visibleOutsideTrimmed || accumulatedVisible || extracted.visibleText || extracted.errorMessage || 'TauriTavern API error';
            const nonRetryable = isNonRetryableErrorMessage(msg);
            if (!cfg.retryTauriApiError) {
                gateDecision = { decision: 'pass' };
                return;
            }
            gateDecision = {
                decision: nonRetryable ? 'fail_fast' : 'retry',
                category: 'tauri_api_error',
                reason: truncateReason(msg),
                retryAfterMs: nonRetryable ? null : extractRetryDelayMsFromText(msg, cfg.maxDelayMs),
            };
            return;
        }

        // 2. SSE error JSON (.error, .detail, Anthropic type === 'error', or SSE event: error)
        const effectiveErrorMessage = extracted.errorMessage
            || (eventType === 'error'
                ? (
                    (typeof parsed?.message === 'string' && parsed.message)
                    || (typeof parsed?.msg === 'string' && parsed.msg)
                    || (typeof parsed?.detail === 'string' && parsed.detail)
                    || extracted.visibleText
                    || 'SSE error event'
                )
                : null);

        if (effectiveErrorMessage) {
            const retryAfterMs = extractRetryDelayMsFromText(effectiveErrorMessage, cfg.maxDelayMs);
            if (isSafetyErrorMessage(effectiveErrorMessage)) {
                gateDecision = cfg.retrySafetyBlocks
                    ? { decision: 'retry', category: 'safety_block', reason: truncateReason(effectiveErrorMessage), retryAfterMs }
                    : { decision: 'pass' };
                return;
            }
            const nonRetryable = isNonRetryableErrorMessage(effectiveErrorMessage);
            if (nonRetryable) {
                gateDecision = {
                    decision: 'fail_fast',
                    category: 'sse_error',
                    reason: truncateReason(effectiveErrorMessage),
                };
                return;
            }
            gateDecision = cfg.retryHttpErrors
                ? { decision: 'retry', category: 'sse_error', reason: truncateReason(effectiveErrorMessage), retryAfterMs }
                : { decision: 'pass' };
            return;
        }

        // 3. Safety finishReason or promptFeedback.blockReason
        if (extracted.blockReason || isSafetyFinishReason(extracted.finishReason)) {
            const reason = extracted.blockReason
                ? `Prompt/content blocked (${extracted.blockReason})`
                : `Stopped by safety filter (${extracted.finishReason})`;
            gateDecision = cfg.retrySafetyBlocks
                ? { decision: 'retry', category: 'safety_block', reason }
                : { decision: 'pass' };
            return;
        }

        // 4. Explicit PG/proxy inline error prefix with detail (e.g. "[Error] 503 ...", "Error: 429 ...")
        if (
            cfg.retryProxyInlineErrors !== false
            && visibleOutsideTrimmed.length > 0
            && isProxyInlineErrorText(visibleOutsideTrimmed)
            && EXPLICIT_PROXY_ERROR_PREFIX_REGEX.test(visibleOutsideTrimmed)
            && !couldBePartialProxyErrorPrefix(visibleOutside)
        ) {
            const nonRetryable = isNonRetryableErrorMessage(visibleOutsideTrimmed);
            gateDecision = {
                decision: nonRetryable ? 'fail_fast' : 'retry',
                category: 'proxy_inline_error',
                reason: truncateReason(visibleOutsideTrimmed),
                retryAfterMs: nonRetryable ? null : extractRetryDelayMsFromText(visibleOutsideTrimmed, cfg.maxDelayMs),
            };
            return;
        }

        // 5. Valid non-empty visible content (outside inline <think> tags) or non-text payload -> open gate immediately!
        if (hasNonTextPayload) {
            gateDecision = { decision: 'pass' };
            return;
        }

        if (
            !inlineSplit.partialOpenTag
            && visibleOutsideTrimmed.length > 0
            && !couldBePartialTauriErrorPrefix(visibleOutside, tauriPrefixes)
            && !(cfg.retryProxyInlineErrors !== false && (
                couldBePartialProxyErrorPrefix(visibleOutside)
                || isProxyInlineErrorText(visibleOutsideTrimmed)
            ))
        ) {
            gateDecision = { decision: 'pass' };
        }
    }

    const sseParser = createSseFrameParser((payload, eventType) => {
        const trimmed = payload.trim();
        if (!trimmed) return;
        if (trimmed === '[DONE]') {
            sawDone = true;
            return;
        }

        let parsed;
        try {
            parsed = JSON.parse(trimmed);
        } catch {
            if (
                eventType === 'error'
                || isTauriSyntheticErrorText(trimmed, i18nTranslate)
                || isProxyInlineErrorText(trimmed)
            ) {
                handlePlainTextSseError(trimmed, eventType);
            }
            return;
        }

        if (gateOpened || gateDecision?.decision === 'pass') {
            inspectPostGateFrame(parsed, eventType);
            return;
        }

        if (gateDecision) {
            return;
        }

        inspectPreGateFrame(parsed, eventType);
    });

    function createPassthroughResponse(upstreamAlreadyDone) {
        gateOpened = true;
        if (postGateFailure) {
            reportMidStreamFailure(postGateFailure);
            postGateFailure = null;
        }

        let settled = false;
        let cancelled = false;

        function emitSettled(outcome, detail) {
            if (settled) return;
            settled = true;
            try {
                onStreamSettled?.(outcome, detail);
            } catch {
                // Ignore settlement callback errors.
            }
        }

        const passthroughStream = new ReadableStream({
            start(controller) {
                for (const chunk of bufferedChunks) {
                    controller.enqueue(chunk);
                }
                bufferedChunks.length = 0;

                if (upstreamAlreadyDone) {
                    safeCancel(reader);
                    controller.close();
                    emitSettled(midStreamFailureReported ? 'failed' : 'success');
                    return;
                }

                (async () => {
                    try {
                        while (!cancelled) {
                            const readOutcome = await readNextChunkWithGuard(reader, idleTimeoutMs, signal);

                            if (cancelled) {
                                return;
                            }

                            if (readOutcome.status === 'timeout') {
                                const timeoutErr = createTimeoutError(`Stream idle timeout after ${idleTimeoutMs}ms`);
                                try {
                                    attemptAbortController?.abort?.(timeoutErr);
                                } catch {
                                    // Ignore abort errors.
                                }
                                safeCancel(reader);
                                reportMidStreamFailure({
                                    category: 'stream_idle_timeout',
                                    reason: timeoutErr.message,
                                });
                                try {
                                    controller.error(timeoutErr);
                                } catch {
                                    // Controller may already be closed/errored.
                                }
                                emitSettled('failed', timeoutErr);
                                return;
                            }

                            if (readOutcome.status === 'aborted') {
                                safeCancel(reader);
                                const abortErr = createAbortError();
                                try {
                                    controller.error(abortErr);
                                } catch {
                                    // Ignore controller state errors.
                                }
                                emitSettled('aborted', abortErr);
                                return;
                            }

                            const { done, value } = readOutcome.result;
                            if (done) {
                                sseParser.push(decoder.decode(), true);
                                try {
                                    controller.close();
                                } catch {
                                    // Ignore if already closed.
                                }
                                emitSettled(midStreamFailureReported ? 'failed' : 'success');
                                return;
                            }

                            if (value) {
                                const decoded = decoder.decode(value, { stream: true });
                                sseParser.push(decoded, false);
                                if (!cancelled) {
                                    try {
                                        controller.enqueue(value);
                                    } catch {
                                        cancelled = true;
                                        safeCancel(reader);
                                        emitSettled('aborted');
                                        return;
                                    }
                                }
                            }
                        }
                    } catch (err) {
                        if (cancelled) return;
                        const classified = classifyNetworkError(err);
                        if (classified.isAbort || signal?.aborted) {
                            try {
                                controller.error(err);
                            } catch {
                                // Ignore controller state errors.
                            }
                            emitSettled('aborted', err);
                            return;
                        }
                        reportMidStreamFailure({
                            category: classified.category,
                            reason: classified.reason,
                        });
                        try {
                            controller.error(err);
                        } catch {
                            // Ignore controller state errors.
                        }
                        emitSettled('failed', err);
                    }
                })();
            },
            cancel() {
                cancelled = true;
                safeCancel(reader);
                emitSettled('aborted');
            },
        });

        return buildPassthroughResponse(response, passthroughStream);
    }

    // --- Gating phase: buffer until first valid visible token or failure ---
    let deadline = Date.now() + firstTokenTimeoutMs;

    while (true) {
        const remainingMs = Math.max(1, deadline - Date.now());
        let readOutcome;
        try {
            readOutcome = await readNextChunkWithGuard(reader, remainingMs, signal);
        } catch (err) {
            safeCancel(reader);
            const classified = classifyNetworkError(err);
            if (classified.isAbort || signal?.aborted) {
                return { decision: 'abort', category: 'abort', reason: 'Aborted' };
            }
            if (!cfg.retryNetworkErrors || !classified.retryable) {
                return {
                    decision: 'fail_fast',
                    category: classified.category,
                    reason: classified.reason,
                    bufferedChunks,
                };
            }
            return {
                decision: 'retry',
                category: classified.category,
                reason: classified.reason,
                bufferedChunks,
            };
        }

        if (readOutcome.status === 'aborted') {
            safeCancel(reader);
            return { decision: 'abort', category: 'abort', reason: 'Aborted' };
        }

        if (readOutcome.status === 'timeout') {
            const timeoutErr = createTimeoutError(`First-token timeout after ${firstTokenTimeoutMs}ms`);
            try {
                attemptAbortController?.abort?.(timeoutErr);
            } catch {
                // Ignore abort errors.
            }
            safeCancel(reader);
            return {
                decision: 'retry',
                category: 'timeout',
                reason: timeoutErr.message,
                bufferedChunks,
            };
        }

        const { done, value } = readOutcome.result;
        if (done) {
            sseParser.push(decoder.decode(), true);
            break;
        }

        if (value) {
            const chunk = value instanceof Uint8Array ? value : new Uint8Array(value);
            bufferedChunks.push(chunk);
            receivedReasoningThisChunk = false;
            const decodedChunk = decoder.decode(chunk, { stream: true });
            if (rawPreGatePreview.length < 512) {
                rawPreGatePreview += decodedChunk.slice(0, 512 - rawPreGatePreview.length);
            }
            sseParser.push(decodedChunk, false);

            // Reset first-token deadline while model is actively streaming reasoning/inline-thinking tokens.
            if (receivedReasoningThisChunk) {
                deadline = Date.now() + firstTokenTimeoutMs;
            }

            if (gateDecision) {
                if (gateDecision.decision === 'pass') {
                    return {
                        decision: 'pass',
                        response: createPassthroughResponse(false),
                    };
                }
                safeCancel(reader);
                return {
                    ...gateDecision,
                    bufferedChunks,
                };
            }

            if (sawDone) {
                break;
            }
        }
    }

    // Stream reached [DONE] or EOF while still gated.
    if (gateDecision) {
        if (gateDecision.decision === 'pass') {
            return {
                decision: 'pass',
                response: createPassthroughResponse(true),
            };
        }
        safeCancel(reader);
        return {
            ...gateDecision,
            bufferedChunks,
        };
    }

    const finalInlineSplit = splitInlineThinking(accumulatedVisible);
    const finalVisibleTrimmed = finalInlineSplit.visibleOutsideThink.trim();
    const finalReasoningTrimmed = (
        accumulatedReasoning
        + (accumulatedReasoning && finalInlineSplit.inlineThinking ? '\n' : '')
        + finalInlineSplit.inlineThinking
    ).trim();

    if (
        isTauriSyntheticErrorText(accumulatedVisible, i18nTranslate)
        || isTauriSyntheticErrorText(finalVisibleTrimmed, i18nTranslate)
    ) {
        const errText = isTauriSyntheticErrorText(finalVisibleTrimmed, i18nTranslate)
            ? finalVisibleTrimmed
            : accumulatedVisible;
        safeCancel(reader);
        if (!cfg.retryTauriApiError) {
            return {
                decision: 'pass',
                response: createPassthroughResponse(true),
            };
        }
        const nonRetryable = isNonRetryableErrorMessage(errText);
        return {
            decision: nonRetryable ? 'fail_fast' : 'retry',
            category: 'tauri_api_error',
            reason: truncateReason(errText),
            retryAfterMs: nonRetryable ? null : extractRetryDelayMsFromText(errText, cfg.maxDelayMs),
            bufferedChunks,
        };
    }

    if (finalVisibleTrimmed.length > 0 && isProxyInlineErrorText(finalVisibleTrimmed)) {
        if (cfg.retryProxyInlineErrors === false) {
            return {
                decision: 'pass',
                response: createPassthroughResponse(true),
            };
        }
        safeCancel(reader);
        const nonRetryable = isNonRetryableErrorMessage(finalVisibleTrimmed);
        return {
            decision: nonRetryable ? 'fail_fast' : 'retry',
            category: 'proxy_inline_error',
            reason: truncateReason(finalVisibleTrimmed),
            retryAfterMs: nonRetryable ? null : extractRetryDelayMsFromText(finalVisibleTrimmed, cfg.maxDelayMs),
            bufferedChunks,
        };
    }

    if (hasNonTextPayload || finalVisibleTrimmed.length > 0) {
        return {
            decision: 'pass',
            response: createPassthroughResponse(true),
        };
    }

    safeCancel(reader);

    if (finalReasoningTrimmed.length > 0 || finalInlineSplit.insideUnclosedThink) {
        if (!cfg.retryReasoningOnly) {
            return {
                decision: 'pass',
                response: createPassthroughResponse(true),
            };
        }
        return {
            decision: 'retry',
            category: 'reasoning_only',
            reason: 'Stream ended with reasoning/thinking only and empty visible reply',
            bufferedChunks,
        };
    }

    if (isHtmlErrorPage(rawPreGatePreview)) {
        if (cfg.retryHttpErrors === false) {
            return {
                decision: 'pass',
                response: createPassthroughResponse(true),
            };
        }
        return {
            decision: 'retry',
            category: 'html_error_page',
            reason: 'Upstream returned HTML error page on streaming endpoint',
            bufferedChunks,
        };
    }

    if (!cfg.retryEmptyReplies) {
        return {
            decision: 'pass',
            response: createPassthroughResponse(true),
        };
    }

    return {
        decision: 'retry',
        category: 'empty_reply',
        reason: 'Stream ended with empty visible content',
        bufferedChunks,
    };
}
