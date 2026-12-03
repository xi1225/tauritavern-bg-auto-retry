import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { DEFAULT_SETTINGS } from '../src/config.js';
import {
    buildSubAudibleWavBytes,
    createBackgroundKeepAlive,
} from '../src/background-keepalive.js';
import {
    PENDING_STORAGE_KEY,
    PENDING_EXPIRY_MS,
    createFallbackRecovery,
} from '../src/fallback-recovery.js';
import { bootstrapExtension } from '../index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, '..');

function createEventEmitter() {
    const map = new Map();
    return {
        on(evt, fn) {
            if (!map.has(evt)) map.set(evt, new Set());
            map.get(evt).add(fn);
        },
        off(evt, fn) {
            map.get(evt)?.delete(fn);
        },
        removeListener(evt, fn) {
            map.get(evt)?.delete(fn);
        },
        emit(evt, ...args) {
            for (const fn of [...(map.get(evt) || [])]) {
                fn(...args);
            }
        },
        listenerCount(evt) {
            return map.get(evt)?.size ?? 0;
        },
        totalListenerCount() {
            let n = 0;
            for (const set of map.values()) n += set.size;
            return n;
        },
    };
}

function createMockStorage() {
    const store = new Map();
    return {
        getItem(k) { return store.has(k) ? store.get(k) : null; },
        setItem(k, v) { store.set(k, String(v)); },
        removeItem(k) { store.delete(k); },
        clear() { store.clear(); },
        get size() { return store.size; },
    };
}

function createMockElement(tagName, id = '') {
    const attrs = new Map();
    const listeners = new Map();
    const children = [];
    const classSet = new Set();
    let _innerHTML = '';
    let _textContent = '';

    const el = {
        tagName: tagName.toUpperCase(),
        id,
        parentNode: null,
        children,
        hidden: false,
        disabled: false,
        type: '',
        value: '',
        checked: false,
        get className() {
            return Array.from(classSet).join(' ');
        },
        set className(val) {
            classSet.clear();
            for (const c of String(val || '').split(/\s+/).filter(Boolean)) classSet.add(c);
        },
        classList: {
            add(c) { classSet.add(c); },
            remove(c) { classSet.delete(c); },
            toggle(c, force) {
                if (force === undefined) {
                    if (classSet.has(c)) classSet.delete(c);
                    else classSet.add(c);
                } else if (force) classSet.add(c);
                else classSet.delete(c);
            },
            contains(c) { return classSet.has(c); },
        },
        get innerHTML() { return _innerHTML; },
        set innerHTML(v) { _innerHTML = String(v); },
        get textContent() { return _textContent; },
        set textContent(v) { _textContent = String(v); },
        getAttribute(k) { return attrs.get(k) ?? null; },
        setAttribute(k, v) { attrs.set(k, String(v)); },
        appendChild(child) {
            child.parentNode = el;
            children.push(child);
            return child;
        },
        removeChild(child) {
            const idx = children.indexOf(child);
            if (idx >= 0) children.splice(idx, 1);
            child.parentNode = null;
            return child;
        },
        addEventListener(type, fn) {
            if (!listeners.has(type)) listeners.set(type, new Set());
            listeners.get(type).add(fn);
        },
        removeEventListener(type, fn) {
            listeners.get(type)?.delete(fn);
        },
        querySelector() { return null; },
        querySelectorAll() { return []; },
    };
    return el;
}

function createMockDocument() {
    const listeners = new Map();
    const elementsById = new Map();
    const extensionsSettings = createMockElement('div', 'extensions_settings');
    elementsById.set('extensions_settings', extensionsSettings);
    const origAppend = extensionsSettings.appendChild.bind(extensionsSettings);
    const origRemove = extensionsSettings.removeChild.bind(extensionsSettings);
    extensionsSettings.appendChild = (child) => {
        if (child.id) elementsById.set(child.id, child);
        return origAppend(child);
    };
    extensionsSettings.removeChild = (child) => {
        if (child.id) elementsById.delete(child.id);
        return origRemove(child);
    };

    const doc = {
        visibilityState: 'visible',
        readyState: 'complete',
        getElementById(id) {
            if (elementsById.has(id)) return elementsById.get(id);
            for (const el of elementsById.values()) {
                for (const c of el.children) {
                    if (c.id === id) return c;
                }
            }
            return null;
        },
        createElement(tag) {
            return createMockElement(tag);
        },
        querySelector(sel) {
            if (sel.includes('.mes')) {
                throw new Error(`Forbidden DOM .mes query executed: ${sel}`);
            }
            return null;
        },
        addEventListener(type, fn) {
            if (!listeners.has(type)) listeners.set(type, new Set());
            listeners.get(type).add(fn);
        },
        removeEventListener(type, fn) {
            listeners.get(type)?.delete(fn);
        },
        dispatchEvent(type) {
            for (const fn of [...(listeners.get(type) || [])]) {
                fn({ type });
            }
        },
        listenerCount(type) {
            return listeners.get(type)?.size ?? 0;
        },
    };
    return doc;
}

function createMockAudioEnv({ htmlAudioShouldFail = false } = {}) {
    const audioInstances = [];
    const audioContexts = [];
    const wakeLocks = [];
    const mediaSession = { metadata: null, playbackState: 'none' };

    class MockAudio {
        constructor() {
            this.src = '';
            this.loop = false;
            this.volume = 1;
            this.paused = true;
            this.currentTime = 0;
            this.playCalls = 0;
            this.pauseCalls = 0;
            audioInstances.push(this);
        }
        async play() {
            this.playCalls += 1;
            if (htmlAudioShouldFail) {
                throw new Error('NotAllowedError: play() blocked');
            }
            this.paused = false;
        }
        pause() {
            this.pauseCalls += 1;
            this.paused = true;
        }
    }

    class MockAudioContext {
        constructor() {
            this.state = 'suspended';
            this.destination = {};
            this.oscillators = [];
            this.closed = false;
            audioContexts.push(this);
        }
        async resume() { this.state = 'running'; }
        async suspend() { this.state = 'suspended'; }
        async close() { this.closed = true; this.state = 'closed'; }
        createOscillator() {
            const osc = {
                type: 'sine',
                frequency: { value: 440 },
                started: false,
                stopped: false,
                connect() {},
                disconnect() {},
                start() { this.started = true; },
                stop() { this.stopped = true; },
            };
            this.oscillators.push(osc);
            return osc;
        }
        createGain() {
            return { gain: { value: 1 }, connect() {}, disconnect() {} };
        }
    }

    class MockMediaMetadata {
        constructor(init) { Object.assign(this, init); }
    }

    const revokedUrls = [];
    return {
        audioInstances,
        audioContexts,
        wakeLocks,
        mediaSession,
        revokedUrls,
        Audio: MockAudio,
        AudioContext: MockAudioContext,
        MediaMetadata: MockMediaMetadata,
        Blob: globalThis.Blob,
        URL: {
            createObjectURL: () => 'blob:mock-keepalive-wav',
            revokeObjectURL: (u) => { revokedUrls.push(u); },
        },
        navigator: {
            mediaSession,
            wakeLock: {
                async request() {
                    const sentinel = {
                        released: false,
                        async release() { this.released = true; },
                        addEventListener() {},
                    };
                    wakeLocks.push(sentinel);
                    return sentinel;
                },
            },
        },
    };
}

describe('background-keepalive.js', () => {
    it('generates a valid 1-second 8kHz 16-bit mono PCM WAV with non-zero ±1 LSB samples', () => {
        const bytes = buildSubAudibleWavBytes();
        assert.ok(bytes instanceof Uint8Array);
        assert.equal(bytes.length, 44 + 8000 * 2);

        const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        const ascii = (off, len) => String.fromCharCode(...bytes.slice(off, off + len));
        assert.equal(ascii(0, 4), 'RIFF');
        assert.equal(view.getUint32(4, true), 36 + 16000);
        assert.equal(ascii(8, 4), 'WAVE');
        assert.equal(ascii(12, 4), 'fmt ');
        assert.equal(view.getUint16(20, true), 1); // PCM
        assert.equal(view.getUint16(22, true), 1); // mono
        assert.equal(view.getUint32(24, true), 8000); // 8kHz
        assert.equal(view.getUint16(34, true), 16); // 16-bit
        assert.equal(ascii(36, 4), 'data');
        assert.equal(view.getUint32(40, true), 16000);

        let nonZeroCount = 0;
        let maxAbs = 0;
        for (let i = 0; i < 8000; i += 1) {
            const sample = view.getInt16(44 + i * 2, true);
            if (sample !== 0) nonZeroCount += 1;
            maxAbs = Math.max(maxAbs, Math.abs(sample));
        }
        assert.equal(nonZeroCount, 8000, 'All PCM samples must be non-zero (±1 LSB) to bypass Chromium silence detection');
        assert.equal(maxAbs, 1);
    });

    it('is Node.js safe with zero DOM dependency', async () => {
        const ka = createBackgroundKeepAlive({
            getSettings: () => DEFAULT_SETTINGS,
            targetWindow: {},
        });
        assert.equal(ka.primeFromUserGesture(), false);
        ka.acquire('node-lease');
        assert.equal(ka.getStatus().leaseCount, 1);
        ka.release('node-lease');
        assert.equal(ka.getStatus().leaseCount, 0);
        const testRes = await ka.testAudioUnlock();
        assert.equal(testRes.ok, false);
        ka.destroy();
    });

    it('manages ref-counted acquire/release/releaseAll, WebAudio fallback, MediaSession, and WakeLock', async () => {
        const doc = createMockDocument();
        const env = createMockAudioEnv({ htmlAudioShouldFail: false });
        const win = { ...env, document: doc };

        const ka = createBackgroundKeepAlive({
            getSettings: () => DEFAULT_SETTINGS,
            targetWindow: win,
        });

        ka.acquire('lease-1');
        await new Promise((r) => setTimeout(r, 15));
        assert.equal(ka.getStatus().leaseCount, 1);
        assert.equal(ka.getStatus().audioActive, true);
        assert.equal(ka.getStatus().audioMode, 'html-audio');
        assert.equal(env.mediaSession.playbackState, 'playing');
        assert.equal(env.wakeLocks.length, 1);
        assert.equal(env.wakeLocks[0].released, false);

        // Acquire second lease -> releasing first must keep audio alive
        ka.acquire('lease-2');
        assert.equal(ka.getStatus().leaseCount, 2);
        ka.release('lease-1');
        assert.equal(ka.getStatus().leaseCount, 1);
        assert.equal(ka.getStatus().audioActive, true);
        assert.equal(env.audioInstances[0].paused, false);

        // Release final lease -> stops audio & wakeLock immediately
        ka.release('lease-2');
        assert.equal(ka.getStatus().leaseCount, 0);
        assert.equal(ka.getStatus().audioActive, false);
        assert.equal(env.audioInstances[0].paused, true);
        assert.equal(env.mediaSession.playbackState, 'none');
        assert.equal(env.wakeLocks[0].released, true);

        // releaseAll clears multiple leases
        ka.acquire('a');
        ka.acquire('b');
        ka.releaseAll();
        assert.equal(ka.getStatus().leaseCount, 0);
        assert.equal(ka.getStatus().audioActive, false);

        ka.destroy();
        assert.deepEqual(env.revokedUrls, ['blob:mock-keepalive-wav']);

        // WebAudio fallback when HTML Audio.play() fails
        const env2 = createMockAudioEnv({ htmlAudioShouldFail: true });
        const ka2 = createBackgroundKeepAlive({
            getSettings: () => DEFAULT_SETTINGS,
            targetWindow: { ...env2, document: doc },
        });
        ka2.acquire('web-1');
        await new Promise((r) => setTimeout(r, 15));
        assert.equal(ka2.getStatus().audioMode, 'webaudio');
        assert.equal(ka2.getStatus().audioActive, true);
        ka2.release('web-1');
        assert.equal(ka2.getStatus().audioActive, false);
        ka2.destroy();
    });
});

describe('fallback-recovery.js', () => {
    it('inspects context.chat (never DOM .mes) and triggers Generate("regenerate") on empty/[API 错误] reply', async () => {
        const es = createEventEmitter();
        const doc = createMockDocument();
        const ls = createMockStorage();
        const generateCalls = [];

        const ctx = {
            chatId: 'chat-1',
            chat: [
                { is_user: true, mes: 'Hello' },
                { is_user: false, mes: '[API 错误]\n502 Bad Gateway' },
            ],
            eventSource: es,
            event_types: {
                GENERATION_STARTED: 'generation_started',
                GENERATION_STOPPED: 'generation_stopped',
                GENERATION_ENDED: 'generation_ended',
                CHAT_CHANGED: 'chat_id_changed',
            },
            async Generate(type) {
                generateCalls.push(type);
            },
        };

        const ka = createBackgroundKeepAlive({
            getSettings: () => DEFAULT_SETTINGS,
            targetWindow: {},
        });

        const recovery = createFallbackRecovery({
            context: ctx,
            getSettings: () => ({ ...DEFAULT_SETTINGS, firstRetryDelayMs: 50, baseDelayMs: 50, maxDelayMs: 200 }),
            keepAlive: ka,
            targetWindow: { localStorage: ls, addEventListener() {}, removeEventListener() {} },
            targetDocument: doc,
        });
        recovery.install();

        es.emit('generation_started', 'normal', {}, false);
        es.emit('generation_ended', ctx.chat.length);

        await new Promise((r) => setTimeout(r, 250));
        assert.deepEqual(generateCalls, ['regenerate']);

        // Also test empty '...' placeholder
        ctx.chat[1].mes = '...';
        es.emit('generation_started', 'regenerate', {}, false);
        es.emit('generation_ended', ctx.chat.length);
        await new Promise((r) => setTimeout(r, 250));
        assert.deepEqual(generateCalls, ['regenerate', 'regenerate']);

        // Non-retryable 401 inside [API 错误] must fail fast (no regenerate)
        ctx.chat[1].mes = '[API 错误]\nHTTP 401: Invalid API Key';
        es.emit('generation_started', 'normal', {}, false);
        es.emit('generation_ended', ctx.chat.length);
        await new Promise((r) => setTimeout(r, 220));
        assert.equal(generateCalls.length, 2);

        recovery.uninstall();
        assert.equal(ka.getStatus().leaseCount, 0);
    });

    it('immediately cancels pending recovery and resets counter on GENERATION_STOPPED', async () => {
        const es = createEventEmitter();
        const doc = createMockDocument();
        const ls = createMockStorage();
        const generateCalls = [];

        const ctx = {
            chatId: 'chat-stop',
            chat: [
                { is_user: true, mes: 'Hi' },
                { is_user: false, mes: '' },
            ],
            eventSource: es,
            event_types: {},
            async Generate(type) { generateCalls.push(type); },
        };

        const ka = createBackgroundKeepAlive({ getSettings: () => DEFAULT_SETTINGS, targetWindow: {} });
        const recovery = createFallbackRecovery({
            context: ctx,
            getSettings: () => ({ ...DEFAULT_SETTINGS, firstRetryDelayMs: 180 }),
            keepAlive: ka,
            targetWindow: { localStorage: ls, addEventListener() {}, removeEventListener() {} },
            targetDocument: doc,
        });
        recovery.install();

        es.emit('generation_started', 'normal', {}, false);
        es.emit('generation_ended', ctx.chat.length);
        // Stop BEFORE the 180ms retry timer fires!
        await new Promise((r) => setTimeout(r, 30));
        es.emit('generation_stopped');

        await new Promise((r) => setTimeout(r, 260));
        assert.equal(generateCalls.length, 0, 'Pending recovery must be cancelled immediately on GENERATION_STOPPED');
        assert.equal(recovery.getPendingState(), null);
        assert.equal(ka.getStatus().leaseCount, 0);

        recovery.uninstall();
    });

    it('recovers persisted pending failure on visibilitychange (hidden -> visible), respects maxRetries=0, and expires >10min records', async () => {
        const es = createEventEmitter();
        const doc = createMockDocument();
        const ls = createMockStorage();
        const winListeners = new Map();
        const mockWin = {
            localStorage: ls,
            addEventListener(t, fn) {
                if (!winListeners.has(t)) winListeners.set(t, new Set());
                winListeners.get(t).add(fn);
            },
            removeEventListener(t, fn) { winListeners.get(t)?.delete(fn); },
        };

        const generateCalls = [];
        const ctx = {
            chatId: 'chat-vis',
            chat: [
                { is_user: true, mes: 'Tell me a story' },
                { is_user: false, mes: '[API 错误]\n网络断开' },
            ],
            eventSource: es,
            event_types: {},
            async Generate(type) { generateCalls.push(type); },
        };

        let currentSettings = { ...DEFAULT_SETTINGS, maxRetries: 3 };
        const recovery = createFallbackRecovery({
            context: ctx,
            getSettings: () => currentSettings,
            targetWindow: mockWin,
            targetDocument: doc,
        });
        recovery.install();

        // 1. Stale >10min pending state in localStorage must expire and NOT trigger retry
        ls.setItem(PENDING_STORAGE_KEY, JSON.stringify({
            timestamp: Date.now() - PENDING_EXPIRY_MS - 5000,
            chatId: 'chat-vis',
            status: 'failed',
            reason: 'old failure',
            category: 'fetch_exhausted',
            expectedAssistantReply: true,
        }));
        assert.equal(recovery.getPendingState(), null, 'Stale >10min record must expire');

        // 2. Fresh failure while hidden -> switching to visible triggers regenerate
        doc.visibilityState = 'hidden';
        recovery.notifyFetchExhausted({
            category: 'http_server_error',
            reason: 'HTTP 503',
            retryable: true,
            attemptsUsed: 3,
        });
        assert.ok(ls.getItem(PENDING_STORAGE_KEY), 'Pending failure must be persisted in localStorage');

        // Also verify maxRetries === 0 does NOT trigger visibility rescue
        currentSettings = { ...DEFAULT_SETTINGS, maxRetries: 0 };
        doc.visibilityState = 'visible';
        doc.dispatchEvent('visibilitychange');
        await new Promise((r) => setTimeout(r, 320));
        assert.equal(generateCalls.length, 0, 'visibilitychange must NOT retry when maxRetries is 0');

        // Now restore maxRetries: 3 and re-trigger hidden -> visible failure recovery
        currentSettings = { ...DEFAULT_SETTINGS, maxRetries: 3 };
        doc.visibilityState = 'hidden';
        recovery.notifyFetchExhausted({
            category: 'http_server_error',
            reason: 'HTTP 503',
            retryable: true,
            attemptsUsed: 3,
        });
        doc.visibilityState = 'visible';
        doc.dispatchEvent('visibilitychange');
        await new Promise((r) => setTimeout(r, 320));
        assert.deepEqual(generateCalls, ['regenerate']);

        recovery.uninstall();
    });
});

describe('index.js integration & static TauriTavern audit', () => {
    it('bootstraps idempotently, mounts UI onto targetWindow.document, forwards hooks, releases keep-alive leases, and cleans up on uninstall', async () => {
        const es = createEventEmitter();
        const doc = createMockDocument();
        const ls = createMockStorage();
        const audioEnv = createMockAudioEnv();
        const toasts = [];
        const generateCalls = [];

        const ctx = {
            chatId: 'integration-chat',
            chat: [{ is_user: true, mes: 'Hello AI' }],
            extensionSettings: {},
            saveSettingsDebounced() {},
            eventSource: es,
            event_types: {
                APP_READY: 'app_ready',
                EXTENSION_SETTINGS_LOADED: 'extension_settings_loaded',
                GENERATION_STARTED: 'generation_started',
                GENERATION_STOPPED: 'generation_stopped',
                GENERATION_ENDED: 'generation_ended',
                CHAT_CHANGED: 'chat_id_changed',
            },
            async Generate(type) { generateCalls.push(type); },
        };

        let fetchCalls = 0;
        const originalFetch = async () => {
            fetchCalls += 1;
            if (fetchCalls === 1) {
                return new Response(
                    JSON.stringify({
                        id: 'tauritavern-error-1',
                        choices: [{ message: { content: '[API 定制错]\n503 Service Unavailable' }, finish_reason: 'stop' }],
                    }),
                    { status: 200, headers: { 'Content-Type': 'application/json' } },
                );
            }
            return new Response(
                JSON.stringify({
                    choices: [{ message: { content: 'Recovered reply!' }, finish_reason: 'stop' }],
                }),
                { status: 200, headers: { 'Content-Type': 'application/json' } },
            );
        };

        const mockWindow = {
            ...audioEnv,
            document: doc,
            localStorage: ls,
            fetch: originalFetch,
            __TAURITAVERN__: { ready: true },
            SillyTavern: {
                getContext: () => ctx,
                i18n: { translate: (k) => (k === 'API Error' ? 'API 定制错' : k) },
            },
            toastr: {
                info: (m) => toasts.push({ level: 'info', m }),
                success: (m) => toasts.push({ level: 'success', m }),
                warning: (m) => toasts.push({ level: 'warning', m }),
            },
            jQuery: (fn) => fn(),
            addEventListener() {},
            removeEventListener() {},
        };

        const handle1 = bootstrapExtension(mockWindow);
        const handle2 = bootstrapExtension(mockWindow);
        assert.equal(handle1, handle2, 'bootstrapExtension must be idempotent');
        assert.notEqual(mockWindow.fetch, originalFetch, 'window.fetch must be wrapped');

        // Verify UI actually mounted into mockWindow.document's #extensions_settings!
        const mountedPanel = doc.getElementById('tt-bg-auto-retry-settings');
        assert.ok(mountedPanel, 'Settings UI must mount inside targetWindow.document #extensions_settings');
        assert.equal(/<audio\b/i.test(mountedPanel.innerHTML), false, 'Mounted settings panel HTML must NEVER contain <audio> elements');
        assert.equal(handle1.getStatus().uiMounted, true);

        // Speed up retry delay for test
        ctx.extensionSettings['tt-bg-auto-retry'].firstRetryDelayMs = 10;

        // Trigger a chat completion fetch with dynamic i18n Tauri error -> retry -> success
        const res = await mockWindow.fetch('/api/backends/chat-completions/generate', {
            method: 'POST',
            body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] }),
        });
        const data = await res.json();
        assert.equal(data.choices[0].message.content, 'Recovered reply!');
        assert.equal(fetchCalls, 2);
        assert.equal(handle1.getStats().rescuedCount, 1);
        assert.equal(handle1.getStatus().runtime.keepAlive.leaseCount, 0, 'Keep-alive lease must be 0 after request finishes');
        assert.ok(toasts.some((t) => t.level === 'success'));

        // Uninstall must restore fetch and remove ALL eventSource listeners!
        handle1.uninstall();
        assert.equal(mockWindow.fetch, originalFetch);
        assert.equal(handle1.installed, false);
        assert.equal(es.totalListenerCount(), 0, 'uninstall() must remove ALL eventSource listeners (including APP_READY & EXTENSION_SETTINGS_LOADED)');
        assert.equal(doc.getElementById('tt-bg-auto-retry-settings'), null);
    });

    it('passes all static TauriTavern pitfalls & manifest contract checks', () => {
        // 1. manifest.json required keys
        const manifest = JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, 'manifest.json'), 'utf8'));
        for (const key of ['display_name', 'loading_order', 'js', 'css', 'requires', 'optional', 'version', 'author', 'description']) {
            assert.ok(key in manifest, `manifest.json missing required key: ${key}`);
        }
        assert.equal(manifest.js, 'index.js');
        assert.equal(manifest.css, 'style.css');

        // 2. Zero <audio> tags inside src/ui.js (strip comments before scanning)
        const uiSource = fs.readFileSync(path.join(PROJECT_ROOT, 'src', 'ui.js'), 'utf8');
        const uiNoComments = uiSource.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|\s)\/\/.*$/gm, '');
        assert.equal(/<audio\b/i.test(uiNoComments), false, 'src/ui.js must NEVER contain <audio> elements');

        // 3. Zero @layer or hardcoded 100vh in style.css (strip comments before scanning)
        const cssSource = fs.readFileSync(path.join(PROJECT_ROOT, 'style.css'), 'utf8');
        const cssNoComments = cssSource.replace(/\/\*[\s\S]*?\*\//g, '');
        assert.equal(/@layer\b/i.test(cssNoComments), false, 'style.css must not use CSS @layer');
        assert.equal(/\b100vh\b/i.test(cssNoComments), false, 'style.css must not use hardcoded 100vh');

        // 4. Verify DEFAULT_SETTINGS has all 24 keys (including retryProxyInlineErrors) aligned with src/ui.js and README.md
        const settingKeys = Object.keys(DEFAULT_SETTINGS);
        assert.equal(settingKeys.length, 24, `Expected 24 DEFAULT_SETTINGS keys, got ${settingKeys.length}`);
        assert.equal(DEFAULT_SETTINGS.retryProxyInlineErrors, true);

        const readmeSource = fs.readFileSync(path.join(PROJECT_ROOT, 'README.md'), 'utf8');
        for (const key of settingKeys) {
            assert.ok(
                uiSource.includes(`data-tt-setting="${key}"`),
                `src/ui.js is missing control for setting: ${key}`,
            );
            assert.ok(
                readmeSource.includes(`\`${key}\``),
                `README.md is missing documentation for setting: ${key}`,
            );
        }

        // 5. No script.js saveChat import anywhere in src/ or index.js
        for (const rel of ['index.js', 'src/config.js', 'src/error-detector.js', 'src/stream-proxy.js', 'src/fetch-interceptor.js', 'src/background-keepalive.js', 'src/fallback-recovery.js', 'src/ui.js']) {
            const content = fs.readFileSync(path.join(PROJECT_ROOT, rel), 'utf8');
            assert.equal(/import\s+[^;]*saveChat[^;]*script\.js/.test(content), false, `${rel} must not import saveChat from script.js`);
        }
    });
});
