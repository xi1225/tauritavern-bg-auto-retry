import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { DEFAULT_SETTINGS } from '../src/config.js';
import { createGatedSseProxy } from '../src/stream-proxy.js';

const enc = new TextEncoder();
const dec = new TextDecoder();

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

async function readAllText(response) {
    const reader = response.body.getReader();
    const parts = [];
    while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        parts.push(dec.decode(value, { stream: true }));
    }
    parts.push(dec.decode());
    return parts.join('');
}

describe('stream-proxy.js — First-valid-token gated SSE proxy', () => {
    it('delivers first visible chunk IMMEDIATELY BEFORE upstream stream closes (zero-latency pass-through)', async () => {
        let streamController;
        let settledOutcome = null;
        const upstreamStream = new ReadableStream({
            start(controller) {
                streamController = controller;
            },
        });
        const response = new Response(upstreamStream, {
            status: 200,
            headers: { 'Content-Type': 'text/event-stream' },
        });

        const proxyPromise = createGatedSseProxy(response, {
            settings: { ...DEFAULT_SETTINGS, streamFirstTokenTimeoutMs: 5000, streamIdleTimeoutMs: 5000 },
            onStreamSettled: (outcome) => {
                settledOutcome = outcome;
            },
        });

        // Send reasoning first (gate stays closed)
        streamController.enqueue(enc.encode('data: {"choices":[{"delta":{"reasoning_content":"Thinking..."}}]}\n\n'));
        // Send first visible token -> gate must open NOW while upstream stays open
        streamController.enqueue(enc.encode('data: {"choices":[{"delta":{"content":"Hello"}}]}\n\n'));

        const proxyResult = await proxyPromise;
        assert.equal(proxyResult.decision, 'pass');
        assert.equal(settledOutcome, null, 'Stream must still be open when gate opens');

        const reader = proxyResult.response.body.getReader();
        const firstChunks = [];
        let gotHello = false;
        while (!gotHello) {
            const { done, value } = await reader.read();
            assert.equal(done, false);
            const txt = dec.decode(value);
            firstChunks.push(txt);
            if (txt.includes('Hello')) gotHello = true;
        }
        assert.ok(firstChunks.join('').includes('Thinking...'), 'Buffered reasoning chunk must be flushed');
        assert.ok(firstChunks.join('').includes('Hello'), 'First visible token must arrive before stream ends');
        assert.equal(settledOutcome, null, 'Upstream has not closed yet');

        // Now send second live token and close upstream
        streamController.enqueue(enc.encode('data: {"choices":[{"delta":{"content":" world!"}}]}\n\ndata: [DONE]\n\n'));
        streamController.close();

        const tail = [];
        while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            tail.push(dec.decode(value));
        }
        assert.ok(tail.join('').includes(' world!'));
        assert.equal(settledOutcome, 'success');
    });

    it('handles multi-chunk UTF-8 and split "[API 错误]" prefix vs valid "[旁白] 你好"', async () => {
        // Split UTF-8 bytes of "[API 错误]\n503" across chunks
        const part1 = 'data: {"choices":[{"delta":{"content":"["}}]}\n\n';
        const part2Bytes = enc.encode('data: {"choices":[{"delta":{"content":"API 错误]\\n503 Service Unavailable"}}]}\n\ndata: [DONE]\n\n');
        // Split right inside a 3-byte Chinese UTF-8 character
        const splitIdx = part2Bytes.indexOf(0xe9); // start of '错' (E9 94 99)
        assert.ok(splitIdx > 0);
        const resError = makeSseResponse([
            enc.encode(part1),
            part2Bytes.slice(0, splitIdx + 1),
            part2Bytes.slice(splitIdx + 1),
        ]);

        const outError = await createGatedSseProxy(resError, { settings: DEFAULT_SETTINGS });
        assert.equal(outError.decision, 'retry');
        assert.equal(outError.category, 'tauri_api_error');

        // Split "[API 错误]\n401 Invalid API Key" -> fail_fast
        const resAuthErr = makeSseResponse([
            'data: {"choices":[{"delta":{"content":"["}}]}\n\n',
            'data: {"choices":[{"delta":{"content":"API 错误]\\nHTTP 401 Invalid API Key"}}]}\n\ndata: [DONE]\n\n',
        ]);
        const outAuthErr = await createGatedSseProxy(resAuthErr, { settings: DEFAULT_SETTINGS });
        assert.equal(outAuthErr.decision, 'fail_fast');
        assert.equal(outAuthErr.category, 'tauri_api_error');

        // Normal bracketed text "[旁白] 你好" -> pass immediately
        let settled = null;
        const resValid = makeSseResponse([
            'data: {"choices":[{"delta":{"content":"["}}]}\n\n',
            'data: {"choices":[{"delta":{"content":"旁白] 你好"}}]}\n\ndata: [DONE]\n\n',
        ]);
        const outValid = await createGatedSseProxy(resValid, {
            settings: DEFAULT_SETTINGS,
            onStreamSettled: (o) => { settled = o; },
        });
        assert.equal(outValid.decision, 'pass');
        const body = await readAllText(outValid.response);
        assert.ok(body.includes('旁白] 你好'));
        assert.equal(settled, 'success');
    });

    it('retries TauriTavern synthetic error chunks across OpenAI, Claude, Gemini, and Cohere shapes', async () => {
        const cases = [
            {
                name: 'OpenAI tauritavern-error-chunk-*',
                chunk: 'data: {"id":"tauritavern-error-chunk-1700000","choices":[{"delta":{"content":"[API 错误]\\n502 Bad Gateway"}}]}\n\ndata: [DONE]\n\n',
            },
            {
                name: 'Claude delta.text',
                chunk: 'data: {"delta":{"text":"[API 错误]\\nupstream timeout"}}\n\ndata: [DONE]\n\n',
            },
            {
                name: 'Gemini candidates[0].content.parts',
                chunk: 'data: {"candidates":[{"index":0,"content":{"parts":[{"text":"[API Error]\\n503 unavailable"}]}}]}\n\ndata: [DONE]\n\n',
            },
            {
                name: 'Cohere content-delta',
                chunk: 'data: {"type":"content-delta","delta":{"message":{"content":{"text":"[API 错误]\\nconnection reset"}}}}\n\ndata: [DONE]\n\n',
            },
        ];

        for (const c of cases) {
            const res = await createGatedSseProxy(makeSseResponse([c.chunk]), { settings: DEFAULT_SETTINGS });
            assert.equal(res.decision, 'retry', `Expected retry for ${c.name}`);
            assert.equal(res.category, 'tauri_api_error', `Expected tauri_api_error for ${c.name}`);
        }
    });

    it('retries reasoning-only streams and resets first-token deadline during active reasoning', async () => {
        const res = makeSseResponse([
            'data: {"choices":[{"delta":{"reasoning_content":"Step 1..."}}]}\n\n',
            'data: {"choices":[{"delta":{"reasoning_content":"Step 2..."}}]}\n\n',
            'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
        ]);
        const out = await createGatedSseProxy(res, { settings: DEFAULT_SETTINGS });
        assert.equal(out.decision, 'retry');
        assert.equal(out.category, 'reasoning_only');

        // Active reasoning tokens reset first-token timeout (100ms timeout, 2 chunks at 60ms each)
        let ctrl;
        const slowReasoningStream = new ReadableStream({
            start(c) { ctrl = c; },
        });
        const slowRes = new Response(slowReasoningStream, {
            status: 200,
            headers: { 'Content-Type': 'text/event-stream' },
        });
        setTimeout(() => ctrl.enqueue(enc.encode('data: {"choices":[{"delta":{"reasoning_content":"t1"}}]}\n\n')), 50);
        setTimeout(() => ctrl.enqueue(enc.encode('data: {"choices":[{"delta":{"reasoning_content":"t2"}}]}\n\n')), 110);
        setTimeout(() => {
            ctrl.enqueue(enc.encode('data: {"choices":[{"delta":{"content":"Done!"}}]}\n\ndata: [DONE]\n\n'));
            ctrl.close();
        }, 170);

        const slowOut = await createGatedSseProxy(slowRes, {
            settings: { ...DEFAULT_SETTINGS, streamFirstTokenTimeoutMs: 120, streamIdleTimeoutMs: 1000 },
        });
        assert.equal(slowOut.decision, 'pass');
        const text = await readAllText(slowOut.response);
        assert.ok(text.includes('Done!'));
    });

    it('retries safety finishReason and content_filter before visible content', async () => {
        const geminiSafety = await createGatedSseProxy(
            makeSseResponse([
                'data: {"candidates":[{"finishReason":"SAFETY","content":{"parts":[]}}]}\n\ndata: [DONE]\n\n',
            ]),
            { settings: DEFAULT_SETTINGS },
        );
        assert.equal(geminiSafety.decision, 'retry');
        assert.equal(geminiSafety.category, 'safety_block');

        const openaiFilter = await createGatedSseProxy(
            makeSseResponse([
                'data: {"choices":[{"delta":{},"finish_reason":"content_filter"}]}\n\ndata: [DONE]\n\n',
            ]),
            { settings: DEFAULT_SETTINGS },
        );
        assert.equal(openaiFilter.decision, 'retry');
        assert.equal(openaiFilter.category, 'safety_block');
    });

    it('invokes onMidStreamFailure for mid-stream [API 错误], SSE error, and idle stall AFTER visible tokens', async () => {
        // 1. Mid-stream Tauri [API 错误]
        const midErrors1 = [];
        let settled1 = null;
        const res1 = makeSseResponse([
            'data: {"choices":[{"delta":{"content":"Once upon a time"}}]}\n\n',
            'data: {"id":"tauritavern-error-chunk-99","choices":[{"delta":{"content":"[API 错误]\\nconnection dropped"}}]}\n\ndata: [DONE]\n\n',
        ]);
        const out1 = await createGatedSseProxy(res1, {
            settings: DEFAULT_SETTINGS,
            onMidStreamFailure: (info) => midErrors1.push(info),
            onStreamSettled: (outcome) => { settled1 = outcome; },
        });
        assert.equal(out1.decision, 'pass');
        await readAllText(out1.response);
        assert.equal(midErrors1.length, 1);
        assert.equal(midErrors1[0].category, 'tauri_api_error');
        assert.equal(settled1, 'failed');

        // 2. Mid-stream SSE JSON error
        const midErrors2 = [];
        let settled2 = null;
        let ctrl2;
        const stream2 = new ReadableStream({ start(c) { ctrl2 = c; } });
        const proxy2Promise = createGatedSseProxy(
            new Response(stream2, { status: 200, headers: { 'Content-Type': 'text/event-stream' } }),
            {
                settings: DEFAULT_SETTINGS,
                onMidStreamFailure: (info) => midErrors2.push(info),
                onStreamSettled: (outcome) => { settled2 = outcome; },
            },
        );
        ctrl2.enqueue(enc.encode('data: {"choices":[{"delta":{"content":"Hi"}}]}\n\n'));
        const out2 = await proxy2Promise;
        assert.equal(out2.decision, 'pass');
        ctrl2.enqueue(enc.encode('data: {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}\n\n'));
        ctrl2.close();
        await readAllText(out2.response);
        assert.equal(midErrors2.length, 1);
        assert.equal(midErrors2[0].category, 'sse_error');
        assert.equal(settled2, 'failed');

        // 3. Mid-stream idle stall
        const midErrors3 = [];
        let settled3 = null;
        let ctrl3;
        const stream3 = new ReadableStream({ start(c) { ctrl3 = c; } });
        const attemptAc = new AbortController();
        const proxy3Promise = createGatedSseProxy(
            new Response(stream3, { status: 200, headers: { 'Content-Type': 'text/event-stream' } }),
            {
                settings: { ...DEFAULT_SETTINGS, streamFirstTokenTimeoutMs: 1000, streamIdleTimeoutMs: 80 },
                attemptAbortController: attemptAc,
                onMidStreamFailure: (info) => midErrors3.push(info),
                onStreamSettled: (outcome) => { settled3 = outcome; },
            },
        );
        ctrl3.enqueue(enc.encode('data: {"choices":[{"delta":{"content":"Start"}}]}\n\n'));
        const out3 = await proxy3Promise;
        assert.equal(out3.decision, 'pass');
        await assert.rejects(() => readAllText(out3.response), (err) => err.name === 'TimeoutError');
        assert.equal(midErrors3.length, 1);
        assert.equal(midErrors3[0].category, 'stream_idle_timeout');
        assert.equal(settled3, 'failed');
        assert.equal(attemptAc.signal.aborted, true);
    });

    it('handles clean AbortSignal abort and invokes onStreamSettled on every pass exit path', async () => {
        // Pre-gate abort
        const ac1 = new AbortController();
        const hangingStream1 = new ReadableStream({ start() {} });
        const p1 = createGatedSseProxy(
            new Response(hangingStream1, { status: 200, headers: { 'Content-Type': 'text/event-stream' } }),
            { settings: DEFAULT_SETTINGS, attemptAbortController: ac1 },
        );
        setTimeout(() => ac1.abort(), 30);
        const out1 = await p1;
        assert.equal(out1.decision, 'abort');

        // Post-gate abort
        const ac2 = new AbortController();
        let settled2 = null;
        let ctrl2;
        const stream2 = new ReadableStream({ start(c) { ctrl2 = c; } });
        const p2 = createGatedSseProxy(
            new Response(stream2, { status: 200, headers: { 'Content-Type': 'text/event-stream' } }),
            {
                settings: { ...DEFAULT_SETTINGS, streamIdleTimeoutMs: 5000 },
                attemptAbortController: ac2,
                onStreamSettled: (o) => { settled2 = o; },
            },
        );
        ctrl2.enqueue(enc.encode('data: {"choices":[{"delta":{"content":"Hello"}}]}\n\n'));
        const out2 = await p2;
        assert.equal(out2.decision, 'pass');
        const reader2 = out2.response.body.getReader();
        await reader2.read(); // first chunk
        setTimeout(() => ac2.abort(), 30);
        await assert.rejects(() => reader2.read(), (err) => err.name === 'AbortError');
        assert.equal(settled2, 'aborted');

        // Null body with retryEmptyReplies: false must STILL call onStreamSettled so leases never leak!
        let settledNull = null;
        const nullBodyRes = new Response(null, {
            status: 200,
            headers: { 'Content-Type': 'text/event-stream' },
        });
        const outNull = await createGatedSseProxy(nullBodyRes, {
            settings: { ...DEFAULT_SETTINGS, retryEmptyReplies: false },
            onStreamSettled: (o) => { settledNull = o; },
        });
        assert.equal(outNull.decision, 'pass');
        assert.equal(settledNull, 'success', 'onStreamSettled must fire even when response.body is null and decision is pass');
    });

    it('keeps gate closed during inline <think>...</think>, resets deadline, retries reasoning_only at [DONE], and flushes live once visible text arrives', async () => {
        // 1. Inline <think> only -> retries as reasoning_only at [DONE]
        const thinkOnlyRes = makeSseResponse([
            'data: {"choices":[{"delta":{"content":"<thi"}}]}\n\n',
            'data: {"choices":[{"delta":{"content":"nk>Deep thought part 1"}}]}\n\n',
            'data: {"choices":[{"delta":{"content":" and part 2</think>"}}]}\n\ndata: [DONE]\n\n',
        ]);
        const thinkOnlyOut = await createGatedSseProxy(thinkOnlyRes, { settings: DEFAULT_SETTINGS });
        assert.equal(thinkOnlyOut.decision, 'retry');
        assert.equal(thinkOnlyOut.category, 'reasoning_only');

        // 2. Active inline <think> resets deadline, stays gated until visible text arrives after </think>, then flushes live!
        let ctrl;
        let settled = null;
        const liveStream = new ReadableStream({ start(c) { ctrl = c; } });
        const proxyPromise = createGatedSseProxy(
            new Response(liveStream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } }),
            {
                settings: { ...DEFAULT_SETTINGS, streamFirstTokenTimeoutMs: 120, streamIdleTimeoutMs: 2000 },
                onStreamSettled: (o) => { settled = o; },
            },
        );

        let gateResolvedEarly = false;
        proxyPromise.then(() => { gateResolvedEarly = true; });

        setTimeout(() => ctrl.enqueue(enc.encode('data: {"choices":[{"delta":{"content":"<think>Step 1"}}]}\n\n')), 50);
        setTimeout(() => {
            assert.equal(gateResolvedEarly, false, 'Gate must stay closed during inline <think>');
            ctrl.enqueue(enc.encode('data: {"choices":[{"delta":{"content":" Step 2</think>"}}]}\n\n'));
        }, 110);
        setTimeout(() => {
            assert.equal(gateResolvedEarly, false, 'Gate must stay closed when only </think> closed with no visible text');
            ctrl.enqueue(enc.encode('data: {"choices":[{"delta":{"content":"Visible answer!"}}]}\n\n'));
        }, 170);

        const out = await proxyPromise;
        assert.equal(out.decision, 'pass');
        assert.equal(settled, null, 'Upstream stream is still open when gate opens');

        const reader = out.response.body.getReader();
        let received = '';
        while (!received.includes('Visible answer!')) {
            const { done, value } = await reader.read();
            assert.equal(done, false);
            received += dec.decode(value, { stream: true });
        }
        assert.ok(received.includes('<think>Step 1'));
        assert.ok(received.includes('Visible answer!'));

        ctrl.enqueue(enc.encode('data: {"choices":[{"delta":{"content":" More"}}]}\n\ndata: [DONE]\n\n'));
        ctrl.close();
        let tail = '';
        while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            tail += dec.decode(value, { stream: true });
        }
        assert.ok(tail.includes(' More'));
        assert.equal(settled, 'success');
    });

    it('keeps gate closed on thoughtSignature-only chunks, resets first-token deadline, and retries empty_reply at EOF', async () => {
        // 1. thoughtSignature-only chunks followed by EOF -> retries as empty_reply
        const sigOnlyRes = makeSseResponse([
            'data: {"candidates":[{"content":{"parts":[{"thoughtSignature":"sig-part-1"}]}}]}\n\n',
            'data: {"choices":[{"delta":{"content":"","extra_content":{"google":{"thought_signature":"sig-part-2"}}}}]}\n\ndata: [DONE]\n\n',
        ]);
        const sigOnlyOut = await createGatedSseProxy(sigOnlyRes, { settings: DEFAULT_SETTINGS });
        assert.equal(sigOnlyOut.decision, 'retry');
        assert.equal(sigOnlyOut.category, 'empty_reply');

        // 2. Slow thoughtSignature chunks reset first-token deadline until visible text arrives
        let ctrl;
        const stream = new ReadableStream({ start(c) { ctrl = c; } });
        const proxyPromise = createGatedSseProxy(
            new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } }),
            { settings: { ...DEFAULT_SETTINGS, streamFirstTokenTimeoutMs: 120, streamIdleTimeoutMs: 1000 } },
        );

        let resolvedEarly = false;
        proxyPromise.then(() => { resolvedEarly = true; });

        setTimeout(() => {
            ctrl.enqueue(enc.encode('data: {"candidates":[{"content":{"parts":[{"thoughtSignature":"sig-1"}]}}]}\n\n'));
        }, 50);
        setTimeout(() => {
            assert.equal(resolvedEarly, false, 'Gate must stay closed on thoughtSignature-only chunk');
            ctrl.enqueue(enc.encode('data: {"choices":[{"delta":{"extra_content":{"vertex":{"thought_signature":"sig-2"}}}}]}\n\n'));
        }, 110);
        setTimeout(() => {
            assert.equal(resolvedEarly, false, 'Gate must stay closed on vertex thought_signature-only chunk');
            ctrl.enqueue(enc.encode('data: {"candidates":[{"content":{"parts":[{"text":"Final Gemini 4 reply"}]}}]}\n\ndata: [DONE]\n\n'));
            ctrl.close();
        }, 170);

        const out = await proxyPromise;
        assert.equal(out.decision, 'pass');
        const full = await readAllText(out.response);
        assert.ok(full.includes('Final Gemini 4 reply'));
    });

    it('keeps gate closed for boolean delta.thought === true adapter chunks', async () => {
        const res = makeSseResponse([
            'data: {"choices":[{"delta":{"thought":true,"content":"Thinking via boolean adapter..."}}]}\n\n',
            'data: {"choices":[{"delta":{"thought":true,"content":" still thinking"}}]}\n\n',
            'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
        ]);
        const out = await createGatedSseProxy(res, { settings: DEFAULT_SETTINGS });
        assert.equal(out.decision, 'retry');
        assert.equal(out.category, 'reasoning_only');
    });

    it('retries pre-gate split AI Studio high-demand banner while passing RP prose without false positive', async () => {
        const splitBannerRes = makeSseResponse([
            'data: {"choices":[{"delta":{"content":"This model is currently experiencing"}}]}\n\n',
            'data: {"choices":[{"delta":{"content":" high demand. Please try again later."}}]}\n\ndata: [DONE]\n\n',
        ]);
        const bannerOut = await createGatedSseProxy(splitBannerRes, { settings: DEFAULT_SETTINGS });
        assert.equal(bannerOut.decision, 'retry');
        assert.equal(bannerOut.category, 'proxy_inline_error');

        let settled = null;
        const rpProseRes = makeSseResponse([
            'data: {"choices":[{"delta":{"content":"Something went wrong."}}]}\n\n',
            'data: {"choices":[{"delta":{"content":" She smiled."}}]}\n\ndata: [DONE]\n\n',
        ]);
        const rpOut = await createGatedSseProxy(rpProseRes, {
            settings: DEFAULT_SETTINGS,
            onStreamSettled: (o) => { settled = o; },
        });
        assert.equal(rpOut.decision, 'pass');
        const body = await readAllText(rpOut.response);
        assert.ok(body.includes('Something went wrong.'));
        assert.ok(body.includes('She smiled.'));
        assert.equal(settled, 'success');
    });

    it('handles SSE event: error pre-gate retry and post-gate onMidStreamFailure', async () => {
        // Pre-gate event: error -> retry
        const preRes = makeSseResponse([
            'event: error\ndata: Upstream reset\n\n',
        ]);
        const preOut = await createGatedSseProxy(preRes, { settings: DEFAULT_SETTINGS });
        assert.equal(preOut.decision, 'retry');
        assert.equal(preOut.category, 'sse_error');

        // Post-gate event: error -> onMidStreamFailure
        const midErrors = [];
        let settled = null;
        let ctrl;
        const postStream = new ReadableStream({ start(c) { ctrl = c; } });
        const postPromise = createGatedSseProxy(
            new Response(postStream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } }),
            {
                settings: DEFAULT_SETTINGS,
                onMidStreamFailure: (info) => midErrors.push(info),
                onStreamSettled: (o) => { settled = o; },
            },
        );
        ctrl.enqueue(enc.encode('data: {"choices":[{"delta":{"content":"Hello"}}]}\n\n'));
        const postOut = await postPromise;
        assert.equal(postOut.decision, 'pass');

        ctrl.enqueue(enc.encode('event: error\ndata: Upstream reset\n\n'));
        ctrl.close();
        await readAllText(postOut.response);
        assert.equal(midErrors.length, 1);
        assert.equal(midErrors[0].category, 'sse_error');
        assert.equal(settled, 'failed');
    });
});
