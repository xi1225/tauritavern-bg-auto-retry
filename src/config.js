export const EXTENSION_NAME = 'tt-bg-auto-retry';

export const DEFAULT_SETTINGS = Object.freeze({
    enabled: true,
    maxRetries: 5,
    firstRetryDelayMs: 600,
    baseDelayMs: 1500,
    maxDelayMs: 15000,
    streamFirstTokenTimeoutMs: 60000,
    streamIdleTimeoutMs: 30000,
    retryHttpErrors: true,
    retryNetworkErrors: true,
    retrySafetyBlocks: true,
    retryEmptyReplies: true,
    retryReasoningOnly: true,
    retryTauriApiError: true,
    retryProxyInlineErrors: true,
    retryCustomRefusalRegex: false,
    customRefusalPatterns: 'I cannot fulfill|I am unable to comply|as an AI language model|违反.*安全政策|无法满足该请求',
    customRefusalMaxChars: 240,
    retryQuietRequests: false,
    fallbackAction: 'regenerate',
    enableAudioKeepAlive: true,
    enableWakeLock: true,
    enableVisibilityRecovery: true,
    showToasts: true,
    debugLog: false,
});

const NUMERIC_BOUNDS = Object.freeze({
    maxRetries: [0, 20],
    firstRetryDelayMs: [0, 60000],
    baseDelayMs: [0, 60000],
    maxDelayMs: [0, 60000],
    streamFirstTokenTimeoutMs: [5000, 300000],
    streamIdleTimeoutMs: [5000, 300000],
    customRefusalMaxChars: [20, 2000],
});

const VALID_FALLBACK_ACTIONS = new Set(['regenerate', 'swipe']);

function clampInt(value, min, max, fallback) {
    const num = Number(value);
    if (!Number.isFinite(num)) {
        return fallback;
    }
    return Math.min(max, Math.max(min, Math.round(num)));
}

function sanitizeValue(key, value) {
    if (Object.prototype.hasOwnProperty.call(NUMERIC_BOUNDS, key)) {
        const [min, max] = NUMERIC_BOUNDS[key];
        return clampInt(value, min, max, DEFAULT_SETTINGS[key]);
    }

    if (key === 'fallbackAction') {
        return VALID_FALLBACK_ACTIONS.has(value) ? value : DEFAULT_SETTINGS.fallbackAction;
    }

    if (key === 'customRefusalPatterns') {
        return typeof value === 'string' ? value : DEFAULT_SETTINGS.customRefusalPatterns;
    }

    if (typeof DEFAULT_SETTINGS[key] === 'boolean') {
        return typeof value === 'boolean' ? value : Boolean(value);
    }

    return DEFAULT_SETTINGS[key];
}

export function getSettings(context) {
    if (!context || typeof context !== 'object') {
        return { ...DEFAULT_SETTINGS };
    }

    if (!context.extensionSettings || typeof context.extensionSettings !== 'object') {
        context.extensionSettings = {};
    }

    let current = context.extensionSettings[EXTENSION_NAME];
    if (!current || typeof current !== 'object' || Array.isArray(current)) {
        current = {};
        context.extensionSettings[EXTENSION_NAME] = current;
    }

    for (const key of Object.keys(DEFAULT_SETTINGS)) {
        if (current[key] === undefined) {
            current[key] = DEFAULT_SETTINGS[key];
        } else {
            current[key] = sanitizeValue(key, current[key]);
        }
    }

    return current;
}

export function updateSettings(context, patch) {
    const settings = getSettings(context);

    if (patch && typeof patch === 'object') {
        for (const key of Object.keys(DEFAULT_SETTINGS)) {
            if (Object.prototype.hasOwnProperty.call(patch, key) && patch[key] !== undefined) {
                settings[key] = sanitizeValue(key, patch[key]);
            }
        }
    }

    context?.saveSettingsDebounced?.();
    return settings;
}

export function resetSettings(context) {
    const settings = getSettings(context);

    for (const key of Object.keys(settings)) {
        if (!Object.prototype.hasOwnProperty.call(DEFAULT_SETTINGS, key)) {
            delete settings[key];
        }
    }

    for (const key of Object.keys(DEFAULT_SETTINGS)) {
        settings[key] = DEFAULT_SETTINGS[key];
    }

    context?.saveSettingsDebounced?.();
    return settings;
}
