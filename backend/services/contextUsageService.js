// Context usage: how full the active model's context window is on one branch of a chat.
//
// used      = provider-reported prompt + completion tokens of the latest model step on the
//             branch, after its last compaction. When there is none yet, a chars/4 estimate
//             (measured: false).
// projected = used + an estimate of the messages after that step. For compaction triggers.
// window    = the provider's reported limit, else contextWindowOverride.

const { db } = require("../config/database");
const { getCurrentSettings, numberSetting } = require("./settingsService");
const { getChatHistoryForAPI } = require("./messageRepository");
const { refreshLlamaServerDetection } = require("../adapters/providerRegistry");

const windowCache = new Map(); // hosted model -> input token limit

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
// or Anthropic max_input_tokens. llama-server is asked every time, since restarting it can
// change n_ctx. Null if unavailable.
async function detectWindow(apiUrl, settings = {}) {
    if (/generativelanguage\.googleapis\.com/i.test(String(apiUrl || ""))) return googleWindow(settings);
    if (/api\.anthropic\.com/i.test(String(apiUrl || ""))) return anthropicWindow(settings);
    const root = serverRoot(apiUrl);
    if (!(await refreshLlamaServerDetection(apiUrl))) return null;
    try {
        const res = await fetch(`${root}/props`, { signal: AbortSignal.timeout(1500) });
        if (!res.ok) return null;
        const body = await res.json();
        const n = Number(body?.default_generation_settings?.n_ctx);
        return Number.isFinite(n) && n > 0 ? n : null;
    } catch (_) {
        return null;
    }
}

// Prompt and completion tokens of one model step, from OpenAI-style usage or llama-server
// timings. Null when the provider reported no prompt size.
function stepTokens(usage, timings) {
    let prompt = Number(usage?.prompt_tokens) || 0;
    let completion = Number(usage?.completion_tokens) || 0;
    if (!prompt && timings) {
        prompt = (Number(timings.prompt_n) || 0) + (Number(timings.cache_n) || 0);
        completion = Number(timings.predicted_n) || 0;
    }
    return prompt > 0 ? { prompt, completion } : null;
}

// Rough size of messages the provider has not counted yet (such as the newest tool results):
// text and tool calls, at the Characters per token setting. Images are not counted.
function estimateTokens(messages) {
    let chars = 0;
    for (const m of messages) {
        if (Array.isArray(m.content)) {
            for (const part of m.content) chars += String(part?.text ?? "").length;
        } else {
            chars += String(m.content ?? "").length;
        }
        if (m.tool_calls) {
            chars += (typeof m.tool_calls === "string" ? m.tool_calls : JSON.stringify(m.tool_calls)).length;
        }
    }
    return Math.ceil(chars / numberSetting("charsPerToken"));
}

function measuredTokens(messageId) {
    const row = db.prepare("SELECT debug_data FROM messages WHERE id = ?").get(messageId);
    if (!row?.debug_data) return null;
    try {
        const response = JSON.parse(row.debug_data)?.response;
        return stepTokens(response?.usage, response?.timings);
    } catch (_) {
        return null;
    }
}

// Usage of the branch ending at `anchorTurnId` (default: the turn of the newest message).
function branchUsage(chatId, anchorTurnId = null) {
    const { applyCompaction } = require("./compactionService");
    const anchor = anchorTurnId
        || db.prepare("SELECT turn_id FROM messages WHERE chat_id = ? ORDER BY id DESC LIMIT 1").get(chatId)?.turn_id;
    if (!anchor) return { used: 0, projected: 0, measured: false };

    const history = getChatHistoryForAPI(chatId, anchor);
    const boundary = history.findLastIndex((m) => m.turn_type === "compaction_response");
    for (let i = history.length - 1; i > boundary; i--) {
        if (history[i].role !== "assistant") continue;
        const tokens = measuredTokens(history[i].id);
        if (!tokens) continue;
        const used = tokens.prompt + tokens.completion;
        return { used, projected: used + estimateTokens(history.slice(i + 1)), measured: true };
    }
    const estimate = estimateTokens(applyCompaction(history));
    return { used: estimate, projected: estimate, measured: false };
}

async function getContextUsage(chatId, anchorTurnId = null) {
    const settings = getCurrentSettings() || {};
    const window = (await detectWindow(settings.apiUrl, settings))
        || Number(settings.contextWindowOverride) || null;
    const usage = branchUsage(chatId, anchorTurnId);
    const percent = window ? Math.min(100, Math.round((usage.used / window) * 1000) / 10) : null;
    return { ...usage, window, percent };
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

module.exports = { getContextUsage, estimateTokens, detectWindow, llamaReasoningEffortLevels, stepTokens };
