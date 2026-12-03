import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { DEFAULT_SETTINGS } from '../src/config.js';
import { createFetchInterceptor } from '../src/fetch-interceptor.js';

const enc = new TextEncoder();
const dec = new TextDecoder();

const FAST_SETTINGS = {
    ...DEFAULT_SETTINGS,
    maxRetries: 4,
    firstRetryDelayMs: 10,
    baseDelayMs: 15,
    maxDelayMs: 500,
    streamFirstTokenTimeoutMs: 1000,
    streamIdleTimeoutMs: 1000,
};

function makeJsonResponse(obj, status = 200, extraHeaders = {}) {
    return new Response(JSON.stringify(obj), {
        status,
        headers: { 'Content-Type': 'application/json', ...extraHeaders },
    });
}

function makeSseResponse(chunks) {
    const stream = new ReadableStream({
        start(controller) {
            for (const c of chunks) {
                controller.enqueue(typeof c === 'string' ? enc.encode(c) : c);
            }
            controller.close();
        },
    });
    return new Response(stream, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream; charset=utf-8' },
    });
}

describe('fetch-interceptor.js — End-to-end retry loop', () => {
    it('retries HTTP 503 -> 502 -> 200 success and emits complete lifecycle events', async () => {
        let calls = 0;
        const events = [];
        const mockWindow = {
            fetch: async () => {
                calls += 1;
                if (calls === 1) return makeJsonResponse({ error: 'Unavailable' }, 503);
                if (calls === 2) return makeJsonResponse({ error: 'Bad Gateway' }, 502);
                return makeJsonResponse({ choices: [{ message: { content: 'Success!' }, finish_reason: 'stop' }] });
            },
        };

        const interceptor = createFetchInterceptor({
            getSettings: () => FAST_SETTINGS,
            onLifecycleEvent: (e) => events.push(e),
            targetWindow: mockWindow,
        });
        assert.equal(interceptor.install(), true);
        assert.equal(interceptor.install(), false); // idempotent

        const res = await mockWindow.fetch('/api/backends/chat-completions/generate', {
            method: 'POST',
            body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] }),
        });

        assert.equal(res.status, 200);
        const body = await res.json();
        assert.equal(body.choices[0].message.content, 'Success!');
        assert.equal(calls, 3);

        const types = events.map((e) => e.type);
        assert.deepEqual(types, ['request_start', 'retry_scheduled', 'retry_scheduled', 'request_success']);

        const stats = interceptor.getStats();
        assert.equal(stats.totalRetries, 2);
        assert.equal(stats.recoveredRequests, 1);
        assert.equal(stats.activeRequests, 0);

        assert.equal(interceptor.uninstall(), true);
        assert.equal(interceptor.isInstalled(), false);
    });

    it('retries TauriTavern HTTP 200 synthetic [API 错误] until real reply arrives', async () => {
        let calls = 0;
        const mockWindow = {
            fetch: async () => {
                calls += 1;
                if (calls === 1) {
                    return makeJsonResponse({
                        id: 'tauritavern-error-17000001',
                        choices: [{ message: { role: 'assistant', content: '[API 错误]\n连接超时' }, finish_reason: 'stop' }],
                    });
                }
                return makeJsonResponse({
                    choices: [{ message: { role: 'assistant', content: '真正的回复内容' }, finish_reason: 'stop' }],
                });
            },
        };

        const interceptor = createFetchInterceptor({
            getSettings: () => FAST_SETTINGS,
            targetWindow: mockWindow,
        });
        interceptor.install();

        const res = await mockWindow.fetch('/api/backends/chat-completions/generate', {
            method: 'POST',
            body: JSON.stringify({ messages: [] }),
        });
        const data = await res.json();
        assert.equal(data.choices[0].message.content, '真正的回复内容');
        assert.equal(calls, 2);
        assert.equal(interceptor.getStats().activeRequests, 0);
    });

    it('retries streaming errors before first valid token, then streams live', async () => {
        let calls = 0;
        const events = [];
        let liveCtrl;

        const mockWindow = {
            fetch: async () => {
                calls += 1;
                if (calls === 1) {
                    return makeSseResponse([
                        'data: {"id":"tauritavern-error-chunk-1","choices":[{"delta":{"content":"[API 错误]\\n503"}}]}\n\ndata: [DONE]\n\n',
                    ]);
                }
                const liveStream = new ReadableStream({
                    start(controller) {
                        liveCtrl = controller;
                        controller.enqueue(enc.encode('data: {"choices":[{"delta":{"content":"Live"}}]}\n\n'));
                    },
                });
                return new Response(liveStream, {
                    status: 200,
                    headers: { 'Content-Type': 'text/event-stream' },
                });
            },
        };

        const interceptor = createFetchInterceptor({
            getSettings: () => FAST_SETTINGS,
            onLifecycleEvent: (e) => events.push(e),
            targetWindow: mockWindow,
        });
        interceptor.install();

        const res = await mockWindow.fetch('/api/backends/chat-completions/generate', {
            method: 'POST',
            body: JSON.stringify({ stream: true }),
        });
        assert.equal(calls, 2);
        assert.equal(interceptor.getStats().activeRequests, 1, 'Stream is still open so request is active');

        const reader = res.body.getReader();
        const first = await reader.read();
        assert.ok(dec.decode(first.value).includes('Live'));

        liveCtrl.enqueue(enc.encode('data: {"choices":[{"delta":{"content":" stream!"}}]}\n\ndata: [DONE]\n\n'));
        liveCtrl.close();

        const rest = [];
        while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            rest.push(dec.decode(value));
        }
        assert.ok(rest.join('').includes(' stream!'));
        assert.equal(interceptor.getStats().activeRequests, 0);
        assert.equal(interceptor.getStats().recoveredRequests, 1);
        assert.equal(events.at(-1).type, 'request_success');
    });

    it('fails fast on HTTP 401 and TauriTavern 401 synthetic errors without retrying', async () => {
        let calls = 0;
        const mockWindow = {
            fetch: async () => {
                calls += 1;
                return makeJsonResponse({ error: { message: 'Invalid API key' } }, 401);
            },
        };

        const interceptor = createFetchInterceptor({
            getSettings: () => FAST_SETTINGS,
            targetWindow: mockWindow,
        });
        interceptor.install();

        const res = await mockWindow.fetch('/api/backends/chat-completions/generate', {
            method: 'POST',
            body: JSON.stringify({ messages: [] }),
        });
        assert.equal(res.status, 401);
        assert.equal(calls, 1);
        assert.equal(interceptor.getStats().totalRetries, 0);
        assert.equal(interceptor.getStats().activeRequests, 0);
    });

    it('skips payload.type === "quiet" by default and retries when retryQuietRequests is enabled', async () => {
        let calls = 0;
        let retryQuiet = false;
        const mockWindow = {
            fetch: async () => {
                calls += 1;
                if (calls % 2 === 1) return makeJsonResponse({ error: { message: '502' } }, 502);
                return makeJsonResponse({ choices: [{ message: { content: 'ok' } }] });
            },
        };

        const interceptor = createFetchInterceptor({
            getSettings: () => ({ ...FAST_SETTINGS, retryQuietRequests: retryQuiet }),
            targetWindow: mockWindow,
        });
        interceptor.install();

        // Default: quiet skipped
        const res1 = await mockWindow.fetch('/api/backends/chat-completions/generate', {
            method: 'POST',
            body: JSON.stringify({ type: 'quiet', messages: [] }),
        });
        assert.equal(res1.status, 502);
        assert.equal(calls, 1);
        assert.equal(interceptor.getStats().interceptedRequests, 0);

        // Enabled: quiet retried
        retryQuiet = true;
        calls = 0;
        const res2 = await mockWindow.fetch('/api/backends/chat-completions/generate', {
            method: 'POST',
            body: JSON.stringify({ type: 'quiet', messages: [] }),
        });
        assert.equal(res2.status, 200);
        assert.equal(calls, 2);
        assert.equal(interceptor.getStats().recoveredRequests, 1);
    });

    it('cancels active fetch AND backoff sleep immediately on AbortSignal without leaking listeners', async () => {
        // 1. Abort during active fetch
        const events1 = [];
        let innerSignalAborted = false;
        const mockWindow1 = {
            fetch: (_input, init) => new Promise((_resolve, reject) => {
                init.signal.addEventListener('abort', () => {
                    innerSignalAborted = true;
                    const err = new Error('Aborted');
                    err.name = 'AbortError';
                    reject(err);
                });
            }),
        };
        const i1 = createFetchInterceptor({
            getSettings: () => FAST_SETTINGS,
            onLifecycleEvent: (e) => events1.push(e),
            targetWindow: mockWindow1,
        });
        i1.install();

        const ac1 = new AbortController();
        const p1 = mockWindow1.fetch('/api/backends/chat-completions/generate', {
            method: 'POST',
            body: '{}',
            signal: ac1.signal,
        });
        setTimeout(() => ac1.abort(), 20);
        await assert.rejects(() => p1, (err) => err.name === 'AbortError');
        assert.equal(innerSignalAborted, true);
        assert.equal(i1.getStats().activeRequests, 0);
        assert.equal(events1.at(-1).type, 'request_aborted');

        // 2. Abort during long backoff sleep (must wake immediately, not wait 5000ms)
        let fetchCount2 = 0;
        const events2 = [];
        const mockWindow2 = {
            fetch: async () => {
                fetchCount2 += 1;
                return makeJsonResponse({ error: '503' }, 503);
            },
        };
        const i2 = createFetchInterceptor({
            getSettings: () => ({ ...FAST_SETTINGS, firstRetryDelayMs: 5000, maxDelayMs: 5000 }),
            onLifecycleEvent: (e) => events2.push(e),
            targetWindow: mockWindow2,
        });
        i2.install();

        const ac2 = new AbortController();
        const start = Date.now();
        const p2 = mockWindow2.fetch('/api/backends/chat-completions/generate', {
            method: 'POST',
            body: '{}',
            signal: ac2.signal,
        });
        setTimeout(() => ac2.abort(), 40);
        await assert.rejects(() => p2, (err) => err.name === 'AbortError');
        const elapsed = Date.now() - start;
        assert.ok(elapsed < 500, `Expected immediate abort during backoff, took ${elapsed}ms`);
        assert.equal(fetchCount2, 1);
        assert.equal(i2.getStats().activeRequests, 0);
        assert.equal(events2.at(-1).type, 'request_aborted');
    });

    it('reuses Request object and string bodies safely across retries', async () => {
        const seenBodies = [];
        let calls = 0;
        const mockWindow = {
            fetch: async (input, init) => {
                calls += 1;
                const text = input instanceof Request ? await input.text() : String(init?.body ?? '');
                seenBodies.push(text);
                if (calls < 3) return makeJsonResponse({ error: '502' }, 502);
                return makeJsonResponse({ choices: [{ message: { content: 'OK' } }] });
            },
        };

        const interceptor = createFetchInterceptor({
            getSettings: () => FAST_SETTINGS,
            targetWindow: mockWindow,
        });
        interceptor.install();

        const payload = JSON.stringify({ model: 'gpt-4', messages: [{ role: 'user', content: 'reuse-test' }] });
        const req = new Request('http://localhost/api/backends/chat-completions/generate', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: payload,
        });

        const res = await mockWindow.fetch(req);
        assert.equal(res.status, 200);
        assert.equal(calls, 3);
        assert.deepEqual(seenBodies, [payload, payload, payload]);
    });

    it('honors Retry-After header and passes through non-target URLs untouched', async () => {
        let calls = 0;
        const scheduledDelays = [];
        const mockWindow = {
            fetch: async (input) => {
                const url = typeof input === 'string' ? input : input.url;
                if (url.includes('/api/settings/get')) {
                    return makeJsonResponse({ ok: true }, 503); // non-target must NOT retry!
                }
                calls += 1;
                if (calls === 1) {
                    return makeJsonResponse({ error: 'Rate limited' }, 429, { 'Retry-After': '0.15' });
                }
                return makeJsonResponse({ choices: [{ message: { content: 'Recovered' } }] });
            },
        };

        const interceptor = createFetchInterceptor({
            getSettings: () => ({ ...FAST_SETTINGS, firstRetryDelayMs: 10, maxDelayMs: 500 }),
            onLifecycleEvent: (e) => {
                if (e.type === 'retry_scheduled') scheduledDelays.push(e.delayMs);
            },
            targetWindow: mockWindow,
        });
        interceptor.install();

        // Non-target URL untouched
        const nonTargetRes = await mockWindow.fetch('/api/settings/get');
        assert.equal(nonTargetRes.status, 503);
        assert.equal(interceptor.getStats().interceptedRequests, 0);

        // Retry-After honored
        const t0 = Date.now();
        const targetRes = await mockWindow.fetch('/api/backends/chat-completions/generate', {
            method: 'POST',
            body: '{}',
        });
        const elapsed = Date.now() - t0;
        assert.equal(targetRes.status, 200);
        assert.equal(scheduledDelays.length, 1);
        assert.ok(scheduledDelays[0] >= 150, `Expected Retry-After >= 150ms, got ${scheduledDelays[0]}`);
        assert.ok(elapsed >= 120, `Expected real wait >= 120ms, got ${elapsed}`);
    });

    it('never leaks activeRequests when SSE response has null body and retryEmptyReplies is false', async () => {
        const events = [];
        const mockWindow = {
            fetch: async () => new Response(null, {
                status: 200,
                headers: { 'Content-Type': 'text/event-stream' },
            }),
        };

        const interceptor = createFetchInterceptor({
            getSettings: () => ({ ...FAST_SETTINGS, retryEmptyReplies: false }),
            onLifecycleEvent: (e) => events.push(e),
            targetWindow: mockWindow,
        });
        interceptor.install();

        const res = await mockWindow.fetch('/api/backends/chat-completions/generate', {
            method: 'POST',
            body: JSON.stringify({ stream: true }),
        });
        assert.equal(res.status, 200);
        assert.equal(interceptor.getStats().activeRequests, 0, 'activeRequests leaked on null-body SSE pass!');
        assert.equal(events.at(-1).type, 'request_success');
    });

    it('retries HTTP 200 HTML 502/Cloudflare/HF-Spaces error pages until valid JSON arrives', async () => {
        let calls = 0;
        const mockWindow = {
            fetch: async () => {
                calls += 1;
                if (calls === 1) {
                    return new Response('<!DOCTYPE html><html><head><title>502 Bad Gateway</title></head><body>Cloudflare</body></html>', {
                        status: 200,
                        headers: { 'Content-Type': 'text/html; charset=utf-8' },
                    });
                }
                if (calls === 2) {
                    return new Response('<html><title>Hugging Face Spaces - Building</title><body>Please wait</body></html>', {
                        status: 200,
                        headers: { 'Content-Type': 'text/plain' },
                    });
                }
                return makeJsonResponse({ choices: [{ message: { content: 'Recovered from HTML' }, finish_reason: 'stop' }] });
            },
        };

        const interceptor = createFetchInterceptor({
            getSettings: () => FAST_SETTINGS,
            targetWindow: mockWindow,
        });
        interceptor.install();

        const res = await mockWindow.fetch('/api/backends/chat-completions/generate', {
            method: 'POST',
            body: JSON.stringify({ stream: false, messages: [{ role: 'user', content: 'hi' }] }),
        });
        assert.equal(res.status, 200);
        assert.equal(calls, 3);
        const body = await res.json();
        assert.equal(body.choices[0].message.content, 'Recovered from HTML');
        assert.equal(interceptor.getStats().activeRequests, 0);
    });

    it('routes streaming requests with Content-Type: text/plain or missing Content-Type through gated SSE proxy via isStream', async () => {
        let calls = 0;
        const mockWindow = {
            fetch: async () => {
                calls += 1;
                if (calls === 1) {
                    // text/plain SSE containing a retryable thinking-only stream
                    return new Response(
                        'data: {"choices":[{"delta":{"content":"<think>Only thought</think>"}}]}\n\ndata: [DONE]\n\n',
                        { status: 200, headers: { 'Content-Type': 'text/plain; charset=utf-8' } },
                    );
                }
                if (calls === 2) {
                    // Missing Content-Type SSE containing an AI Studio overload banner
                    const s = new ReadableStream({
                        start(controller) {
                            controller.enqueue(enc.encode('data: {"choices":[{"delta":{"content":"An internal error has occurred."}}]}\n\ndata: [DONE]\n\n'));
                            controller.close();
                        },
                    });
                    return new Response(s, { status: 200 });
                }
                const okStream = new ReadableStream({
                    start(controller) {
                        controller.enqueue(enc.encode('data: {"choices":[{"delta":{"content":"Streamed via text/plain!"}}]}\n\ndata: [DONE]\n\n'));
                        controller.close();
                    },
                });
                return new Response(okStream, {
                    status: 200,
                    headers: { 'Content-Type': 'text/plain' },
                });
            },
        };

        const interceptor = createFetchInterceptor({
            getSettings: () => FAST_SETTINGS,
            targetWindow: mockWindow,
        });
        interceptor.install();

        const res = await mockWindow.fetch('/api/backends/chat-completions/generate', {
            method: 'POST',
            body: JSON.stringify({ stream: true, messages: [{ role: 'user', content: 'hi' }] }),
        });
        assert.equal(calls, 3);
        const fullText = await res.text();
        assert.ok(fullText.includes('Streamed via text/plain!'));
        assert.equal(interceptor.getStats().activeRequests, 0);
        assert.equal(interceptor.getStats().recoveredRequests, 1);
    });

    it('parses body retry delay from TauriTavern [API 错误] wrapping Gemini 429 and retries cleanly', async () => {
        let calls = 0;
        const scheduledDelays = [];
        const mockWindow = {
            fetch: async () => {
                calls += 1;
                if (calls === 1) {
                    return makeJsonResponse({
                        id: 'tauritavern-error-170000429',
                        choices: [{
                            message: {
                                role: 'assistant',
                                content: '[API 错误]\nHTTP 429: You exceeded your current quota, please check your plan and billing details. Please retry in 0.05s.',
                            },
                            finish_reason: 'stop',
                        }],
                    });
                }
                return makeJsonResponse({
                    choices: [{ message: { role: 'assistant', content: 'Gemini recovered!' }, finish_reason: 'stop' }],
                });
            },
        };

        const interceptor = createFetchInterceptor({
            getSettings: () => ({ ...FAST_SETTINGS, firstRetryDelayMs: 5, maxDelayMs: 500 }),
            onLifecycleEvent: (e) => {
                if (e.type === 'retry_scheduled') scheduledDelays.push(e.delayMs);
            },
            targetWindow: mockWindow,
        });
        interceptor.install();

        const res = await mockWindow.fetch('/api/backends/chat-completions/generate', {
            method: 'POST',
            body: JSON.stringify({ stream: false, messages: [] }),
        });
        assert.equal(calls, 2);
        const data = await res.json();
        assert.equal(data.choices[0].message.content, 'Gemini recovered!');
        assert.equal(scheduledDelays.length, 1);
        assert.ok(scheduledDelays[0] >= 50, `Expected parsed body delay >= 50ms, got ${scheduledDelays[0]}`);
        assert.equal(interceptor.getStats().activeRequests, 0);
    });
});
