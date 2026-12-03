import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';

import worker from '../optional-proxy/cloudflare-worker.js';

const enc = new TextEncoder();
const dec = new TextDecoder();
const realFetch = globalThis.fetch;

afterEach(() => {
    globalThis.fetch = realFetch;
});

function makeCtx() {
    const promises = [];
    return {
        waitUntil(p) { promises.push(p); },
        async flush() { await Promise.allSettled(promises); },
    };
}

describe('optional-proxy/cloudflare-worker.js', () => {
    it('handles OPTIONS CORS preflight and protects against open-relay abuse', async () => {
        const preflight = await worker.fetch(
            new Request('https://proxy.example.workers.dev/v1/chat/completions', { method: 'OPTIONS' }),
            { UPSTREAM_BASE_URL: 'https://api.openai.com' },
            makeCtx(),
        );
        assert.equal(preflight.status, 204);
        assert.equal(preflight.headers.get('Access-Control-Allow-Origin'), '*');

        // X-Target-Base-Url without PROXY_ACCESS_TOKEN -> 403 Forbidden
        const openRelayAttempt = await worker.fetch(
            new Request('https://proxy.example.workers.dev/v1/chat/completions', {
                method: 'POST',
                headers: { 'X-Target-Base-Url': 'https://evil.example.com' },
                body: JSON.stringify({ messages: [] }),
            }),
            { UPSTREAM_BASE_URL: 'https://api.openai.com' },
            makeCtx(),
        );
        assert.equal(openRelayAttempt.status, 403);

        // Wrong token when PROXY_ACCESS_TOKEN is configured -> 401 Unauthorized
        const badTokenAttempt = await worker.fetch(
            new Request('https://proxy.example.workers.dev/v1/chat/completions', {
                method: 'POST',
                headers: {
                    'X-Proxy-Token': 'wrong-secret',
                    'X-Target-Base-Url': 'https://custom.example.com',
                },
                body: JSON.stringify({ messages: [] }),
            }),
            { UPSTREAM_BASE_URL: 'https://api.openai.com', PROXY_ACCESS_TOKEN: 'right-secret' },
            makeCtx(),
        );
        assert.equal(badTokenAttempt.status, 401);

        // Valid token with X-Target-Base-Url -> routes to dynamic target and strips secret headers
        let capturedUrl = null;
        let capturedHeaders = null;
        globalThis.fetch = async (url, init) => {
            capturedUrl = url;
            capturedHeaders = init.headers;
            return new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }), {
                status: 200,
                headers: { 'Content-Type': 'application/json' },
            });
        };

        const okDynamic = await worker.fetch(
            new Request('https://proxy.example.workers.dev/v1/chat/completions?proxy_token=right-secret', {
                method: 'POST',
                headers: {
                    'X-Target-Base-Url': 'https://custom.example.com/v1',
                    'Authorization': 'Bearer sk-test',
                },
                body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] }),
            }),
            { UPSTREAM_BASE_URL: 'https://api.openai.com', PROXY_ACCESS_TOKEN: 'right-secret' },
            makeCtx(),
        );
        assert.equal(okDynamic.status, 200);
        // Also verifies /v1 dedup and proxy_token removal!
        assert.equal(capturedUrl, 'https://custom.example.com/v1/chat/completions');
        assert.equal(capturedHeaders.get('x-proxy-token'), null);
        assert.equal(capturedHeaders.get('x-target-base-url'), null);
        assert.equal(capturedHeaders.get('authorization'), 'Bearer sk-test');
    });

    it('retries non-streaming HTTP 502 -> 503 -> 200 and fails fast on HTTP 401', async () => {
        let calls = 0;
        globalThis.fetch = async () => {
            calls += 1;
            if (calls === 1) return new Response('Bad Gateway', { status: 502, headers: { 'Retry-After': '0.01' } });
            if (calls === 2) return new Response('Service Unavailable', { status: 503, headers: { 'Retry-After': '0.01' } });
            return new Response(
                JSON.stringify({ choices: [{ message: { content: 'Recovered non-stream!' }, finish_reason: 'stop' }] }),
                { status: 200, headers: { 'Content-Type': 'application/json' } },
            );
        };

        const res = await worker.fetch(
            new Request('https://proxy.example.workers.dev/v1/chat/completions', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ stream: false, messages: [] }),
            }),
            { UPSTREAM_BASE_URL: 'https://api.openai.com', MAX_RETRIES: '4' },
            makeCtx(),
        );
        assert.equal(res.status, 200);
        assert.equal(calls, 3);
        const body = await res.json();
        assert.equal(body.choices[0].message.content, 'Recovered non-stream!');

        // HTTP 401 fail-fast (must NOT retry)
        let authCalls = 0;
        globalThis.fetch = async () => {
            authCalls += 1;
            return new Response(JSON.stringify({ error: { message: 'Invalid API key' } }), {
                status: 401,
                headers: { 'Content-Type': 'application/json' },
            });
        };
        const authRes = await worker.fetch(
            new Request('https://proxy.example.workers.dev/v1/chat/completions', {
                method: 'POST',
                body: JSON.stringify({ stream: false, messages: [] }),
            }),
            { UPSTREAM_BASE_URL: 'https://api.openai.com', MAX_RETRIES: '4' },
            makeCtx(),
        );
        assert.equal(authRes.status, 401);
        assert.equal(authCalls, 1);
    });

    it('retries Gemini SAFETY block and returns clean candidate on retry', async () => {
        let calls = 0;
        globalThis.fetch = async () => {
            calls += 1;
            if (calls === 1) {
                return new Response(
                    JSON.stringify({ candidates: [{ finishReason: 'SAFETY', content: { parts: [] } }] }),
                    { status: 200, headers: { 'Content-Type': 'application/json' } },
                );
            }
            return new Response(
                JSON.stringify({
                    candidates: [{ finishReason: 'STOP', content: { parts: [{ text: 'Safe Gemini reply' }] } }],
                }),
                { status: 200, headers: { 'Content-Type': 'application/json' } },
            );
        };

        const res = await worker.fetch(
            new Request('https://proxy.example.workers.dev/v1beta/models/gemini-2.5-pro:generateContent', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'X-Max-Retries': '3' },
                body: JSON.stringify({ contents: [{ parts: [{ text: 'hi' }] }] }),
            }),
            { UPSTREAM_BASE_URL: 'https://generativelanguage.googleapis.com' },
            makeCtx(),
        );
        assert.equal(res.status, 200);
        assert.equal(calls, 2);
        const data = await res.json();
        assert.equal(data.candidates[0].content.parts[0].text, 'Safe Gemini reply');
    });

    it('emits SSE : keep-alive during retry and flushes live on first valid token', async () => {
        let calls = 0;
        let liveCtrl = null;
        globalThis.fetch = async () => {
            calls += 1;
            if (calls === 1) {
                return new Response('Bad Gateway', { status: 502, headers: { 'Retry-After': '0.01' } });
            }
            const stream = new ReadableStream({
                start(controller) {
                    liveCtrl = controller;
                    controller.enqueue(enc.encode('data: {"choices":[{"delta":{"reasoning_content":"thinking"}}]}\n\n'));
                    controller.enqueue(enc.encode('data: {"choices":[{"delta":{"content":"First"}}]}\n\n'));
                },
            });
            return new Response(stream, {
                status: 200,
                headers: { 'Content-Type': 'text/event-stream; charset=utf-8' },
            });
        };

        const ctx = makeCtx();
        const res = await worker.fetch(
            new Request('https://proxy.example.workers.dev/v1/chat/completions', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ stream: true, messages: [] }),
            }),
            { UPSTREAM_BASE_URL: 'https://api.openai.com', MAX_RETRIES: '3' },
            ctx,
        );

        assert.equal(res.status, 200);
        assert.ok(res.headers.get('Content-Type').includes('text/event-stream'));

        const reader = res.body.getReader();
        let receivedBeforeClose = '';
        while (!receivedBeforeClose.includes('First')) {
            const { done, value } = await reader.read();
            assert.equal(done, false);
            receivedBeforeClose += dec.decode(value, { stream: true });
        }
        assert.ok(receivedBeforeClose.includes(': keep-alive'), 'Must emit : keep-alive comment during retry backoff');
        assert.ok(receivedBeforeClose.includes('thinking'), 'Buffered reasoning chunk must be flushed');
        assert.ok(receivedBeforeClose.includes('First'), 'First visible token must flush BEFORE upstream closes');

        // Now push tail token and close upstream
        liveCtrl.enqueue(enc.encode('data: {"choices":[{"delta":{"content":" live!"}}]}\n\ndata: [DONE]\n\n'));
        liveCtrl.close();

        let tail = '';
        while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            tail += dec.decode(value, { stream: true });
        }
        assert.ok(tail.includes(' live!'));
        assert.equal(calls, 2);
        await ctx.flush();
    });

    it('fails fast on streaming HTTP 401 without retrying', async () => {
        let calls = 0;
        globalThis.fetch = async () => {
            calls += 1;
            return new Response(JSON.stringify({ error: { message: 'Invalid API key' } }), {
                status: 401,
                headers: { 'Content-Type': 'application/json' },
            });
        };

        const ctx = makeCtx();
        const res = await worker.fetch(
            new Request('https://proxy.example.workers.dev/v1/chat/completions', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ stream: true, messages: [] }),
            }),
            { UPSTREAM_BASE_URL: 'https://api.openai.com', MAX_RETRIES: '4' },
            ctx,
        );

        const body = await res.text();
        await ctx.flush();
        assert.equal(calls, 1, 'Streaming 401 must fail fast with 1 attempt');
        assert.ok(body.includes('401'));
        assert.ok(body.includes('[DONE]'));
    });

    it('retries Gemini 429 RPM with body delay and fails fast on limit: 0', async () => {
        // 1. Gemini 429 RPM with "Please retry in 0.05s" -> retries!
        let rpmCalls = 0;
        globalThis.fetch = async () => {
            rpmCalls += 1;
            if (rpmCalls === 1) {
                return new Response(
                    JSON.stringify({
                        error: {
                            code: 429,
                            status: 'RESOURCE_EXHAUSTED',
                            message: 'You exceeded your current quota, please check your plan and billing details. Please retry in 0.05s.',
                        },
                    }),
                    { status: 429, headers: { 'Content-Type': 'application/json' } },
                );
            }
            return new Response(
                JSON.stringify({ choices: [{ message: { content: 'Gemini RPM recovered' }, finish_reason: 'stop' }] }),
                { status: 200, headers: { 'Content-Type': 'application/json' } },
            );
        };

        const rpmRes = await worker.fetch(
            new Request('https://proxy.example.workers.dev/v1/chat/completions', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ stream: false, messages: [] }),
            }),
            { UPSTREAM_BASE_URL: 'https://api.openai.com', MAX_RETRIES: '3' },
            makeCtx(),
        );
        assert.equal(rpmRes.status, 200);
        assert.equal(rpmCalls, 2);
        assert.equal((await rpmRes.json()).choices[0].message.content, 'Gemini RPM recovered');

        // 2. Gemini limit: 0 with no retry delay -> fails fast!
        let zeroCalls = 0;
        globalThis.fetch = async () => {
            zeroCalls += 1;
            return new Response(
                JSON.stringify({
                    error: {
                        code: 429,
                        message: 'You exceeded your current quota, please check your plan and billing details. Quota exceeded for metric: free_tier_requests, limit: 0',
                    },
                }),
                { status: 429, headers: { 'Content-Type': 'application/json' } },
            );
        };

        const zeroRes = await worker.fetch(
            new Request('https://proxy.example.workers.dev/v1/chat/completions', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ stream: false, messages: [] }),
            }),
            { UPSTREAM_BASE_URL: 'https://api.openai.com', MAX_RETRIES: '3' },
            makeCtx(),
        );
        assert.equal(zeroRes.status, 429);
        assert.equal(zeroCalls, 1, 'limit: 0 without retry cue must fail fast');
    });

    it('retries inline <think>-only and thoughtSignature-only responses in streaming and non-streaming modes', async () => {
        // Non-streaming: inline <think>-only -> thoughtSignature-only -> valid reply
        let calls = 0;
        globalThis.fetch = async () => {
            calls += 1;
            if (calls === 1) {
                return new Response(
                    JSON.stringify({ choices: [{ message: { content: '<think>Only internal thoughts</think>' }, finish_reason: 'stop' }] }),
                    { status: 200, headers: { 'Content-Type': 'application/json', 'Retry-After': '0.01' } },
                );
            }
            if (calls === 2) {
                return new Response(
                    JSON.stringify({ candidates: [{ finishReason: 'STOP', content: { parts: [{ thoughtSignature: 'sig-abc' }] } }] }),
                    { status: 200, headers: { 'Content-Type': 'application/json', 'Retry-After': '0.01' } },
                );
            }
            return new Response(
                JSON.stringify({ choices: [{ message: { content: 'Visible non-stream reply' }, finish_reason: 'stop' }] }),
                { status: 200, headers: { 'Content-Type': 'application/json' } },
            );
        };

        const nonStreamRes = await worker.fetch(
            new Request('https://proxy.example.workers.dev/v1/chat/completions', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ stream: false, messages: [] }),
            }),
            { UPSTREAM_BASE_URL: 'https://api.openai.com', MAX_RETRIES: '4' },
            makeCtx(),
        );
        assert.equal(nonStreamRes.status, 200);
        assert.equal(calls, 3);
        assert.equal((await nonStreamRes.json()).choices[0].message.content, 'Visible non-stream reply');

        // Streaming: inline <think>-only -> thoughtSignature-only -> visible reply
        let streamCalls = 0;
        globalThis.fetch = async () => {
            streamCalls += 1;
            if (streamCalls === 1) {
                return new Response(
                    'data: {"choices":[{"delta":{"content":"<think>streaming thought only</think>"}}]}\n\ndata: [DONE]\n\n',
                    { status: 200, headers: { 'Content-Type': 'text/event-stream', 'Retry-After': '0.01' } },
                );
            }
            if (streamCalls === 2) {
                return new Response(
                    'data: {"choices":[{"delta":{"content":"","extra_content":{"vertex":{"thought_signature":"sig-v4"}}}}]}\n\ndata: [DONE]\n\n',
                    { status: 200, headers: { 'Content-Type': 'text/event-stream', 'Retry-After': '0.01' } },
                );
            }
            return new Response(
                'data: {"choices":[{"delta":{"content":"Streamed visible!"}}]}\n\ndata: [DONE]\n\n',
                { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
            );
        };

        const ctx = makeCtx();
        const streamRes = await worker.fetch(
            new Request('https://proxy.example.workers.dev/v1/chat/completions', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ stream: true, messages: [] }),
            }),
            { UPSTREAM_BASE_URL: 'https://api.openai.com', MAX_RETRIES: '4' },
            ctx,
        );
        const body = await streamRes.text();
        await ctx.flush();
        assert.equal(streamCalls, 3);
        assert.ok(body.includes('Streamed visible!'));
    });

    it('retries Gemini 4 capacity/high-demand banners, HTTP 200 HTML, Gemini array errors, and transient 400 Playwright crashes', async () => {
        let calls = 0;
        globalThis.fetch = async () => {
            calls += 1;
            if (calls === 1) {
                return new Response(
                    JSON.stringify({ choices: [{ message: { content: 'MODEL_CAPACITY_EXHAUSTED' }, finish_reason: 'stop' }] }),
                    { status: 200, headers: { 'Content-Type': 'application/json', 'Retry-After': '0.01' } },
                );
            }
            if (calls === 2) {
                return new Response(
                    JSON.stringify({ choices: [{ message: { content: 'This model is currently experiencing high demand. Spikes in demand are usually temporary. Please try again later.' }, finish_reason: 'stop' }] }),
                    { status: 200, headers: { 'Content-Type': 'application/json', 'Retry-After': '0.01' } },
                );
            }
            if (calls === 3) {
                return new Response(
                    '<!DOCTYPE html><html><title>502 Bad Gateway</title><body>Cloudflare</body></html>',
                    { status: 200, headers: { 'Content-Type': 'text/html', 'Retry-After': '0.01' } },
                );
            }
            if (calls === 4) {
                return new Response(
                    JSON.stringify([{ error: { code: 503, message: 'The model is overloaded' } }]),
                    { status: 200, headers: { 'Content-Type': 'application/json', 'Retry-After': '0.01' } },
                );
            }
            if (calls === 5) {
                return new Response(
                    JSON.stringify({ error: { message: 'Playwright page crash: target closed during navigation timeout' } }),
                    { status: 400, headers: { 'Content-Type': 'application/json', 'Retry-After': '0.01' } },
                );
            }
            return new Response(
                JSON.stringify({ choices: [{ message: { content: 'All PG/Gemini 4 errors recovered!' }, finish_reason: 'stop' }] }),
                { status: 200, headers: { 'Content-Type': 'application/json' } },
            );
        };

        const res = await worker.fetch(
            new Request('https://proxy.example.workers.dev/v1/chat/completions', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ stream: false, messages: [] }),
            }),
            { UPSTREAM_BASE_URL: 'https://api.openai.com', MAX_RETRIES: '6' },
            makeCtx(),
        );
        assert.equal(res.status, 200);
        assert.equal(calls, 6);
        assert.equal((await res.json()).choices[0].message.content, 'All PG/Gemini 4 errors recovered!');
    });
});
