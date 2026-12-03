import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
    EXTENSION_NAME,
    DEFAULT_SETTINGS,
    getSettings,
    updateSettings,
    resetSettings,
} from '../src/config.js';

import {
    getTauriErrorPrefixes,
    isTauriSyntheticErrorText,
    isNonRetryableErrorMessage,
    isSafetyFinishReason,
    isSafetyErrorMessage,
    isProxyInlineErrorText,
    isHtmlErrorPage,
    splitInlineThinking,
    classifyHttpStatus,
    classifyNetworkError,
    extractVisibleAndReasoningFromJson,
    inspectNonStreamJson,
    inspectRenderedMessage,
    parseRetryAfterMs,
    extractRetryDelayMsFromText,
} from '../src/error-detector.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, '..');

describe('config.js', () => {
    it('initializes, clamps, updates, and resets settings cleanly', () => {
        const ctx = {
            extensionSettings: {},
            saveCalls: 0,
            saveSettingsDebounced() {
                this.saveCalls += 1;
            },
        };

        const initial = getSettings(ctx);
        assert.equal(ctx.extensionSettings[EXTENSION_NAME], initial);
        assert.equal(initial.enabled, true);
        assert.equal(initial.maxRetries, 5);
        assert.equal(initial.firstRetryDelayMs, 600);
        assert.equal(initial.fallbackAction, 'regenerate');

        const updated = updateSettings(ctx, {
            maxRetries: 999,
            firstRetryDelayMs: -50,
            streamFirstTokenTimeoutMs: 100,
            customRefusalMaxChars: 99999,
            fallbackAction: 'invalid-action',
            retryQuietRequests: true,
        });
        assert.equal(updated.maxRetries, 20);
        assert.equal(updated.firstRetryDelayMs, 0);
        assert.equal(updated.streamFirstTokenTimeoutMs, 5000);
        assert.equal(updated.customRefusalMaxChars, 2000);
        assert.equal(updated.fallbackAction, 'regenerate');
        assert.equal(updated.retryQuietRequests, true);
        assert.equal(ctx.saveCalls, 1);

        updateSettings(ctx, { fallbackAction: 'swipe' });
        assert.equal(ctx.extensionSettings[EXTENSION_NAME].fallbackAction, 'swipe');

        const reset = resetSettings(ctx);
        assert.deepEqual(reset, { ...DEFAULT_SETTINGS });
        assert.equal(ctx.saveCalls, 3);
    });

    it('matches every DEFAULT_SETTINGS key in README.md', () => {
        const readme = fs.readFileSync(path.join(PROJECT_ROOT, 'README.md'), 'utf8');
        for (const key of Object.keys(DEFAULT_SETTINGS)) {
            assert.ok(
                readme.includes(`\`${key}\``),
                `README.md is missing config key: ${key}`,
            );
        }
    });
});

describe('error-detector.js — HTTP status classification', () => {
    it('classifies transient HTTP errors as retryable', () => {
        for (const code of [408, 429, 500, 502, 503, 504, 520, 521, 522, 523, 524, 529]) {
            const res = classifyHttpStatus(code, 'Temporary error');
            assert.equal(res.retryable, true, `Expected HTTP ${code} to be retryable`);
        }
    });

    it('classifies auth, not found, payload too large, and billing errors as fail-fast', () => {
        for (const code of [401, 402, 403, 404, 413, 422]) {
            const res = classifyHttpStatus(code, 'Client error');
            assert.equal(res.retryable, false, `Expected HTTP ${code} to fail fast`);
        }
    });

    it('distinguishes HTTP 429 hard quota exhaustion from transient rate limit', () => {
        const hardQuota = classifyHttpStatus(429, '{"error":{"code":"insufficient_quota","message":"You exceeded your current quota, please check your plan and billing details."}}');
        assert.equal(hardQuota.retryable, false);
        assert.equal(hardQuota.category, 'quota_exceeded');

        const rateLimit = classifyHttpStatus(429, '{"error":{"message":"Rate limit reached for requests per minute (RPM). Try again in 2s."}}');
        assert.equal(rateLimit.retryable, true);
        assert.equal(rateLimit.category, 'http_rate_limit');

        const quotaRpm = classifyHttpStatus(429, 'Quota exceeded: requests per minute limit reached');
        assert.equal(quotaRpm.retryable, true);
    });

    it('fails fast on SillyTavern HTTP 500 wrapping non-retryable upstream errors', () => {
        const wrapped401 = classifyHttpStatus(500, '{"error":{"message":"Invalid API key provided"}}');
        assert.equal(wrapped401.retryable, false);

        const wrappedContext = classifyHttpStatus(500, '{"error":{"message":"maximum context length is 128000 tokens"}}');
        assert.equal(wrappedContext.retryable, false);

        const real500 = classifyHttpStatus(500, '{"error":{"message":"Internal server error"}}');
        assert.equal(real500.retryable, true);
    });

    it('retries transient proxy HTTP 400 but fails fast on normal 400', () => {
        assert.equal(classifyHttpStatus(400, 'Upstream service unavailable, please try again').retryable, true);
        assert.equal(classifyHttpStatus(400, 'Invalid JSON in request body').retryable, false);
        assert.equal(classifyHttpStatus(400, 'Invalid API key and upstream timeout').retryable, false);
    });
});

describe('error-detector.js — Network & Abort classification', () => {
    it('classifies network/timeout errors as retryable', () => {
        for (const err of [
            new TypeError('Failed to fetch'),
            new Error('read ECONNRESET'),
            new Error('connect ETIMEDOUT'),
            new Error('socket hang up'),
            Object.assign(new Error('Request timed out'), { name: 'TimeoutError' }),
        ]) {
            const res = classifyNetworkError(err);
            assert.equal(res.isAbort, false);
            assert.equal(res.retryable, true, `Expected ${err.message} to be retryable`);
        }
    });

    it('never retries AbortError', () => {
        const abortErr = Object.assign(new Error('The operation was aborted'), { name: 'AbortError' });
        const res = classifyNetworkError(abortErr);
        assert.equal(res.isAbort, true);
        assert.equal(res.retryable, false);

        const codeAbort = Object.assign(new Error('Aborted'), { code: 'ABORT_ERR' });
        assert.equal(classifyNetworkError(codeAbort).isAbort, true);
        assert.equal(classifyNetworkError(codeAbort).retryable, false);
    });
});

describe('error-detector.js — TauriTavern HTTP 200 synthetic errors & ST errors', () => {
    it('detects static and dynamic i18n TauriTavern error prefixes', () => {
        assert.equal(isTauriSyntheticErrorText('[API Error]\n502 Bad Gateway'), true);
        assert.equal(isTauriSyntheticErrorText('[API 错误]\n上游连接超时'), true);
        assert.equal(isTauriSyntheticErrorText('[API 錯誤]\n連線重設'), true);
        assert.equal(isTauriSyntheticErrorText('[Ошибка API]\nTimeout'), true);
        assert.equal(isTauriSyntheticErrorText('[旁白] 你好世界'), false);

        const customTranslate = (key) => (key === 'API Error' ? 'APIエラー' : key);
        assert.ok(getTauriErrorPrefixes(customTranslate).includes('[APIエラー]'));
        assert.equal(isTauriSyntheticErrorText('[APIエラー]\n503', customTranslate), true);
    });

    it('retries transient TauriTavern HTTP 200 synthetic errors and fails fast on 401/auth inside them', () => {
        const transient = inspectNonStreamJson({
            id: 'tauritavern-error-1700000001',
            choices: [{ index: 0, message: { role: 'assistant', content: '[API 错误]\nHTTP 503 Service Unavailable' }, finish_reason: 'stop' }],
        });
        assert.equal(transient.ok, false);
        assert.equal(transient.retryable, true);
        assert.equal(transient.category, 'tauri_api_error');

        const authFail = inspectNonStreamJson({
            id: 'tauritavern-error-1700000002',
            choices: [{ index: 0, message: { role: 'assistant', content: '[API Error]\nHTTP 401: Invalid API Key' }, finish_reason: 'stop' }],
        });
        assert.equal(authFail.ok, false);
        assert.equal(authFail.retryable, false);
        assert.equal(authFail.category, 'tauri_api_error_non_retryable');

        const quotaFail = inspectNonStreamJson({
            choices: [{ index: 0, message: { role: 'assistant', content: '[API 错误]\n余额不足，请充值' }, finish_reason: 'stop' }],
        });
        assert.equal(quotaFail.ok, false);
        assert.equal(quotaFail.retryable, false);

        // Respects retryTauriApiError toggle
        const disabledToggle = inspectNonStreamJson(
            {
                id: 'tauritavern-error-1700000003',
                choices: [{ index: 0, message: { role: 'assistant', content: '[API Error]\n502 Bad Gateway' }, finish_reason: 'stop' }],
            },
            { ...DEFAULT_SETTINGS, retryTauriApiError: false },
        );
        assert.equal(disabledToggle.ok, false);
        assert.equal(disabledToggle.retryable, false);
    });

    it('detects standard ST HTTP 200 masked errors and Claude type:"error"', () => {
        const stErrObj = inspectNonStreamJson({ error: { message: 'Upstream 502 Bad Gateway' } });
        assert.equal(stErrObj.ok, false);
        assert.equal(stErrObj.retryable, true);

        const stErrTrue = inspectNonStreamJson({ error: true });
        assert.equal(stErrTrue.ok, false);
        assert.equal(stErrTrue.retryable, true);

        const stQuota = inspectNonStreamJson({ error: { message: 'Too many requests' }, quota_error: true });
        assert.equal(stQuota.ok, false);
        assert.equal(stQuota.retryable, false);

        const claudeOverloaded = inspectNonStreamJson({
            type: 'error',
            error: { type: 'overloaded_error', message: 'Overloaded' },
        });
        assert.equal(claudeOverloaded.ok, false);
        assert.equal(claudeOverloaded.retryable, true);

        const claudeAuth = inspectNonStreamJson({
            type: 'error',
            error: { type: 'authentication_error', message: 'invalid api key' },
        });
        assert.equal(claudeAuth.ok, false);
        assert.equal(claudeAuth.retryable, false);
    });
});

describe('error-detector.js — Safety blocks, reasoning-only, empty replies & custom refusal', () => {
    it('detects Gemini safety blocks, promptFeedback.blockReason, and thinking-only replies', () => {
        const safety = inspectNonStreamJson({
            candidates: [{ finishReason: 'SAFETY', content: { parts: [] } }],
        });
        assert.equal(safety.ok, false);
        assert.equal(safety.retryable, true);
        assert.equal(safety.category, 'safety_block');

        const prohibited = inspectNonStreamJson({
            candidates: [{ finishReason: 'PROHIBITED_CONTENT', content: { parts: [] } }],
        });
        assert.equal(prohibited.ok, false);
        assert.equal(prohibited.retryable, true);

        const promptBlocked = inspectNonStreamJson({
            promptFeedback: { blockReason: 'PROHIBITED_CONTENT' },
            candidates: [],
        });
        assert.equal(promptBlocked.ok, false);
        assert.equal(promptBlocked.retryable, true);
        assert.equal(promptBlocked.category, 'safety_block');

        const thoughtOnly = inspectNonStreamJson({
            candidates: [{
                finishReason: 'STOP',
                content: { parts: [{ thought: true, text: 'Let me think carefully...' }] },
            }],
        });
        assert.equal(thoughtOnly.ok, false);
        assert.equal(thoughtOnly.retryable, true);
        assert.equal(thoughtOnly.category, 'reasoning_only');

        const thoughtPlusVisible = inspectNonStreamJson({
            candidates: [{
                finishReason: 'STOP',
                content: {
                    parts: [
                        { thought: true, text: 'Thinking...' },
                        { text: 'Here is the real answer.' },
                    ],
                },
            }],
        });
        assert.equal(thoughtPlusVisible.ok, true);

        const inlineImage = inspectNonStreamJson({
            candidates: [{
                finishReason: 'STOP',
                content: { parts: [{ inlineData: { mimeType: 'image/png', data: 'AAAA' } }] },
            }],
        });
        assert.equal(inlineImage.ok, true);
    });

    it('detects OpenAI/DeepSeek content_filter, reasoning_content-only, and Claude refusal', () => {
        const cf = inspectNonStreamJson({
            choices: [{ finish_reason: 'content_filter', message: { role: 'assistant', content: '' } }],
        });
        assert.equal(cf.ok, false);
        assert.equal(cf.retryable, true);
        assert.equal(cf.category, 'safety_block');

        const deepseekReasoningOnly = inspectNonStreamJson({
            choices: [{
                finish_reason: 'stop',
                message: { role: 'assistant', reasoning_content: 'Deep thinking...', content: '   ' },
            }],
        });
        assert.equal(deepseekReasoningOnly.ok, false);
        assert.equal(deepseekReasoningOnly.retryable, true);
        assert.equal(deepseekReasoningOnly.category, 'reasoning_only');

        const toolCallOnly = inspectNonStreamJson({
            choices: [{
                finish_reason: 'tool_calls',
                message: { role: 'assistant', content: null, tool_calls: [{ id: '1', type: 'function' }] },
            }],
        });
        assert.equal(toolCallOnly.ok, true);

        const claudeRefusal = inspectNonStreamJson({
            type: 'message',
            stop_reason: 'refusal',
            content: [{ type: 'text', text: '' }],
        });
        assert.equal(claudeRefusal.ok, false);
        assert.equal(claudeRefusal.retryable, true);
        assert.equal(claudeRefusal.category, 'safety_block');

        assert.equal(isSafetyFinishReason('SAFETY'), true);
        assert.equal(isSafetyFinishReason('refusal'), true);
        assert.equal(isSafetyFinishReason('stop'), false);
        assert.equal(isSafetyErrorMessage('Gemini API returned no candidate\nPrompt was blocked due to : SAFETY'), true);
    });

    it('detects empty, whitespace, and "..." placeholder replies', () => {
        const emptyJson = inspectNonStreamJson({ choices: [{ message: { content: '  \n\t  ' }, finish_reason: 'stop' }] });
        assert.equal(emptyJson.ok, false);
        assert.equal(emptyJson.retryable, true);
        assert.equal(emptyJson.category, 'empty_reply');

        for (const text of ['', '   ', '\n', '...']) {
            const res = inspectRenderedMessage(text);
            assert.equal(res.ok, false, `Expected "${text}" to be detected as empty`);
            assert.equal(res.retryable, true);
            assert.equal(res.category, 'empty_reply');
        }

        const normal = inspectRenderedMessage('Hello there, adventurer!');
        assert.equal(normal.ok, true);
    });

    it('enforces customRefusalMaxChars guard and tolerates invalid regex', () => {
        const refusalText = 'Sorry, I cannot fulfill this request.';
        // Disabled by default
        assert.equal(inspectRenderedMessage(refusalText, DEFAULT_SETTINGS).ok, true);

        const enabledCfg = {
            ...DEFAULT_SETTINGS,
            retryCustomRefusalRegex: true,
            customRefusalMaxChars: 100,
        };
        const shortMatch = inspectRenderedMessage(refusalText, enabledCfg);
        assert.equal(shortMatch.ok, false);
        assert.equal(shortMatch.retryable, true);
        assert.equal(shortMatch.category, 'custom_refusal');

        const longStory = `${refusalText} ${'这是一段很长的剧情对话内容。'.repeat(20)}`;
        assert.equal(inspectRenderedMessage(longStory, enabledCfg).ok, true);

        // Invalid regex must not throw
        const badRegexCfg = {
            ...enabledCfg,
            customRefusalPatterns: '[unclosed-regex(',
        };
        assert.equal(inspectRenderedMessage(refusalText, badRegexCfg).ok, true);
    });

    it('extracts Cohere, Kobold, and NovelAI shapes cleanly', () => {
        const cohere = extractVisibleAndReasoningFromJson({
            type: 'content-delta',
            delta: { message: { content: { text: '[API 错误]\n503' } } },
        });
        assert.equal(cohere.providerShape, 'cohere');
        assert.equal(cohere.visibleText, '[API 错误]\n503');

        const kobold = extractVisibleAndReasoningFromJson({ results: [{ text: 'Hello Kobold' }] });
        assert.equal(kobold.visibleText, 'Hello Kobold');

        const nai = extractVisibleAndReasoningFromJson({ output: 'Hello NovelAI' });
        assert.equal(nai.visibleText, 'Hello NovelAI');
    });

    it('parses Retry-After header in seconds and HTTP-date formats with capping', () => {
        assert.equal(parseRetryAfterMs('2', 8000), 2000);
        assert.equal(parseRetryAfterMs('0.5', 8000), 500);
        assert.equal(parseRetryAfterMs('120', 8000), 8000);
        assert.equal(parseRetryAfterMs('', 8000), null);
        assert.equal(parseRetryAfterMs('not-a-date', 8000), null);

        const futureDate = new Date(Date.now() + 3000).toUTCString();
        const parsed = parseRetryAfterMs(futureDate, 8000);
        assert.ok(parsed !== null && parsed >= 1000 && parsed <= 4000, `Unexpected HTTP-date delta: ${parsed}`);

        assert.equal(isNonRetryableErrorMessage('invalid_api_key'), true);
        assert.equal(isNonRetryableErrorMessage('503 Service Unavailable'), false);
    });
});

describe('error-detector.js — Gemini 4 & Playground (PG) proxy hardening', () => {
    it('retries Gemini transient 429 quota/RPM while failing fast on limit: 0 and plain OpenAI billing exhaustion', () => {
        const geminiTransient429 = JSON.stringify({
            error: {
                code: 429,
                status: 'RESOURCE_EXHAUSTED',
                message: 'You exceeded your current quota, please check your plan and billing details. Quota exceeded for metric: generativelanguage.googleapis.com/generate_content_free_tier_requests, limit: 5. Please retry in 14.812s.',
            },
        });
        assert.equal(isNonRetryableErrorMessage(geminiTransient429), false);
        const transientRes = classifyHttpStatus(429, geminiTransient429);
        assert.equal(transientRes.retryable, true);
        assert.equal(transientRes.category, 'http_rate_limit');

        // Gemini limit: 0 with no retry-in / retryDelay -> FAIL-FAST
        const geminiZeroQuota = 'You exceeded your current quota, please check your plan and billing details. Quota exceeded for metric: generativelanguage.googleapis.com/generate_content_free_tier_requests, limit: 0, model: gemini-4-neon';
        assert.equal(isNonRetryableErrorMessage(geminiZeroQuota), true);
        const zeroRes = classifyHttpStatus(429, geminiZeroQuota);
        assert.equal(zeroRes.retryable, false);
        assert.equal(zeroRes.category, 'quota_exceeded');

        // Plain OpenAI quota exhaustion (no Gemini/RPM/retry-in cue) -> FAIL-FAST
        const plainOpenAiQuota = 'You exceeded your current quota, please check your plan and billing details.';
        assert.equal(isNonRetryableErrorMessage(plainOpenAiQuota), true);
        const openAiRes = classifyHttpStatus(429, plainOpenAiQuota);
        assert.equal(openAiRes.retryable, false);
        assert.equal(openAiRes.category, 'quota_exceeded');
    });

    it('classifies Gemini 4 capacity/high-demand/unavailable errors as retryable across HTTP 429, 400, and HTTP 200 banners', () => {
        const retryableMessages = [
            'MODEL_CAPACITY_EXHAUSTED',
            'No capacity available for model gemini-4-neon',
            'This model is currently experiencing high demand. Spikes in demand are usually temporary. Please try again later.',
            'Resource has been exhausted',
            'Resource has been exhausted (e.g. check quota).',
            'Service unavailable',
            'Temporarily unavailable',
        ];

        for (const msg of retryableMessages) {
            assert.equal(isNonRetryableErrorMessage(msg), false, `Should not fail fast: ${msg}`);
            assert.equal(classifyHttpStatus(429, msg).retryable, true, `HTTP 429 should retry: ${msg}`);
            assert.equal(classifyHttpStatus(400, msg).retryable, true, `HTTP 400 should retry: ${msg}`);
            assert.equal(isProxyInlineErrorText(msg), true, `Inline banner should match: ${msg}`);

            const inspected = inspectNonStreamJson({
                choices: [{ message: { role: 'assistant', content: msg }, finish_reason: 'stop' }],
            });
            assert.equal(inspected.ok, false, `Non-stream JSON should detect banner: ${msg}`);
            assert.equal(inspected.retryable, true, `Non-stream JSON should retry banner: ${msg}`);
            assert.equal(inspected.category, 'proxy_inline_error');
        }
    });

    it('splits inline <think>/<thought> tags and detects reasoning-only vs valid replies', () => {
        const completeOnly = splitInlineThinking('<think>Let me analyze the plot...</think>');
        assert.equal(completeOnly.visibleOutsideThink.trim(), '');
        assert.equal(completeOnly.inlineThinking, 'Let me analyze the plot...');
        assert.equal(completeOnly.insideUnclosedThink, false);

        const unclosedOnly = splitInlineThinking('<thought>Still thinking when truncated');
        assert.equal(unclosedOnly.visibleOutsideThink.trim(), '');
        assert.equal(unclosedOnly.inlineThinking, 'Still thinking when truncated');
        assert.equal(unclosedOnly.insideUnclosedThink, true);

        const partial = splitInlineThinking('<thi');
        assert.equal(partial.partialOpenTag, true);

        const jsonCompleteThink = inspectNonStreamJson({
            choices: [{ message: { role: 'assistant', content: '<think>only thoughts</think>' }, finish_reason: 'stop' }],
        });
        assert.equal(jsonCompleteThink.ok, false);
        assert.equal(jsonCompleteThink.retryable, true);
        assert.equal(jsonCompleteThink.category, 'reasoning_only');

        const jsonUnclosedThink = inspectNonStreamJson({
            choices: [{ message: { role: 'assistant', content: '<thought>cut off mid-thought...' }, finish_reason: 'length' }],
        });
        assert.equal(jsonUnclosedThink.ok, false);
        assert.equal(jsonUnclosedThink.retryable, true);
        assert.equal(jsonUnclosedThink.category, 'reasoning_only');

        const renderedCompleteThink = inspectRenderedMessage('<think>only thoughts</think>');
        assert.equal(renderedCompleteThink.ok, false);
        assert.equal(renderedCompleteThink.retryable, true);
        assert.equal(renderedCompleteThink.category, 'reasoning_only');

        const renderedUnclosedThink = inspectRenderedMessage('<thought>truncated thought');
        assert.equal(renderedUnclosedThink.ok, false);
        assert.equal(renderedUnclosedThink.retryable, true);
        assert.equal(renderedUnclosedThink.category, 'reasoning_only');

        const jsonWithVisible = inspectNonStreamJson({
            choices: [{ message: { role: 'assistant', content: '<think>hmm</think>Hello' }, finish_reason: 'stop' }],
        });
        assert.equal(jsonWithVisible.ok, true);

        const renderedWithVisible = inspectRenderedMessage('<think>hmm</think>Hello');
        assert.equal(renderedWithVisible.ok, true);
    });

    it('detects AI Studio / PG HTTP 200 inline error banners, fails fast on auth banners, and avoids RP prose false positives', () => {
        for (const banner of [
            'An internal error has occurred.',
            'Something went wrong. Please try again.',
            '[Proxy Error] 502',
            '模型返回空内容',
        ]) {
            assert.equal(isProxyInlineErrorText(banner), true, `Expected banner match: ${banner}`);
            const res = inspectNonStreamJson({
                choices: [{ message: { role: 'assistant', content: banner }, finish_reason: 'stop' }],
            });
            assert.equal(res.ok, false);
            assert.equal(res.retryable, true, `Expected retryable banner: ${banner}`);
            assert.equal(res.category, 'proxy_inline_error');

            // Respects retryProxyInlineErrors: false toggle
            const disabled = inspectNonStreamJson(
                { choices: [{ message: { role: 'assistant', content: banner }, finish_reason: 'stop' }] },
                { ...DEFAULT_SETTINGS, retryProxyInlineErrors: false },
            );
            assert.equal(disabled.retryable, false);
        }

        // Auth error inside inline banner -> FAIL-FAST
        assert.equal(isProxyInlineErrorText('[Error] 401 Invalid API key'), true);
        const authBanner = inspectNonStreamJson({
            choices: [{ message: { role: 'assistant', content: '[Error] 401 Invalid API key' }, finish_reason: 'stop' }],
        });
        assert.equal(authBanner.ok, false);
        assert.equal(authBanner.retryable, false);
        assert.equal(authBanner.category, 'proxy_inline_error_non_retryable');

        // Normal RP prose must NEVER false-trigger!
        const rpProse = 'Something went wrong. She dropped her teacup and stared at the doorway.';
        assert.equal(isProxyInlineErrorText(rpProse), false);
        assert.equal(inspectRenderedMessage(rpProse).ok, true);
        assert.equal(inspectNonStreamJson({
            choices: [{ message: { role: 'assistant', content: rpProse }, finish_reason: 'stop' }],
        }).ok, true);
    });

    it('extracts Gemini 4 thinking fields, boolean delta.thought adapter, and Google/Vertex thought_signature metadata', () => {
        // delta.thought string
        const deltaThoughtStr = extractVisibleAndReasoningFromJson({
            choices: [{ delta: { thought: 'Analyzing Gemini 4 argon state...' } }],
        });
        assert.equal(deltaThoughtStr.reasoningText, 'Analyzing Gemini 4 argon state...');
        assert.equal(deltaThoughtStr.visibleText, '');

        // delta.thought === true + delta.content boolean adapter (routes content to reasoningText, NOT visibleText!)
        const deltaThoughtBool = extractVisibleAndReasoningFromJson({
            choices: [{ delta: { thought: true, content: 'Hidden chain of thought' } }],
        });
        assert.equal(deltaThoughtBool.reasoningText, 'Hidden chain of thought');
        assert.equal(deltaThoughtBool.visibleText, '');
        assert.equal(deltaThoughtBool.hasThoughtMetadata, true);
        assert.equal(deltaThoughtBool.hasNonTextPayload, false);

        // extra_content.google.thought_signature
        const googleSig = extractVisibleAndReasoningFromJson({
            choices: [{
                delta: {
                    content: '',
                    extra_content: { google: { thought_signature: 'CmQK...' } },
                },
            }],
        });
        assert.equal(googleSig.hasThoughtMetadata, true);
        assert.equal(googleSig.hasNonTextPayload, false);
        assert.equal(googleSig.visibleText, '');

        // extra_content.vertex.thought_signature
        const vertexSig = extractVisibleAndReasoningFromJson({
            choices: [{
                delta: {
                    content: '',
                    extra_content: { vertex: { thought_signature: 'Vx99...' } },
                },
            }],
        });
        assert.equal(vertexSig.hasThoughtMetadata, true);
        assert.equal(vertexSig.hasNonTextPayload, false);
        assert.equal(vertexSig.visibleText, '');
    });

    it('unwraps Gemini array responses and detects non-standard PG JSON error payloads', () => {
        const arrayErr = inspectNonStreamJson([
            { error: { code: 503, message: 'The model is overloaded' } },
        ]);
        assert.equal(arrayErr.ok, false);
        assert.equal(arrayErr.retryable, true);
        assert.equal(arrayErr.category, 'api_error');

        const arrayOk = inspectNonStreamJson([
            { candidates: [{ content: { parts: [{ text: 'Hi' }] }, finishReason: 'STOP' }] },
        ]);
        assert.equal(arrayOk.ok, true);

        const pgSuccessFalse = inspectNonStreamJson({ success: false, message: 'upstream busy' });
        assert.equal(pgSuccessFalse.ok, false);
        assert.equal(pgSuccessFalse.retryable, true);

        const pgCode503 = inspectNonStreamJson({ code: 503, msg: 'overloaded' });
        assert.equal(pgCode503.ok, false);
        assert.equal(pgCode503.retryable, true);
    });

    it('handles expanded SAFETY_FINISH_REASONS, empty finish_reason fallback to native_finish_reason, and benign blockReason', () => {
        for (const reason of ['model_armor', 'malformed_function_call', 'jailbreak', 'image_prohibited_content']) {
            assert.equal(isSafetyFinishReason(reason), true, `Expected safety finish reason: ${reason}`);
            assert.equal(isSafetyFinishReason(reason.toUpperCase()), true);
        }

        const nativeFallback = inspectNonStreamJson({
            choices: [{
                finish_reason: '',
                native_finish_reason: 'PROHIBITED_CONTENT',
                message: { role: 'assistant', content: '' },
            }],
        });
        assert.equal(nativeFallback.ok, false);
        assert.equal(nativeFallback.retryable, true);
        assert.equal(nativeFallback.category, 'safety_block');

        // Benign BLOCK_REASON_UNSPECIFIED must be ignored when reply has visible text
        const benignBlock = inspectNonStreamJson({
            promptFeedback: { blockReason: 'BLOCK_REASON_UNSPECIFIED' },
            candidates: [{ finishReason: 'STOP', content: { parts: [{ text: 'Totally fine response.' }] } }],
        });
        assert.equal(benignBlock.ok, true);
    });

    it('extracts retry delays from Gemini/PG error bodies and detects HTML error pages', () => {
        assert.equal(extractRetryDelayMsFromText('Please retry in 14.812s.', 30000), 14812);
        assert.equal(extractRetryDelayMsFromText('{"retryDelay": "15s"}', 30000), 15000);
        assert.equal(extractRetryDelayMsFromText('{"retry_after_ms": 2500}', 30000), 2500);
        assert.equal(extractRetryDelayMsFromText('Please retry in 90s.', 15000), 15000);
        assert.equal(extractRetryDelayMsFromText('No delay here', 15000), null);

        assert.equal(isHtmlErrorPage('<!DOCTYPE html><html><title>502 Bad Gateway</title></html>'), true);
        assert.equal(isHtmlErrorPage('<html><body>Cloudflare 524</body></html>'), true);
        assert.equal(isHtmlErrorPage('plain body', 'text/html; charset=utf-8'), true);
        assert.equal(isHtmlErrorPage('{"choices":[]}', 'application/json'), false);
    });
});
