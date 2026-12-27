'use strict';

const { labels, names } = require('./providers');

function modelRef(value) {
    const { provider, model } = typeof value === 'string' || !value
        ? { provider: 'openai', model: value ?? '' } : value;
    // 舊的 OpenAI 價目表與健康狀態以模型名索引。
    const key = !model || provider === 'openai' ? model : provider + '/' + model;
    return { provider, model, key };
}

function candidates(config, job) {
    const slots = job.kind === 'embedding' ? ['embeddingModel']
        : job.lowCost || ['learn', 'cleanup'].includes(job.kind) ? ['fallbackModel']
            : ['primaryModel', 'fallbackModel'];
    return slots.map(slot => ({ ...modelRef(config[slot]), fallback: slot === 'fallbackModel' }))
        .filter((ref, i, all) => ref.model && all.findIndex(other => other.key === ref.key) === i);
}

function priceFor(prices, ref) {
    const table = prices?.[ref.provider];
    if (table && Object.hasOwn(table, ref.model)) return table[ref.model];
    if (ref.provider === 'openai' && Object.hasOwn(prices ?? {}, ref.model)) return prices[ref.model];
}


const flashRate = { provider: 'deepseek', model: 'deepseek-flash', tools: true,
    input: 0.3, cached: 0.006, output: 1.2, offPeakFactor: 0.5 };

function operatingMode(settings) {
    return settings.mode ?? (settings.trialGuildId ? 'trial' : 'panel');
}

function rateAt(price, time) {
    if (!price.offPeakFactor || price.offPeakFactor === 1) return price;
    const date = new Date(time);
    const hour = date.getUTCHours();
    const peak = date.getUTCDay() % 6 !== 0 && ((hour >= 1 && hour < 4) || (hour >= 6 && hour < 10))
        && !price.offPeakDates.includes(date.toISOString().slice(0, 10));
    if (peak) return price;
    const { input, cached, output, offPeakFactor: factor } = price;
    return { input: input * factor, cached: cached * factor, output: output * factor };
}

function runtimeOptions(settings, owner) {
    const mode = operatingMode(settings);
    const learning = settings.learningMode && settings.learningMode !== 'off';
    if (learning && (!settings.memoryEnabled || !settings.learningChannels?.length || mode === 'panel'
        || !['conversation','auto'].includes(settings.chatTrigger)
        || (settings.learningMode === 'active' && !modelRef(settings.fallbackModel).model))) {
        throw Error('自動學習需開啟群聊、記憶及學習頻道，正式學習需備用模型');
    }
    if (mode === 'panel') return;
    const trial = mode === 'trial';
    const guildId = trial ? settings.trialGuildId : settings.liveGuildId;
    const group = settings.chatTrigger === 'conversation' || settings.chatTrigger === 'auto';
    const users = trial ? [owner, ...(settings.trialUserIds ?? [])] : settings.liveUserIds;
    const providers = settings.allowedProviders ?? ['deepseek'];
    const prices = Object.fromEntries(names.map(name => [name, Object.create(null)]));
    const rates = [];
    for (const ref of candidates(settings, { kind: 'chat' })) {
        const rate = (settings.rates ?? [flashRate]).find(r => r.model === ref.model && r.provider === ref.provider);
        if (!rate?.tools || !providers.includes(ref.provider)) throw new Error('AI 模型缺少授權、工具能力或價格');
        prices[ref.provider][ref.model] = { ...rate, offPeakDates: settings.offPeakDates ?? [],
            maximum: Math.ceil(16000 * Math.max(rate.input, rate.cacheWrite ?? 0) + 512 * rate.output) };
        rates.push(rate);
    }
    if (settings.embeddingDimensions && !modelRef(settings.embeddingModel).model) throw new Error('啟用語意檢索需設定向量模型');
    for (const ref of candidates(settings, { kind: 'embedding' })) {
        const rate = settings.rates?.find(r => r.model === ref.model && r.provider === ref.provider);
        const local = ref.provider === 'compatible' && Boolean(settings.localEmbeddingBaseUrl);
        if (!providers.includes(ref.provider) || !rate || rate.tools || (rate.input === 0) !== local) throw new Error('向量模型缺少授權或獨立價格');
        prices[ref.provider][ref.model] = { ...rate, local, maximum: Math.ceil(16000 * rate.input) };
    }
    if (!guildId || !users?.length || !users.every(Boolean) || !modelRef(settings.primaryModel).model) throw new Error('AI 缺少伺服器、成員或主模型');
    // 群聊預留兩輪觀察、行動、一次替換及一次格式修正，仍由傳輸層限制實際大小。
    function estimate(input) {
        const bytes = group ? Math.min(48000, Buffer.byteLength(input) + (input.includes('"readAttachment"') ? 40000 : 26000))
            : Math.min(15000, Buffer.byteLength(input) + 8000);
        const imageAllowance = group && input.includes('"analyzeImage"') ? (settings.imageLimit ?? 3) * 1024 : 0;
        const bound = Math.max(...rates.map(r => Math.ceil((bytes + 1000 + imageAllowance) * Math.max(r.input, r.cacheWrite ?? 0) + 512 * r.output)));
        return { bytes, bound, maximum: bound * (group ? 5 : 2) };
    }
    return {
        trial: trial ? guildId : undefined, directGuild: group ? undefined : guildId, group, prices, estimate,
        maximum: 2 * Math.max(...rates.map(r => prices[r.provider][r.model].maximum)),
        authorize: ({ guild, author, provider }) => guild === guildId && users.includes(author)
            && (!provider || providers.includes(provider))
    };
}

module.exports = { modelRef, candidates, labels, priceFor, operatingMode, runtimeOptions, rateAt, flashRate };
