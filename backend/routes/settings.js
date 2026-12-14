// Settings routes - Handle application settings
const express = require('express');
const https = require('https');
const http = require('http');
const fs = require('fs');
const { getUserdataPath } = require('../utils/pathUtils');

const UI_STATE_PATH = getUserdataPath('ui_state.json');

function loadUiState() {
    try {
        return JSON.parse(fs.readFileSync(UI_STATE_PATH, 'utf8'));
    } catch { return {}; }
}

function saveUiState(data) {
    const current = loadUiState();
    fs.writeFileSync(UI_STATE_PATH, JSON.stringify({ ...current, ...data }, null, 2), 'utf8');
}
const { 
    getActiveProfileSettings,
    updateActiveProfile,
    setModelEffort,
    getCurrentSettings,
    loadProfiles, 
    switchProfile, 
    saveAsProfile, 
    deleteProfile 
} = require('../services/settingsService');
const { log } = require('../utils/logger');
const { 
    buildModelsRequestOptions, 
    buildTestConnectionRequestOptions,
    detectProvider,
    refreshLlamaServerDetection,
    forgetLlamaServerDetection
} = require('../adapters/providerRegistry');

const router = express.Router();

// A settings or profile change may point somewhere new, so ask the server what it is again.
router.post(['/settings', '/profiles/switch', '/profiles/save'], (req, res, next) => {
    forgetLlamaServerDetection();
    next();
});

// Get settings
router.get('/settings', (req, res) => {
    try {
        const settings = getActiveProfileSettings();
        res.json(settings);
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// Save settings
router.post('/settings', (req, res) => {
    try {
        const result = updateActiveProfile(req.body);
        if (result.success) {
            res.json({ success: true });
        } else {
            res.status(500).json({ error: result.error });
        }
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// Reasoning effort levels the active llama-server model declares (empty when none)
router.get('/settings/llama-effort-levels', async (req, res) => {
    const { llamaReasoningEffortLevels } = require('../services/contextUsageService');
    const levels = await llamaReasoningEffortLevels(getCurrentSettings().apiUrl);
    res.json({ levels });
});

// Provider the chat path will actually use for the current settings (same detection, incl. /props probe)
router.get('/settings/resolved-provider', async (req, res) => {
    const settings = getCurrentSettings();
    await refreshLlamaServerDetection(settings.apiUrl);
    const provider = detectProvider(settings);
    res.json({ provider: provider ? provider.id : null });
});

// Declared effort levels for a catalog-backed provider's model (models.dev reasoning_options)
router.get('/settings/model-effort-levels', async (req, res) => {
    const { provider, model } = req.query;
    if (!provider || !model) {
        return res.status(400).json({ error: 'provider and model are required' });
    }
    const { reasoningFor } = require('../services/modelCatalogService');
    const info = await reasoningFor(String(provider), String(model));
    res.json({ found: info !== null, ...(info || { supported: false, toggle: false, levels: [] }) });
});

// Remember the input-area effort for one model (stored in userdata/profiles.json)
router.post('/settings/model-effort', (req, res) => {
    const { modelName, effort } = req.body || {};
    if (!modelName || typeof effort !== 'string') {
        return res.status(400).json({ error: 'modelName and effort are required' });
    }
    const result = setModelEffort(modelName, effort);
    if (result.success) res.json({ success: true });
    else res.status(500).json({ error: result.error });
});

// Models endpoint - proxy to avoid CORS
router.post('/models', async (req, res) => {
    try {
        const { apiUrl, apiKey } = req.body;
        
        if (!apiUrl) {
            return res.status(400).json({ error: 'API URL is required' });
        }
        
        // 'auto' needs the llama-server probe before the provider can be resolved, and an
        // explicitly chosen adapter must be honoured.
        await refreshLlamaServerDetection(apiUrl);
        const adapterType = req.body.adapterType || getCurrentSettings().adapterType;
        const options = buildModelsRequestOptions({ apiUrl, apiKey, adapterType });
        
        const httpModule = req.body.apiUrl.startsWith('https:') 
            ? https 
            : http;
        const apiReq = httpModule.request(options, (apiRes) => {
            let data = '';
            
            apiRes.on('data', (chunk) => {
                data += chunk;
            });
            
            apiRes.on('end', () => {
                if (apiRes.statusCode === 200) {
                    try {
                        const parsedData = JSON.parse(data);
                        res.json(parsedData);
                    } catch (parseError) {
                        res.status(500).json({ error: 'Failed to parse API response' });
                    }
                } else {
                    res.status(apiRes.statusCode).json({ 
                        error: `API error: ${apiRes.statusCode} ${apiRes.statusMessage}`,
                        details: data
                    });
                }
            });
        });
        
        apiReq.on('error', (error) => {
            log('Models API request error:', error);
            res.status(500).json({ error: `Connection error: ${error.message}` });
        });
        
        apiReq.end();
        
    } catch (error) {
        log('Models endpoint error:', error);
        res.status(500).json({ error: error.message });
    }
});

// Test connection endpoint - proxy to avoid CORS
router.post('/test-connection', async (req, res) => {
    try {
        const { apiUrl, apiKey, modelName } = req.body;
        
        if (!apiUrl || !modelName) {
            return res.status(400).json({ error: 'API URL and model name are required' });
        }
        
        const options = buildTestConnectionRequestOptions({ apiUrl, apiKey, modelName });
        
        const httpModule = req.body.apiUrl.startsWith('https:') 
            ? https 
            : http;
        const apiReq = httpModule.request(options, (apiRes) => {
            let data = '';
            
            apiRes.on('data', (chunk) => {
                data += chunk;
            });
            
            apiRes.on('end', () => {
                if (apiRes.statusCode === 200) {
                    res.json({ success: true, message: 'Connection test successful' });
                } else {
                    res.status(apiRes.statusCode).json({ 
                        error: `API error: ${apiRes.statusCode} ${apiRes.statusMessage}`,
                        details: data
                    });
                }
            });
        });
        
        apiReq.on('error', (error) => {
            log('Test connection error:', error);
            res.status(500).json({ error: `Connection error: ${error.message}` });
        });
        
        apiReq.write(JSON.stringify(options.body));
        apiReq.end();
        
    } catch (error) {
        log('Test connection endpoint error:', error);
        res.status(500).json({ error: error.message });
    }
});

// PROFILES API ENDPOINTS

// Get all profiles and active profile
router.get('/profiles', (req, res) => {
    try {
        const profilesData = loadProfiles();
        res.json(profilesData);
    } catch (error) {
        log('[PROFILES] Get profiles error:', error);
        res.status(500).json({ error: error.message });
    }
});

// Switch to a different profile
router.post('/profiles/switch', (req, res) => {
    try {
        const { profileName } = req.body;
        
        if (!profileName) {
            return res.status(400).json({ error: 'Profile name is required' });
        }
        
        const result = switchProfile(profileName);
        
        if (result.success) {
            res.json({ success: true, message: `Switched to profile: ${profileName}` });
        } else {
            res.status(400).json({ error: result.error });
        }
    } catch (error) {
        log('[PROFILES] Switch profile error:', error);
        res.status(500).json({ error: error.message });
    }
});

// Save current settings as a new profile
router.post('/profiles/save', (req, res) => {
    try {
        const { profileName, settings } = req.body;
        
        if (!profileName || !settings) {
            return res.status(400).json({ error: 'Profile name and settings are required' });
        }
        
        const result = saveAsProfile(profileName, settings);
        
        if (result.success) {
            res.json({ success: true, message: `Profile saved: ${profileName}` });
        } else {
            res.status(400).json({ error: result.error });
        }
    } catch (error) {
        log('[PROFILES] Save profile error:', error);
        res.status(500).json({ error: error.message });
    }
});

// Delete a profile
router.delete('/profiles/:profileName', (req, res) => {
    try {
        const { profileName } = req.params;
        
        const result = deleteProfile(profileName);
        
        if (result.success) {
            res.json({ success: true, message: `Profile deleted: ${profileName}` });
        } else {
            res.status(400).json({ error: result.error });
        }
    } catch (error) {
        log('[PROFILES] Delete profile error:', error);
        res.status(500).json({ error: error.message });
    }
});

// UI state (last active chat, etc.)
router.get('/ui-state', (req, res) => {
    res.json(loadUiState());
});

router.post('/ui-state', (req, res) => {
    try {
        saveUiState(req.body);
        res.json({ success: true });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

module.exports = router;