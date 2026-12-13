// Context usage: how full the active model's context window is for a chat.
//
// used   = last measured prompt+completion tokens (from the newest assistant response
//          that reported usage) + a chars/4 estimate for messages added after it.
// window = llama-server /props n_ctx (auto), else contextWindowOverride (fallback).

const { db } = require("../config/database");
const { getCurrentSettings } = require("./settingsService");
const { getChatHistoryForAPI } = require("./messageRepository");

const windowCache = new Map(); // base URL root -> n_ctx (number)

function serverRoot(apiUrl) {
    return String(apiUrl || "").replace(/\/+$/, "").replace(/\/v1$/, "");
}

// Google Gemini: model metadata exposes inputTokenLimit. UNVERIFIED against a live key.
async function googleWindow(settings) {
    const model = String(settings.modelName || "").replace(/^models\//, "");
    if (!model || !settings.apiKey) return null;
    const key = `google:${model}`;
    if (windowCache.has(key)) return windowCache.get(key);
    try {
        const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}?key=${encodeURIComponent(settings.apiKey)}`;
        const res = await fetch(url, { signal: AbortSignal.timeout(3000) });
        if (!res.ok) return null;
        const n = Number((await res.json())?.inputTokenLimit);
        if (!Number.isFinite(n) || n <= 0) return null;
        windowCache.set(key, n);
        return n;
    } catch (_) {
        return null;
    }
}

// Anthropic: GET /v1/models/{id} returns max_input_tokens. UNVERIFIED against a live key.
async function anthropicWindow(settings) {
    const model = String(settings.modelName || "");
    if (!model || !settings.apiKey) return null;
    const key = `anthropic:${model}`;
    if (windowCache.has(key)) return windowCache.get(key);
    try {
        const res = await fetch(`https://api.anthropic.com/v1/models/${encodeURIComponent(model)}`, {
            headers: { "x-api-key": settings.apiKey, "anthropic-version": "2023-06-01" },
            signal: AbortSignal.timeout(3000),
        });
        if (!res.ok) return null;
        const n = Number((await res.json())?.max_input_tokens);
        if (!Number.isFinite(n) || n <= 0) return null;
        windowCache.set(key, n);
        return n;
    } catch (_) {
        return null;
    }
}

// Window for the active endpoint: llama-server /props n_ctx, or Google inputTokenLimit,
// or Anthropic max_input_tokens. Cached per base URL; null if unavailable.
async function detectWindow(apiUrl, settings = {}) {
    if (/generativelanguage\.googleapis\.com/i.test(String(apiUrl || ""))) return googleWindow(settings);
    if (/api\.anthropic\.com/i.test(String(apiUrl || ""))) return anthropicWindow(settings);
    const root = serverRoot(apiUrl);
    if (!root || !/^https?:\/\//i.test(root)) return null;
    if (windowCache.has(root)) return windowCache.get(root);
    try {
        const res = await fetch(`${root}/props`, { signal: AbortSignal.timeout(1500) });
        if (!res.ok) return null;
        const body = await res.json();
        const n = Number(body?.default_generation_settings?.n_ctx);
        if (!Number.isFinite(n) || n <= 0) return null;
        windowCache.set(root, n);
        return n;
    } catch (_) {
        return null; // unreachable: don't cache, retry next time
    }
}

// Prompt size from an exceed_context_size_error row, or 0.
function overflowPromptTokens(debugData) {
    try {
        const d = JSON.parse(debugData);
        const raw = d?.response?.rawBody;
        if (!raw) return 0;
        const err = JSON.parse(raw)?.error;
        if (err?.type !== "exceed_context_size_error") return 0;
        return Number(err.n_prompt_tokens) || 0;
    } catch (_) {
        return 0;
    }
}

// Latest measured prompt+completion tokens, and the message index it covers.
function latestMeasuredUsage(chatId) {
    const rows = db
        .prepare("SELECT id, role, debug_data FROM messages WHERE chat_id = ? ORDER BY id DESC")
        .all(chatId);
    for (const row of rows) {
        if (row.role !== "assistant" || !row.debug_data) continue;
        let usage = null;
        try {
            const d = JSON.parse(row.debug_data);
            usage = d?.response?.usage || null;
            // llama-server sends no OpenAI `usage`, only `timings`: prompt_n is the
            // prompt tokens evaluated this turn, cache_n the prompt tokens reused from
            // the KV cache (also part of the context), predicted_n the generated tokens.
            if (!usage && d?.response?.timings) {
                const t = d.response.timings;
                usage = {
                    prompt_tokens: (Number(t.prompt_n) || 0) + (Number(t.cache_n) || 0),
                    completion_tokens: t.predicted_n,
                };
            }
        } catch (_) {
            continue;
        }
        if (!usage) {
            // Overflow rejection: llama-server reports the prompt size it refused
            // (n_prompt_tokens). That is the true context size of the failed request.
            const overflow = overflowPromptTokens(row.debug_data);
            if (overflow > 0) return { tokens: overflow, messageId: row.id };
            continue;
        }
        const prompt = Number(usage.prompt_tokens) || 0;
        const completion = Number(usage.completion_tokens) || 0;
        // Measured usage counts as the prompt size for the next turn (the response
        // becomes part of the prompt).
        if (prompt + completion > 0) {
            return { tokens: prompt + completion, messageId: row.id };
        }
    }
    return null;
}

// Characters of text per message, in order, with ids.
function charsPerMessage(chatId) {
    return (getChatHistoryForAPI(chatId) || []).map(m => ({
        id: m.id,
        chars: String(m.content ?? "").length,
    }));
}

// Estimate tokens of the messages after the measured point. `measuredTokens` is the
// provider's exact count up to `afterMessageId`; its ratio to the chars/4 estimate of
// the same messages calibrates the estimate for the newer ones (clamped 0.3-3.0).
function estimateSince(chatId, afterMessageId, measuredTokens) {
    const msgs = charsPerMessage(chatId);
    let upToChars = 0;
    let sinceChars = 0;
    let seenMeasured = afterMessageId == null;
    for (const m of msgs) {
        if (seenMeasured) {
            sinceChars += m.chars;
            continue;
        }
        upToChars += m.chars;
        if (m.id === afterMessageId) seenMeasured = true;
    }
    if (afterMessageId == null) return Math.ceil(sinceChars / 4);
    const est = Math.ceil(upToChars / 4);
    let ratio = est > 0 && measuredTokens > 0 ? measuredTokens / est : 1;
    if (!(ratio >= 0.3 && ratio <= 3.0)) ratio = 1;
    return Math.round(Math.ceil(sinceChars / 4) * ratio);
}

async function getContextUsage(chatId) {
    const settings = getCurrentSettings() || {};
    const measured = latestMeasuredUsage(chatId);

    let window = 0;
    let source = "unknown";
    const detected = await detectWindow(settings.apiUrl, settings);
    if (detected) {
        window = detected;
        source = "detected";
    } else if (Number(settings.contextWindowOverride) > 0) {
        window = Number(settings.contextWindowOverride);
        source = "override";
    }

    const measuredTokens = measured ? measured.tokens : 0;
    const estimated = estimateSince(chatId, measured ? measured.messageId : null, measuredTokens);
    const used = measuredTokens + estimated;
    const percent = window > 0 ? Math.min(100, Math.round((used / window) * 1000) / 10) : null;

    return {
        used,
        window: window || null,
        percent,
        source,
        measured: !!measured,
        estimated
    };
}

// Reasoning effort levels the llama-server chat template accepts (from /props
// chat_template_caps.reasoning_effort_levels). Empty when the template declares none.
async function llamaReasoningEffortLevels(apiUrl) {
    const root = serverRoot(apiUrl);
    if (!root || !/^https?:\/\//i.test(root)) return [];
    try {
        const res = await fetch(`${root}/props`, { signal: AbortSignal.timeout(1500) });
        if (!res.ok) return [];
        const body = await res.json();
        const levels = body?.chat_template_caps?.reasoning_effort_levels;
        return Array.isArray(levels) ? levels.filter(l => typeof l === 'string') : [];
    } catch (_) {
        return [];
    }
}

// Exact prompt tokens of one model step, from its usage (OpenAI-style) or llama-server
// timings. Returns 0 when the provider reported nothing for this step.
function stepPromptTokens(usage, timings) {
    if (usage) return Number(usage.prompt_tokens) || 0;
    if (timings) return (Number(timings.prompt_n) || 0) + (Number(timings.cache_n) || 0);
    return 0;
}

module.exports = { getContextUsage, detectWindow, overflowPromptTokens, llamaReasoningEffortLevels, stepPromptTokens };
