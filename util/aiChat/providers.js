'use strict';

const registry = {
    openai: {
        label: 'OpenAI', endpoint: 'https://api.openai.com/v1', embedding: true,
        load: async options => (await import('@ai-sdk/openai')).createOpenAI(options),
        options: { openai: { store: false } }
    },
    deepseek: {
        label: 'DeepSeek', endpoint: 'https://api.deepseek.com',
        load: async options => (await import('@ai-sdk/deepseek')).createDeepSeek(options),
        options: { deepseek: { thinking: { type: 'disabled' } } }
    },
    anthropic: {
        label: 'Claude', endpoint: 'https://api.anthropic.com/v1',
        load: async options => (await import('@ai-sdk/anthropic')).createAnthropic(options)
    },
    google: {
        label: 'Gemini', endpoint: 'https://generativelanguage.googleapis.com/v1beta', embedding: true,
        load: async options => (await import('@ai-sdk/google')).createGoogleGenerativeAI(options)
    },
    compatible: {
        label: 'OpenAI 相容', embedding: true,
        load: async options => (await import('@ai-sdk/openai-compatible')).createOpenAICompatible({
            ...options, name: 'compatible'
        })
    }
};
const names = Object.keys(registry);
const labels = Object.fromEntries(names.map(name => [name, registry[name].label]));
const pauseScopes = names.map(name => 'provider-' + name);

function validEndpoint(value) {
    if (!URL.canParse(value)) return false;
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password && !url.search && !url.hash
        && url.hostname.includes('.') && !/^[\d.]+$|\.localhost$|\.local$/.test(url.hostname)
        && url.href.replace(/\/$/, '') === value.replace(/\/$/, '');
}

function localEndpoint(value) {
    return /^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}(?:\/[a-zA-Z0-9_-]+)*$/.test(value)
        && URL.canParse(value);
}

module.exports = { localEndpoint, registry, names, labels, pauseScopes, validEndpoint };
