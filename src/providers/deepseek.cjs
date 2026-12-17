'use strict';

// P4: DeepSeek official API provider abstraction.
// - Never auto-switches to any other provider or reuses host subscription credentials.
// - Strict endpoint allowlist: official DeepSeek endpoint only, plus localhost/127.0.0.1
//   ONLY when allowLocalTestEndpoint === true for isolated mock-server verification.
// - Explicit pre-enable metadata for official model, pricing, data policy, and region checks.
// - Classifies HTTP/network faults cleanly into billing-certain vs billing-uncertain outcomes.

const PROVIDER_ID = 'deepseek';
const OFFICIAL_ENDPOINT = 'https://api.deepseek.com/chat/completions';
const DEFAULT_MODEL = 'deepseek-chat';
const DEFAULT_TIMEOUT_MS = 20_000;
const MAX_OUTPUT_TOKENS_CAP = 1500;

// Official DeepSeek reference pricing in CNY per 1M tokens.
// Must be reviewed against the official pricing page before enabling live calls.
const OFFICIAL_MODELS = Object.freeze({
  'deepseek-chat': Object.freeze({
    id: 'deepseek-chat',
    pricing: Object.freeze({
      currency: 'CNY',
      inputPer1MCny: 2,
      cacheHitInputPer1MCny: 0.2,
      outputPer1MCny: 3,
      referenceOnly: true,
      note: '启用真实调用前请核对 DeepSeek 官方最新单价与计费规则'
    })
  }),
  'deepseek-reasoner': Object.freeze({
    id: 'deepseek-reasoner',
    pricing: Object.freeze({
      currency: 'CNY',
      inputPer1MCny: 2,
      cacheHitInputPer1MCny: 0.2,
      outputPer1MCny: 3,
      referenceOnly: true,
      note: '启用真实调用前请核对 DeepSeek 官方最新单价与计费规则'
    })
  })
});

const OFFICIAL_DISCLOSURE_METADATA = Object.freeze({
  provider: PROVIDER_ID,
  endpoint: OFFICIAL_ENDPOINT,
  docs: Object.freeze({
    pricingUrl: 'https://api-docs.deepseek.com/quick_start/pricing',
    termsUrl: 'https://cdn.deepseek.com/policies/en-US/deepseek-open-platform-terms-of-service.html',
    privacyUrl: 'https://cdn.deepseek.com/policies/en-US/deepseek-privacy-policy.html'
  }),
  preEnableChecklist: Object.freeze([
    '核对当前使用的 DeepSeek 官方模型名称与上下文限制',
    '核对 DeepSeek 官方最新按量计费标准（输入/缓存命中/输出单价）',
    '核对 DeepSeek API 数据处理、留存条款及所在地区的可用性',
    '知晓内容一旦发出至远端 API，本机删除无法保证远端撤回'
  ]),
  remoteRetentionDisclaimer: '已经发出的片段进入远端接口后，本机删除与撤权仅能阻止本地入库与后续发送，不能保证远端撤回。'
});

function resolveEndpoint(endpoint, { allowLocalTestEndpoint = false } = {}) {
  const target = endpoint || OFFICIAL_ENDPOINT;
  let parsed;
  try {
    parsed = new URL(target);
  } catch {
    throw new Error('无效的 DeepSeek 接口地址');
  }
  if (parsed.href === OFFICIAL_ENDPOINT) return OFFICIAL_ENDPOINT;
  if (allowLocalTestEndpoint === true &&
      parsed.protocol === 'http:' &&
      (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost')) {
    return parsed.href;
  }
  throw new Error('拒绝非官方接口地址：禁止转发至第三方中转或自动切换供应商');
}

function resolveModelPricing(model, customPricing) {
  if (typeof model !== 'string' || !model.trim()) return null;
  if (customPricing !== undefined) {
    // Allow explicit override (including null to simulate unknown pricing).
    return customPricing;
  }
  const entry = OFFICIAL_MODELS[model];
  return entry ? entry.pricing : null;
}

function parseRetryAfterMs(headerVal) {
  if (!headerVal) return 0;
  const secs = Number(headerVal);
  if (Number.isFinite(secs) && secs > 0) return Math.min(secs * 1000, 30 * 60 * 1000);
  const dateMs = Date.parse(headerVal);
  if (Number.isFinite(dateMs)) return Math.max(0, Math.min(dateMs - Date.now(), 30 * 60 * 1000));
  return 0;
}

function createDeepSeekProvider({
  endpoint = OFFICIAL_ENDPOINT,
  model = DEFAULT_MODEL,
  pricing,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  allowLocalTestEndpoint = false,
  fetchImpl = globalThis.fetch
} = {}) {
  const resolvedEndpoint = resolveEndpoint(endpoint, { allowLocalTestEndpoint });
  const resolvedModel = typeof model === 'string' && model.trim() ? model.trim() : DEFAULT_MODEL;
  const resolvedPricing = resolveModelPricing(resolvedModel, pricing);

  return {
    id: PROVIDER_ID,
    model: resolvedModel,
    endpoint: resolvedEndpoint,
    pricing: resolvedPricing,
    disclosure: OFFICIAL_DISCLOSURE_METADATA,

    async review({ apiKey, systemPrompt, userPayloadJson, maxOutputTokens = MAX_OUTPUT_TOKENS_CAP, requestId }) {
      if (typeof apiKey !== 'string' || !apiKey.trim()) {
        return { ok: false, errorType: 'missing_api_key', uncertain: false, retryable: false };
      }
      if (typeof fetchImpl !== 'function') {
        return { ok: false, errorType: 'fetch_unavailable', uncertain: false, retryable: false };
      }
      const maxTokens = Math.max(1, Math.min(Number(maxOutputTokens) || MAX_OUTPUT_TOKENS_CAP, MAX_OUTPUT_TOKENS_CAP));
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(new Error('timeout')), Math.max(100, Number(timeoutMs) || DEFAULT_TIMEOUT_MS));
      if (typeof timer.unref === 'function') timer.unref();

      const body = JSON.stringify({
        model: resolvedModel,
        temperature: 0,
        max_tokens: maxTokens,
        response_format: { type: 'json_object' },
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userPayloadJson }
        ]
      });

      let res;
      try {
        res = await fetchImpl(resolvedEndpoint, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: 'Bearer ' + apiKey,
            ...(requestId ? { 'X-LingMemory-Request-Id': String(requestId) } : {})
          },
          body,
          signal: controller.signal
        });
      } catch (err) {
        clearTimeout(timer);
        const isTimeout = err?.name === 'AbortError' || String(err?.message || '').includes('timeout');
        return {
          ok: false,
          errorType: isTimeout ? 'timeout' : 'network_error',
          uncertain: true,
          retryable: true
        };
      } finally {
        clearTimeout(timer);
      }

      if (res.status === 401 || res.status === 403) {
        return { ok: false, httpStatus: res.status, errorType: 'auth_error', uncertain: false, retryable: false };
      }
      if (res.status === 402) {
        return { ok: false, httpStatus: 402, errorType: 'balance_exhausted', uncertain: false, retryable: false };
      }
      if (res.status === 429) {
        const retryAfterMs = parseRetryAfterMs(res.headers?.get?.('retry-after'));
        return { ok: false, httpStatus: 429, errorType: 'rate_limit', retryAfterMs, uncertain: false, retryable: true };
      }
      if (res.status >= 500) {
        return { ok: false, httpStatus: res.status, errorType: 'server_error', uncertain: true, retryable: true };
      }
      if (!res.ok) {
        return { ok: false, httpStatus: res.status, errorType: 'client_error', uncertain: false, retryable: false };
      }

      let rawBodyText;
      try {
        rawBodyText = await res.text();
      } catch {
        return { ok: false, errorType: 'body_read_error', uncertain: true, retryable: true };
      }
      if (!rawBodyText || rawBodyText.length > 256 * 1024) {
        return { ok: false, errorType: 'oversized_or_empty_response', uncertain: true, retryable: false };
      }
      let json;
      try {
        json = JSON.parse(rawBodyText);
      } catch {
        return { ok: false, errorType: 'malformed_provider_json', uncertain: true, retryable: false };
      }
      const content = json?.choices?.[0]?.message?.content;
      if (typeof content !== 'string') {
        return { ok: false, errorType: 'missing_message_content', uncertain: true, retryable: false };
      }
      const usageRaw = json?.usage || {};
      const usage = {
        promptTokens: Number.isFinite(usageRaw.prompt_tokens) ? usageRaw.prompt_tokens : 0,
        cacheHitTokens: Number.isFinite(usageRaw.prompt_cache_hit_tokens) ? usageRaw.prompt_cache_hit_tokens : 0,
        outputTokens: Number.isFinite(usageRaw.completion_tokens) ? usageRaw.completion_tokens : 0
      };
      return {
        ok: true,
        responseId: typeof json.id === 'string' ? json.id : null,
        rawContent: content,
        usage
      };
    }
  };
}

module.exports = {
  PROVIDER_ID,
  OFFICIAL_ENDPOINT,
  DEFAULT_MODEL,
  DEFAULT_TIMEOUT_MS,
  MAX_OUTPUT_TOKENS_CAP,
  OFFICIAL_MODELS,
  OFFICIAL_DISCLOSURE_METADATA,
  resolveEndpoint,
  resolveModelPricing,
  createDeepSeekProvider
};
