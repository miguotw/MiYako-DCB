'use strict';

const { parseRetryAfter } = require('../../core/http');

function failure(code, retryAfter = 0) {
    return Object.assign(new Error(code), { code, retryAfter });
}

function createOpenAI(http, apiKey) {
    return async ({ model, messages, tools, input, signal, limit = 512 }) => {
        const embedding = input !== undefined;
        const body = embedding ? { model, input } : {
            model, messages, tools, tool_choice: 'required', max_completion_tokens: limit, store: false
        };
        let data;
        try {
            signal.throwIfAborted();
            ({ data } = await http.post('https://api.openai.com/v1/' + (embedding ? 'embeddings' : 'chat/completions'),
                body, { headers: { Authorization: 'Bearer ' + apiKey }, signal, maxRedirects: 0 }));
        } catch (error) {
            if (signal.aborted || error.code === 'ERR_CANCELED') throw failure('cancelled');
            const status = error.response?.status;
            const retry = error.response?.headers?.['retry-after'];
            const delay = parseRetryAfter(retry) ?? 0;
            if (status === 429 || status === 401) throw failure('unavailable', delay);
            throw failure(status === 403 ? 'refused' : 'unknown');
        }
        const usage = {
            input: data?.usage?.prompt_tokens, output: embedding ? 0 : data?.usage?.completion_tokens,
            cached: data?.usage?.prompt_tokens_details?.cached_tokens ?? 0,
            reasoning: data?.usage?.completion_tokens_details?.reasoning_tokens ?? 0
        };
        if (!Object.values(usage).every(n => Number.isSafeInteger(n) && n >= 0)
            || usage.cached > usage.input || usage.reasoning > usage.output) throw failure('usage');
        if (embedding) {
            const vector = data.data?.[0]?.embedding;
            if (!Array.isArray(vector) || !vector.length || !vector.every(Number.isFinite)) throw failure('vector');
            return { usage, vector };
        }
        const choice = data.choices?.[0];
        if (choice?.message?.refusal || choice?.finish_reason === 'content_filter') return { usage, error: 'refused' };
        try {
            if (choice?.finish_reason !== 'tool_calls' || !choice.message.tool_calls.length) throw failure('format');
            return { usage, calls: choice.message.tool_calls.map(call => ({
                name: call.function.name, args: JSON.parse(call.function.arguments), id: call.id
            })) };
        } catch {
            return { usage, error: 'format' };
        }
    };
}

function createProvider(config, request, now = Date.now) {
    const health = new Map();
    const verified = new Set();
    async function run(job, attempt) {
        const models = job.kind === 'embedding' ? [config.embeddingModel]
            : job.lowCost || ['learn', 'cleanup'].includes(job.kind) ? [config.fallbackModel]
                : [config.primaryModel, config.fallbackModel];
        for (const model of new Set(models)) {
            job.signal.throwIfAborted();
            const state = health.get(model);
            if (!model || state?.until > now()) continue;
            try {
                const value = await attempt(model, () => request({ ...job, model }));
                verified.add(model);
                health.delete(model);
                return value;
            } catch (error) {
                if (error.code !== 'unavailable') throw error;
                const step = Math.min((state?.step ?? -1) + 1, 3);
                health.set(model, { step, until: now() + Math.max([5, 15, 30, 60][step] * 60000, error.retryAfter || 0) });
            }
        }
        throw failure('offline');
    }
    return { run, health, verified };
}

module.exports = { createOpenAI, createProvider };
