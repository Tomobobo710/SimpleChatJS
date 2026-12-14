// Declared reasoning effort levels per model, from the models.dev catalog.
// Same source OpenCode reads (capabilities.reasoning / reasoning_options). The catalog is
// fetched once and cached in userdata/models-dev-cache.json; a failed fetch falls back to the
// last cached copy and is reported as such, never to invented values.

const fs = require('fs');
const https = require('https');
const { getUserdataPath } = require('../utils/pathUtils');
const { log } = require('../utils/logger');

const CATALOG_URL = 'https://models.dev/api.json';
const CACHE_PATH = () => getUserdataPath('models-dev-cache.json');
// Catalog providers SimpleChat's adapters map onto
const CATALOG_PROVIDER = { anthropic: 'anthropic', google: 'google', openai: 'openai' };

let catalog = null;
let catalogSource = null; // 'network' | 'cache' | null

function fetchCatalog() {
    return new Promise((resolve, reject) => {
        const req = https.get(CATALOG_URL, { timeout: 15000 }, (res) => {
            if (res.statusCode !== 200) {
                res.resume();
                return reject(new Error(`models.dev HTTP ${res.statusCode}`));
            }
            let body = '';
            res.setEncoding('utf8');
            res.on('data', (chunk) => { body += chunk; });
            res.on('end', () => {
                try { resolve(JSON.parse(body)); } catch (e) { reject(e); }
            });
        });
        req.on('timeout', () => req.destroy(new Error('models.dev timed out')));
        req.on('error', reject);
    });
}

let loading = null; // the fetch in progress, shared by callers

async function fetchOrReadCache() {
    try {
        const data = await fetchCatalog();
        catalog = data;
        catalogSource = 'network';
        fs.writeFileSync(CACHE_PATH(), JSON.stringify(data));
        log('[MODEL-CATALOG] Loaded models.dev catalog from network');
        return data;
    } catch (error) {
        log('[MODEL-CATALOG] models.dev fetch failed, using cached copy:', error.message);
        try {
            catalog = JSON.parse(fs.readFileSync(CACHE_PATH(), 'utf8'));
            catalogSource = 'cache';
            return catalog;
        } catch (_) {
            return {}; // nothing to keep: the next call tries again
        }
    }
}

async function loadCatalog() {
    if (catalog) return catalog;
    loading = loading || fetchOrReadCache().finally(() => { loading = null; });
    return loading;
}

// { supported, toggle, levels } for one model, or null when the catalog doesn't list it.
async function reasoningFor(provider, modelId) {
    const catalogProvider = CATALOG_PROVIDER[provider];
    if (!catalogProvider) return null;
    const data = await loadCatalog();
    const model = data?.[catalogProvider]?.models?.[modelId];
    if (!model) return null;
    const options = Array.isArray(model.reasoning_options) ? model.reasoning_options : [];
    const effort = options.find((o) => o.type === 'effort');
    return {
        supported: model.reasoning === true,
        toggle: options.some((o) => o.type === 'toggle'),
        levels: Array.isArray(effort?.values) ? effort.values : []
    };
}

module.exports = { reasoningFor, CATALOG_PROVIDER, catalogSourceName: () => catalogSource };
