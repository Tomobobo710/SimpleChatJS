// Settings service - Manage application settings with profiles support
const fs = require('fs');
const path = require('path');
const { log } = require('../utils/logger');
const { getUserdataPath } = require('../utils/pathUtils');

// Default system prompt constant
const DEFAULT_SYSTEM_PROMPT = 'You are a helpful AI assistant. If the previous query requires you to use tools, do so. Otherwise, just chat with the user in a friendly manner.';

// Default compaction prompt TEMPLATE — the instruction/template/rules block used when
// summarizing a chat. User-editable in the System tab (compactionPromptTemplate). The
// dynamic head ("Create/Update a summary…") and the <conversation-history> wrapper are
// added around this by the compaction service; this is the editable middle.
const DEFAULT_COMPACTION_TEMPLATE = `Output exactly the Markdown structure shown inside <template> and keep the section order unchanged. Do not include the <template> tags in your response.
<template>
## Objective
- [one or two brief sentences describing what the user is trying to accomplish]

## Important Details
- [constraints/preferences, decisions and why, important facts/assumptions, exact context needed to continue, or "(none)"]

## Work State
### Completed
- [finished work, verified facts, or changes made; otherwise "(none)"]

### Active
- [current work, partial changes, or investigation state; otherwise "(none)"]

### Blocked
- [blockers, failing commands, or unknowns; otherwise "(none)"]

## Next Move
1. [immediate concrete action, or "(none)"]

## Relevant Files
- [file or directory path: why it matters, or "(none)"]
</template>

Rules:
- Keep every section, even when empty.
- Use terse bullets, not prose paragraphs.
- Preserve exact file paths, symbols, commands, error strings, URLs, and identifiers when known.
- Do not mention the summary process or that context was compacted.`;

// Current settings in memory
let currentSettings = {
    apiUrl: 'http://127.0.0.1:11434/v1',
    apiKey: '',
    modelName: ''
};

// Get profiles path
function getProfilesPath() {
    return getUserdataPath('profiles.json');
}

// Get default profile settings
function getDefaultProfileSettings() {
    return {
        apiUrl: 'http://127.0.0.1:11434/v1',
        apiKey: '',
        modelName: '',
        adapterType: 'auto',
        debugPanels: true,
        showSystemBlocks: true,
        
        logLevel: 'INFO',
        includeThoughtsGoogle: true,
        // Per-model last-used effort from the input-area select: { [modelName]: effort }
        modelEffort: {},
        reasoningFormatLlama: 'auto',
        enableSystemPrompt: true,
        systemPrompt: DEFAULT_SYSTEM_PROMPT,
        // Context compaction (summarize-only)
        // Context window in tokens. 0 = auto-detect (llama-server /props); set only as a fallback.
        contextWindowOverride: 0,
        compactionAutoCollapseSec: 3, // auto-collapse the response dropdown after N s (0 = never)
        // Auto-compaction: when the context gets full, and as a retry after an overflow.
        autoCompactEnabled: false,
        // Compact when used/window reaches this percent.
        autoCompactThresholdPct: 85,
        // Newest messages (by estimated tokens) kept verbatim beside the summary. 0 keeps none.
        compactionKeepPct: 15,
        compactionKeepTokens: 15000,
        summaryReservePct: 15,
        summaryReserveMinTokens: 16000,
        summaryRetrySizes: '85, 70, 50, 35',
        charsPerToken: 4,
        compactionKeepRequest: true,
        anthropicMaxTokens: 4096,
        // The editable compaction prompt template (System tab).
        compactionPromptTemplate: DEFAULT_COMPACTION_TEMPLATE,
        shell: 'bash', // resolved at init time if not present
        defaultCwd: '',
        envToggles: {
            platform: true,
            cwd: true,
            shell: true,
            date: true
        },
        // Off by default: injecting a synthetic system message on stop/connection-error
        // doesn't work well for a lot of models. Debug-only opt-in.
        injectErrorSystemMessage: false,
        // Default shell_run timeout, in seconds. The AI can override per-call via the
        // tool's timeout_sec argument, capped by this unless the user raises it here.
        shellTimeoutSec: 360,
        // Uploaded/pasted image compression. Two independent knobs, same concept
        // as the browser tool's screenshot compression:
        //   - imageMaxLongEdgePx caps PIXEL DIMENSIONS (the long edge), which
        //     drives vision-model token/patch cost. Applied before byte-size
        //     compression. 0 = no cap.
        //   - imageMaxBase64Kb caps BYTE SIZE (JPEG quality/scale ladder) —
        //     bounds request/storage size, loosely related to token cost.
        imageMaxLongEdgePx: 1568,
        imageMaxBase64Kb: 75
    };
}

// Get default profiles structure
function getDefaultProfiles() {
    return {
        profiles: {
            'Default': {
                ...getDefaultProfileSettings(),
                apiUrl: 'http://127.0.0.1:11434/v1',
                modelName: '',
                enableSystemPrompt: true,
                systemPrompt: DEFAULT_SYSTEM_PROMPT
            }
        },
        activeProfile: 'Default'
    };
}

// Load profiles from file
function loadProfiles() {
    try {
        const profilesPath = getProfilesPath();
        if (fs.existsSync(profilesPath)) {
            const profiles = JSON.parse(fs.readFileSync(profilesPath, 'utf8'));
            
            log('[PROFILES] Loaded from file');
            return profiles;
        } else {
            log('[PROFILES] No profiles file found, creating defaults');
            const defaultProfiles = getDefaultProfiles();
            saveProfiles(defaultProfiles);
            return defaultProfiles;
        }
    } catch (error) {
        log('[PROFILES] Load error:', error);
        // Do NOT overwrite potentially recoverable config on load error.
        // Return defaults in memory without destroying the file.
        return getDefaultProfiles();
    }
}

// Save profiles to file
function saveProfiles(profilesData) {
    try {
        const profilesPath = getProfilesPath();
        fs.writeFileSync(profilesPath, JSON.stringify(profilesData, null, 2), 'utf8');
        log('[PROFILES] Saved to file');
        return { success: true };
    } catch (error) {
        log('[PROFILES] Save error:', error);
        return { success: false, error: error.message };
    }
}

// Get active profile settings
function getActiveProfileSettings() {
    const profilesData = loadProfiles();
    const activeProfileName = profilesData.activeProfile;
    const activeProfile = profilesData.profiles[activeProfileName];
    
    if (activeProfile) {
        // Ensure all required fields exist (for backwards compatibility)
        const defaults = getDefaultProfileSettings();
        const merged = { ...defaults, ...activeProfile };
        return merged;
    } else {
        log('[PROFILES] Active profile not found, using Default');
        return profilesData.profiles['Default'] || getDefaultProfileSettings();
    }
}

// Switch to a different profile
function switchProfile(profileName) {
    try {
        const profilesData = loadProfiles();
        
        if (!profilesData.profiles[profileName]) {
            return { success: false, error: 'Profile not found' };
        }
        
        profilesData.activeProfile = profileName;
        const result = saveProfiles(profilesData);
        
        if (result.success) {
            // Update current settings in memory
            Object.assign(currentSettings, profilesData.profiles[profileName]);
            log(`[PROFILES] Switched to profile: ${profileName}`);
        }
        
        return result;
    } catch (error) {
        log('[PROFILES] Switch error:', error);
        return { success: false, error: error.message };
    }
}

// Save current settings as a new profile
function saveAsProfile(profileName, settings) {
    try {
        const profilesData = loadProfiles();
        
        // Don't allow overwriting Default profile
        if (profileName === 'Default') {
            return { success: false, error: 'Cannot overwrite the Default profile. Please use a different name.' };
        }
        
        // Create new profile with provided settings
        profilesData.profiles[profileName] = { ...settings };
        
        // Switch to the new profile
        profilesData.activeProfile = profileName;
        
        const result = saveProfiles(profilesData);
        
        if (result.success) {
            // Update current settings in memory
            Object.assign(currentSettings, settings);
            log(`[PROFILES] Saved new profile: ${profileName} and switched to it`);
        }
        
        return result;
    } catch (error) {
        log('[PROFILES] Save as profile error:', error);
        return { success: false, error: error.message };
    }
}

// Delete a profile
function deleteProfile(profileName) {
    try {
        const profilesData = loadProfiles();
        
        // Can't delete the last profile
        if (Object.keys(profilesData.profiles).length <= 1) {
            return { success: false, error: 'Cannot delete the last profile' };
        }
        
        // Don't allow deleting Default profile
        if (profileName === 'Default') {
            return { success: false, error: 'Cannot delete the Default profile' };
        }
        
        if (!profilesData.profiles[profileName]) {
            return { success: false, error: 'Profile not found' };
        }
        
        // If deleting the active profile, switch to Default (since we protect it)
        if (profilesData.activeProfile === profileName) {
            profilesData.activeProfile = 'Default';
            log('[PROFILES] Switched active profile to Default after deletion');
        }
        
        delete profilesData.profiles[profileName];
        
        const result = saveProfiles(profilesData);
        
        if (result.success) {
            log(`[PROFILES] Deleted profile: ${profileName}`);
        }
        
        return result;
    } catch (error) {
        log('[PROFILES] Delete error:', error);
        return { success: false, error: error.message };
    }
}

// Update active profile settings
// A numeric setting, or its default when the profile has none.
function numberSetting(name) {
    const value = Number(getCurrentSettings()?.[name]);
    return Number.isFinite(value) && getCurrentSettings()[name] !== '' ? value : getDefaultProfileSettings()[name];
}

// Remember the effort chosen for one model in the active profile (userdata/profiles.json).
function setModelEffort(modelName, effort) {
    const profilesData = loadProfiles();
    const profile = profilesData.profiles[profilesData.activeProfile];
    if (!profile) return { success: false, error: 'No active profile' };
    profile.modelEffort = { ...(profile.modelEffort || {}), [modelName]: effort };
    const result = saveProfiles(profilesData);
    if (result.success) currentSettings.modelEffort = profile.modelEffort;
    return result;
}

function updateActiveProfile(settings) {
    try {
        const profilesData = loadProfiles();
        const activeProfileName = profilesData.activeProfile;
        
        // Update the active profile. modelEffort is owned by the input-area select
        // (setModelEffort), not the Settings form, so keep whatever is already stored.
        const existing = profilesData.profiles[activeProfileName] || {};
        profilesData.profiles[activeProfileName] = { ...settings, modelEffort: existing.modelEffort || {} };
        
        const result = saveProfiles(profilesData);
        
        if (result.success) {
            // Update current settings in memory
            Object.assign(currentSettings, settings);
            log(`[PROFILES] Updated active profile: ${activeProfileName}`);
        }
        
        return result;
    } catch (error) {
        log('[PROFILES] Update error:', error);
        return { success: false, error: error.message };
    }
}



// Current settings access
function getCurrentSettings() {
    return currentSettings;
}

// Load settings on startup
async function loadSettingsOnStartup() {
    try {
        // Load active profile settings into memory
        const activeSettings = getActiveProfileSettings();
        Object.assign(currentSettings, activeSettings);

        // Resolve a concrete shell if the profile has none or has 'auto'.
        // Chat-time reads always get a concrete binary name.
        if (!currentSettings.shell || currentSettings.shell === 'auto') {
            try {
                const shellService = require('./shellService');
                const detected = shellService.getDefaultShell(currentSettings);
                currentSettings.shell = detected;
                log(`[SETTINGS] Detected shell on startup: ${detected}`);
            } catch (shellError) {
                log('[SETTINGS] Shell detection failed on startup:', shellError.message);
            }
        }

        log('[SETTINGS] Loaded active profile settings on startup');
    } catch (error) {
        log('[SETTINGS] Load error:', error);
    }
}

module.exports = {
    getCurrentSettings,
    loadSettingsOnStartup,
    
    // Profiles API
    loadProfiles,
    saveProfiles,
    getActiveProfileSettings,
    switchProfile,
    saveAsProfile,
    deleteProfile,
    updateActiveProfile,
    setModelEffort,
    numberSetting,
    
    // Constants
    DEFAULT_SYSTEM_PROMPT,
    DEFAULT_COMPACTION_TEMPLATE
};