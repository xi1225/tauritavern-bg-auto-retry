import { DEFAULT_SETTINGS } from './config.js';

const STATIC_TAURI_ERROR_PREFIXES = Object.freeze([
    '[API Error]',
    '[API 错误]',
    '[API 錯誤]',
    '[Ошибка API]',
]);

const SAFETY_FINISH_REASONS = new Set([
    'safety',
    'prohibited_content',
    'recitation',
    'blocklist',
    'spii',
    'image_safety',
    'image_prohibited_content',
    'image_recitation',
    'image_other',
    'model_armor',
    'jailbreak',
    'malformed_function_call',
    'unexpected_tool_call',
    'too_many_tool_calls',
    'no_image',
    'language',
    'missing_thought_signature',
    'other',
    'content_filter',
    'refusal',
    'error',
    'network_error',
]);

const BENIGN_BLOCK_REASONS = new Set([
    'block_reason_unspecified',
    'none',
]);

const RETRYABLE_HTTP_STATUSES = new Set([
    408, 429,
    500, 502, 503, 504,
    520, 521, 522, 523, 524,
    529,
]);

const NON_RETRYABLE_HTTP_STATUSES = new Set([
    401, 402, 403, 404, 413, 422,
]);

const SAFETY_ERROR_MESSAGE_REGEX = /prompt was blocked due to|api returned no candidate|prohibited_content|prohibited content|content_policy_violation|requires moderation|content_filter|blocked by safety|blocked by google|content blocked|safety settings|safety filter|filtered due to|recitation|model_armor|blocklist|\bspii\b|jailbreak|image_prohibited_content|image_recitation/i;

const EMPTY_CANDIDATE_ERROR_REGEX = /candidate text empty|returned empty content/i;

const TRANSIENT_400_PROXY_REGEX = /overloaded|temporarily unavailable|bad gateway|gateway timeout|service unavailable|rate[\s_-]*limit|too many requests|try again|upstream|timeout|timed out|connection reset|econnreset|socket hang up|\beof\b|prohibited|safety|content_filter|failed to connect|proxy error|invalid json(?!\s+in\s+request)|empty response|no response|page crash|target closed|browser closed|execution context|websocket|ws closed|fetch failed|network error|internal error|no candidate|model returned empty|navigation timeout|browser timeout|unexpected token|stream error|broken pipe|econnrefused|enotfound|etimedout|resource_exhausted|resource has been exhausted|deadline_exceeded|high demand|experiencing high demand|model_capacity_exhausted|no capacity|capacity exhausted|capacity|missing[\s_-]*thought[\s_-]*signature|thought[\s_-]*signature|proxy_generation_disabled|cloudflare|model_armor/i;

const RATE_LIMIT_QUOTA_EXEMPTION_REGEX = /please\s+retry\s+in\s+\d+(?:\.\d+)?\s*(?:ms|s|sec|seconds?)|\b(?:retryDelay|RetryInfo|RESOURCE_EXHAUSTED|MODEL_CAPACITY_EXHAUSTED|RATE_LIMIT_EXCEEDED|RequestsPerMinute|TokensPerMinute|PerMinute|rpm|tpm|rpd|quotaResetTimeStamp)\b|resource\s+has\s+been\s+exhausted|requests?\s+per\s+(?:minute|second|min|sec)|tokens?\s+per\s+(?:minute|second|min|sec)|rate[\s_-]*limit|too many requests|try again in\s+\d+|retry[\s_-]*after|model\s+is\s+(?:currently\s+)?overloaded|high\s+demand|temporarily\s+unavailable|service\s+unavailable|no\s+capacity\s+available|capacity\s+exhausted|\bcapacity\b|no\s+available\s+(?:key|account|channel|capacity)/i;

const CONDITIONAL_QUOTA_REGEX = /\b(?:quota[\s_-]*exceeded|exceeded\s+your\s+current\s+quota|billing[\s_-]*details?)\b|check\s+your\s+plan\s+and\s+billing/i;

const ZERO_QUOTA_LIMIT_REGEX = /\blimit\s*:\s*0\b/i;

const RETRY_DELAY_CUE_REGEX = /please\s+retry\s+in\s+\d+(?:\.\d+)?\s*(?:ms|s|sec|seconds?)|try\s+again\s+in\s+\d+(?:\.\d+)?\s*(?:ms|s|sec|seconds?)|"retryDelay"\s*:\s*"?\d+|\bretryDelay\b/i;

const HARD_NON_RETRYABLE_REGEXES = [
    // Auth / API key / permission failures
    /\binvalid[\s_-]*api[\s_-]*key\b/i,
    /\bincorrect[\s_-]*api[\s_-]*key\b/i,
    /\bapi[\s_-]*key[\s_-]*(?:not\s+valid|invalid|expired|revoked|missing|required)\b/i,
    /\bmissing[\s_-]*api[\s_-]*key\b/i,
    /\bauthentication[\s_-]*(?:failed|error|required)\b/i,
    /\binvalid[\s_-]*(?:auth|authorization|credentials?|access[\s_-]*token|bearer)\b/i,
    /\b(?:unauthorized|forbidden|permission[\s_-]*denied|access[\s_-]*denied)\b/i,
    /\baccount[\s_-]*(?:suspended|deactivated|banned|disabled|terminated)\b/i,
    /密钥无效|无效的?\s*api\s*key|认证失败|身份验证失败|未授权|权限不足|无权访问|账号已被?(?:封禁|停用|禁用)/i,

    // Hard billing / credit exhaustion (distinct from per-minute 429 rate limits)
    /\binsufficient[\s_-]*(?:quota|balance|credits?|funds?)\b/i,
    /\bquota_error\b/i,
    /\bbilling[\s_-]*(?:hard[\s_-]*limit|not[\s_-]*active|disabled|required)\b/i,
    /\bpayment[\s_-]*required\b/i,
    /\bcredit\s+balance\s+is\s+too\s+low\b/i,
    /\b(?:out\s+of\s+credits?|not\s+enough\s+credits?|no\s+credits?\s+remaining)\b/i,
    /余额不足|额度已?用尽|欠费|请充值|账单异常/i,

    // Model / endpoint configuration errors
    /\bmodel[\s_-]*not[\s_-]*found\b/i,
    /\b(?:no\s+such\s+model|unknown\s+model|invalid\s+model|unsupported\s+model|deprecated\s+model)\b/i,
    /\bmodel\b[^\n]{0,80}\bdoes\s+not\s+exist\b/i,
    /模型不存在|未找到模型|不支持该模型/i,

    // Context length / payload too large
    /\bcontext[\s_-]*length[\s_-]*exceeded\b/i,
    /\bmaximum\s+context\s+length\b/i,
    /\b(?:prompt|input|message|request)\s+is\s+too\s+long\b/i,
    /\btoo\s+many\s+tokens\b/i,
    /\btoken\s+limit\s+exceeded\b/i,
    /\bexceeds?\s+the\s+maximum\s+(?:number\s+of\s+tokens|context|token\s+limit)\b/i,
    /\b(?:request\s+entity|payload)\s+too\s+large\b/i,
    /上下文(?:长度)?超限|超出最大(?:上下文|令牌|token)|请求体过大/i,

    // Explicit non-retryable HTTP status codes inside error messages
    /(?:\b(?:http|status(?:\s*code)?|error(?:\s*code)?|code)\s*[:=#]?\s*|\[\s*)(401|402|403|404|413)\b/i,
    /\b(?:401\s+unauthorized|402\s+payment|403\s+forbidden|404\s+not\s+found|413\s+(?:payload|request\s+entity)\s+too\s+large)\b/i,
];

const INLINE_THINK_COMPLETE_REGEX = /<(thinking|thought|reasoning|think)(?:\s[^>]*)?>([\s\S]*?)<\/\1\s*>/gi;
const INLINE_THINK_UNCLOSED_REGEX = /<(thinking|thought|reasoning|think)(?:\s[^>]*)?>([\s\S]*)$/i;
const INLINE_THINK_OPEN_TAGS = Object.freeze(['<think>', '<thought>', '<thinking>', '<reasoning>']);

const PROXY_INLINE_ERROR_MAX_CHARS = 320;

const PROXY_INLINE_ERROR_REGEXES = [
    // Anchored bracket/colon proxy error prefixes
    /^\[(?:(?:Proxy|Upstream|Stream)\s+)?Error\](?:$|[\s:：\-–—])/i,
    /^Error\s*[:：]\s*(?:HTTP\s*)?(?:401|402|403|404|413|429|5\d\d|timeout|timed\s*out|network|upstream|stream|proxy|failed|internal|overloaded|rate[\s_-]*limit|service\s+unavailable|bad\s+gateway|gateway\s+timeout|connection|socket|eof|empty|no\s+response|resource_exhausted|prohibited|invalid\s+api\s+key)/i,
    /^PROXY_GENERATION_DISABLED(?:\b|$)/i,
    /^(?:Stream|Upstream|Proxy)\s+error(?:[.!?]*$|\s*[:：\-–—]\s*\S+)/i,

    // Anchored AI Studio / PG UI banners
    /^An internal error has occurred\.?(?:\s+Please\s+(?:retry|try\s+again)[\s\S]*)?$/i,
    /^Something went wrong[.!,]?(?:\s+Please\s+try\s+again(?:\s+later)?\.?)?$/i,
    /^Failed to generate content(?:[.!?]*$|\s*[:：\-–—])/i,
    /^You(?:'ve| have)\s+reached\s+your\s+rate\s+limit[.!]?(?:\s+Please\s+try\s+again[\s\S]*)?$/i,
    /^(?:(?:The|This)\s+)?model\s+is\s+(?:currently\s+)?(?:overloaded|experiencing\s+high\s+demand|temporarily\s+unavailable|at\s+capacity)[.!]?(?:\s+(?:Spikes\s+in\s+demand[\s\S]*|Please\s+try\s+again[\s\S]*))?$/i,
    /^(?:No\s+capacity\s+available(?:\s+for\s+model\s+[\w.:/@-]+)?|MODEL_CAPACITY_EXHAUSTED|RESOURCE_EXHAUSTED|Resource\s+has\s+been\s+exhausted(?:\s*\([^)]*\))?|Capacity\s+(?:temporarily\s+)?(?:unavailable|exhausted)|(?:Service\s+)?temporarily\s+unavailable|Service\s+unavailable)(?:[.!?]*$|\s*[:：\-–—]|[.!]?\s+(?:Please\s+(?:retry|try\s+again)|Check\s+quota)[\s\S]*$)/i,
    /^(?:Content\s+blocked(?:\s+by\s+safety(?:\s+filters?)?)?|Blocked\s+by\s+safety(?:\s+(?:filters?|settings))?|PROHIBITED_CONTENT)(?:[.!?]*$|\s*[:：\-–—])/i,

    // Anchored HTTP status banners & empty upstream banners
    /^(?:(?:HTTP|Error)\s+)?(?:500\s+Internal\s+Server\s+Error|502\s+Bad\s+Gateway|503\s+Service\s+Unavailable|504\s+Gateway\s+Timeout|429\s+Too\s+Many\s+Requests)(?:[.!?]*$|\s*[:：\-–—])/i,
    /^(?:No\s+response\s+generated(?:\s+by\s+(?:the\s+)?model)?|Model\s+returned\s+empty(?:\s+(?:response|content))?|Empty\s+response\s+from\s+(?:upstream|model|server))(?:[.!?]*$|\s*[:：\-–—])/i,

    // Anchored Chinese proxy error banners (bracketed or standalone/colon-delimited)
    /^[\[【](?:请求失败|上游错误|模型返回空内容|服务暂时不可用|服务器过载)[\]】]/i,
    /^(?:请求失败|上游错误|模型返回空内容|服务暂时不可用|服务器过载)(?:[。！!.?]*$|\s*[:：\-–—]\s*\S+|\s*[，,]\s*(?:请稍后?重试|请重试|请检查|状态码|错误|超时|HTTP|\d{3}))/i,
];

function truncateText(text, maxLen = 180) {
    if (typeof text !== 'string') {
        return '';
    }
    const compact = text.replace(/\s+/g, ' ').trim();
    if (compact.length <= maxLen) {
        return compact;
    }
    return `${compact.slice(0, maxLen - 1)}…`;
}

export function isSafetyFinishReason(finishReason) {
    if (typeof finishReason !== 'string' || !finishReason.trim()) {
        return false;
    }
    return SAFETY_FINISH_REASONS.has(finishReason.trim().toLowerCase());
}

export function isSafetyErrorMessage(message) {
    if (typeof message !== 'string' || !message.trim()) {
        return false;
    }
    return SAFETY_ERROR_MESSAGE_REGEX.test(message);
}

export function getTauriErrorPrefixes(i18nTranslate) {
    const prefixes = [];
    const seen = new Set();

    if (typeof i18nTranslate === 'function') {
        try {
            const translated = i18nTranslate('API Error', 'API Error');
            if (typeof translated === 'string' && translated.trim()) {
                const dynamicPrefix = `[${translated.trim()}]`;
                seen.add(dynamicPrefix);
                prefixes.push(dynamicPrefix);
            }
        } catch {
            // Ignore translation errors and rely on static prefixes.
        }
    }

    for (const prefix of STATIC_TAURI_ERROR_PREFIXES) {
        if (!seen.has(prefix)) {
            seen.add(prefix);
            prefixes.push(prefix);
        }
    }

    return prefixes;
}

export function isTauriSyntheticErrorText(text, i18nTranslate) {
    if (typeof text !== 'string') {
        return false;
    }
    const trimmed = text.trim();
    if (!trimmed) {
        return false;
    }
    const prefixes = getTauriErrorPrefixes(i18nTranslate);
    return prefixes.some((prefix) => trimmed.startsWith(prefix));
}

export function splitInlineThinking(text) {
    if (typeof text !== 'string' || !text) {
        return {
            visibleOutsideThink: '',
            inlineThinking: '',
            insideUnclosedThink: false,
            partialOpenTag: false,
        };
    }

    const thinkParts = [];
    INLINE_THINK_COMPLETE_REGEX.lastIndex = 0;
    let remaining = text.replace(INLINE_THINK_COMPLETE_REGEX, (_match, _tag, inner) => {
        if (inner) {
            thinkParts.push(inner);
        }
        return '';
    });

    let insideUnclosedThink = false;
    const unclosedMatch = remaining.match(INLINE_THINK_UNCLOSED_REGEX);
    if (unclosedMatch) {
        insideUnclosedThink = true;
        if (unclosedMatch[2]) {
            thinkParts.push(unclosedMatch[2]);
        }
        remaining = remaining.slice(0, unclosedMatch.index);
    }

    let partialOpenTag = false;
    if (!insideUnclosedThink) {
        const trimmedOutside = remaining.trim();
        if (trimmedOutside.length > 0 && trimmedOutside.startsWith('<') && !trimmedOutside.includes('>')) {
            const lower = trimmedOutside.toLowerCase();
            partialOpenTag = INLINE_THINK_OPEN_TAGS.some((tag) => tag.length > lower.length && tag.startsWith(lower))
                || (lower.length < 32 && /^<(?:think|thought|thinking|reasoning)\s+[^>]*$/i.test(lower));
        }
    }

    return {
        visibleOutsideThink: remaining,
        inlineThinking: thinkParts.join('\n'),
        insideUnclosedThink,
        partialOpenTag,
    };
}

export function isProxyInlineErrorText(text) {
    if (typeof text !== 'string') {
        return false;
    }
    const visible = splitInlineThinking(text).visibleOutsideThink.trim();
    if (!visible || visible.length > PROXY_INLINE_ERROR_MAX_CHARS) {
        return false;
    }
    const compact = visible.replace(/\s+/g, ' ');
    return PROXY_INLINE_ERROR_REGEXES.some((regex) => regex.test(visible) || (compact !== visible && regex.test(compact)));
}

export function isHtmlErrorPage(text, contentType = '') {
    const ct = typeof contentType === 'string' ? contentType.toLowerCase() : '';
    if (ct.includes('text/html') || ct.includes('application/xhtml+xml')) {
        return true;
    }
    if (typeof text !== 'string') {
        return false;
    }
    const trimmed = text.trim();
    if (!trimmed) {
        return false;
    }
    return /^(?:<!doctype\s+html\b|<html\b|<head\b|<body\b)/i.test(trimmed)
        || /^<title>.*?(?:500|502|503|504|429|52\d|error|bad gateway|service unavailable|cloudflare|attention required|just a moment)/i.test(trimmed);
}

export function isNonRetryableErrorMessage(message) {
    if (typeof message !== 'string' || !message.trim()) {
        return false;
    }

    for (const regex of HARD_NON_RETRYABLE_REGEXES) {
        if (regex.test(message)) {
            return true;
        }
    }

    // Conditional quota / billing exhaustion check:
    // - Gemini/PG per-minute 429s often say "You exceeded your current quota, please check your plan and billing details... Please retry in 14.812s."
    // - Zero-quota models ("limit: 0") with no retry delay cue are genuinely non-retryable.
    // - Plain OpenAI billing exhaustion with no transient/RPM/retry-in cue fails fast.
    if (CONDITIONAL_QUOTA_REGEX.test(message) || ZERO_QUOTA_LIMIT_REGEX.test(message)) {
        if (ZERO_QUOTA_LIMIT_REGEX.test(message) && !RETRY_DELAY_CUE_REGEX.test(message)) {
            return true;
        }
        if (RATE_LIMIT_QUOTA_EXEMPTION_REGEX.test(message)) {
            return false;
        }
        if (CONDITIONAL_QUOTA_REGEX.test(message)) {
            return true;
        }
    }

    return false;
}

export function classifyHttpStatus(status, bodyText = '') {
    const code = Number(status);
    const body = typeof bodyText === 'string' ? bodyText : '';

    if (code >= 200 && code < 300) {
        return {
            retryable: false,
            category: 'ok',
            reason: `HTTP ${code}`,
        };
    }

    if (NON_RETRYABLE_HTTP_STATUSES.has(code)) {
        return {
            retryable: false,
            category: 'http_non_retryable',
            reason: body ? `HTTP ${code}: ${truncateText(body, 120)}` : `HTTP ${code}`,
        };
    }

    if (code === 400) {
        if (body && !isNonRetryableErrorMessage(body) && TRANSIENT_400_PROXY_REGEX.test(body)) {
            return {
                retryable: true,
                category: 'http_transient_400',
                reason: `HTTP 400 (transient proxy error): ${truncateText(body, 120)}`,
            };
        }
        return {
            retryable: false,
            category: 'http_non_retryable',
            reason: body ? `HTTP 400: ${truncateText(body, 120)}` : 'HTTP 400',
        };
    }

    if (code === 429) {
        if (body && isNonRetryableErrorMessage(body)) {
            return {
                retryable: false,
                category: 'quota_exceeded',
                reason: `HTTP 429 (quota/billing): ${truncateText(body, 120)}`,
            };
        }
        return {
            retryable: true,
            category: 'http_rate_limit',
            reason: body ? `HTTP 429: ${truncateText(body, 120)}` : 'HTTP 429 Rate Limited',
        };
    }

    if (code === 408) {
        return {
            retryable: true,
            category: 'http_timeout',
            reason: 'HTTP 408 Request Timeout',
        };
    }

    if (RETRYABLE_HTTP_STATUSES.has(code)) {
        // Standard SillyTavern backend wraps upstream Claude/Gemini/DeepSeek errors as HTTP 500.
        // Fail fast if the 500 body explicitly reveals auth/billing/context errors.
        if (code === 500 && body && isNonRetryableErrorMessage(body)) {
            return {
                retryable: false,
                category: 'http_non_retryable',
                reason: `HTTP 500 (non-retryable upstream): ${truncateText(body, 120)}`,
            };
        }
        return {
            retryable: true,
            category: 'http_server_error',
            reason: body ? `HTTP ${code}: ${truncateText(body, 120)}` : `HTTP ${code}`,
        };
    }

    if (code >= 500 && code <= 599) {
        return {
            retryable: true,
            category: 'http_server_error',
            reason: body ? `HTTP ${code}: ${truncateText(body, 120)}` : `HTTP ${code}`,
        };
    }

    return {
        retryable: false,
        category: 'http_non_retryable',
        reason: `HTTP ${Number.isFinite(code) ? code : 'unknown'}`,
    };
}

export function classifyNetworkError(error) {
    if (!error) {
        return {
            isAbort: false,
            retryable: true,
            category: 'network_error',
            reason: 'Unknown network error',
        };
    }

    const name = typeof error === 'object' ? (error.name || '') : '';
    const code = typeof error === 'object' ? (error.code || '') : '';
    const causeName = typeof error === 'object' && error.cause && typeof error.cause === 'object'
        ? (error.cause.name || '')
        : '';

    if (name === 'AbortError' || code === 'ABORT_ERR' || causeName === 'AbortError') {
        return {
            isAbort: true,
            retryable: false,
            category: 'abort',
            reason: (typeof error === 'object' && error.message) ? error.message : 'Aborted',
        };
    }

    const message = typeof error === 'string'
        ? error
        : (typeof error.message === 'string' && error.message ? error.message : String(error));

    if (name === 'TimeoutError' || /timeout|timed\s*out|etimedout/i.test(message)) {
        return {
            isAbort: false,
            retryable: true,
            category: 'timeout',
            reason: truncateText(message, 160),
        };
    }

    if (isNonRetryableErrorMessage(message)) {
        return {
            isAbort: false,
            retryable: false,
            category: 'non_retryable_error',
            reason: truncateText(message, 160),
        };
    }

    return {
        isAbort: false,
        retryable: true,
        category: 'network_error',
        reason: truncateText(message || 'Network error', 160),
    };
}

function extractErrorString(val) {
    if (val === true) {
        return 'API returned error: true';
    }
    if (typeof val === 'string') {
        return val;
    }
    if (val && typeof val === 'object') {
        let base = null;
        if (typeof val.message === 'string' && val.message) base = val.message;
        else if (typeof val.msg === 'string' && val.msg) base = val.msg;
        else if (typeof val.error === 'string' && val.error) base = val.error;
        else if (val.error && typeof val.error === 'object' && typeof val.error.message === 'string') {
            base = val.error.message;
        } else if (typeof val.detail === 'string' && val.detail) base = val.detail;
        else if (typeof val.type === 'string' && val.type) base = val.type;
        else if (typeof val.code === 'string' && val.code) base = val.code;

        if (base) {
            const extras = [];
            if (typeof val.status === 'string' && val.status && !base.includes(val.status)) {
                extras.push(`(${val.status})`);
            }
            if (Array.isArray(val.details)) {
                for (const detail of val.details) {
                    if (detail && typeof detail === 'object' && typeof detail.retryDelay === 'string' && detail.retryDelay) {
                        extras.push(`[retryDelay: ${detail.retryDelay}]`);
                        break;
                    }
                }
            }
            return extras.length > 0 ? `${base} ${extras.join(' ')}` : base;
        }

        try {
            return JSON.stringify(val);
        } catch {
            return 'API error object';
        }
    }
    return null;
}

export function extractVisibleAndReasoningFromJson(json) {
    const result = {
        visibleText: '',
        reasoningText: '',
        hasNonTextPayload: false,
        hasThoughtMetadata: false,
        finishReason: null,
        blockReason: null,
        syntheticId: null,
        errorMessage: null,
        providerShape: 'unknown',
    };

    if (!json || typeof json !== 'object') {
        return result;
    }

    // Unwrap/aggregate Gemini JSON array payloads: [{"error": ...}] or [{"candidates": [...]}]
    if (Array.isArray(json)) {
        for (const item of json) {
            const sub = extractVisibleAndReasoningFromJson(item);
            if (sub.visibleText) result.visibleText += sub.visibleText;
            if (sub.reasoningText) result.reasoningText += sub.reasoningText;
            if (sub.hasNonTextPayload) result.hasNonTextPayload = true;
            if (sub.hasThoughtMetadata) result.hasThoughtMetadata = true;
            if (sub.finishReason) result.finishReason = sub.finishReason;
            if (sub.blockReason && !result.blockReason) result.blockReason = sub.blockReason;
            if (sub.syntheticId && !result.syntheticId) result.syntheticId = sub.syntheticId;
            if (sub.errorMessage && !result.errorMessage) result.errorMessage = sub.errorMessage;
            if (result.providerShape === 'unknown' && sub.providerShape !== 'unknown') {
                result.providerShape = sub.providerShape;
            }
        }
        return result;
    }

    if (typeof json.id === 'string') {
        result.syntheticId = json.id;
    }

    // Top-level errors (Claude SSE/non-stream error, ST HTTP 200 { error: true | { message } }, .detail, non-standard PG JSON)
    if (json.type === 'error') {
        result.providerShape = 'claude';
        result.errorMessage = extractErrorString(json.error) || extractErrorString(json.message) || 'Anthropic API error';
    } else if (json.error !== undefined && json.error !== null && json.error !== false) {
        if (json.error === true) {
            result.errorMessage = (typeof json.response === 'string' && json.response)
                || (typeof json.message === 'string' && json.message)
                || 'API returned error: true';
        } else {
            result.errorMessage = extractErrorString(json.error);
        }
    } else if (json.detail !== undefined && json.detail !== null) {
        result.errorMessage = extractErrorString(json.detail);
    } else if (json.success === false) {
        result.errorMessage = extractErrorString(json.message)
            || extractErrorString(json.msg)
            || 'API returned success: false';
    } else if (typeof json.status === 'string' && json.status.toLowerCase() === 'error') {
        result.errorMessage = extractErrorString(json.message)
            || extractErrorString(json.msg)
            || 'API returned status: error';
    } else if (typeof json.code === 'number' && json.code >= 400 && (json.msg || json.message)) {
        const rawMsg = extractErrorString(json.msg || json.message);
        result.errorMessage = rawMsg && !rawMsg.includes(String(json.code))
            ? `HTTP ${json.code}: ${rawMsg}`
            : rawMsg;
    }

    if (!result.errorMessage && json.quota_error === true) {
        result.errorMessage = 'quota_error';
    }

    // 1. OpenAI / DeepSeek / OpenRouter / Custom / Text Completions
    if (Array.isArray(json.choices)) {
        result.providerShape = 'openai';
        const choice = json.choices[0];
        if (choice && typeof choice === 'object') {
            result.finishReason = choice.finish_reason || choice.native_finish_reason || choice.finishReason || null;

            if (!result.errorMessage && choice.error) {
                result.errorMessage = extractErrorString(choice.error);
            }

            const container = choice.delta && typeof choice.delta === 'object'
                ? choice.delta
                : (choice.message && typeof choice.message === 'object' ? choice.message : null);

            if (container) {
                const containerIsThoughtOnly = container.thought === true;
                if (containerIsThoughtOnly) {
                    result.hasThoughtMetadata = true;
                }
                if (typeof container.reasoning_content === 'string') {
                    result.reasoningText += container.reasoning_content;
                }
                if (typeof container.reasoning === 'string') {
                    result.reasoningText += container.reasoning;
                }
                if (typeof container.thinking === 'string') {
                    result.reasoningText += container.thinking;
                }
                if (typeof container.thought === 'string') {
                    result.reasoningText += container.thought;
                }
                if (
                    container.thoughtSignature
                    || container.thought_signature
                    || container.extra_content?.google?.thoughtSignature
                    || container.extra_content?.google?.thought_signature
                    || container.extra_content?.vertex?.thoughtSignature
                    || container.extra_content?.vertex?.thought_signature
                    || choice.thoughtSignature
                    || choice.thought_signature
                ) {
                    result.hasThoughtMetadata = true;
                }
                if (Array.isArray(container.reasoning_details)) {
                    for (const item of container.reasoning_details) {
                        if (typeof item?.text === 'string') {
                            result.reasoningText += item.text;
                        } else if (typeof item?.summary === 'string') {
                            result.reasoningText += item.summary;
                        }
                        if (
                            item?.type === 'reasoning.encrypted'
                            || item?.signature
                            || item?.thoughtSignature
                            || item?.thought_signature
                        ) {
                            result.hasThoughtMetadata = true;
                        }
                    }
                }

                if (typeof container.content === 'string') {
                    if (containerIsThoughtOnly) {
                        result.reasoningText += container.content;
                    } else {
                        result.visibleText += container.content;
                    }
                } else if (Array.isArray(container.content)) {
                    for (const block of container.content) {
                        if (!block || typeof block !== 'object') continue;
                        if (block.thoughtSignature || block.thought_signature) {
                            result.hasThoughtMetadata = true;
                        }
                        const isThinkingBlock = block.thought === true
                            || block.type === 'thinking'
                            || block.type === 'reasoning'
                            || block.type === 'thought'
                            || block.type === 'redacted_thinking';
                        if (isThinkingBlock) {
                            result.hasThoughtMetadata = true;
                            if (typeof block.thinking === 'string') result.reasoningText += block.thinking;
                            else if (typeof block.thought === 'string') result.reasoningText += block.thought;
                            else if (typeof block.text === 'string') result.reasoningText += block.text;
                        } else if (block.type === 'text' && typeof block.text === 'string') {
                            if (containerIsThoughtOnly) {
                                result.reasoningText += block.text;
                            } else {
                                result.visibleText += block.text;
                            }
                        } else if (
                            block.type === 'image_url'
                            || block.type === 'image'
                            || block.type === 'audio'
                            || block.type === 'tool_use'
                        ) {
                            result.hasNonTextPayload = true;
                        }
                    }
                }

                if (typeof container.refusal === 'string' && container.refusal.trim().length > 0 && !result.visibleText) {
                    result.blockReason = result.blockReason || 'refusal';
                }

                if (
                    (Array.isArray(container.tool_calls) && container.tool_calls.length > 0)
                    || Boolean(container.function_call)
                    || Boolean(container.audio)
                    || (Array.isArray(container.images) && container.images.length > 0)
                ) {
                    result.hasNonTextPayload = true;
                }
            }

            if (typeof choice.text === 'string' && !container) {
                result.visibleText += choice.text;
            } else if (typeof choice.text === 'string' && !result.visibleText) {
                result.visibleText += choice.text;
            }
        }
        return result;
    }

    // 2. Gemini / Vertex
    if (Array.isArray(json.candidates) || json.promptFeedback || json.prompt_feedback) {
        result.providerShape = 'gemini';
        const feedback = json.promptFeedback || json.prompt_feedback;
        if (feedback && typeof feedback === 'object') {
            const rawBlockReason = feedback.blockReason || feedback.block_reason || null;
            if (typeof rawBlockReason === 'string') {
                const normalizedBlock = rawBlockReason.trim();
                if (normalizedBlock && !BENIGN_BLOCK_REASONS.has(normalizedBlock.toLowerCase())) {
                    const rawBlockMessage = feedback.blockReasonMessage || feedback.block_reason_message;
                    const blockMsg = typeof rawBlockMessage === 'string' ? rawBlockMessage.trim() : '';
                    result.blockReason = blockMsg ? `${normalizedBlock}: ${blockMsg}` : normalizedBlock;
                }
            }
        }

        const candidate = Array.isArray(json.candidates) ? json.candidates[0] : null;
        if (candidate && typeof candidate === 'object') {
            result.finishReason = candidate.finishReason || candidate.finish_reason || null;
            const parts = candidate.content?.parts;
            if (Array.isArray(parts)) {
                for (const part of parts) {
                    if (!part || typeof part !== 'object') continue;
                    if (part.thoughtSignature || part.thought_signature) {
                        result.hasThoughtMetadata = true;
                    }
                    if (part.thought === true) {
                        result.hasThoughtMetadata = true;
                        if (typeof part.text === 'string') {
                            result.reasoningText += part.text;
                        }
                    } else if (typeof part.thought === 'string') {
                        result.hasThoughtMetadata = true;
                        result.reasoningText += part.thought;
                        if (typeof part.text === 'string') {
                            result.visibleText += part.text;
                        }
                    } else if (typeof part.text === 'string') {
                        result.visibleText += part.text;
                    }
                    if (
                        part.inlineData
                        || part.inline_data
                        || part.functionCall
                        || part.function_call
                        || part.executableCode
                        || part.executable_code
                        || part.codeExecutionResult
                        || part.code_execution_result
                        || part.fileData
                        || part.file_data
                    ) {
                        result.hasNonTextPayload = true;
                    }
                }
            }
        }
        return result;
    }

    // 3. Claude / Anthropic (check before Cohere because Claude message_start has json.message)
    const isClaudeEventType = typeof json.type === 'string' && (
        json.type === 'message'
        || json.type === 'error'
        || json.type.startsWith('message_')
        || json.type.startsWith('content_block_')
    );
    const hasClaudeDelta = json.delta && typeof json.delta === 'object' && (
        typeof json.delta.text === 'string'
        || typeof json.delta.thinking === 'string'
        || json.delta.stop_reason !== undefined
        || json.delta.type === 'text_delta'
        || json.delta.type === 'thinking_delta'
        || json.delta.type === 'input_json_delta'
    );

    if (
        isClaudeEventType
        || Array.isArray(json.content)
        || hasClaudeDelta
        || json.content_block
        || json.stop_reason !== undefined
    ) {
        result.providerShape = 'claude';
        result.finishReason = json.stop_reason ?? json.delta?.stop_reason ?? json.message?.stop_reason ?? null;

        if (Array.isArray(json.content)) {
            for (const block of json.content) {
                if (!block || typeof block !== 'object') continue;
                if (block.type === 'thinking' || block.type === 'redacted_thinking') {
                    if (typeof block.thinking === 'string') result.reasoningText += block.thinking;
                    else if (typeof block.text === 'string') result.reasoningText += block.text;
                } else if (block.type === 'text' && typeof block.text === 'string') {
                    result.visibleText += block.text;
                } else if (block.type === 'tool_use' || block.type === 'server_tool_use' || block.type === 'image') {
                    result.hasNonTextPayload = true;
                }
            }
        }

        if (json.delta && typeof json.delta === 'object') {
            if (typeof json.delta.thinking === 'string') {
                result.reasoningText += json.delta.thinking;
            }
            if (typeof json.delta.text === 'string') {
                result.visibleText += json.delta.text;
            }
            if (json.delta.type === 'input_json_delta') {
                result.hasNonTextPayload = true;
            }
        }

        if (json.content_block && typeof json.content_block === 'object') {
            if (json.content_block.type === 'tool_use' || json.content_block.type === 'server_tool_use') {
                result.hasNonTextPayload = true;
            } else if (json.content_block.type === 'thinking' && typeof json.content_block.thinking === 'string') {
                result.reasoningText += json.content_block.thinking;
            } else if (json.content_block.type === 'text' && typeof json.content_block.text === 'string') {
                result.visibleText += json.content_block.text;
            }
        }
        return result;
    }

    // 4. Cohere
    if (
        json.type === 'content-delta'
        || json.delta?.message?.content !== undefined
        || json.message?.content !== undefined
    ) {
        result.providerShape = 'cohere';
        result.finishReason = json.delta?.finish_reason ?? json.finish_reason ?? null;

        const deltaContent = json.delta?.message?.content;
        if (typeof deltaContent === 'string') {
            result.visibleText += deltaContent;
        } else if (deltaContent && typeof deltaContent === 'object') {
            if (typeof deltaContent.text === 'string') result.visibleText += deltaContent.text;
            if (typeof deltaContent.thinking === 'string') result.reasoningText += deltaContent.thinking;
        }

        const msgContent = json.message?.content;
        if (typeof msgContent === 'string') {
            result.visibleText += msgContent;
        } else if (Array.isArray(msgContent)) {
            for (const item of msgContent) {
                if (!item || typeof item !== 'object') continue;
                if (item.type === 'thinking') {
                    if (typeof item.thinking === 'string') result.reasoningText += item.thinking;
                    else if (typeof item.text === 'string') result.reasoningText += item.text;
                } else if (typeof item.text === 'string') {
                    result.visibleText += item.text;
                }
            }
        } else if (msgContent && typeof msgContent === 'object' && typeof msgContent.text === 'string') {
            result.visibleText += msgContent.text;
        }

        if (Array.isArray(json.message?.tool_calls) && json.message.tool_calls.length > 0) {
            result.hasNonTextPayload = true;
        }
        return result;
    }

    // 5. Kobold / NovelAI / legacy text
    if (Array.isArray(json.results) && typeof json.results[0]?.text === 'string') {
        result.providerShape = 'kobold';
        result.visibleText = json.results[0].text;
        return result;
    }

    if (typeof json.output === 'string') {
        result.providerShape = 'novelai';
        result.visibleText = json.output;
        return result;
    }

    if (typeof json.text === 'string' && !result.errorMessage) {
        result.providerShape = 'text';
        result.visibleText = json.text;
    }

    return result;
}

function matchesCustomRefusal(trimmedText, settings) {
    if (!settings?.retryCustomRefusalRegex) {
        return false;
    }
    const pattern = settings.customRefusalPatterns;
    if (typeof pattern !== 'string' || !pattern.trim()) {
        return false;
    }
    const maxChars = Number.isFinite(Number(settings.customRefusalMaxChars))
        ? Number(settings.customRefusalMaxChars)
        : DEFAULT_SETTINGS.customRefusalMaxChars;

    if (trimmedText.length === 0 || trimmedText.length > maxChars) {
        return false;
    }

    try {
        const regex = new RegExp(pattern, 'i');
        return regex.test(trimmedText);
    } catch {
        // Invalid user regex should never break generation.
        return false;
    }
}

export function inspectNonStreamJson(json, settings = DEFAULT_SETTINGS, i18nTranslate) {
    const cfg = settings || DEFAULT_SETTINGS;
    const extracted = extractVisibleAndReasoningFromJson(json);

    // (a) TauriTavern synthetic HTTP 200 error response
    const isSyntheticId = Boolean(
        extracted.syntheticId
        && (
            extracted.syntheticId.startsWith('tauritavern-error-')
            || extracted.syntheticId.startsWith('tauritavern-error-chunk-')
        ),
    );
    const isSyntheticPrefix = isTauriSyntheticErrorText(extracted.visibleText, i18nTranslate);

    if (isSyntheticId || isSyntheticPrefix) {
        const errorText = extracted.visibleText || extracted.errorMessage || 'TauriTavern synthetic API error';
        if (isNonRetryableErrorMessage(errorText)) {
            return {
                ok: false,
                retryable: false,
                category: 'tauri_api_error_non_retryable',
                reason: truncateText(errorText),
            };
        }
        return {
            ok: false,
            retryable: Boolean(cfg.retryTauriApiError),
            category: 'tauri_api_error',
            reason: truncateText(errorText),
        };
    }

    // (b) Standard ST HTTP 200 masked errors: { error: true | { message } } / .detail / Claude type === 'error'
    if (extracted.errorMessage) {
        if (isSafetyErrorMessage(extracted.errorMessage)) {
            return {
                ok: false,
                retryable: Boolean(cfg.retrySafetyBlocks),
                category: 'safety_block',
                reason: truncateText(extracted.errorMessage),
            };
        }
        if (EMPTY_CANDIDATE_ERROR_REGEX.test(extracted.errorMessage)) {
            return {
                ok: false,
                retryable: Boolean(cfg.retryEmptyReplies),
                category: 'empty_reply',
                reason: truncateText(extracted.errorMessage),
            };
        }
        if (isNonRetryableErrorMessage(extracted.errorMessage) || json?.quota_error === true) {
            return {
                ok: false,
                retryable: false,
                category: 'api_error_non_retryable',
                reason: truncateText(extracted.errorMessage),
            };
        }
        return {
            ok: false,
            retryable: Boolean(cfg.retryHttpErrors),
            category: 'api_error',
            reason: truncateText(extracted.errorMessage),
        };
    }

    // (c) Safety finishReason or promptFeedback.blockReason
    if (extracted.blockReason || isSafetyFinishReason(extracted.finishReason)) {
        const reason = extracted.blockReason
            ? `Prompt/content blocked (${extracted.blockReason})`
            : `Stopped by safety filter (${extracted.finishReason})`;
        return {
            ok: false,
            retryable: Boolean(cfg.retrySafetyBlocks),
            category: 'safety_block',
            reason,
        };
    }

    // (d) Inline thinking extraction & PG/proxy HTTP 200 inline synthetic error banners
    const inlineSplit = splitInlineThinking(extracted.visibleText);
    const visibleTrimmed = inlineSplit.visibleOutsideThink.trim();
    const reasoningTrimmed = (
        extracted.reasoningText
        + (extracted.reasoningText && inlineSplit.inlineThinking ? '\n' : '')
        + inlineSplit.inlineThinking
    ).trim();

    if (visibleTrimmed.length > 0 && isTauriSyntheticErrorText(visibleTrimmed, i18nTranslate)) {
        if (isNonRetryableErrorMessage(visibleTrimmed)) {
            return {
                ok: false,
                retryable: false,
                category: 'tauri_api_error_non_retryable',
                reason: truncateText(visibleTrimmed),
            };
        }
        return {
            ok: false,
            retryable: Boolean(cfg.retryTauriApiError),
            category: 'tauri_api_error',
            reason: truncateText(visibleTrimmed),
        };
    }

    if (visibleTrimmed.length > 0 && isProxyInlineErrorText(visibleTrimmed)) {
        if (isNonRetryableErrorMessage(visibleTrimmed)) {
            return {
                ok: false,
                retryable: false,
                category: 'proxy_inline_error_non_retryable',
                reason: truncateText(visibleTrimmed),
            };
        }
        return {
            ok: false,
            retryable: cfg.retryProxyInlineErrors !== false,
            category: 'proxy_inline_error',
            reason: truncateText(visibleTrimmed),
        };
    }

    // (e) Empty visible reply / reasoning-only reply (when no non-text payload like tool_calls/images)
    if (!extracted.hasNonTextPayload && visibleTrimmed.length === 0) {
        if (reasoningTrimmed.length > 0 || inlineSplit.insideUnclosedThink) {
            return {
                ok: false,
                retryable: Boolean(cfg.retryReasoningOnly),
                category: 'reasoning_only',
                reason: 'Model returned reasoning/thinking only with empty visible reply',
            };
        }
        return {
            ok: false,
            retryable: Boolean(cfg.retryEmptyReplies),
            category: 'empty_reply',
            reason: 'Empty reply from model',
        };
    }

    // (f) Optional short-reply custom refusal regex
    if (matchesCustomRefusal(visibleTrimmed, cfg)) {
        return {
            ok: false,
            retryable: true,
            category: 'custom_refusal',
            reason: 'Reply matched custom refusal pattern',
        };
    }

    return {
        ok: true,
        retryable: false,
        category: 'ok',
        reason: '',
    };
}

export function inspectRenderedMessage(text, settings = DEFAULT_SETTINGS, i18nTranslate) {
    const cfg = settings || DEFAULT_SETTINGS;
    const raw = typeof text === 'string' ? text : '';
    const trimmed = raw.trim();

    if (trimmed === '' || trimmed === '...') {
        return {
            ok: false,
            retryable: Boolean(cfg.retryEmptyReplies),
            category: 'empty_reply',
            reason: trimmed === '...' ? 'Message stuck on streaming placeholder (...)' : 'Empty rendered message',
        };
    }

    if (isTauriSyntheticErrorText(trimmed, i18nTranslate)) {
        if (isNonRetryableErrorMessage(trimmed)) {
            return {
                ok: false,
                retryable: false,
                category: 'tauri_api_error_non_retryable',
                reason: truncateText(trimmed),
            };
        }
        return {
            ok: false,
            retryable: Boolean(cfg.retryTauriApiError),
            category: 'tauri_api_error',
            reason: truncateText(trimmed),
        };
    }

    const inlineSplit = splitInlineThinking(raw);
    const effectiveVisible = inlineSplit.visibleOutsideThink.trim();
    const inlineThinkingTrimmed = inlineSplit.inlineThinking.trim();

    if (effectiveVisible === '' || effectiveVisible === '...') {
        if (inlineThinkingTrimmed.length > 0 || inlineSplit.insideUnclosedThink) {
            return {
                ok: false,
                retryable: Boolean(cfg.retryReasoningOnly),
                category: 'reasoning_only',
                reason: 'Rendered message contains reasoning/thinking only with empty visible reply',
            };
        }
        return {
            ok: false,
            retryable: Boolean(cfg.retryEmptyReplies),
            category: 'empty_reply',
            reason: effectiveVisible === '...' ? 'Message stuck on streaming placeholder (...)' : 'Empty rendered message',
        };
    }

    if (isTauriSyntheticErrorText(effectiveVisible, i18nTranslate)) {
        if (isNonRetryableErrorMessage(effectiveVisible)) {
            return {
                ok: false,
                retryable: false,
                category: 'tauri_api_error_non_retryable',
                reason: truncateText(effectiveVisible),
            };
        }
        return {
            ok: false,
            retryable: Boolean(cfg.retryTauriApiError),
            category: 'tauri_api_error',
            reason: truncateText(effectiveVisible),
        };
    }

    if (isProxyInlineErrorText(effectiveVisible)) {
        if (isNonRetryableErrorMessage(effectiveVisible)) {
            return {
                ok: false,
                retryable: false,
                category: 'proxy_inline_error_non_retryable',
                reason: truncateText(effectiveVisible),
            };
        }
        return {
            ok: false,
            retryable: cfg.retryProxyInlineErrors !== false,
            category: 'proxy_inline_error',
            reason: truncateText(effectiveVisible),
        };
    }

    if (matchesCustomRefusal(effectiveVisible, cfg)) {
        return {
            ok: false,
            retryable: true,
            category: 'custom_refusal',
            reason: 'Rendered message matched custom refusal pattern',
        };
    }

    return {
        ok: true,
        retryable: false,
        category: 'ok',
        reason: '',
    };
}

export function parseRetryAfterMs(headerValue, maxDelayMs = DEFAULT_SETTINGS.maxDelayMs) {
    if (typeof headerValue !== 'string') {
        return null;
    }
    const trimmed = headerValue.trim();
    if (!trimmed) {
        return null;
    }

    const cap = typeof maxDelayMs === 'number' && Number.isFinite(maxDelayMs) && maxDelayMs >= 0
        ? maxDelayMs
        : Infinity;

    if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
        const ms = Math.round(Number(trimmed) * 1000);
        return Math.min(cap, Math.max(0, ms));
    }

    const parsedDate = Date.parse(trimmed);
    if (!Number.isNaN(parsedDate)) {
        const diff = parsedDate - Date.now();
        return Math.min(cap, Math.max(0, Math.round(diff)));
    }

    return null;
}

export function extractRetryDelayMsFromText(text, maxDelayMs = DEFAULT_SETTINGS.maxDelayMs) {
    if (typeof text !== 'string' || !text.trim()) {
        return null;
    }

    const cap = typeof maxDelayMs === 'number' && Number.isFinite(maxDelayMs) && maxDelayMs >= 0
        ? maxDelayMs
        : Infinity;

    const toMs = (rawValue, rawUnit) => {
        const num = Number(rawValue);
        if (!Number.isFinite(num) || num < 0) {
            return null;
        }
        const unit = (rawUnit || 's').toLowerCase();
        let ms;
        if (unit.startsWith('ms') || unit.startsWith('milli')) {
            ms = Math.round(num);
        } else if (unit.startsWith('m')) {
            ms = Math.round(num * 60000);
        } else {
            ms = Math.round(num * 1000);
        }
        return Math.min(cap, Math.max(0, ms));
    };

    // 1. "Please retry in 14.812s" / "try again in 10s" / "try again after 2.5 seconds"
    const phraseMatch = text.match(
        /(?:please\s+retry\s+in|retry\s+in|try\s+again\s+(?:in|after))\s+(\d+(?:\.\d+)?)\s*(ms|msec|milliseconds?|s|sec|secs|seconds?|m|min|mins|minutes?)\b/i,
    );
    if (phraseMatch) {
        return toMs(phraseMatch[1], phraseMatch[2]);
    }

    // 2. JSON / bracketed "retryDelay": "15s" / "1500ms" / [retryDelay: 15s]
    const jsonDelayMatch = text.match(
        /["']?retry[_-]?delay["']?\s*[:=]\s*["']?(\d+(?:\.\d+)?)\s*(ms|msec|milliseconds?|s|sec|secs|seconds?|m|min|mins|minutes?)?["']?/i,
    );
    if (jsonDelayMatch) {
        return toMs(jsonDelayMatch[1], jsonDelayMatch[2] || 's');
    }

    // 3. Body-embedded "retry_after_ms": 1500 / "retryAfterMs": 2000
    const retryAfterMsMatch = text.match(
        /["']?retry[_-]?after[_-]?ms["']?\s*[:=]\s*["']?(\d+(?:\.\d+)?)["']?/i,
    );
    if (retryAfterMsMatch) {
        return toMs(retryAfterMsMatch[1], 'ms');
    }

    // 4. Body-embedded "retry_after": 5 / retry-after: 10s
    const retryAfterMatch = text.match(
        /["']?retry[_-]after["']?\s*[:=]\s*["']?(\d+(?:\.\d+)?)\s*(ms|msec|milliseconds?|s|sec|secs|seconds?|m|min|mins|minutes?)?["']?/i,
    );
    if (retryAfterMatch) {
        return toMs(retryAfterMatch[1], retryAfterMatch[2] || 's');
    }

    return null;
}
