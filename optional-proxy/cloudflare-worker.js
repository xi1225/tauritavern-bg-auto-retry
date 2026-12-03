/**
 * TauriTavern / SillyTavern Optional Upstream Auto-Retry Proxy (Cloudflare Worker)
 *
 * 100% WebView-independent retry layer for mobile users who disable silent-audio
 * keep-alive (e.g. to listen to music while TauriTavern stays in background >1 min).
 * Hardened for Gemini 2.5 / 3 / 4 (`argon` / `neon` / `hydrogen` / `carbon`,
 * AI Studio / Vertex) & Playground (PG) reverse proxies:
 * retries transient 429 RESOURCE_EXHAUSTED / MODEL_CAPACITY_EXHAUSTED (honoring
 * body `Please retry in Xs` / `retryDelay`), transient Playwright/Camoufox 400s,
 * 408/5xx, HTML error pages, truncated JSON, Gemini array/non-standard error
 * payloads, AI Studio HTTP 200 error banners, expanded Gemini 2.5/3/4 safety
 * finishReasons, `thoughtSignature`-only empty chunks, and inline
 * `<think>`/`<thought>` thinking-only replies — while keeping TauriTavern's Rust
 * AiGenerationForegroundService stream alive via periodic SSE `: keep-alive`.
 *
 * === Deploy (Option 1: Cloudflare Dashboard, ~3 min, free tier) ===
 * 1. https://dash.cloudflare.com -> Workers & Pages -> Create -> Create Worker.
 * 2. Paste this file into the editor and click Deploy.
 * 3. Settings -> Variables and Secrets:
 *      - UPSTREAM_BASE_URL   e.g. https://api.openai.com or https://generativelanguage.googleapis.com
 *      - PROXY_ACCESS_TOKEN  (optional secret; REQUIRED to unlock X-Target-Base-Url header)
 *      - MAX_RETRIES         (optional default retries, default: 4, max: 10)
 * 4. Point TauriTavern / SillyTavern Custom API URL to your Worker URL.
 *
 * === Deploy (Option 2: Wrangler CLI) ===
 *   wrangler init tt-retry-proxy && cp cloudflare-worker.js tt-retry-proxy/src/index.js
 *   wrangler secret put PROXY_ACCESS_TOKEN
 *   wrangler deploy --var UPSTREAM_BASE_URL:https://api.openai.com --var MAX_RETRIES:4
 *
 * Optional Headers: X-Proxy-Token (or ?proxy_token=), X-Target-Base-Url, X-Max-Retries (0..10)
 */

const RETRYABLE_STATUS = new Set([408, 429, 500, 502, 503, 504, 520, 521, 522, 523, 524, 529]);

const SAFETY_REASONS = new Set([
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
  'malformed_function_call',
  'unexpected_tool_call',
  'too_many_tool_calls',
  'no_image',
  'language',
  'missing_thought_signature',
  'other',
  'content_filter',
  'refusal',
  'jailbreak',
  'error',
  'network_error',
]);

const BENIGN_BLOCK_REASONS = new Set(['', 'none', 'block_reason_unspecified']);

const HARD_NON_RETRYABLE_PATTERNS = [
  // Auth / API key / permission errors
  /\binvalid[\s_-]*api[\s_-]*key\b/i,
  /\bincorrect[\s_-]*api[\s_-]*key\b/i,
  /\bapi[\s_-]*key[\s_-]*(?:not\s+valid|invalid|expired|revoked|missing|required)\b/i,
  /\bmissing[\s_-]*api[\s_-]*key\b/i,
  /\bauthentication[\s_-]*(?:failed|error|required)\b/i,
  /\binvalid[\s_-]*(?:auth|authorization|credentials?|access[\s_-]*token|bearer)\b/i,
  /\b(?:unauthorized|forbidden|permission[\s_-]*denied|access[\s_-]*denied)\b/i,
  /\baccount[\s_-]*(?:suspended|deactivated|banned|disabled|terminated)\b/i,
  /密钥无效|无效的?\s*api\s*key|认证失败|身份验证失败|未授权|权限不足|无权访问|账号已被?(?:封禁|停用|禁用)/i,

  // Hard billing / credit exhaustion (distinct from Gemini transient RPM/TPM 429)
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
  /\bmaximum\s+context(?:\s+length)?\b/i,
  /\b(?:prompt|input|message|request)\s+is\s+too\s+long\b/i,
  /\btoo\s+many\s+tokens\b/i,
  /\btoken\s+limit\s+exceeded\b/i,
  /\bexceeds?\s+the\s+maximum\s+(?:number\s+of\s+tokens|context|token\s+limit)\b/i,
  /\b(?:request\s+entity|payload)\s+too\s+large\b/i,
  /上下文(?:长度)?超限|超出最大(?:上下文|令牌|token)|请求体过大/i,

  // Explicit non-retryable HTTP status codes inside error text
  /(?:\b(?:http|status(?:\s*code)?|error(?:\s*code)?|code)\s*[:=#]?\s*|\[\s*)(401|402|403|404|413)\b/i,
  /\b(?:401\s+unauthorized|402\s+payment|403\s+forbidden|404\s+not\s+found|413\s+(?:payload|request\s+entity)\s+too\s+large)\b/i,
];

const CONDITIONAL_QUOTA_RE = /\b(?:quota[\s_-]*exceeded|exceeded\s+your\s+current\s+quota|check\s+your\s+plan\s+and\s+billing|billing[\s_-]*details?)\b/i;

const RETRY_IN_CUE_RE = /please\s+retry\s+in\s+\d+(?:\.\d+)?\s*(?:ms|s|sec|seconds?)|\bretryDelay\b|try\s+again\s+in\s+\d+|retry[\s_-]*after/i;

const TRANSIENT_QUOTA_EXEMPTION_RE = /please\s+retry\s+in\s+\d+(?:\.\d+)?\s*(?:ms|s|sec|seconds?)|\b(?:retryDelay|RetryInfo|RESOURCE_EXHAUSTED|MODEL_CAPACITY_EXHAUSTED|RATE_LIMIT_EXCEEDED|RequestsPerMinute|TokensPerMinute|PerMinute|rpm|tpm|quotaResetTimeStamp|capacity)\b|requests?\s+per\s+(?:minute|second|min|sec)|tokens?\s+per\s+(?:minute|second|min|sec)|rate[\s_-]*limit|too many requests|try again in\s+\d+|retry[\s_-]*after|model\s+is\s+overloaded|experiencing\s+high\s+demand|high\s+demand|no\s+capacity\s+available|capacity\s+exhausted|resource\s+has\s+been\s+exhausted|temporarily\s+unavailable|service\s+unavailable|no\s+available\s+(?:key|account|channel)/i;

const TRANSIENT_400_PROXY_RE = /overloaded|temporarily unavailable|bad gateway|gateway timeout|service unavailable|rate[\s_-]*limit|too many requests|try again|upstream|timeout|timed out|connection reset|econnreset|socket hang up|eof|prohibited|safety|content_filter|failed to connect|proxy error|invalid json|empty response|no response|page crash|target closed|browser closed|execution context|websocket|ws closed|fetch failed|network error|internal error|no candidate|model returned empty|navigation timeout|browser timeout|unexpected token|stream error|broken pipe|econnrefused|enotfound|etimedout|resource_exhausted|resource has been exhausted|model_capacity_exhausted|no capacity|capacity exhausted|experiencing high demand|deadline_exceeded|high demand|proxy_generation_disabled|cloudflare|model_armor/i;

const THINK_TAGS = ['think', 'thought', 'thinking', 'reasoning'];
const COMPLETE_THINK_RE = /<(think|thought|thinking|reasoning)\b[^>]*>([\s\S]*?)<\/\1\s*>/gi;
const UNCLOSED_THINK_RE = /<(think|thought|thinking|reasoning)\b[^>]*>([\s\S]*)$/i;

const PROXY_INLINE_ERROR_MAX_CHARS = 320;
const PROXY_INLINE_ERROR_PATTERNS = [
  /^\[(?:API\s+(?:Error|错误|錯誤)|Ошибка\s+API|(?:Proxy|Upstream|Stream|Server|Gateway)\s+Error|Error)\](?:\s|:|$)/i,
  /^Error:\s*(?:HTTP\s*)?(?:429|5\d\d|timeout|timed\s*out|network|upstream|stream|proxy|failed|internal|overloaded|rate[\s_-]*limit|resource_exhausted|model_capacity_exhausted|quota|service\s+unavailable|temporarily\s+unavailable|bad\s+gateway|gateway\s+timeout)\b/i,
  /^an\s+internal\s+error\s+has\s+occurred\.?$/i,
  /^something\s+went\s+wrong(?:\.\s*please\s+try\s+again(?:\s+later)?)?\.?$/i,
  /^failed\s+to\s+generate\s+content(?:\s*[:.\-].*)?$/i,
  /^you(?:'|’)?ve\s+reached\s+your\s+rate\s+limit(?:\s*[.,!].*)?$/i,
  /^the\s+model\s+is\s+overloaded(?:\.\s*please\s+try\s+again(?:\s+later)?)?\.?$/i,
  /^(?:this|the)\s+model\s+is\s+currently\s+experiencing\s+high\s+demand(?:\s*[.,!:-].*)?$/i,
  /^no\s+capacity\s+available(?:\s+for\s+model\b.*|\s*[:.,!\-].*)?$/i,
  /^(?:model_capacity_exhausted|resource_exhausted)(?:\s*[:.,!\-(].*)?$/i,
  /^resource\s+has\s+been\s+exhausted(?:\s*[:.,!\-(].*)?$/i,
  /^(?:content\s+blocked|blocked\s+by\s+safety(?:\s+filters?)?|prohibited_content)(?:\s*[:.\-].*)?$/i,
  /^(?:http\s+)?(?:429\s+too\s+many\s+requests|500\s+internal\s+server\s+error|502\s+bad\s+gateway|503\s+service\s+unavailable|504\s+gateway\s+timeout|52[0-4]\s+\S.*|529\s+\S.*)$/i,
  /^(?:no\s+response\s+generated|model\s+returned\s+empty(?:\s+(?:content|response))?|empty\s+response\s+from\s+upstream|proxy_generation_disabled)(?:\s*[:.\-!].*)?$/i,
  /^(?:stream\s+error|upstream\s+error|proxy\s+error|internal\s+server\s+error|bad\s+gateway|service\s+(?:temporarily\s+)?unavailable|temporarily\s+unavailable|gateway\s+timeout)(?:\s*[:.,!\-].*)?$/i,
  /^(?:请求失败|上游错误|反代错误|代理错误|模型返回空内容|服务暂时不可用|服务器过载|生成失败)(?:\s*[:：，。!！\-].*)?$/,
];

const STRIP_HEADERS = new Set(['host', 'connection', 'content-length', 'x-proxy-token', 'x-target-base-url', 'x-max-retries']);
const CORS_HEADERS = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS', 'Access-Control-Allow-Headers': '*' };
const enc = new TextEncoder();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const clampInt = (v, fb, lo, hi) => { const n = Number.parseInt(v, 10); return Number.isFinite(n) ? Math.max(lo, Math.min(hi, n)) : fb; };
const jsonError = (status, message) => new Response(JSON.stringify({ error: { message, status } }), { status, headers: { ...CORS_HEADERS, 'Content-Type': 'application/json; charset=utf-8' } });
const sseError = (w, status, message) => w.write(enc.encode(`data: ${JSON.stringify({ error: { message, status } })}\n\ndata: [DONE]\n\n`));

export default {
  async fetch(request, env, ctx) {
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS_HEADERS });

    const url = new URL(request.url);
    const expectedToken = (env.PROXY_ACCESS_TOKEN || '').trim();
    const providedToken = (request.headers.get('X-Proxy-Token') || url.searchParams.get('proxy_token') || '').trim();
    const tokenValid = Boolean(expectedToken && timingSafeEqual(expectedToken, providedToken));

    if (expectedToken && !tokenValid) return jsonError(401, 'Unauthorized: invalid or missing X-Proxy-Token');
    const dynamicTarget = (request.headers.get('X-Target-Base-Url') || '').trim();
    if (dynamicTarget && !tokenValid) return jsonError(403, 'Forbidden: X-Target-Base-Url requires a configured and valid PROXY_ACCESS_TOKEN');

    const upstreamUrl = buildUpstreamUrl(dynamicTarget || env.UPSTREAM_BASE_URL || '', url);
    if (!upstreamUrl) return jsonError(500, 'Proxy misconfigured: set a valid http(s) UPSTREAM_BASE_URL env var');

    const fwdHeaders = new Headers();
    for (const [k, v] of request.headers.entries()) {
      const l = k.toLowerCase();
      if (!STRIP_HEADERS.has(l) && !l.startsWith('cf-')) fwdHeaders.set(k, v);
    }

    if (request.method === 'GET' || request.method === 'HEAD') {
      const res = await fetch(upstreamUrl, { method: request.method, headers: fwdHeaders });
      return new Response(res.body, { status: res.status, headers: passthroughHeaders(res.headers) });
    }

    const bodyBuf = await request.arrayBuffer();
    const maxRetries = clampInt(request.headers.get('X-Max-Retries'), clampInt(env.MAX_RETRIES, 4, 0, 10), 0, 10);
    return detectStreamRequest(url, request.headers, bodyBuf)
      ? handleStreamingProxy(upstreamUrl, request.method, fwdHeaders, bodyBuf, maxRetries, ctx)
      : handleNonStreamProxy(upstreamUrl, request.method, fwdHeaders, bodyBuf, maxRetries);
  },
};

function handleStreamingProxy(upstreamUrl, method, headers, bodyBuf, maxRetries, ctx) {
  const { readable, writable } = new TransformStream();
  const writer = writable.getWriter();

  const pump = (async () => {
    let lastError = 'Upstream request failed';
    try {
      for (let attempt = 0; attempt <= maxRetries; attempt++) {
        let res;
        try {
          res = await fetchWithKeepAlive(upstreamUrl, { method, headers, body: bodyBuf }, writer);
        } catch (err) {
          lastError = `Network error: ${err?.message || err}`;
          if (attempt < maxRetries) { await sleepWithKeepAlive(backoffMs(attempt), writer); continue; }
          break;
        }

        if (!res.ok) {
          const errText = await res.text().catch(() => '');
          lastError = `HTTP ${res.status}: ${errText.slice(0, 300)}`;
          if (!isRetryableHttp(res.status, errText) || attempt >= maxRetries) { await sseError(writer, res.status, lastError); return; }
          await sleepWithKeepAlive(backoffMs(attempt, res.headers.get('Retry-After'), errText), writer);
          continue;
        }

        const ct = (res.headers.get('Content-Type') || '').toLowerCase();
        if (ct.includes('text/html') || ct.includes('application/xhtml+xml')) {
          const raw = await res.text().catch(() => '');
          lastError = 'HTML error page (HTTP 200)';
          if (attempt < maxRetries) { await sleepWithKeepAlive(backoffMs(attempt, res.headers.get('Retry-After'), raw), writer); continue; }
          await sseError(writer, 502, `${lastError}: ${raw.slice(0, 200)}`);
          return;
        }

        if (ct.includes('application/json') && !ct.includes('event-stream')) {
          const raw = await res.text().catch(() => '');
          const v = inspectJsonPayload(raw, ct);
          if (v.retry && attempt < maxRetries) {
            lastError = v.reason || 'Upstream JSON error';
            await sleepWithKeepAlive(backoffMs(attempt, res.headers.get('Retry-After'), raw), writer);
            continue;
          }
          await sseError(writer, res.status, v.reason || raw.slice(0, 300));
          return;
        }

        const out = await peekAndPipeSse(res.body, writer);
        if (out.committed) return;
        lastError = out.reason || 'Empty or blocked SSE response';
        if (!out.retryable || attempt >= maxRetries) { await sseError(writer, 502, lastError); return; }
        await sleepWithKeepAlive(backoffMs(attempt, res.headers.get('Retry-After'), out.rawError || lastError), writer);
      }
      await sseError(writer, 502, `Retry exhausted (${maxRetries + 1} attempts): ${lastError}`);
    } catch (err) {
      await sseError(writer, 502, `Proxy stream error: ${err?.message || err}`).catch(() => {});
    } finally {
      await writer.close().catch(() => {});
    }
  })();

  ctx?.waitUntil?.(pump);
  return new Response(readable, {
    status: 200,
    headers: { ...CORS_HEADERS, 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache, no-transform', 'X-Accel-Buffering': 'no' },
  });
}

async function peekAndPipeSse(body, writer) {
  if (!body) return { committed: false, retryable: true, reason: 'Empty response body' };
  const reader = body.getReader();
  const decoder = new TextDecoder('utf-8');
  const buffered = [];
  let lineBuf = '';
  let firstChunkChecked = false;
  let committed = false;
  const state = {
    eventType: '',
    accumulatedRawVisible: '',
    hasReasoning: false,
    hasThoughtMetadata: false,
  };

  try {
    let pending = reader.read();
    pending.catch(() => {});
    while (true) {
      const readRes = committed ? await pending : await raceTimeout(pending, 10000, { keepAlive: true });
      if (readRes.keepAlive) { await writer.write(enc.encode(': keep-alive\n\n')); continue; }
      const { value, done } = readRes;
      if (done) break;

      if (committed) {
        await writer.write(value);
      } else {
        buffered.push(value);
        const decoded = decoder.decode(value, { stream: true });
        lineBuf += decoded;

        if (!firstChunkChecked && lineBuf.trim().length > 0) {
          firstChunkChecked = true;
          if (isHtmlResponse('', lineBuf)) {
            await reader.cancel().catch(() => {});
            return { committed: false, retryable: true, reason: 'HTML error page in stream', rawError: lineBuf.slice(0, 400) };
          }
        }

        const lines = lineBuf.split(/\r?\n/);
        lineBuf = lines.pop() || '';
        for (const line of lines) {
          const v = inspectSseLine(line, state);
          if (v.action === 'fail') {
            await reader.cancel().catch(() => {});
            return { committed: false, retryable: v.retryable, reason: v.reason, rawError: v.rawError || v.reason };
          }
          if (v.action === 'commit') {
            committed = true;
            for (const c of buffered) await writer.write(c);
            buffered.length = 0;
            break;
          }
        }
      }
      pending = reader.read();
      pending.catch(() => {});
    }

    if (!committed) {
      const tail = decoder.decode();
      if (tail) lineBuf += tail;
      if (lineBuf.trim()) {
        if (isHtmlResponse('', lineBuf)) {
          return { committed: false, retryable: true, reason: 'HTML error page in stream', rawError: lineBuf.slice(0, 400) };
        }
        const v = inspectSseLine(lineBuf, state);
        if (v.action === 'commit') {
          committed = true;
          for (const c of buffered) await writer.write(c);
        } else if (v.action === 'fail') {
          return { committed: false, retryable: v.retryable, reason: v.reason, rawError: v.rawError || v.reason };
        }
      }
    }

    if (committed) return { committed: true };
    if (state.hasReasoning) {
      return { committed: false, retryable: true, reason: 'reasoning_only: Stream ended with thinking/reasoning only and no visible content' };
    }
    if (state.hasThoughtMetadata) {
      return { committed: false, retryable: true, reason: 'Empty visible content (thoughtSignature metadata only)' };
    }
    return { committed: false, retryable: true, reason: 'Stream ended with no visible content' };
  } catch (err) {
    return { committed, retryable: !committed, reason: `Stream read failed: ${err?.message || err}` };
  } finally {
    reader.releaseLock();
  }
}

async function handleNonStreamProxy(upstreamUrl, method, headers, bodyBuf, maxRetries) {
  let lastRes = null;
  let lastErr = 'Upstream request failed';
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    let res;
    try {
      res = await fetch(upstreamUrl, { method, headers, body: bodyBuf });
    } catch (err) {
      lastErr = `Network error: ${err?.message || err}`;
      if (attempt < maxRetries) { await sleep(backoffMs(attempt)); continue; }
      return jsonError(502, lastErr);
    }
    const raw = await res.text().catch(() => '');
    lastRes = new Response(raw, { status: res.status, headers: passthroughHeaders(res.headers) });
    if (!res.ok) {
      if (!isRetryableHttp(res.status, raw) || attempt >= maxRetries) return lastRes;
      await sleep(backoffMs(attempt, res.headers.get('Retry-After'), raw));
      continue;
    }
    const verdict = inspectJsonPayload(raw, res.headers.get('Content-Type') || '');
    if (!verdict.retry || attempt >= maxRetries) return lastRes;
    await sleep(backoffMs(attempt, res.headers.get('Retry-After'), raw));
  }
  return lastRes || jsonError(502, lastErr);
}

function inspectSseLine(line, state) {
  const t = line.trim();
  if (!t) {
    if (state) state.eventType = '';
    return { action: 'continue' };
  }
  if (t.startsWith(':')) return { action: 'continue' };
  if (t.startsWith('event:')) {
    if (state) state.eventType = t.slice(6).trim().toLowerCase();
    return { action: 'continue' };
  }
  if (!t.startsWith('data:')) return { action: 'continue' };
  const payload = t.slice(5).trim();
  if (!payload || payload === '[DONE]') return { action: 'continue' };

  if (state?.eventType === 'error') {
    return { action: 'fail', retryable: !isNonRetryableText(payload), reason: `SSE error event: ${payload.slice(0, 240)}`, rawError: payload };
  }

  let parsed;
  try {
    parsed = JSON.parse(payload);
  } catch {
    if (isProxyInlineErrorText(payload)) {
      return { action: 'fail', retryable: !isNonRetryableText(payload), reason: `Proxy inline error: ${payload.slice(0, 240)}`, rawError: payload };
    }
    return { action: 'continue' };
  }

  return inspectParsedObject(parsed, true, state);
}

function inspectJsonPayload(raw, contentType = '') {
  if (!raw || !raw.trim()) return { retry: true, reason: 'Empty body' };
  if (isHtmlResponse(contentType, raw)) return { retry: true, reason: 'HTML error page (HTTP 200)' };
  try {
    const r = inspectParsedObject(JSON.parse(raw), false, null);
    return { retry: r.action === 'fail' && r.retryable, reason: r.reason };
  } catch {
    if (/^\s*[\[{]/.test(raw)) {
      return { retry: true, reason: 'Truncated or malformed JSON body' };
    }
    if (isProxyInlineErrorText(raw)) {
      return { retry: !isNonRetryableText(raw), reason: raw.trim().slice(0, 240) };
    }
    return { retry: false };
  }
}

function extractErrorMessage(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
  const errObj = obj.error || (obj.type === 'error' ? obj : null);
  if (errObj) {
    return typeof errObj === 'string' ? errObj : (errObj.message || errObj.msg || JSON.stringify(errObj));
  }
  if (obj.success === false) {
    return String(obj.message || obj.msg || obj.detail || obj.error_message || JSON.stringify(obj));
  }
  if (typeof obj.status === 'string' && obj.status.trim().toLowerCase() === 'error') {
    return String(obj.message || obj.msg || obj.detail || JSON.stringify(obj));
  }
  if (typeof obj.code === 'number' && obj.code >= 400 && (obj.msg || obj.message || obj.detail)) {
    return `${obj.code}: ${obj.msg || obj.message || obj.detail}`;
  }
  return null;
}

function extractPromptBlock(obj) {
  if (!obj || typeof obj !== 'object') return null;
  const feedback = obj.promptFeedback || obj.prompt_feedback;
  if (!feedback || typeof feedback !== 'object') return null;
  const blockReason = feedback.blockReason || feedback.block_reason;
  if (!blockReason || BENIGN_BLOCK_REASONS.has(String(blockReason).trim().toLowerCase())) return null;
  const msg = feedback.blockReasonMessage || feedback.block_reason_message;
  return `Prompt blocked: ${blockReason}${msg ? `: ${msg}` : ''}`;
}

function collectOpenAiContainer(container, visibleParts, reasoningParts, flags) {
  if (!container || typeof container !== 'object') return;

  if (
    container.thoughtSignature ||
    container.thought_signature ||
    container.extra_content?.google?.thought_signature ||
    container.extra_content?.vertex?.thought_signature
  ) {
    flags.hasThoughtMetadata = true;
  }

  if (typeof container.reasoning_content === 'string' && container.reasoning_content) reasoningParts.push(container.reasoning_content);
  if (typeof container.reasoning === 'string' && container.reasoning) reasoningParts.push(container.reasoning);
  if (typeof container.thinking === 'string' && container.thinking) reasoningParts.push(container.thinking);

  const isBooleanThought = container.thought === true;
  if (isBooleanThought) {
    flags.hasThoughtMetadata = true;
  } else if (typeof container.thought === 'string' && container.thought) {
    reasoningParts.push(container.thought);
  }

  if (typeof container.reasoning_details === 'string' && container.reasoning_details) {
    reasoningParts.push(container.reasoning_details);
  } else if (Array.isArray(container.reasoning_details)) {
    for (const item of container.reasoning_details) {
      if (!item || typeof item !== 'object') continue;
      if (item.signature || item.thought_signature || item.thoughtSignature || item.type === 'reasoning.encrypted') {
        flags.hasThoughtMetadata = true;
      }
      const txt = item.text || item.summary || item.thinking || item.content;
      if (typeof txt === 'string' && txt) reasoningParts.push(txt);
    }
  }

  if (typeof container.content === 'string' && container.content) {
    if (isBooleanThought) reasoningParts.push(container.content);
    else visibleParts.push(container.content);
  } else if (Array.isArray(container.content)) {
    for (const block of container.content) {
      if (typeof block === 'string') {
        if (block) {
          if (isBooleanThought) reasoningParts.push(block);
          else visibleParts.push(block);
        }
        continue;
      }
      if (!block || typeof block !== 'object') continue;
      if (block.thoughtSignature || block.thought_signature) flags.hasThoughtMetadata = true;
      const bType = typeof block.type === 'string' ? block.type.toLowerCase() : '';
      if (
        isBooleanThought ||
        block.thought === true ||
        bType === 'thinking' ||
        bType === 'thought' ||
        bType === 'reasoning' ||
        bType === 'redacted_thinking'
      ) {
        flags.hasThoughtMetadata = true;
        const t =
          (typeof block.thinking === 'string' && block.thinking) ||
          (typeof block.thought === 'string' && block.thought) ||
          (typeof block.text === 'string' && block.text) ||
          (typeof block.content === 'string' && block.content) ||
          '';
        if (t) reasoningParts.push(t);
      } else if (bType === 'tool_use' || bType === 'tool_call' || bType === 'image_url' || bType === 'input_image') {
        flags.hasNonText = true;
      } else if (typeof block.text === 'string' && block.text) {
        visibleParts.push(block.text);
      }
    }
  }

  if (container.tool_calls?.length) flags.hasNonText = true;
}

function extractChunkSignals(json) {
  const choice = json.choices?.[0];
  const cand = json.candidates?.[0];

  const finish =
    choice?.finish_reason ||
    choice?.native_finish_reason ||
    choice?.finishReason ||
    cand?.finishReason ||
    cand?.finish_reason ||
    json.stop_reason ||
    json.delta?.stop_reason ||
    '';

  const visibleParts = [];
  const reasoningParts = [];
  const flags = { hasNonText: false, hasThoughtMetadata: false };

  if (choice?.thoughtSignature || choice?.thought_signature) flags.hasThoughtMetadata = true;
  collectOpenAiContainer(choice?.delta, visibleParts, reasoningParts, flags);
  collectOpenAiContainer(choice?.message, visibleParts, reasoningParts, flags);
  if (typeof choice?.text === 'string' && choice.text) visibleParts.push(choice.text);

  if (Array.isArray(cand?.content?.parts)) {
    for (const p of cand.content.parts) {
      if (!p || typeof p !== 'object') continue;
      if (p.thoughtSignature || p.thought_signature) flags.hasThoughtMetadata = true;
      if (p.thought === true) {
        flags.hasThoughtMetadata = true;
        if (typeof p.text === 'string' && p.text) reasoningParts.push(p.text);
      } else if (typeof p.thought === 'string') {
        flags.hasThoughtMetadata = true;
        if (p.thought) reasoningParts.push(p.thought);
        if (typeof p.text === 'string' && p.text) visibleParts.push(p.text);
      } else if (typeof p.text === 'string' && p.text) {
        visibleParts.push(p.text);
      }
      if (
        p.functionCall ||
        p.function_call ||
        p.inlineData ||
        p.inline_data ||
        p.executableCode ||
        p.executable_code ||
        p.codeExecutionResult ||
        p.code_execution_result
      ) {
        flags.hasNonText = true;
      }
    }
  }

  if (json.delta?.type === 'thinking_delta') {
    flags.hasThoughtMetadata = true;
    if (typeof json.delta?.thinking === 'string' && json.delta.thinking) reasoningParts.push(json.delta.thinking);
  } else if (typeof json.delta?.text === 'string' && json.delta.text) {
    visibleParts.push(json.delta.text);
  }

  if (Array.isArray(json.content)) {
    for (const b of json.content) {
      if (!b || typeof b !== 'object') continue;
      if (b.thoughtSignature || b.thought_signature) flags.hasThoughtMetadata = true;
      const bType = typeof b.type === 'string' ? b.type.toLowerCase() : '';
      if (bType === 'text' && typeof b.text === 'string' && b.text) {
        visibleParts.push(b.text);
      } else if (bType === 'thinking' || bType === 'thought' || bType === 'reasoning' || bType === 'redacted_thinking' || b.thought === true) {
        flags.hasThoughtMetadata = true;
        const t =
          (typeof b.thinking === 'string' && b.thinking) ||
          (typeof b.thought === 'string' && b.thought) ||
          (typeof b.text === 'string' && b.text) ||
          '';
        if (t) reasoningParts.push(t);
      } else if (bType === 'tool_use') {
        flags.hasNonText = true;
      }
    }
  }

  return {
    finish: String(finish || '').trim(),
    rawVisible: visibleParts.join(''),
    reasoning: reasoningParts.join(''),
    hasNonText: flags.hasNonText,
    hasThoughtMetadata: flags.hasThoughtMetadata,
  };
}

function inspectParsedObject(json, isStream, state = null) {
  if (!json || typeof json !== 'object') return { action: 'continue' };

  if (Array.isArray(json)) {
    if (json.length === 0) {
      return isStream ? { action: 'continue' } : { action: 'fail', retryable: true, reason: 'Empty array response' };
    }
    let combinedVisible = '';
    let combinedReasoning = '';
    let anyNonText = false;
    let anyThoughtMeta = false;
    for (const item of json) {
      if (!item || typeof item !== 'object') continue;
      const errMsg = extractErrorMessage(item);
      if (errMsg) return { action: 'fail', retryable: !isNonRetryableText(errMsg), reason: errMsg, rawError: errMsg };
      const blockMsg = extractPromptBlock(item);
      if (blockMsg) return { action: 'fail', retryable: true, reason: blockMsg };
      const sig = extractChunkSignals(item);
      if (sig.finish && SAFETY_REASONS.has(sig.finish.toLowerCase())) {
        return { action: 'fail', retryable: true, reason: `Safety/error finishReason: ${sig.finish}` };
      }
      if (sig.rawVisible) combinedVisible += sig.rawVisible;
      if (sig.reasoning) combinedReasoning += sig.reasoning;
      if (sig.hasNonText) anyNonText = true;
      if (sig.hasThoughtMetadata) anyThoughtMeta = true;
    }
    return evaluateExtractedContent(combinedVisible, combinedReasoning, anyNonText, anyThoughtMeta, isStream, state);
  }

  const errMsg = extractErrorMessage(json);
  if (errMsg) {
    return { action: 'fail', retryable: !isNonRetryableText(errMsg), reason: errMsg, rawError: errMsg };
  }

  const blockMsg = extractPromptBlock(json);
  if (blockMsg) {
    return { action: 'fail', retryable: true, reason: blockMsg };
  }

  const sig = extractChunkSignals(json);
  if (sig.finish && SAFETY_REASONS.has(sig.finish.toLowerCase())) {
    return { action: 'fail', retryable: true, reason: `Safety/error finishReason: ${sig.finish}` };
  }

  return evaluateExtractedContent(sig.rawVisible, sig.reasoning, sig.hasNonText, sig.hasThoughtMetadata, isStream, state);
}

function evaluateExtractedContent(rawVisible, reasoning, hasNonText, hasThoughtMetadata, isStream, state) {
  if (isStream && state) {
    if (reasoning.trim().length > 0) state.hasReasoning = true;
    if (hasThoughtMetadata) state.hasThoughtMetadata = true;
    if (rawVisible) state.accumulatedRawVisible += rawVisible;

    const split = splitInlineThinking(state.accumulatedRawVisible);
    if (split.inlineThinking.trim().length > 0 || split.insideUnclosedThink) {
      state.hasReasoning = true;
    }
    if (hasNonText) return { action: 'commit' };
    if (split.partialOpenTag || split.insideUnclosedThink) return { action: 'continue' };

    const visible = split.visibleOutsideThink.trim();
    if (visible.length > 0) {
      if (isProxyInlineErrorText(visible)) {
        return {
          action: 'fail',
          retryable: !isNonRetryableText(visible),
          reason: `Proxy inline error: ${visible.slice(0, 240)}`,
          rawError: visible,
        };
      }
      return { action: 'commit' };
    }
    return { action: 'continue' };
  }

  const split = splitInlineThinking(rawVisible);
  const visible = split.visibleOutsideThink.trim();
  if (visible.length > 0) {
    if (isProxyInlineErrorText(visible)) {
      return {
        action: 'fail',
        retryable: !isNonRetryableText(visible),
        reason: `Proxy inline error: ${visible.slice(0, 240)}`,
        rawError: visible,
      };
    }
    return { action: 'commit' };
  }
  if (hasNonText) return { action: 'commit' };

  const hasReasoning = reasoning.trim().length > 0 || split.inlineThinking.trim().length > 0 || split.insideUnclosedThink;
  if (hasReasoning) {
    return isStream
      ? { action: 'continue' }
      : { action: 'fail', retryable: true, reason: 'reasoning_only: Response contained only thinking/reasoning and no visible content' };
  }
  if (hasThoughtMetadata) {
    return isStream
      ? { action: 'continue' }
      : { action: 'fail', retryable: true, reason: 'Empty visible content (thoughtSignature metadata only)' };
  }
  return isStream ? { action: 'continue' } : { action: 'fail', retryable: true, reason: 'Empty visible content' };
}

function isPartialThinkOpenTag(str) {
  const t = str.trim().toLowerCase();
  if (!t || !t.startsWith('<') || t.includes('>')) return false;
  return THINK_TAGS.some((tag) => `<${tag}>`.startsWith(t));
}

function splitInlineThinking(text) {
  if (typeof text !== 'string' || !text) {
    return { visibleOutsideThink: '', inlineThinking: '', insideUnclosedThink: false, partialOpenTag: false };
  }

  const thinkingChunks = [];
  let remainder = text.replace(COMPLETE_THINK_RE, (_m, _tag, inner) => {
    if (inner) thinkingChunks.push(inner);
    return '';
  });

  let insideUnclosedThink = false;
  const unclosedMatch = UNCLOSED_THINK_RE.exec(remainder);
  if (unclosedMatch) {
    insideUnclosedThink = true;
    if (unclosedMatch[2]) thinkingChunks.push(unclosedMatch[2]);
    remainder = remainder.slice(0, unclosedMatch.index);
  }

  let partialOpenTag = false;
  if (!insideUnclosedThink && isPartialThinkOpenTag(remainder)) {
    partialOpenTag = true;
    remainder = '';
  }

  return {
    visibleOutsideThink: remainder,
    inlineThinking: thinkingChunks.join('\n'),
    insideUnclosedThink,
    partialOpenTag,
  };
}

function isProxyInlineErrorText(text) {
  if (typeof text !== 'string') return false;
  const cleaned = splitInlineThinking(text).visibleOutsideThink.trim();
  if (!cleaned || cleaned.length > PROXY_INLINE_ERROR_MAX_CHARS) return false;
  return PROXY_INLINE_ERROR_PATTERNS.some((re) => re.test(cleaned));
}

function isNonRetryableText(text) {
  if (typeof text !== 'string' || !text.trim()) return false;
  for (const re of HARD_NON_RETRYABLE_PATTERNS) {
    if (re.test(text)) return true;
  }
  const hasLimitZero = /\blimit\s*:\s*0\b/i.test(text);
  if (CONDITIONAL_QUOTA_RE.test(text) || hasLimitZero) {
    if (hasLimitZero && !RETRY_IN_CUE_RE.test(text)) return true;
    if (TRANSIENT_QUOTA_EXEMPTION_RE.test(text)) return false;
    return true;
  }
  return false;
}

function isHtmlResponse(contentType, rawText) {
  const ct = (contentType || '').toLowerCase();
  if (ct.includes('text/html') || ct.includes('application/xhtml+xml')) return true;
  const trimmed = (rawText || '').trimStart();
  return /^(?:<!doctype\s+html\b|<html\b)/i.test(trimmed);
}

function extractRetryDelayMsFromText(text, maxDelayMs = 30000) {
  if (typeof text !== 'string' || !text.trim()) return 0;

  // Match Gemini "Please retry in 14.812s" / "try again in 5s" / "retry after 10s"
  const phraseMatch = text.match(/(?:please\s+retry\s+in|retry\s+in|try\s+again\s+in|retry[\s_-]*after)\s*[:=]?\s*(\d+(?:\.\d+)?)\s*(ms|milliseconds?|s|sec|secs|seconds?|m|min|mins|minutes?)?\b/i);
  if (phraseMatch) {
    const val = Number(phraseMatch[1]);
    if (Number.isFinite(val) && val > 0) {
      const unit = (phraseMatch[2] || 's').toLowerCase();
      let ms = val * 1000;
      if (unit.startsWith('ms') || unit.startsWith('milli')) ms = val;
      else if (unit === 'm' || unit.startsWith('min')) ms = val * 60000;
      return Math.min(Math.ceil(ms), maxDelayMs);
    }
  }

  // Match JSON "retryDelay": "15s" / "14.812s" / "500ms"
  const jsonDelayMatch = text.match(/"retryDelay"\s*:\s*"(\d+(?:\.\d+)?)\s*(ms|s)?"/i);
  if (jsonDelayMatch) {
    const val = Number(jsonDelayMatch[1]);
    if (Number.isFinite(val) && val > 0) {
      const unit = (jsonDelayMatch[2] || 's').toLowerCase();
      const ms = unit === 'ms' ? val : val * 1000;
      return Math.min(Math.ceil(ms), maxDelayMs);
    }
  }

  // Match JSON "retry_after_ms": 5000 or "retry_after": 12
  const retryAfterMsMatch = text.match(/"retry_after_ms"\s*:\s*(\d+(?:\.\d+)?)/i);
  if (retryAfterMsMatch) {
    const val = Number(retryAfterMsMatch[1]);
    if (Number.isFinite(val) && val > 0) return Math.min(Math.ceil(val), maxDelayMs);
  }
  const retryAfterSecMatch = text.match(/"retry_after"\s*:\s*(\d+(?:\.\d+)?)/i);
  if (retryAfterSecMatch) {
    const val = Number(retryAfterSecMatch[1]);
    if (Number.isFinite(val) && val > 0) return Math.min(Math.ceil(val * 1000), maxDelayMs);
  }

  return 0;
}

function buildUpstreamUrl(rawBase, reqUrl) {
  const trimmed = rawBase.trim();
  if (!/^https?:\/\/[^/\s]+/i.test(trimmed)) return '';
  let base;
  try { base = new URL(trimmed); } catch { return ''; }
  const bp = base.pathname.replace(/\/+$/, '');
  const rp = bp && (reqUrl.pathname === bp || reqUrl.pathname.startsWith(`${bp}/`)) ? (reqUrl.pathname.slice(bp.length) || '/') : reqUrl.pathname;
  const qs = new URLSearchParams(reqUrl.search);
  qs.delete('proxy_token');
  const q = qs.toString();
  return `${base.origin}${bp}${rp}${q ? `?${q}` : ''}`;
}

function isRetryableHttp(status, bodyText) {
  const text = bodyText || '';
  if (status === 400) {
    return Boolean(text && !isNonRetryableText(text) && TRANSIENT_400_PROXY_RE.test(text));
  }
  if (!RETRYABLE_STATUS.has(status)) return false;
  if ((status === 429 || status === 500) && isNonRetryableText(text)) return false;
  return true;
}

function detectStreamRequest(url, headers, bodyBuf) {
  if (url.pathname.includes(':streamGenerateContent') || url.searchParams.get('alt') === 'sse') return true;
  if ((headers.get('Accept') || '').includes('text/event-stream')) return true;
  if (bodyBuf.byteLength > 0 && bodyBuf.byteLength < 5_000_000) {
    try { return JSON.parse(new TextDecoder().decode(bodyBuf))?.stream === true; } catch { /* ignore */ }
  }
  return false;
}

async function fetchWithKeepAlive(url, init, writer) {
  const p = fetch(url, init);
  p.catch(() => {});
  while (true) {
    const r = await raceTimeout(p.then((res) => ({ done: true, res })), 10000, { done: false });
    if (r.done) return r.res;
    await writer.write(enc.encode(': keep-alive\n\n'));
  }
}

function raceTimeout(promise, ms, fallback) {
  let id;
  const timer = new Promise((r) => { id = setTimeout(() => r(fallback), ms); });
  return Promise.race([promise, timer]).finally(() => clearTimeout(id));
}

async function sleepWithKeepAlive(ms, writer) {
  for (let rem = ms; rem > 0; rem -= 5000) {
    await writer.write(enc.encode(': keep-alive\n\n'));
    await sleep(Math.min(rem, 5000));
  }
}

function backoffMs(attempt, retryAfter, bodyText = '', maxDelayMs = 30000) {
  if (retryAfter) {
    const sec = Number(retryAfter);
    const ms = Number.isFinite(sec) ? sec * 1000 : Date.parse(retryAfter) - Date.now();
    if (Number.isFinite(ms) && ms > 0) return Math.min(Math.ceil(ms), maxDelayMs);
  }
  const bodyDelay = extractRetryDelayMsFromText(bodyText, maxDelayMs);
  if (bodyDelay > 0) return bodyDelay;
  return Math.min(1000 * Math.pow(2, attempt) + Math.floor(Math.random() * 400), 15000);
}

function passthroughHeaders(inHeaders) {
  const out = new Headers(CORS_HEADERS);
  const ct = inHeaders.get('Content-Type');
  if (ct) out.set('Content-Type', ct);
  return out;
}

function timingSafeEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}
