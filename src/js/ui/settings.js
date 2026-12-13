// Settings Management with Profiles Support

// Profile management variables
let currentProfilesData = null;

// No more wimpy fallbacks - system prompt must come from settings

// Advanced Tokens-tab fields: [element id and setting name, default].
const ADVANCED_NUMBERS = [
    ['contextWindowOverride', 0], ['compactionKeepTokens', 15000], ['summaryReservePct', 15],
    ['summaryReserveMinTokens', 16000], ['charsPerToken', 4],
    ['anthropicMaxTokens', 4096],
];

function loadAdvancedSettings(settings) {
    for (const [name, fallback] of ADVANCED_NUMBERS) {
        document.getElementById(name).value = Number.isFinite(settings[name]) ? settings[name] : fallback;
    }
    document.getElementById('summaryRetrySizes').value = settings.summaryRetrySizes ?? '85, 70, 50, 35';
    document.getElementById('compactionKeepRequest').checked = settings.compactionKeepRequest !== false;
}

function readAdvancedSettings() {
    const values = {};
    for (const [name, fallback] of ADVANCED_NUMBERS) {
        const value = parseFloat(document.getElementById(name).value);
        values[name] = Number.isFinite(value) && value >= 0 ? value : fallback;
    }
    values.summaryRetrySizes = document.getElementById('summaryRetrySizes').value.trim();
    values.compactionKeepRequest = document.getElementById('compactionKeepRequest').checked;
    return values;
}

// Load initial settings
async function loadInitialSettings() {
    try {
        // Load profiles first
        await loadProfiles();
        
        // Load settings from file storage
        const response = await fetch(`${window.location.origin}/api/settings`);
        const settings = await response.json();
        
        // Cache settings globally so loadSettings() can use them
        window.setCachedSettings(settings);
        
        // If settings are empty/default, save them to backend to ensure persistence
        if (!settings.apiUrl || settings.apiUrl === 'http://127.0.0.1:11434/v1') {
            logger.info('Saving default settings to backend for first-time setup');
            await saveSettingsToBackend(settings);
        }
        
        // Apply log level
        if (settings.logLevel) {
            logger.setLevel(settings.logLevel);
            const logLevelSelect = document.getElementById('logLevel');
            logLevelSelect.value = settings.logLevel;
        }
        
        // Load enabled tools
        await loadEnabledToolsFromBackend();
        
        // Auto-fetch models if API URL is configured (always populate the dropdown)
        if (settings.apiUrl) {
            logger.info('API URL configured - fetching available models for dropdown');
            try {
                await fetchAvailableModels(settings.apiUrl, settings.apiKey);
            } catch (error) {
                logger.warn('Could not auto-fetch models at startup:', error.message);
                // Still show current model in dropdown if fetch fails
                mainModelSelect.innerHTML = `<option value="${settings.modelName}">${settings.modelName}</option>`;
                mainModelSelect.value = settings.modelName;
            }
        } else {
            // No API URL configured, just show current model if available
            if (settings.modelName) {
                mainModelSelect.innerHTML = `<option value="${settings.modelName}">${settings.modelName}</option>`;
                mainModelSelect.value = settings.modelName;
            } else {
                mainModelSelect.innerHTML = '<option value="">Configure API URL first</option>';
            }
        }

        
        logger.info('Settings and tools loaded from userdata/ file storage');
    } catch (error) {
        logger.warn('Using defaults (backend unavailable):', error);
        cachedEnabledTools = {};
    }
}



// Load settings into modal
async function loadSettingsIntoModal() {
    try {
        // Fetch all configs in parallel
        const [response, simpleConfig, shellConfig, bgJobsConfig, browserToolConfig, checkpointConfig] = await Promise.all([
            fetch(`${window.location.origin}/api/settings`).then(r => r.json()),
            loadSimpleToolsConfig(),
            loadShellConfig(),
            loadBackgroundJobsConfig(),
            loadBrowserToolConfig(),
            loadCheckpointConfig(),
        ]);
        const settings = response;
        logger.info('Loading fresh settings into modal:', settings);

        // Load settings directly - crash if they don't exist
        apiUrlInput.value = settings.apiUrl;
        apiKeyInput.value = settings.apiKey;
        modelNameInput.value = settings.modelName;
        const adapterTypeSelect = document.getElementById('adapterType');
        adapterTypeSelect.value = settings.adapterType || 'auto';
        adapterTypeSelect.dataset.userSet = '0';
        debugPanelsInput.checked = settings.debugPanels;
        systemBlocksInput.checked = settings.showSystemBlocks;
        document.getElementById('injectErrorSystemMessage').checked = settings.injectErrorSystemMessage === true;
        document.getElementById('shellTimeoutSec').value =
            Number.isFinite(settings.shellTimeoutSec) ? settings.shellTimeoutSec : 360;

        // Provider-specific thinking mode settings
        loadProviderThinkingSettings(settings);

        // System prompt settings
        loadSystemPromptSettings(settings);

        // Update main model dropdown
        mainModelSelect.value = settings.modelName;

        // Show/hide thinking controls based on adapter type
        updateThinkingControlsVisibility(settings.adapterType || 'auto', settings.apiUrl);

        // Mark dirty and update thinking section visibility when user changes adapter type
        adapterTypeSelect.addEventListener('change', () => {
            adapterTypeSelect.dataset.userSet = '1';
            updateThinkingControlsVisibility(adapterTypeSelect.value, apiUrlInput.value.trim());
        }, { once: false });
        // Setup thinking control event handlers
        setupThinkingEventHandlers();
        // Setup system prompt event handlers
        setupSystemPromptEventHandlers();

        // SimpleTools config
        document.getElementById('st-read-file').checked = simpleConfig.read_file !== false;
        document.getElementById('st-write-file').checked = simpleConfig.write_file !== false;
        document.getElementById('st-edit-file').checked = simpleConfig.edit_file !== false;
        document.getElementById('st-shell-run').checked = simpleConfig.shell_run !== false;
        document.getElementById('st-view-image').checked = simpleConfig.view_image !== false;
        document.getElementById('st-output-limit').value =
            Number.isFinite(simpleConfig.output_limit_kb) ? simpleConfig.output_limit_kb : 99;

        // Background jobs config
        document.getElementById('bg-jobs-enabled').checked = bgJobsConfig.enabled !== false;
        document.getElementById('bg-jobs-max-concurrent').value =
            Number.isFinite(bgJobsConfig.max_concurrent_jobs) ? bgJobsConfig.max_concurrent_jobs : 5;
        document.getElementById('bg-jobs-max-runtime').value =
            Number.isFinite(bgJobsConfig.max_runtime_sec) ? bgJobsConfig.max_runtime_sec : 0;
        document.getElementById('bg-jobs-output-buffer').value =
            Number.isFinite(bgJobsConfig.output_buffer_kb) ? bgJobsConfig.output_buffer_kb : 512;

        // Checkpoint config
        document.getElementById('cp-enabled').checked = checkpointConfig.enabled !== false;
        document.getElementById('cp-exclude-patterns').value =
            Array.isArray(checkpointConfig.excludePatterns) ? checkpointConfig.excludePatterns.join('\n') : '';
        // gitAvailable is a derived status (not a saved field) — checkpointConfig.gitAvailable
        // === false means git wasn't found on PATH when the backend checked, so checkpoints
        // silently no-op every turn without this warning explaining why.
        const cpGitWarning = document.getElementById('cp-git-warning');
        if (cpGitWarning) cpGitWarning.style.display = checkpointConfig.gitAvailable === false ? '' : 'none';

        // Guard the enable checkbox: show a liability/warning dialog before
        // letting the user opt in. Only when git is available (the git-missing
        // case is already handled by the warning above + the backend no-oping).
        // If the user previously checked "Don't show this warning again" and
        // accepted (warningAccepted persisted in the checkpoint config), skip
        // the dialog entirely. Decline -> uncheck, accept -> leave checked.
        const cpEnabledCheckbox = document.getElementById('cp-enabled');
        cpEnabledCheckbox.addEventListener('change', () => {
            if (!cpEnabledCheckbox.checked) return;
            if (checkpointConfig.gitAvailable === false) {
                cpEnabledCheckbox.checked = false;
                return;
            }
            // Already accepted the warning in a prior session — skip dialog.
            if (checkpointConfig.warningAccepted === true) return;

            const warning =
                "WARNING: The checkpoint system is NOT a guarantee.\n\n" +
                "It is a convenience feature, not a safety net. The authors of " +
                "SimpleChat recommend that you make a backup of your project " +
                "before relying on checkpoints. Be aware that there are risks " +
                "and that the system could fail.\n\n" +
                "Trusting AI with your files is at your own risk. The authors " +
                "of SimpleChat take no responsibility for data loss.\n\n" +
                "Do you want to enable checkpoints?";

            // Build a custom modal (window.confirm can't host a checkbox).
            // Reuses the existing .confirm-overlay/.confirm-dialog CSS for the
            // 90s-style look, with a checkbox + pre-formatted warning text.
            const overlay = document.createElement('div');
            overlay.className = 'confirm-overlay';

            const dialog = document.createElement('div');
            dialog.className = 'confirm-dialog cp-warning-dialog';

            const message = document.createElement('div');
            message.className = 'confirm-message cp-warning-message';
            message.textContent = warning;
            dialog.appendChild(message);

            const checkboxGroup = document.createElement('div');
            checkboxGroup.className = 'cp-warning-checkbox-group';
            const dontShowCheckbox = document.createElement('input');
            dontShowCheckbox.type = 'checkbox';
            dontShowCheckbox.id = 'cp-dont-show-warning';
            const dontShowLabel = document.createElement('label');
            dontShowLabel.htmlFor = 'cp-dont-show-warning';
            dontShowLabel.textContent = "Don't show this warning again";
            checkboxGroup.appendChild(dontShowCheckbox);
            checkboxGroup.appendChild(dontShowLabel);
            dialog.appendChild(checkboxGroup);

            const buttons = document.createElement('div');
            buttons.className = 'confirm-buttons';
            const enableBtn = document.createElement('button');
            enableBtn.className = 'confirm-btn cp-warning-enable-btn';
            enableBtn.textContent = 'Enable';
            const cancelBtn = document.createElement('button');
            cancelBtn.className = 'confirm-btn confirm-no';
            cancelBtn.textContent = 'Cancel';
            buttons.appendChild(enableBtn);
            buttons.appendChild(cancelBtn);
            dialog.appendChild(buttons);

            overlay.appendChild(dialog);
            document.body.appendChild(overlay);

            const cleanup = () => document.body.removeChild(overlay);

            enableBtn.addEventListener('click', () => {
                cleanup();
                if (dontShowCheckbox.checked) {
                    // Persist immediately so the warning is suppressed on
                    // future settings opens even if the user closes without
                    // saving. Update the closure variable too so subsequent
                    // toggles within this same modal session skip the dialog.
                    checkpointConfig.warningAccepted = true;
                    saveCheckpointConfig({
                        enabled: true,
                        warningAccepted: true,
                        excludePatterns: checkpointConfig.excludePatterns || []
                    }).catch(() => {});
                }
            });

            cancelBtn.addEventListener('click', () => {
                cleanup();
                cpEnabledCheckbox.checked = false;
            });

            overlay.addEventListener('click', (e) => {
                if (e.target === overlay) {
                    cleanup();
                    cpEnabledCheckbox.checked = false;
                }
            });
        });

        // Browser tool config
        document.getElementById('bt-enabled').checked = browserToolConfig.enabled !== false;
        document.getElementById('bt-max-tabs').value =
            Number.isFinite(browserToolConfig.max_concurrent_tabs) ? browserToolConfig.max_concurrent_tabs : 3;
        document.getElementById('bt-allow-file-protocol').checked = browserToolConfig.allow_file_protocol !== false;
        document.getElementById('bt-allow-js-execution').checked = browserToolConfig.allow_js_execution !== false;
        document.getElementById('bt-allow-hard-refresh').checked = browserToolConfig.allow_hard_refresh !== false;
        document.getElementById('bt-background-throttling-disabled').checked = browserToolConfig.background_throttling_disabled !== false;
        document.getElementById('bt-max-console-lines').value =
            Number.isFinite(browserToolConfig.max_console_log_lines) ? browserToolConfig.max_console_log_lines : 500;
        document.getElementById('bt-default-cache-enabled').checked = browserToolConfig.default_cache_enabled !== false;
        document.getElementById('bt-cache-control-user-locked').checked = browserToolConfig.cache_control_user_locked === true;
        document.getElementById('bt-screenshot-enabled').checked = browserToolConfig.screenshot_enabled !== false;

        // Screenshot compression: max_long_edge_px maps to one of the preset
        // dropdown options if it matches exactly, otherwise "Custom" with the
        // raw value shown in the adjacent number field.
        const savedLongEdge = Number.isFinite(browserToolConfig.screenshot_max_long_edge_px) ? browserToolConfig.screenshot_max_long_edge_px : 1568;
        const resolutionSelect = document.getElementById('bt-screenshot-max-resolution');
        const resolutionCustomInput = document.getElementById('bt-screenshot-max-resolution-custom');
        const knownValues = Array.from(resolutionSelect.options).map(o => o.value).filter(v => v !== 'custom');
        if (knownValues.includes(String(savedLongEdge))) {
            resolutionSelect.value = String(savedLongEdge);
            resolutionCustomInput.style.display = 'none';
        } else {
            resolutionSelect.value = 'custom';
            resolutionCustomInput.value = savedLongEdge;
            resolutionCustomInput.style.display = '';
        }
        document.getElementById('bt-screenshot-max-kb').value =
            Number.isFinite(browserToolConfig.screenshot_max_base64_kb) ? browserToolConfig.screenshot_max_base64_kb : 75;

        document.getElementById('bt-tab-width').value =
            Number.isFinite(browserToolConfig.tab_width_px) ? browserToolConfig.tab_width_px : 1280;
        document.getElementById('bt-tab-height').value =
            Number.isFinite(browserToolConfig.tab_height_px) ? browserToolConfig.tab_height_px : 720;
        document.getElementById('bt-tab-dimensions-user-locked').checked = browserToolConfig.tab_dimensions_user_locked === true;

        // Toggle the custom field's visibility live as the user changes the
        // dropdown. Guarded so re-opening the modal doesn't stack listeners.
        if (!resolutionSelect.dataset.changeWired) {
            resolutionSelect.dataset.changeWired = '1';
            resolutionSelect.addEventListener('change', () => {
                resolutionCustomInput.style.display = resolutionSelect.value === 'custom' ? '' : 'none';
            });
        }

        // Per-tool display preferences (auto expand / auto collapse). Lives in both
        // the Tools tab (built-in tools) and the Thinking tab (thinking dropdown).
        const toolDisplay = settings.toolDisplay || {};
        document.querySelectorAll('#toolsTab .tool-display-opts, #thinkingTab .tool-display-opts').forEach(el => {
            const d = toolDisplay[el.dataset.tool] || {};
            el.querySelector('.td-expand').checked = d.autoExpand !== false;
            el.querySelector('.td-collapse').checked = d.autoCollapse !== false;
            el.querySelector('.td-collapse-sec').value = Number.isFinite(d.autoCollapseSec) ? d.autoCollapseSec : 3;
        });

        // Shell config
        // The select shows 'auto' only if the saved value isn't one of the
        // concrete names (saved value is always concrete after init).
        const concreteNames = ['bash', 'pwsh', 'powershell', 'cmd'];
        document.getElementById('shellSelect').value =
            concreteNames.includes(shellConfig.shell) ? shellConfig.shell : 'auto';
        if (shellConfig.detected) {
            document.getElementById('shellInfo').textContent =
                `Detected: ${shellConfig.detected.name} (${shellConfig.detected.path})`;
        }

        // Load env toggles + defaultCwd from settings
        const envToggles = settings.envToggles || {};
        document.getElementById('envTogglePlatform').checked = envToggles.platform !== false;
        document.getElementById('envToggleCwd').checked = envToggles.cwd !== false;
        document.getElementById('envToggleShell').checked = envToggles.shell !== false;
        document.getElementById('envToggleDate').checked = envToggles.date !== false;
        document.getElementById('defaultCwdInput').value = settings.defaultCwd || '';

        loadAdvancedSettings(settings);

        // Compaction (Tokens tab)
        document.getElementById('compactionKeepPct').value =
            Number.isFinite(settings.compactionKeepPct) ? settings.compactionKeepPct : 15;
        document.getElementById('autoCompactEnabled').checked = settings.autoCompactEnabled === true;
        document.getElementById('autoCompactThresholdPct').value =
            Number.isFinite(settings.autoCompactThresholdPct) ? settings.autoCompactThresholdPct : 85;
        document.getElementById('compactionAutoCollapseSec').value =
            Number.isFinite(settings.compactionAutoCollapseSec) ? settings.compactionAutoCollapseSec : 3;

        // Image compression (Tokens tab) — mirrors the browser tool's
        // screenshot compression UI: max_long_edge_px maps to a preset
        // dropdown option if it matches, otherwise "Custom" with the raw
        // value in the adjacent number field.
        const savedImgLongEdge = Number.isFinite(settings.imageMaxLongEdgePx) ? settings.imageMaxLongEdgePx : 1568;
        const imgResolutionSelect = document.getElementById('img-max-resolution');
        const imgResolutionCustomInput = document.getElementById('img-max-resolution-custom');
        const imgKnownValues = Array.from(imgResolutionSelect.options).map(o => o.value).filter(v => v !== 'custom');
        if (imgKnownValues.includes(String(savedImgLongEdge))) {
            imgResolutionSelect.value = String(savedImgLongEdge);
            imgResolutionCustomInput.style.display = 'none';
        } else {
            imgResolutionSelect.value = 'custom';
            imgResolutionCustomInput.value = savedImgLongEdge;
            imgResolutionCustomInput.style.display = '';
        }
        document.getElementById('img-max-kb').value =
            Number.isFinite(settings.imageMaxBase64Kb) ? settings.imageMaxBase64Kb : 75;
        if (!imgResolutionSelect.dataset.changeWired) {
            imgResolutionSelect.dataset.changeWired = '1';
            imgResolutionSelect.addEventListener('change', () => {
                imgResolutionCustomInput.style.display = imgResolutionSelect.value === 'custom' ? '' : 'none';
            });
        }

        // Hook up the Detect button (idempotent — safe to re-bind each load)
        const detectBtn = document.getElementById('detectShellBtn');
        if (detectBtn && !detectBtn.dataset.bound) {
            detectBtn.dataset.bound = '1';
            detectBtn.addEventListener('click', async () => {
                const cfg = await loadShellConfig();
                const detected = cfg.detected || { name: 'unknown', path: '' };
                document.getElementById('shellInfo').textContent =
                    `Detected: ${detected.name} (${detected.path})`;
            });
        }

        // Fetch models - fail hard if this doesn't work
        await fetchAvailableModels(settings.apiUrl, settings.apiKey);
        
        logger.info('Form values after loading:', {
            apiUrl: apiUrlInput.value,
            apiKey: apiKeyInput.value.length > 0 ? '[SET]' : '[EMPTY]',
            modelName: modelNameInput.value,
            debugPanels: debugPanelsInput.checked,
            showSystemBlocks: systemBlocksInput.checked,

        });
        
    } catch (error) {
        logger.error('Failed to load settings into modal:', error);
        throw error; // FAIL HARD - no wimpy fallbacks
    }
}

// Handle save settings
async function handleSaveSettings() {
    // Get provider-specific thinking settings
    const enableThinkingAnthropic = document.getElementById('enableThinkingAnthropic');
    const enableThinkingGoogle = document.getElementById('enableThinkingGoogle');
    const thinkingBudgetGoogle = document.getElementById('thinkingBudgetGoogle');
    
    const settings = {
        apiUrl: apiUrlInput.value.trim(),
        apiKey: apiKeyInput.value.trim(),
        modelName: modelNameInput.value.trim(),
        adapterType: document.getElementById('adapterType').value,
        debugPanels: debugPanelsInput.checked,
        showSystemBlocks: systemBlocksInput.checked,
        injectErrorSystemMessage: document.getElementById('injectErrorSystemMessage').checked,
        shellTimeoutSec: (() => {
            const v = parseInt(document.getElementById('shellTimeoutSec').value, 10);
            return Number.isFinite(v) && v > 0 ? v : 360;
        })(),
        // Provider-specific thinking settings
        enableThinkingAnthropic: enableThinkingAnthropic.checked,
        thinkingModeAnthropic: document.getElementById('thinkingModeAnthropic').value,
        thinkingEffortAnthropic: document.getElementById('thinkingEffortAnthropic').value,
        thinkingBudgetAnthropic: parseInt(document.getElementById('thinkingBudgetAnthropic').value),
        enableThinkingGoogle: enableThinkingGoogle.checked,
        thinkingModeGoogle: document.getElementById('thinkingModeGoogle').value,
        thinkingBudgetGoogle: parseInt(thinkingBudgetGoogle.value),
        thinkingLevelGoogle: document.getElementById('thinkingLevelGoogle').value,
        includeThoughtsGoogle: document.getElementById('includeThoughtsGoogle').checked,
        enableThinkingOpenAI: document.getElementById('enableThinkingOpenAI').checked,
        reasoningEffortOpenAI: document.getElementById('reasoningEffortOpenAI').value,
        enableThinkingLlama: document.getElementById('enableThinkingLlama').checked,
        thinkingBudgetLlama: parseInt(document.getElementById('thinkingBudgetLlama').value),
        reasoningFormatLlama: document.getElementById('reasoningFormatLlama').value,
        
        // System prompt settings
        enableSystemPrompt: document.getElementById('enableSystemPrompt').checked,
        systemPrompt: document.getElementById('systemPrompt').value.trim(),
        // Compaction prompt template (blank → backend uses the built-in default).
        compactionPromptTemplate: document.getElementById('compactionPromptTemplate').value.trim(),

        // Env context toggles + freeform working directory
        envToggles: {
            platform: document.getElementById('envTogglePlatform').checked,
            cwd: document.getElementById('envToggleCwd').checked,
            shell: document.getElementById('envToggleShell').checked,
            date: document.getElementById('envToggleDate').checked
        },
        defaultCwd: document.getElementById('defaultCwdInput').value.trim(),

        ...readAdvancedSettings(),

        // Context compaction (Tokens tab)
        compactionKeepPct: (() => {
            const v = parseInt(document.getElementById('compactionKeepPct').value, 10);
            return Number.isFinite(v) && v >= 0 && v <= 100 ? v : 15;
        })(),
        autoCompactEnabled: document.getElementById('autoCompactEnabled').checked,
        autoCompactThresholdPct: (() => {
            const v = parseInt(document.getElementById('autoCompactThresholdPct').value, 10);
            return Number.isFinite(v) && v >= 1 && v <= 100 ? v : 85;
        })(),
        compactionAutoCollapseSec: (() => {
            const v = parseInt(document.getElementById('compactionAutoCollapseSec').value, 10);
            return Number.isFinite(v) && v >= 0 ? v : 3;
        })(),

        // Image compression (Tokens tab) — 0 = "No cap" preserved as 0
        // (processImageFile treats <=0 as "skip the long-edge cap").
        imageMaxLongEdgePx: (() => {
            const sel = document.getElementById('img-max-resolution').value;
            const val = sel === 'custom'
                ? parseInt(document.getElementById('img-max-resolution-custom').value, 10)
                : parseInt(sel, 10);
            return Number.isFinite(val) ? Math.max(0, val) : 1568;
        })(),
        imageMaxBase64Kb: (() => {
            const val = parseInt(document.getElementById('img-max-kb').value, 10);
            return Number.isFinite(val) ? Math.max(10, val) : 75;
        })()
    };

    // Resolve shell: 'auto' becomes a concrete name before saving; concrete
    // names save directly. Settings always stores a concrete binary name.
    const selectedShell = document.getElementById('shellSelect').value;
    let shellToSave;
    if (selectedShell === 'auto') {
        const shellConfig = await loadShellConfig();
        shellToSave = shellConfig.detected?.name || 'bash';
    } else {
        shellToSave = selectedShell;
    }
    settings.shell = shellToSave;

    // Per-tool display preferences. Seed from existing settings so the MCP modal's
    // 'mcp' key (managed separately) isn't dropped, then overwrite the built-in tools
    // (Tools tab) and the thinking dropdown (Thinking tab).
    settings.toolDisplay = { ...((window.cachedSettings() || {}).toolDisplay || {}) };
    document.querySelectorAll('#toolsTab .tool-display-opts, #thinkingTab .tool-display-opts').forEach(el => {
        const sec = parseInt(el.querySelector('.td-collapse-sec').value, 10);
        settings.toolDisplay[el.dataset.tool] = {
            autoExpand: el.querySelector('.td-expand').checked,
            autoCollapse: el.querySelector('.td-collapse').checked,
            autoCollapseSec: Number.isFinite(sec) ? Math.max(0, sec) : 3
        };
    });

    logger.info('Attempting to save settings:', settings);
    
    // Validate required fields (only API URL is required)
    if (!settings.apiUrl) {
        logger.error('API URL validation failed - value is empty');
        showError('API URL is required');
        return;
    }
    
    // Collect enabled tools from checkboxes
    const enabledTools = {};
    document.querySelectorAll('.mcp-tool-toggle').forEach(checkbox => {
        if (checkbox.checked) {
            enabledTools[`${checkbox.dataset.server}.${checkbox.dataset.tool}`] = true;
        }
    });

    try {
        // Save settings to file storage
        const settingsResponse = await fetch(`${window.location.origin}/api/settings`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(settings)
        });

        if (!settingsResponse.ok) throw new Error('Failed to save settings');

        // Save enabled tools to file storage
        await saveEnabledToolsToBackend(enabledTools);

        // Save SimpleTools config
        const parsedLimit = parseInt(document.getElementById('st-output-limit').value, 10);
        const simpleToolsConfig = {
            read_file: document.getElementById('st-read-file').checked,
            write_file: document.getElementById('st-write-file').checked,
            edit_file: document.getElementById('st-edit-file').checked,
            shell_run: document.getElementById('st-shell-run').checked,
            view_image: document.getElementById('st-view-image').checked,
            output_limit_kb: Number.isFinite(parsedLimit) ? Math.max(2, parsedLimit) : 99
        };
        await saveSimpleToolsConfig(simpleToolsConfig);

        // Save Background Jobs config
        const parsedMaxConcurrent = parseInt(document.getElementById('bg-jobs-max-concurrent').value, 10);
        const parsedMaxRuntime = parseInt(document.getElementById('bg-jobs-max-runtime').value, 10);
        const parsedOutputBuffer = parseInt(document.getElementById('bg-jobs-output-buffer').value, 10);
        const backgroundJobsConfig = {
            enabled: document.getElementById('bg-jobs-enabled').checked,
            max_concurrent_jobs: Number.isFinite(parsedMaxConcurrent) ? Math.max(1, parsedMaxConcurrent) : 5,
            max_runtime_sec: Number.isFinite(parsedMaxRuntime) ? Math.max(0, parsedMaxRuntime) : 0,
            output_buffer_kb: Number.isFinite(parsedOutputBuffer) ? Math.max(16, parsedOutputBuffer) : 512
        };
        await saveBackgroundJobsConfig(backgroundJobsConfig);

        // Save Checkpoint config
        // Re-fetch the current config to preserve warningAccepted (set by the
        // enable-checkbox dialog), which lives in the backend config file, not
        // in a DOM element we can read here.
        let currentCpConfig = {};
        try { currentCpConfig = await loadCheckpointConfig(); } catch (_) {}
        const checkpointConfigToSave = {
            enabled: document.getElementById('cp-enabled').checked,
            warningAccepted: currentCpConfig.warningAccepted === true,
            excludePatterns: document.getElementById('cp-exclude-patterns').value
                .split('\n')
                .map(s => s.trim())
                .filter(Boolean)
        };
        await saveCheckpointConfig(checkpointConfigToSave);

        // Save Browser Tool config
        const parsedMaxTabs = parseInt(document.getElementById('bt-max-tabs').value, 10);
        const parsedMaxConsoleLines = parseInt(document.getElementById('bt-max-console-lines').value, 10);
        const resolutionSelectVal = document.getElementById('bt-screenshot-max-resolution').value;
        const parsedLongEdge = resolutionSelectVal === 'custom'
            ? parseInt(document.getElementById('bt-screenshot-max-resolution-custom').value, 10)
            : parseInt(resolutionSelectVal, 10);
        const parsedScreenshotKb = parseInt(document.getElementById('bt-screenshot-max-kb').value, 10);
        const parsedTabWidth = parseInt(document.getElementById('bt-tab-width').value, 10);
        const parsedTabHeight = parseInt(document.getElementById('bt-tab-height').value, 10);
        const browserToolConfigToSave = {
            enabled: document.getElementById('bt-enabled').checked,
            max_concurrent_tabs: Number.isFinite(parsedMaxTabs) ? Math.max(1, parsedMaxTabs) : 3,
            default_cache_enabled: document.getElementById('bt-default-cache-enabled').checked,
            cache_control_user_locked: document.getElementById('bt-cache-control-user-locked').checked,
            allow_file_protocol: document.getElementById('bt-allow-file-protocol').checked,
            allow_js_execution: document.getElementById('bt-allow-js-execution').checked,
            allow_hard_refresh: document.getElementById('bt-allow-hard-refresh').checked,
            background_throttling_disabled: document.getElementById('bt-background-throttling-disabled').checked,
            screenshot_enabled: document.getElementById('bt-screenshot-enabled').checked,
            max_console_log_lines: Number.isFinite(parsedMaxConsoleLines) ? Math.max(50, parsedMaxConsoleLines) : 500,
            // 0 = "No cap" option — preserved as 0 (compressNativeImage treats
            // <=0 as "skip the long-edge stage entirely"), not clamped to a floor.
            screenshot_max_long_edge_px: Number.isFinite(parsedLongEdge) ? Math.max(0, parsedLongEdge) : 1568,
            screenshot_max_base64_kb: Number.isFinite(parsedScreenshotKb) ? Math.max(10, parsedScreenshotKb) : 75,
            tab_width_px: Number.isFinite(parsedTabWidth) ? Math.min(4000, Math.max(200, parsedTabWidth)) : 1280,
            tab_height_px: Number.isFinite(parsedTabHeight) ? Math.min(4000, Math.max(200, parsedTabHeight)) : 720,
            tab_dimensions_user_locked: document.getElementById('bt-tab-dimensions-user-locked').checked
        };
        await saveBrowserToolConfig(browserToolConfigToSave);

        // Update cached settings immediately
        const currentSettings = window.cachedSettings();
        window.setCachedSettings({ ...currentSettings, ...settings });

        showSuccess('Settings saved successfully');
        settingsModal.classList.add('hidden');

    } catch (error) {
        showError(`Failed to save settings: ${error.message}`);
    }
}

// Handle test connection
async function handleTestConnection() {
    const apiUrl = apiUrlInput.value.trim();
    const apiKey = apiKeyInput.value.trim();
    const modelName = modelNameInput.value.trim();
    
    if (!apiUrl) {
        showError('API URL is required for testing connection');
        return;
    }
    
    // Update button state
    testConnectionBtn.disabled = true;
    testConnectionBtn.className = 'test-connection-btn testing';
    testConnectionBtn.textContent = 'Testing...';
    
    try {
        // If no model specified, we can't test properly
        if (!modelName) {
            testConnectionBtn.className = 'test-connection-btn error';
            testConnectionBtn.textContent = 'No Model';
            showError('Please select a model first, or refresh models to auto-select one');
            
            // Reset button after delay
            setTimeout(() => {
                testConnectionBtn.disabled = false;
                testConnectionBtn.className = 'test-connection-btn';
                testConnectionBtn.textContent = 'Test Connection';
            }, 3000);
            return;
        }
        
        logger.info('Testing API connection', { apiUrl, model: modelName });
        
        // Make test request via backend proxy (fixes CORS)
        const response = await fetch(`${window.location.origin}/api/test-connection`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json'
            },
            body: JSON.stringify({
                apiUrl: apiUrl,
                apiKey: apiKey,
                modelName: modelName
            })
        });
        
        if (response.ok) {
            // Success
            testConnectionBtn.className = 'test-connection-btn success';
            testConnectionBtn.textContent = 'Success!';
            showSuccess('API connection test successful!');
            logger.info('API connection test successful');
            
            // Auto-fetch available models on successful connection
            await fetchAvailableModels(apiUrl, apiKey);
            
        } else {
            // API error
            const errorText = await response.text();
            testConnectionBtn.className = 'test-connection-btn error';
            testConnectionBtn.textContent = 'Failed';
            showError(`API test failed: HTTP ${response.status} - ${response.statusText}`);
            logger.error('API connection test failed:', { status: response.status, error: errorText });
        }
        
    } catch (error) {
        // Network error
        testConnectionBtn.className = 'test-connection-btn error';
        testConnectionBtn.textContent = 'Failed';
        showError(`Connection test failed: ${error.message}`);
        logger.error('API connection test failed:', error);
    } finally {
        // Reset button after 3 seconds
        setTimeout(() => {
            testConnectionBtn.disabled = false;
            testConnectionBtn.className = 'test-connection-btn';
            testConnectionBtn.textContent = 'Test Connection';
        }, 3000);
    }
}

// Fetch available models from API
async function fetchAvailableModels(apiUrl, apiKey) {
    try {
        logger.info('Fetching available models from API');
        
        // Call backend proxy instead of external API directly (fixes CORS)
        const response = await fetch(`${window.location.origin}/api/models`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json'
            },
            body: JSON.stringify({
                apiUrl: apiUrl,
                apiKey: apiKey
            })
        });
        
        if (response.ok) {
            const data = await response.json();
            const models = data.data || data.models || [];
            
            if (models.length > 0) {
                populateModelDropdown(models);
                showSuccess(`Found ${models.length} available models`);
                logger.info(`Successfully fetched ${models.length} models`);
            } else {
                logger.warn('No models found in API response');
                showWarning('API connected but no models found');
            }
        } else {
            logger.warn('Models endpoint not available or failed:', response.status);
            showSavedModelOnly();
        }
        
    } catch (error) {
        logger.warn('Failed to fetch models (endpoint may not exist):', error.message);
        showSavedModelOnly();
    }
}

// The list could not be fetched: show the saved model, not the "Loading..." placeholder.
function showSavedModelOnly() {
    if (!mainModelSelect || mainModelSelect.options[0]?.textContent !== 'Loading...') return;
    const name = loadSettings().modelName || '';
    mainModelSelect.replaceChildren(new Option(name || 'Model list unavailable', name));
}

// Populate model dropdown with fetched models
function populateModelDropdown(models) {
    // Clear existing options in both dropdowns
    modelSelectDropdown.innerHTML = '<option value="">-- Select a model --</option>';
    if (mainModelSelect) {
        mainModelSelect.innerHTML = '<option value="">-- Select a model --</option>';
    }
    
    // Add models to both dropdowns
    models.forEach(model => {
        const modelId = model.id || model.name || model;
        
        // Settings modal dropdown
        const option1 = document.createElement('option');
        option1.value = modelId;
        option1.textContent = modelId;
        modelSelectDropdown.appendChild(option1);
        
        // Main UI dropdown (if it exists)
        if (mainModelSelect) {
            const option2 = document.createElement('option');
            option2.value = modelId;
            option2.textContent = modelId;
            mainModelSelect.appendChild(option2);
        }
    });
    
    // If current model name matches one in the dropdowns, select it
    // Check loaded settings first, then fall back to input field
    const settings = loadSettings();
    const currentModel = settings.modelName || modelNameInput.value.trim();
    if (currentModel) {
        const matchingOption = [...modelSelectDropdown.options].find(opt => opt.value === currentModel);
        if (matchingOption) {
            modelSelectDropdown.value = currentModel;
            if (mainModelSelect) {
                mainModelSelect.value = currentModel;
            }
        } else {
            // Model exists in settings but not in dropdown - add it as an option
            logger.warn(`Saved model '${currentModel}' not found in available models, adding it to dropdown`);
            
            // Add the saved model as an option to both dropdowns
            const option1 = document.createElement('option');
            option1.value = currentModel;
            option1.textContent = currentModel + ' (saved)';
            modelSelectDropdown.appendChild(option1);
            modelSelectDropdown.value = currentModel;
            
            if (mainModelSelect) {
                const option2 = document.createElement('option');
                option2.value = currentModel;
                option2.textContent = currentModel + ' (saved)';
                mainModelSelect.appendChild(option2);
                mainModelSelect.value = currentModel;
            }
        }
    } else if (models.length > 0) {
        // If no model is currently set, automatically select the first available model
        const firstModel = models[0].id || models[0].name || models[0];
        modelNameInput.value = firstModel;
        modelSelectDropdown.value = firstModel;
        if (mainModelSelect) {
            mainModelSelect.value = firstModel;
        }
        logger.info(`Auto-selected first available model: ${firstModel}`);
        
        // Auto-save this setting so it persists
        const settings = loadSettings();
        settings.modelName = firstModel;
        window.setCachedSettings(settings);
        
        // Save to backend as well
        fetch(`${window.location.origin}/api/settings`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(settings)
        }).catch(err => {
            logger.warn('Failed to auto-save model setting:', err);
        });
    }
    
    logger.info(`Populated dropdown with ${models.length} models`);
}

// Handle refresh models button click
async function handleRefreshModels() {
    const apiUrl = apiUrlInput.value.trim();
    const apiKey = apiKeyInput.value.trim();
    
    if (!apiUrl) {
        showError('API URL is required to fetch models');
        return;
    }
    
    // Update button state
    refreshModelsBtn.disabled = true;
    refreshModelsBtn.innerHTML = '⟳';
    
    try {
        await fetchAvailableModels(apiUrl, apiKey);
    } finally {
        // Reset button after 2 seconds
        setTimeout(() => {
            refreshModelsBtn.disabled = false;
            refreshModelsBtn.innerHTML = '🔄';
        }, 2000);
    }
}

// PROFILE MANAGEMENT FUNCTIONS

// Load profiles from backend
async function loadProfiles() {
    try {
        const response = await fetch(`${window.location.origin}/api/profiles`);
        const profilesData = await response.json();
        currentProfilesData = profilesData;
        
        logger.info('[PROFILES] Loaded profiles data:', {
            activeProfile: profilesData.activeProfile,
            availableProfiles: Object.keys(profilesData.profiles),
            profileContents: profilesData.profiles
        });
        
        // Populate profile dropdown
        const profileSelect = document.getElementById('profileSelect');
        profileSelect.innerHTML = '';
        
        Object.keys(profilesData.profiles).forEach(profileName => {
            const option = document.createElement('option');
            option.value = profileName;
            option.textContent = profileName;
            if (profileName === profilesData.activeProfile) {
                option.selected = true;
                logger.info(`[PROFILES] Set ${profileName} as selected in dropdown`);
            }
            profileSelect.appendChild(option);
        });
        
        logger.info(`[PROFILES] Dropdown populated with ${Object.keys(profilesData.profiles).length} profiles`);
        return profilesData;
    } catch (error) {
        logger.error('[PROFILES] Failed to load profiles:', error);
        showError('Failed to load profiles');
        return null;
    }
}

// Switch to selected profile (auto-triggered on dropdown change)
async function switchToProfile(selectedProfile) {
    if (!selectedProfile) {
        return;
    }
    
    logger.info(`[PROFILE-SWITCH] Attempting to switch to: ${selectedProfile}`);
    
    try {
        const response = await fetch(`${window.location.origin}/api/profiles/switch`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ profileName: selectedProfile })
        });
        
        if (response.ok) {
            logger.info(`[PROFILE-SWITCH] Successfully switched to profile: ${selectedProfile}`);
            
            // Reload settings into form
            await loadSettingsIntoModal();
            
            // Update cached settings
            const profilesData = currentProfilesData;
            if (profilesData && profilesData.profiles[selectedProfile]) {
                window.setCachedSettings(profilesData.profiles[selectedProfile]);
                logger.info(`[PROFILE-SWITCH] Updated cached settings for: ${selectedProfile}`);
            }
        } else {
            const error = await response.json();
            logger.error(`[PROFILE-SWITCH] Failed to switch profile: ${error.error}`);
            showError(`Failed to switch profile: ${error.error}`);
        }
    } catch (error) {
        logger.error('[PROFILE-SWITCH] Switch profile error:', error);
        showError('Failed to switch profile');
    }
}

// Save current settings as new profile
async function handleSaveAsProfile() {
    const newProfileNameInput = document.getElementById('newProfileName');
    const profileName = newProfileNameInput.value.trim();
    
    if (!profileName) {
        showError('Please enter a profile name');
        return;
    }
    
    // Get current settings from form
    const settings = {
        apiUrl: apiUrlInput.value.trim(),
        apiKey: apiKeyInput.value.trim(),
        modelName: modelNameInput.value.trim(),
debugPanels: debugPanelsInput.checked,
    };
    
    logger.info(`[SAVE-PROFILE] Saving profile "${profileName}" with settings:`, settings);
    
    try {
        const response = await fetch(`${window.location.origin}/api/profiles/save`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ profileName, settings })
        });
        
        if (response.ok) {
            logger.info(`[SAVE-PROFILE] Successfully saved and switched to profile: ${profileName}`);
            showSuccess(`Profile saved: ${profileName}`);
            newProfileNameInput.value = ''; // Clear input
            
            // Reload profiles to update dropdown and switch to new profile
            await loadProfiles();
            
            // Update the form to show we're now on the new profile
            await loadSettingsIntoModal();
        } else {
            const error = await response.json();
            showError(`Failed to save profile: ${error.error}`);
        }
    } catch (error) {
        logger.error('Save profile error:', error);
        showError('Failed to save profile');
    }
}

// Show custom confirm dialog
function showCustomConfirm(message, onConfirm, confirmLabel = 'Delete') {
    // Create overlay
    const overlay = document.createElement('div');
    overlay.className = 'confirm-overlay';
    
    // Create confirm dialog
    const dialog = document.createElement('div');
    dialog.className = 'confirm-dialog';
    dialog.innerHTML = `
        <div class="confirm-message">${message}</div>
        <div class="confirm-buttons">
            <button class="confirm-btn confirm-yes">${confirmLabel}</button>
            <button class="confirm-btn confirm-no">Cancel</button>
        </div>
    `;
    
    overlay.appendChild(dialog);
    document.body.appendChild(overlay);
    
    // Handle button clicks
    const yesBtn = dialog.querySelector('.confirm-yes');
    const noBtn = dialog.querySelector('.confirm-no');
    
    const cleanup = () => {
        document.body.removeChild(overlay);
    };
    
    yesBtn.addEventListener('click', () => {
        cleanup();
        onConfirm();
    });
    
    noBtn.addEventListener('click', cleanup);
    overlay.addEventListener('click', (e) => {
        if (e.target === overlay) cleanup();
    });
}

// Make showCustomConfirm globally available
window.showCustomConfirm = showCustomConfirm;

// Delete selected profile
// Load provider-specific thinking settings
function loadProviderThinkingSettings(settings) {
    // --- Anthropic ---
    const enableThinkingAnthropic = document.getElementById('enableThinkingAnthropic');
    const thinkingModeGroupAnthropic = document.getElementById('thinkingModeGroupAnthropic');
    const thinkingModeAnthropic = document.getElementById('thinkingModeAnthropic');
    const thinkingEffortGroupAnthropic = document.getElementById('thinkingEffortGroupAnthropic');
    const thinkingEffortAnthropic = document.getElementById('thinkingEffortAnthropic');
    const thinkingBudgetGroupAnthropic = document.getElementById('thinkingBudgetGroupAnthropic');
    const thinkingBudgetAnthropic = document.getElementById('thinkingBudgetAnthropic');
    const thinkingBudgetValueAnthropic = document.getElementById('thinkingBudgetValueAnthropic');

    if (enableThinkingAnthropic) {
        enableThinkingAnthropic.checked = settings.enableThinkingAnthropic;
        const mode = settings.thinkingModeAnthropic || 'adaptive';
        thinkingModeAnthropic.value = mode;
        thinkingModeGroupAnthropic.style.display = enableThinkingAnthropic.checked ? 'block' : 'none';
        thinkingEffortGroupAnthropic.style.display = mode === 'effort' ? 'block' : 'none';
        thinkingBudgetGroupAnthropic.style.display = mode === 'budget_tokens' ? 'block' : 'none';
        thinkingEffortAnthropic.value = settings.thinkingEffortAnthropic || 'medium';
        const budgetVal = settings.thinkingBudgetAnthropic || 8192;
        thinkingBudgetAnthropic.value = budgetVal;
        thinkingBudgetValueAnthropic.textContent = budgetVal;
        updatePresetButtons('thinkingBudgetAnthropic', budgetVal);
    }

    // --- Google ---
    const enableThinkingGoogle = document.getElementById('enableThinkingGoogle');
    const includeThoughtsGoogle = document.getElementById('includeThoughtsGoogle');
    const thinkingModeGroupGoogle = document.getElementById('thinkingModeGroupGoogle');
    const thinkingModeGoogle = document.getElementById('thinkingModeGoogle');
    const thinkingBudgetGroupGoogle = document.getElementById('thinkingBudgetGroupGoogle');
    const thinkingBudgetGoogle = document.getElementById('thinkingBudgetGoogle');
    const thinkingBudgetValueGoogle = document.getElementById('thinkingBudgetValueGoogle');
    const thinkingLevelGroupGoogle = document.getElementById('thinkingLevelGroupGoogle');
    const thinkingLevelGoogle = document.getElementById('thinkingLevelGoogle');

    if (enableThinkingGoogle) {
        enableThinkingGoogle.checked = settings.enableThinkingGoogle;
        includeThoughtsGoogle.checked = settings.includeThoughtsGoogle !== false;
        const googleMode = settings.thinkingModeGoogle || 'thinkingBudget';
        thinkingModeGoogle.value = googleMode;
        thinkingModeGroupGoogle.style.display = enableThinkingGoogle.checked ? 'block' : 'none';
        thinkingBudgetGroupGoogle.style.display = googleMode === 'thinkingBudget' ? 'block' : 'none';
        thinkingLevelGroupGoogle.style.display = googleMode === 'thinkingLevel' ? 'block' : 'none';
        const googleBudgetValue = settings.thinkingBudgetGoogle !== undefined ? settings.thinkingBudgetGoogle : -1;
        thinkingBudgetGoogle.value = googleBudgetValue;
        thinkingBudgetValueGoogle.textContent = googleBudgetValue === -1 || googleBudgetValue === '-1' ? 'Auto' : googleBudgetValue;
        thinkingLevelGoogle.value = settings.thinkingLevelGoogle || 'medium';
        updateGooglePresetButtons(googleBudgetValue);
    }

    // --- OpenAI ---
    const enableThinkingOpenAI = document.getElementById('enableThinkingOpenAI');
    const reasoningEffortOpenAI = document.getElementById('reasoningEffortOpenAI');
    const thinkingEffortGroupOpenAI = document.getElementById('thinkingEffortGroupOpenAI');

    if (enableThinkingOpenAI) {
        enableThinkingOpenAI.checked = settings.enableThinkingOpenAI || false;
        reasoningEffortOpenAI.value = settings.reasoningEffortOpenAI || 'medium';
        thinkingEffortGroupOpenAI.style.display = enableThinkingOpenAI.checked ? 'block' : 'none';
    }

    // --- llama-server ---
    const enableThinkingLlama = document.getElementById('enableThinkingLlama');
    const thinkingBudgetGroupLlama = document.getElementById('thinkingBudgetGroupLlama');
    const thinkingBudgetLlama = document.getElementById('thinkingBudgetLlama');
    const thinkingBudgetValueLlama = document.getElementById('thinkingBudgetValueLlama');
    const reasoningFormatLlama = document.getElementById('reasoningFormatLlama');

    if (enableThinkingLlama) {
        enableThinkingLlama.checked = settings.enableThinkingLlama || false;
        const llamaBudget = settings.thinkingBudgetLlama !== undefined ? settings.thinkingBudgetLlama : -1;
        thinkingBudgetLlama.value = llamaBudget;
        thinkingBudgetValueLlama.textContent = llamaBudget === -1 || llamaBudget === '-1' ? 'Auto' : llamaBudget === 0 || llamaBudget === '0' ? 'Off' : llamaBudget;
        reasoningFormatLlama.value = settings.reasoningFormatLlama || 'auto';
        thinkingBudgetGroupLlama.style.display = enableThinkingLlama.checked ? 'block' : 'none';
    }
}

// Setup event handlers for thinking controls
function setupThinkingEventHandlers() {
    // --- Anthropic ---
    const enableThinkingAnthropic = document.getElementById('enableThinkingAnthropic');
    const thinkingModeGroupAnthropic = document.getElementById('thinkingModeGroupAnthropic');
    const thinkingModeAnthropic = document.getElementById('thinkingModeAnthropic');
    const thinkingEffortGroupAnthropic = document.getElementById('thinkingEffortGroupAnthropic');
    const thinkingBudgetGroupAnthropic = document.getElementById('thinkingBudgetGroupAnthropic');
    const thinkingBudgetAnthropic = document.getElementById('thinkingBudgetAnthropic');
    const thinkingBudgetValueAnthropic = document.getElementById('thinkingBudgetValueAnthropic');

    if (enableThinkingAnthropic) {
        enableThinkingAnthropic.addEventListener('change', () => {
            thinkingModeGroupAnthropic.style.display = enableThinkingAnthropic.checked ? 'block' : 'none';
        });
    }
    if (thinkingModeAnthropic) {
        thinkingModeAnthropic.addEventListener('change', () => {
            const mode = thinkingModeAnthropic.value;
            thinkingEffortGroupAnthropic.style.display = mode === 'effort' ? 'block' : 'none';
            thinkingBudgetGroupAnthropic.style.display = mode === 'budget_tokens' ? 'block' : 'none';
        });
    }
    if (thinkingBudgetAnthropic && thinkingBudgetValueAnthropic) {
        thinkingBudgetAnthropic.addEventListener('input', () => {
            thinkingBudgetValueAnthropic.textContent = thinkingBudgetAnthropic.value;
            updatePresetButtons('thinkingBudgetAnthropic', thinkingBudgetAnthropic.value);
        });
    }

    // --- Google ---
    const enableThinkingGoogle = document.getElementById('enableThinkingGoogle');
    const thinkingModeGroupGoogle = document.getElementById('thinkingModeGroupGoogle');
    const thinkingModeGoogle = document.getElementById('thinkingModeGoogle');
    const thinkingBudgetGroupGoogle = document.getElementById('thinkingBudgetGroupGoogle');
    const thinkingLevelGroupGoogle = document.getElementById('thinkingLevelGroupGoogle');
    const thinkingBudgetGoogle = document.getElementById('thinkingBudgetGoogle');
    const thinkingBudgetValueGoogle = document.getElementById('thinkingBudgetValueGoogle');

    if (enableThinkingGoogle) {
        enableThinkingGoogle.addEventListener('change', () => {
            thinkingModeGroupGoogle.style.display = enableThinkingGoogle.checked ? 'block' : 'none';
        });
    }
    if (thinkingModeGoogle) {
        thinkingModeGoogle.addEventListener('change', () => {
            const mode = thinkingModeGoogle.value;
            thinkingBudgetGroupGoogle.style.display = mode === 'thinkingBudget' ? 'block' : 'none';
            thinkingLevelGroupGoogle.style.display = mode === 'thinkingLevel' ? 'block' : 'none';
        });
    }
    if (thinkingBudgetGoogle && thinkingBudgetValueGoogle) {
        thinkingBudgetGoogle.addEventListener('input', () => {
            const value = thinkingBudgetGoogle.value;
            thinkingBudgetValueGoogle.textContent = value === '-1' ? 'Auto' : value;
            updateGooglePresetButtons(value);
        });
    }

    // --- OpenAI ---
    const enableThinkingOpenAI = document.getElementById('enableThinkingOpenAI');
    const thinkingEffortGroupOpenAI = document.getElementById('thinkingEffortGroupOpenAI');

    if (enableThinkingOpenAI && thinkingEffortGroupOpenAI) {
        enableThinkingOpenAI.addEventListener('change', () => {
            thinkingEffortGroupOpenAI.style.display = enableThinkingOpenAI.checked ? 'block' : 'none';
        });
    }

    // --- llama-server ---
    const enableThinkingLlama = document.getElementById('enableThinkingLlama');
    const thinkingBudgetGroupLlama = document.getElementById('thinkingBudgetGroupLlama');
    const thinkingBudgetLlama = document.getElementById('thinkingBudgetLlama');
    const thinkingBudgetValueLlama = document.getElementById('thinkingBudgetValueLlama');

    if (enableThinkingLlama && thinkingBudgetGroupLlama) {
        enableThinkingLlama.addEventListener('change', () => {
            thinkingBudgetGroupLlama.style.display = enableThinkingLlama.checked ? 'block' : 'none';
        });
    }
    if (thinkingBudgetLlama && thinkingBudgetValueLlama) {
        thinkingBudgetLlama.addEventListener('input', () => {
            const v = thinkingBudgetLlama.value;
            thinkingBudgetValueLlama.textContent = v === '-1' ? 'Auto' : v === '0' ? 'Off' : v;
            updatePresetButtons('thinkingBudgetLlama', v);
        });
    }

    // Preset buttons
    const budgetPresets = document.querySelectorAll('.budget-preset');
    budgetPresets.forEach(button => {
        button.addEventListener('click', () => {
            const target = button.dataset.target;
            const value = parseInt(button.dataset.value);
            const slider = document.getElementById(target);
            const valueDisplay = document.getElementById(target.replace('Budget', 'BudgetValue'));

            if (slider && valueDisplay) {
                slider.value = value;
                if (target === 'thinkingBudgetGoogle') {
                    valueDisplay.textContent = value === -1 ? 'Auto' : value;
                } else {
                    valueDisplay.textContent = value;
                }
                updatePresetButtons(target, value);
            }
        });
    });
}

// Update preset button active states for any provider
function updatePresetButtons(targetId, currentValue) {
    const presets = document.querySelectorAll(`[data-target="${targetId}"]`);
    presets.forEach(preset => {
        const presetValue = parseInt(preset.dataset.value);
        if (presetValue === parseInt(currentValue)) {
            preset.classList.add('active');
        } else {
            preset.classList.remove('active');
        }
    });
}

// Legacy function for backwards compatibility
function updateGooglePresetButtons(currentValue) {
    updatePresetButtons('thinkingBudgetGoogle', currentValue);
}

// Load system prompt settings
function loadSystemPromptSettings(settings) {
    const enableSystemPrompt = document.getElementById('enableSystemPrompt');
    const systemPrompt = document.getElementById('systemPrompt');
    const systemPromptGroup = document.getElementById('systemPromptGroup');

    enableSystemPrompt.checked = settings.enableSystemPrompt;
    systemPrompt.value = settings.systemPrompt;
    systemPromptGroup.style.display = enableSystemPrompt.checked ? 'block' : 'none';

    // Compaction prompt template (same System tab).
    const compactionPrompt = document.getElementById('compactionPromptTemplate');
    if (compactionPrompt) {
        compactionPrompt.value = settings.compactionPromptTemplate || '';
        const resetBtn = document.getElementById('resetCompactionPromptBtn');
        if (resetBtn && !resetBtn.dataset.bound) {
            resetBtn.dataset.bound = '1';
            // Blank = use the built-in default (backend falls back). Reset clears it.
            resetBtn.addEventListener('click', () => { compactionPrompt.value = ''; });
        }
    }
}

// Setup event handlers for system prompt controls
function setupSystemPromptEventHandlers() {
    const enableSystemPrompt = document.getElementById('enableSystemPrompt');
    const systemPromptGroup = document.getElementById('systemPromptGroup');
    
    if (enableSystemPrompt && systemPromptGroup) {
        enableSystemPrompt.addEventListener('change', () => {
            const enabled = enableSystemPrompt.checked;
            systemPromptGroup.style.display = enabled ? 'block' : 'none';
            logger.info(`System prompt ${enabled ? 'enabled' : 'disabled'}`);
        });
    }
}

// Show/hide provider-specific thinking controls based on API provider
function inferAdapterFromUrl(url) {
    const lower = (url || '').toLowerCase();
    if (lower.includes('anthropic.com')) return 'anthropic';
    if (lower.includes('google') || lower.includes('googleapis.com')) return 'google';
    if (lower.includes('api.openai.com')) return 'openai';
    return 'openai-compatible';
}

function updateAdapterTypeFromUrl(url) {
    const select = document.getElementById('adapterType');
    if (!select || select.dataset.userSet === '1') return;
    select.value = inferAdapterFromUrl(url);
}

function updateThinkingControlsVisibility(adapterType, apiUrl) {
    const anthropicSection = document.querySelector('.thinking-section[data-provider="anthropic"]');
    const googleSection = document.querySelector('.thinking-section[data-provider="google"]');
    const openaiSection = document.querySelector('.thinking-section[data-provider="openai"]');
    const llamaSection = document.querySelector('.thinking-section[data-provider="llama-server"]');

    if (!anthropicSection || !googleSection || !openaiSection || !llamaSection) return;

    // Resolve effective provider: explicit adapter type takes priority, fall back to URL inference
    let provider = adapterType;
    if (!provider || provider === 'auto') {
        const url = (apiUrl || '').toLowerCase();
        if (url.includes('anthropic.com')) provider = 'anthropic';
        else if (url.includes('google') || url.includes('googleapis.com')) provider = 'google';
        else if (url.includes('api.openai.com')) provider = 'openai';
        else provider = 'openai-compatible';
    }

    anthropicSection.style.display = provider === 'anthropic' ? 'block' : 'none';
    googleSection.style.display = provider === 'google' ? 'block' : 'none';
    openaiSection.style.display = provider === 'openai' ? 'block' : 'none';
    llamaSection.style.display = provider === 'llama-server' ? 'block' : 'none';
    // openai-compatible shows nothing — no thinking params

    logger.info(`[SETTINGS] Thinking controls showing: ${provider}`);
}

async function handleDeleteProfile() {
    const profileSelect = document.getElementById('profileSelect');
    const selectedProfile = profileSelect.value;
    
    if (!selectedProfile) {
        showError('Please select a profile to delete');
        return;
    }
    
    // Custom confirm dialog
    showCustomConfirm(
        `Delete profile "${selectedProfile}"?`,
        async () => {
            try {
                const response = await fetch(`${window.location.origin}/api/profiles/${selectedProfile}`, {
                    method: 'DELETE'
                });
                
                if (response.ok) {
                    showSuccess(`Profile deleted: ${selectedProfile}`);
                    
                    // Reload profiles to update dropdown and switch to new active profile
                    await loadProfiles();
                    await loadSettingsIntoModal();
                } else {
                    const error = await response.json();
                    showError(`Failed to delete profile: ${error.error}`);
                }
            } catch (error) {
                logger.error('Delete profile error:', error);
                showError('Failed to delete profile');
            }
        }
    );
}