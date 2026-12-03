/**
 * Generation-scoped mobile background keep-alive for TauriTavern & SillyTavern.
 *
 * Design notes:
 * - Strictly manages `new Audio()` and `AudioContext` in JS memory ONLY.
 *   Never mounts an <audio> tag inside `#extensions_settings` (TauriTavern detaches closed panels).
 * - Uses an in-memory 1-second 8kHz mono 16-bit PCM WAV with ultra-low non-zero amplitude
 *   (±1 / 32767, ~-90dB) so Chromium M143+ Blink does not optimize away pure-zero silence
 *   and freeze the hidden Android WebView after 1 minute.
 * - Reference-counted lease Set (`acquire`/`release`): starts on 0 -> 1, stops immediately
 *   on 1 -> 0 so idle battery & AudioFocus impact is ZERO.
 */

/**
 * Generate a valid 1-second 8kHz mono 16-bit PCM WAV buffer with ultra-low non-zero samples.
 * Every sample alternates ±1 (zero DC offset, ~-90dB, inaudible to human ears yet non-silent
 * for Chromium WebView media-activity detection).
 *
 * @returns {Uint8Array}
 */
export function buildSubAudibleWavBytes() {
    const sampleRate = 8000;
    const numChannels = 1;
    const bitsPerSample = 16;
    const numSamples = sampleRate; // 1.0 second
    const dataSize = numSamples * numChannels * (bitsPerSample / 8);
    const buffer = new ArrayBuffer(44 + dataSize);
    const view = new DataView(buffer);

    const writeAscii = (offset, str) => {
        for (let i = 0; i < str.length; i += 1) {
            view.setUint8(offset + i, str.charCodeAt(i));
        }
    };

    // RIFF header
    writeAscii(0, 'RIFF');
    view.setUint32(4, 36 + dataSize, true);
    writeAscii(8, 'WAVE');

    // fmt subchunk
    writeAscii(12, 'fmt ');
    view.setUint32(16, 16, true); // PCM chunk size
    view.setUint16(20, 1, true); // AudioFormat = 1 (PCM)
    view.setUint16(22, numChannels, true);
    view.setUint32(24, sampleRate, true);
    view.setUint32(28, sampleRate * numChannels * (bitsPerSample / 8), true); // ByteRate
    view.setUint16(32, numChannels * (bitsPerSample / 8), true); // BlockAlign
    view.setUint16(34, bitsPerSample, true);

    // data subchunk
    writeAscii(36, 'data');
    view.setUint32(40, dataSize, true);

    // Ultra-low non-zero 25Hz triangle/alternating micro-signal (±1 LSB)
    for (let i = 0; i < numSamples; i += 1) {
        const sample = (i & 1) === 0 ? 1 : -1;
        view.setInt16(44 + i * 2, sample, true);
    }

    return new Uint8Array(buffer);
}

/**
 * Create a generation-scoped background keep-alive controller.
 *
 * @param {object} options
 * @param {() => object} options.getSettings
 * @param {(level: string, message: string, detail?: any) => void} [options.log]
 * @param {typeof globalThis} [options.targetWindow]
 */
export function createBackgroundKeepAlive({
    getSettings,
    log = () => {},
    targetWindow = globalThis,
} = {}) {
    const leases = new Set();

    let audioElement = null;
    let audioObjectUrl = null;
    let audioContext = null;
    let oscillatorNode = null;
    let gainNode = null;

    let activeAudioMode = 'none'; // 'none' | 'html-audio' | 'webaudio'
    let audioUnlocked = false;
    let lastError = null;

    let wakeLockSentinel = null;
    let wakeLockActive = false;
    let wakeLockVisibilityListenerAttached = false;

    let gestureListenersAttached = false;
    let unlockingInProgress = false;

    const getDoc = () => targetWindow?.document ?? null;
    const getNav = () => targetWindow?.navigator ?? null;

    const getAudioContextCtor = () =>
        targetWindow?.AudioContext || targetWindow?.webkitAudioContext || null;

    const isHtmlAudioSupported = () =>
        typeof targetWindow?.Audio === 'function' &&
        typeof targetWindow?.Blob === 'function' &&
        typeof targetWindow?.URL?.createObjectURL === 'function';

    const isWebAudioSupported = () => typeof getAudioContextCtor() === 'function';

    function safeGetSettings() {
        try {
            return (typeof getSettings === 'function' ? getSettings() : null) || {};
        } catch {
            return {};
        }
    }

    function ensureAudioElement() {
        if (audioElement) return audioElement;
        if (!isHtmlAudioSupported()) return null;

        try {
            const wavBytes = buildSubAudibleWavBytes();
            const blob = new targetWindow.Blob([wavBytes], { type: 'audio/wav' });
            audioObjectUrl = targetWindow.URL.createObjectURL(blob);
            const audio = new targetWindow.Audio();
            audio.src = audioObjectUrl;
            audio.loop = true;
            audio.volume = 0.01;
            audio.preload = 'auto';
            if ('playsInline' in audio) {
                audio.playsInline = true;
            }
            audioElement = audio;
            return audioElement;
        } catch (err) {
            lastError = String(err?.message || err);
            log('debug', 'KeepAlive: failed to create in-memory Audio element', lastError);
            return null;
        }
    }

    function ensureAudioContext() {
        if (audioContext) return audioContext;
        const Ctor = getAudioContextCtor();
        if (!Ctor) return null;
        try {
            audioContext = new Ctor();
            return audioContext;
        } catch (err) {
            lastError = String(err?.message || err);
            log('debug', 'KeepAlive: failed to create AudioContext', lastError);
            return null;
        }
    }

    function updateMediaSession(playing) {
        const nav = getNav();
        const mediaSession = nav?.mediaSession;
        if (!mediaSession) return;

        try {
            if (playing) {
                if (typeof targetWindow?.MediaMetadata === 'function') {
                    mediaSession.metadata = new targetWindow.MediaMetadata({
                        title: 'AI 生成中 (后台防冻结保活)',
                        artist: 'TauriTavern BG Auto-Retry',
                    });
                }
                mediaSession.playbackState = 'playing';
            } else {
                mediaSession.playbackState = 'none';
            }
        } catch {
            // Some WebViews restrict mediaSession properties; fail silently.
        }
    }

    function stopWebAudioOscillator() {
        if (oscillatorNode) {
            try {
                oscillatorNode.stop();
            } catch {
                // ignore
            }
            try {
                oscillatorNode.disconnect();
            } catch {
                // ignore
            }
            oscillatorNode = null;
        }
        if (gainNode) {
            try {
                gainNode.disconnect();
            } catch {
                // ignore
            }
            gainNode = null;
        }
        if (audioContext && typeof audioContext.suspend === 'function' && audioContext.state === 'running') {
            try {
                const p = audioContext.suspend();
                if (p && typeof p.catch === 'function') p.catch(() => {});
            } catch {
                // ignore
            }
        }
    }

    async function startWebAudioFallback() {
        const ctx = ensureAudioContext();
        if (!ctx) return false;

        try {
            if (ctx.state === 'suspended' && typeof ctx.resume === 'function') {
                await ctx.resume();
            }
            if (leases.size === 0 && !unlockingInProgress) {
                stopWebAudioOscillator();
                return false;
            }

            if (!oscillatorNode) {
                const osc = ctx.createOscillator();
                const gain = ctx.createGain();
                osc.type = 'sine';
                osc.frequency.value = 20; // sub-audible 20Hz
                gain.gain.value = 0.0001; // ~-80dB inaudible
                osc.connect(gain);
                gain.connect(ctx.destination);
                osc.start();
                oscillatorNode = osc;
                gainNode = gain;
            }
            activeAudioMode = 'webaudio';
            audioUnlocked = true;
            lastError = null;
            updateMediaSession(true);
            return true;
        } catch (err) {
            lastError = String(err?.message || err);
            stopWebAudioOscillator();
            return false;
        }
    }

    async function startHtmlAudio() {
        const audio = ensureAudioElement();
        if (!audio) return false;

        try {
            audio.loop = true;
            audio.volume = 0.01;
            const playResult = audio.play();
            if (playResult && typeof playResult.then === 'function') {
                await playResult;
            }
            if (leases.size === 0 && !unlockingInProgress) {
                try {
                    audio.pause();
                } catch {
                    // ignore
                }
                return false;
            }
            activeAudioMode = 'html-audio';
            audioUnlocked = true;
            lastError = null;
            updateMediaSession(true);
            return true;
        } catch (err) {
            lastError = String(err?.message || err);
            log('debug', 'KeepAlive: HTML Audio play blocked, trying WebAudio fallback', lastError);
            return false;
        }
    }

    async function startAudioKeepAlive() {
        const settings = safeGetSettings();
        if (settings.enableAudioKeepAlive === false) return false;
        if (leases.size === 0) return false;

        if (activeAudioMode === 'html-audio' && audioElement && !audioElement.paused) {
            updateMediaSession(true);
            return true;
        }
        if (activeAudioMode === 'webaudio' && oscillatorNode) {
            updateMediaSession(true);
            return true;
        }

        const htmlOk = await startHtmlAudio();
        if (htmlOk) return true;

        const webAudioOk = await startWebAudioFallback();
        if (webAudioOk) return true;

        activeAudioMode = 'none';
        return false;
    }

    function stopAudioKeepAlive() {
        if (audioElement) {
            try {
                audioElement.pause();
                audioElement.currentTime = 0;
            } catch {
                // ignore
            }
        }
        stopWebAudioOscillator();
        activeAudioMode = 'none';
        updateMediaSession(false);
    }

    async function acquireWakeLock() {
        const settings = safeGetSettings();
        if (settings.enableWakeLock === false) return false;
        if (leases.size === 0) return false;

        const doc = getDoc();
        const nav = getNav();
        if (doc && doc.visibilityState !== 'visible') return false;
        if (!nav?.wakeLock || typeof nav.wakeLock.request !== 'function') return false;
        if (wakeLockSentinel) return true;

        try {
            const sentinel = await nav.wakeLock.request('screen');
            if (leases.size === 0) {
                try {
                    await sentinel.release();
                } catch {
                    // ignore
                }
                return false;
            }
            wakeLockSentinel = sentinel;
            wakeLockActive = true;
            if (typeof sentinel.addEventListener === 'function') {
                sentinel.addEventListener('release', () => {
                    if (wakeLockSentinel === sentinel) {
                        wakeLockSentinel = null;
                        wakeLockActive = false;
                    }
                });
            }
            return true;
        } catch {
            // Silently ignore wakeLock rejections (e.g. battery saver / unsupported WebView).
            wakeLockActive = false;
            return false;
        }
    }

    function releaseWakeLock() {
        const sentinel = wakeLockSentinel;
        wakeLockSentinel = null;
        wakeLockActive = false;
        if (sentinel && typeof sentinel.release === 'function') {
            try {
                const p = sentinel.release();
                if (p && typeof p.catch === 'function') p.catch(() => {});
            } catch {
                // ignore
            }
        }
    }

    const onVisibilityForWakeLock = () => {
        const doc = getDoc();
        if (leases.size > 0 && doc?.visibilityState === 'visible') {
            acquireWakeLock();
        }
    };

    function attachWakeLockVisibilityListener() {
        if (wakeLockVisibilityListenerAttached) return;
        const doc = getDoc();
        if (doc && typeof doc.addEventListener === 'function') {
            doc.addEventListener('visibilitychange', onVisibilityForWakeLock, { passive: true });
            wakeLockVisibilityListenerAttached = true;
        }
    }

    function detachWakeLockVisibilityListener() {
        if (!wakeLockVisibilityListenerAttached) return;
        const doc = getDoc();
        if (doc && typeof doc.removeEventListener === 'function') {
            doc.removeEventListener('visibilitychange', onVisibilityForWakeLock);
        }
        wakeLockVisibilityListenerAttached = false;
    }

    async function unlockAudioSilently() {
        if (audioUnlocked || unlockingInProgress) return audioUnlocked;
        if (!isHtmlAudioSupported() && !isWebAudioSupported()) return false;

        unlockingInProgress = true;
        try {
            const audio = ensureAudioElement();
            if (audio) {
                try {
                    audio.loop = true;
                    audio.volume = 0.01;
                    const playPromise = audio.play();
                    if (playPromise && typeof playPromise.then === 'function') {
                        await playPromise;
                    }
                    audioUnlocked = true;
                    lastError = null;
                    if (leases.size === 0) {
                        audio.pause();
                        audio.currentTime = 0;
                    } else if (safeGetSettings().enableAudioKeepAlive !== false) {
                        activeAudioMode = 'html-audio';
                        updateMediaSession(true);
                    }
                    removeGestureListeners();
                    return true;
                } catch (err) {
                    lastError = String(err?.message || err);
                }
            }

            const ctx = ensureAudioContext();
            if (ctx) {
                try {
                    if (ctx.state === 'suspended' && typeof ctx.resume === 'function') {
                        await ctx.resume();
                    }
                    audioUnlocked = true;
                    lastError = null;
                    if (leases.size === 0 && typeof ctx.suspend === 'function') {
                        await ctx.suspend().catch(() => {});
                    }
                    removeGestureListeners();
                    return true;
                } catch (err) {
                    lastError = String(err?.message || err);
                }
            }
            return false;
        } finally {
            unlockingInProgress = false;
        }
    }

    const gestureEvents = ['pointerdown', 'click', 'keydown'];

    const onUserGesture = () => {
        if (audioUnlocked) {
            removeGestureListeners();
            return;
        }
        const settings = safeGetSettings();
        if (settings.enableAudioKeepAlive === false) {
            return;
        }
        unlockAudioSilently();
    };

    function removeGestureListeners() {
        if (!gestureListenersAttached) return;
        const target = getDoc() || targetWindow;
        if (target && typeof target.removeEventListener === 'function') {
            for (const evt of gestureEvents) {
                target.removeEventListener(evt, onUserGesture, { capture: true });
            }
        }
        gestureListenersAttached = false;
    }

    function primeFromUserGesture() {
        if (audioUnlocked) return true;

        const target = getDoc() || targetWindow;
        if (!gestureListenersAttached && target && typeof target.addEventListener === 'function') {
            for (const evt of gestureEvents) {
                target.addEventListener(evt, onUserGesture, { passive: true, capture: true });
            }
            gestureListenersAttached = true;
        }
        return false;
    }

    function acquire(leaseId) {
        const id = String(leaseId || 'default');
        const wasEmpty = leases.size === 0;
        leases.add(id);

        if (wasEmpty || activeAudioMode === 'none') {
            startAudioKeepAlive();
        }
        if (wasEmpty || !wakeLockActive) {
            attachWakeLockVisibilityListener();
            acquireWakeLock();
        }
        if (wasEmpty) {
            log('debug', `KeepAlive acquired (lease=${id}, total=${leases.size})`);
        }
        return getStatus();
    }

    function release(leaseId) {
        const id = String(leaseId || 'default');
        const existed = leases.delete(id);

        if (leases.size === 0) {
            stopAudioKeepAlive();
            releaseWakeLock();
            detachWakeLockVisibilityListener();
            if (existed) {
                log('debug', `KeepAlive released all leases (last=${id})`);
            }
        }
        return getStatus();
    }

    function releaseAll() {
        leases.clear();
        stopAudioKeepAlive();
        releaseWakeLock();
        detachWakeLockVisibilityListener();
        return getStatus();
    }

    async function testAudioUnlock() {
        if (!isHtmlAudioSupported() && !isWebAudioSupported()) {
            const msg = '当前运行环境不支持 Audio / AudioContext API';
            lastError = msg;
            return { ok: false, mode: 'none', message: msg, status: getStatus() };
        }

        unlockingInProgress = true;
        try {
            let mode = 'none';
            const htmlOk = await startHtmlAudio();
            if (htmlOk) {
                mode = 'html-audio';
            } else {
                const webOk = await startWebAudioFallback();
                if (webOk) {
                    mode = 'webaudio';
                }
            }

            if (mode !== 'none') {
                audioUnlocked = true;
                removeGestureListeners();
                // Hold very briefly to prove playback works, then stop if no active generation lease.
                await new Promise((resolve) => setTimeout(resolve, 120));
                if (leases.size === 0) {
                    stopAudioKeepAlive();
                }
                const label = mode === 'html-audio' ? '内存静音 WAV (Audio)' : 'Web Audio 低频保活 (AudioContext)';
                return {
                    ok: true,
                    mode,
                    message: `解锁成功：${label} 已就绪（空闲时已自动停止，零耗电）`,
                    status: getStatus(),
                };
            }

            return {
                ok: false,
                mode: 'none',
                message: `音频解锁被浏览器拦截：${lastError || '请先点击页面或发送一次消息后再试'}`,
                status: getStatus(),
            };
        } finally {
            unlockingInProgress = false;
        }
    }

    function getStatus() {
        const nav = getNav();
        return {
            active: activeAudioMode !== 'none' || wakeLockActive,
            leaseCount: leases.size,
            activeLeases: Array.from(leases),
            audioActive: activeAudioMode !== 'none',
            audioMode: activeAudioMode,
            audioUnlocked,
            wakeLockActive,
            audioSupported: isHtmlAudioSupported() || isWebAudioSupported(),
            mediaSessionSupported: Boolean(nav?.mediaSession),
            lastError,
        };
    }

    function destroy() {
        releaseAll();
        removeGestureListeners();
        if (audioObjectUrl && typeof targetWindow?.URL?.revokeObjectURL === 'function') {
            try {
                targetWindow.URL.revokeObjectURL(audioObjectUrl);
            } catch {
                // ignore
            }
        }
        audioObjectUrl = null;
        audioElement = null;
        if (audioContext && typeof audioContext.close === 'function') {
            try {
                const p = audioContext.close();
                if (p && typeof p.catch === 'function') p.catch(() => {});
            } catch {
                // ignore
            }
        }
        audioContext = null;
    }

    return {
        primeFromUserGesture,
        acquire,
        release,
        releaseAll,
        getStatus,
        testAudioUnlock,
        destroy,
    };
}
