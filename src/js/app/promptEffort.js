// Per-prompt thinking effort, chosen in the input bar.
// Remembered per model in userdata/profiles.json (modelEffort) via /api/settings/model-effort.

const EFFORT_LABELS = {
    minimal: 'Minimal', low: 'Low', medium: 'Medium', high: 'High', max: 'Max', xhigh: 'XHigh'
};

// 'none' is OpenAI's word for off; Off already covers it, so it isn't offered as a second option
const CATALOG_LEVEL_HIDDEN = new Set(['none']);

// llama-server options come from the model's declared levels (fetched in renderPromptEffortSelect)
let llamaDeclaredLevels = [];

// Providers whose per-model levels come from the models.dev catalog (server: modelCatalogService)
const PROMPT_EFFORT_CATALOG_PROVIDERS = { anthropic: true, google: true, openai: true };

// Only universal values are fixed. Every provider-specific level comes from the server:
// llama-server from /props, anthropic/google/openai from the models.dev catalog.
const UNIVERSAL_EFFORT_OPTIONS = [['default', 'Default'], ['off', 'Off']];

let promptEffortCurrentSettings = null;

// Provider for the option list. Explicit adapterType wins; otherwise infer from the URL.
function resolvePromptEffortProvider(settings) {
    const adapter = settings.adapterType;
    if (adapter && adapter !== 'auto') return adapter;
    const url = (settings.apiUrl || '').toLowerCase();
    if (url.includes('anthropic.com')) return 'anthropic';
    if (url.includes('googleapis.com') || url.includes('google')) return 'google';
    if (url.includes('api.openai.com')) return 'openai';
    return 'openai-compatible';
}

function getPromptEffort() {
    const select = document.getElementById('promptEffortSelect');
    return select ? select.value : 'default';
}

async function fetchLlamaDeclaredLevels() {
    try {
        const response = await fetch(`${window.location.origin}/api/settings/llama-effort-levels`);
        if (!response.ok) return [];
        const body = await response.json();
        return Array.isArray(body.levels) ? body.levels : [];
    } catch (_) {
        return [];
    }
}

// Levels the model declares in the models.dev catalog (empty when the model isn't listed)
async function fetchCatalogDeclaredLevels(provider, modelName) {
    try {
        const params = new URLSearchParams({ provider, model: modelName });
        const response = await fetch(`${window.location.origin}/api/settings/model-effort-levels?${params}`);
        if (!response.ok) return [];
        const body = await response.json();
        return Array.isArray(body.levels) ? body.levels : [];
    } catch (_) {
        return [];
    }
}

// Provider the backend resolves for these settings (includes llama-server detection via /props)
async function fetchResolvedProvider(settings) {
    try {
        const response = await fetch(`${window.location.origin}/api/settings/resolved-provider`);
        if (!response.ok) return resolvePromptEffortProvider(settings);
        const body = await response.json();
        return body.provider || resolvePromptEffortProvider(settings);
    } catch (_) {
        return resolvePromptEffortProvider(settings);
    }
}

async function renderPromptEffortSelect(settings) {
    const select = document.getElementById('promptEffortSelect');
    if (!select) return;
    const provider = await fetchResolvedProvider(settings);
    let levels = [];
    if (provider === 'llama-server') {
        levels = await fetchLlamaDeclaredLevels();
        llamaDeclaredLevels = levels;
    } else if (provider in PROMPT_EFFORT_CATALOG_PROVIDERS && settings.modelName) {
        levels = await fetchCatalogDeclaredLevels(provider, settings.modelName);
    }
    const options = [...UNIVERSAL_EFFORT_OPTIONS,
        ...levels.filter(l => !CATALOG_LEVEL_HIDDEN.has(l)).map(l => [l, EFFORT_LABELS[l] || l])];

    // A saved value the model doesn't declare is never sent. Reset it to Default and persist that.
    let saved = (settings.modelEffort || {})[settings.modelName] || 'default';
    if (!options.some(([v]) => v === saved)) {
        saved = 'default';
        if (settings.modelName) {
            settings.modelEffort = { ...(settings.modelEffort || {}), [settings.modelName]: 'default' };
            fetch(`${window.location.origin}/api/settings/model-effort`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ modelName: settings.modelName, effort: 'default' })
            }).catch(error => logger.error('[PROMPT EFFORT] Failed to reset effort:', error));
        }
    }
    select.dataset.hasLevels = String(levels.length > 0);
    select.innerHTML = options.map(([v, label]) => `<option value="${v}">Effort: ${label}</option>`).join('');
    select.value = saved;
    select.disabled = !settings.modelName;
    select.title = `Thinking effort for ${settings.modelName || 'this model'} (remembered per model)`;
}

// Re-sync the select when settings change (model switch, profile load, Settings save).
window.refreshPromptEffort = function (settings) {
    promptEffortCurrentSettings = settings;
    renderPromptEffortSelect(settings);
};

function setupPromptEffortSelect() {
    const select = document.getElementById('promptEffortSelect');
    if (!select) return;
    // A llama-server that comes up after the select rendered leaves it with only Default/Off.
    // Re-resolve while no declared levels are shown; stop once they appear.
    setInterval(() => {
        if (!promptEffortCurrentSettings || !promptEffortCurrentSettings.modelName) return;
        if (select.dataset.hasLevels === 'true') return;
        renderPromptEffortSelect(promptEffortCurrentSettings);
    }, 3000);
    select.addEventListener('change', async () => {
        const modelName = promptEffortCurrentSettings && promptEffortCurrentSettings.modelName;
        if (!modelName) return;
        const effort = select.value;
        promptEffortCurrentSettings.modelEffort = { ...(promptEffortCurrentSettings.modelEffort || {}), [modelName]: effort };
        try {
            const response = await fetch(`${window.location.origin}/api/settings/model-effort`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ modelName, effort })
            });
            if (!response.ok) throw new Error(`HTTP ${response.status}`);
        } catch (error) {
            logger.error('[PROMPT EFFORT] Failed to save effort:', error);
        }
    });
}

// Populate on startup from the saved settings, so the select is right before any model change.
async function bootPromptEffortSelect() {
    try {
        const response = await fetch(`${window.location.origin}/api/settings`);
        if (!response.ok) return;
        const settings = await response.json();
        window.refreshPromptEffort(settings);
    } catch (error) {
        logger.error('[PROMPT EFFORT] Failed to load settings at startup:', error);
    }
}

window.getPromptEffort = getPromptEffort;
window.setupPromptEffortSelect = setupPromptEffortSelect;
if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', bootPromptEffortSelect);
} else {
    bootPromptEffortSelect();
}
