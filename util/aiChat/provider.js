'use strict';

const diag = require('./diagnostics');

const { registry, validEndpoint, localEndpoint } = require('./providers');
const { candidates } = require('./models');
const { parseRetryAfter } = require('../../core/http');

function failure(code, retryAfter = 0) {
    return Object.assign(new Error(code), { code, retryAfter });
}

function normalizeUsage(raw, embedding) {
    const usage = {
        input: raw?.prompt_tokens, output: embedding ? 0 : raw?.completion_tokens,
        cached: raw?.prompt_cache_hit_tokens ?? raw?.prompt_tokens_details?.cached_tokens ?? 0,
        reasoning: raw?.completion_tokens_details?.reasoning_tokens ?? 0
    };
    const miss = raw?.prompt_cache_miss_tokens;
    if (!Object.values(usage).every(n => Number.isSafeInteger(n) && n >= 0)
        || usage.cached > usage.input || usage.reasoning > usage.output
        || (miss !== undefined && miss !== usage.input - usage.cached)
        || (raw.prompt_tokens_details?.cached_tokens ?? usage.cached) !== usage.cached) throw failure('usage');
    return usage;
}

function usageFor(provider, raw, input) {
    if (provider === 'google' && input !== undefined) {
        const tokens = raw.usageMetadata?.promptTokenCount;
        const usage = normalizeUsage({ prompt_tokens: tokens ?? Buffer.byteLength(input) }, true);
        return tokens == null ? { ...usage, estimated: true } : usage;
    }
    if (provider === 'google') {
        const data = raw.usageMetadata;
        const reasoning = data?.thoughtsTokenCount ?? 0;
        if (!Number.isSafeInteger(data?.candidatesTokenCount) || data.candidatesTokenCount < 0) throw failure('usage');
        return normalizeUsage({ prompt_tokens: data.promptTokenCount, completion_tokens: data.candidatesTokenCount + reasoning,
            prompt_cache_hit_tokens: data.cachedContentTokenCount, completion_tokens_details: { reasoning_tokens: reasoning } });
    }
    if (provider === 'anthropic') {
        const data = raw.usage;
        const cached = data?.cache_read_input_tokens ?? 0;
        const cacheWrite = data?.cache_creation_input_tokens ?? 0;
        if (![data?.input_tokens, cacheWrite].every(n => Number.isSafeInteger(n) && n >= 0)) throw failure('usage');
        return { ...normalizeUsage({ prompt_tokens: data.input_tokens + cached + cacheWrite,
            prompt_cache_hit_tokens: cached, completion_tokens: data.output_tokens }), cacheWrite };
    }
    return normalizeUsage(raw.usage, input !== undefined);
}

function callsFor(provider, raw) {
    if (provider === 'anthropic') return raw.content?.filter(p => p.type === 'tool_use');
    if (provider === 'google') return raw.candidates?.[0]?.content?.parts?.filter(p => p.functionCall);
    return raw.choices?.[0]?.message?.tool_calls;
}

function createSdkRequest(http, config) {
    return async ({ bytes, provider, model, messages, tools, input, signal, limit = 512 }) => {
        const embedding = input !== undefined;
        if (!Object.hasOwn(registry, provider)) throw failure('configuration');
        const spec = registry[provider];
        const local = embedding && provider === 'compatible' && Boolean(config.localEmbeddingBaseUrl);
        const baseURL = local ? config.localEmbeddingBaseUrl : spec.endpoint ?? config.compatibleBaseUrl;
        const apiKey = config.keys?.[provider] || (provider === 'openai' ? config.apiKey : provider === 'deepseek' && config.deepseekApiKey);
        if (!model || (embedding && !spec.embedding)
            || (local ? !localEndpoint(baseURL) : !apiKey || !validEndpoint(baseURL))) throw failure('configuration');
        const imageBytes = messages?.filter(m => m.role === 'user' && Array.isArray(m.content))
            .flatMap(m => m.content).reduce((n, part) => n + (Buffer.isBuffer(part.image)
                ? 4 * Math.ceil(part.image.length / 3) : 0), 0) ?? 0;
        let raw, transportError;
        // SDK 處理模型協定。所有網路請求仍由 runtime 控制逾時、取消與關閉。
        async function fetch(url, init) {
            signal.throwIfAborted();
            if (bytes && Buffer.byteLength(init.body) > bytes + imageBytes) {
                transportError = failure('budget');
                throw transportError;
            }
            if (new URL(url).origin !== new URL(baseURL).origin) throw failure('configuration');
            const headers = new Headers(init.headers);
            const forwarded = { 'Content-Type': 'application/json' };
            for (const key of ['Authorization', 'x-api-key', 'anthropic-version', 'anthropic-beta', 'x-goog-api-key']) {
                if (!local && headers.has(key)) forwarded[key] = headers.get(key);
            }
            try {
                const response = await http.post(url, JSON.parse(init.body), {
                    headers: forwarded, ...(local && { proxy: false, timeout: 3000 }),
                    signal: init.signal ?? signal, maxRedirects: 0
                });
                raw = response.data;
                return Response.json(raw);
            } catch (error) {
                diag.warn('供應商傳輸失敗', error);
                const status = error.response?.status;
                const delay = parseRetryAfter(error.response?.headers?.['retry-after']) ?? 0;
                const unavailable = status === 429 || status === 401 || (provider === 'deepseek' && status === 402);
                transportError = error.code === 'ERR_CANCELED' ? failure('cancelled')
                    : unavailable ? failure('unavailable', delay) : failure(status === 403 ? 'refused' : 'unknown');
                throw transportError;
            }
        }
        let result;
        try {
            signal.throwIfAborted();
            const { generateText, embed, jsonSchema } = await import('ai');
            const client = await spec.load({ apiKey: local ? undefined : apiKey, fetch, baseURL });
            const common = { maxRetries: 0, abortSignal: signal };
            signal.throwIfAborted();
            if (embedding) {
                result = await embed({ ...common, model: provider === 'compatible' ? client.embeddingModel(model) : client.embedding(model), value: input });
            } else {
                // 不提供 execute，整批工具須先通過 decide 的權限及參數檢查。
                result = await generateText({
                    ...common, model: provider === 'openai' ? client.chat(model) : client(model),
                    instructions: messages.filter(m => m.role === 'system').map(m => m.content).join('\n') || undefined,
                    messages: messages.filter(m => m.role !== 'system'),
                    toolChoice: 'required', maxOutputTokens: limit,
                    tools: Object.fromEntries(tools.map(({ function: fn }) =>
                        [fn.name, { inputSchema: jsonSchema(fn.parameters) }])),
                    providerOptions: spec.options
                });
            }
        } catch (error) {
            diag.warn('SDK 異常', error);
            if (signal.aborted) throw failure('cancelled');
            if (transportError) throw transportError;
            if (!raw) throw failure('unknown');
        }
        // 供應商的快取命中與未命中欄位、拒答訊號可能被 SDK 正規化時省略。
        const usage = usageFor(provider, raw, input);
        if (embedding) {
            const vector = result?.embedding;
            if (!Array.isArray(vector) || !vector.length || !vector.every(Number.isFinite)) throw failure('vector');
            return { usage, vector };
        }
        const choice = raw.choices?.[0];
        if (choice?.message?.refusal || choice?.finish_reason === 'content_filter' || raw.stop_reason === 'refusal'
            || raw.promptFeedback?.blockReason || result?.finishReason === 'content-filter'
            || ['SAFETY', 'BLOCKLIST', 'PROHIBITED_CONTENT', 'RECITATION'].includes(raw.candidates?.[0]?.finishReason)) {
            return { usage, error: 'refused' };
        }
        const calls = callsFor(provider, raw);
        // Gemini 的 functionCall 可省略 ID，由 SDK 在本輪配置。
        if (result?.finishReason !== 'tool-calls' || !result.toolCalls.length || result.toolCalls.length !== calls?.length
            || result.toolCalls.some((call, index) => call.invalid
                || (provider !== 'google' && call.toolCallId !== calls[index].id))) return { usage, error: 'format' };
        return { usage, calls: result.toolCalls.map(call => ({
            name: call.toolName, args: call.input, id: call.toolCallId
        })) };
    };
}

function createProvider(config, request, now = Date.now) {
    const health = new Map();
    const verified = new Set();
    async function run(job, attempt) {
        for (const ref of candidates(config, job)) {
            const { key, model, provider } = ref;
            job.signal.throwIfAborted();
            const state = health.get(key);
            if (state?.until > now() || (job.paused && await job.paused(provider))) {
                diag.debug('略過 暫停或退避 ' + provider);
                continue;
            }
            try {
                let messages = job.messages;
                if (!job.vision?.(ref) && messages?.some(m => m.role === 'user' && Array.isArray(m.content))) {
                    messages = messages.map(m => m.role === 'user' && Array.isArray(m.content)
                        ? { role: 'user', content: '目前模型不支援圖片，請明確告知未看到圖片，不推測內容。' } : m);
                }
                const value = await attempt(model, () => request({ ...job, messages, model, provider }), ref);
                verified.add(key);
                health.delete(key);
                return value;
            } catch (error) {
                if (error.code !== 'unavailable') throw error;
                const step = Math.min((state?.step ?? -1) + 1, 3);
                health.set(key, { step, until: now() + Math.max([5, 15, 30, 60][step] * 60000, error.retryAfter || 0) });
            }
        }
        throw failure('offline');
    }
    return { run, health, verified };
}

module.exports = { createSdkRequest, createProvider };
