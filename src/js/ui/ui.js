// UI Initialization and Event Management

// Get DOM element references
function initializeElements() {
    messageInput = document.getElementById('messageInput');
    sendBtn = document.getElementById('sendBtn');
    
    // File upload elements
    fileInput = document.getElementById('fileInput');
    addFileBtn = document.getElementById('addFileBtn');
    imagePreviews = document.getElementById('imagePreviews');
    documentPreviews = document.getElementById('documentPreviews');
    imageArea = document.getElementById('imageArea');
    turnsContainer = document.getElementById('messages');        // Inner div for appending turns
    scrollContainer = document.getElementById('messagesContainer');   // Outer div for scrolling
    // Initialize smart auto-scroll tracking
    initSmartScroll(scrollContainer);
    // Track real pointer-over state for code-block copy buttons (fixes :hover going
    // stale during scroll — see initCodeCopyHover in chatRenderer.js).
    initCodeCopyHover(scrollContainer);
    
    chatList = document.getElementById('chatList');
    chatTitle = document.getElementById('chatTitle');
    chatInfo = document.getElementById('chatInfo');
    
    settingsModal = document.getElementById('settingsModal');
    settingsBtn = document.getElementById('settingsBtn');
    newChatBtn = document.getElementById('newChatBtn');
    bottomBarPlusBtn = document.getElementById('bottomBarPlusBtn');
    bottomBarBackBtn = document.getElementById('bottomBarBackBtn');
    settingsBtnInput = document.getElementById('settingsBtnInput');
    closeModalBtn = document.querySelector('.close');
    
    apiUrlInput = document.getElementById('apiUrl');
    apiKeyInput = document.getElementById('apiKey');
    modelNameInput = document.getElementById('modelName');
    modelSelectDropdown = document.getElementById('modelSelect');
    mainModelSelect = document.getElementById('mainModelSelect');
    refreshModelsBtn = document.getElementById('refreshModelsBtn');
    saveSettingsBtn = document.getElementById('saveSettings');
    debugPanelsInput = document.getElementById('debugPanels');
    systemBlocksInput = document.getElementById('systemBlocks');
    testConnectionBtn = document.getElementById('testConnectionBtn');
    
    // Old thinking mode elements (removed - now handled in settings.js)
    
    // Profile management elements
    profileSelect = document.getElementById('profileSelect');
    newProfileNameInput = document.getElementById('newProfileName');
    saveAsProfileBtn = document.getElementById('saveAsProfileBtn');
    deleteProfileBtn = document.getElementById('deleteProfileBtn');
    
    mcpServersDiv = document.getElementById('mcpServers');
    
    mcpConfigModal = document.getElementById('mcpConfigModal');
    mcpConfigBtn = document.getElementById('mcpConfigBtn');
    closeMcpModalBtn = document.querySelector('.close-mcp');
    mcpConfigText = document.getElementById('mcpConfigText');
    saveMcpConfigBtn = document.getElementById('saveMcpConfig');
    testMcpConfigBtn = document.getElementById('testMcpConfig');
        
    setupSidebarToggle();

    // Log level selector
    const logLevelSelect = document.getElementById('logLevel');
    if (logLevelSelect) {
        // Default level, will be updated by loadInitialSettings
        logLevelSelect.value = 'INFO';
        
        // Handle changes
        logLevelSelect.addEventListener('change', (e) => {
            setLogLevel(e.target.value);
        });
    }
}

// The ☰ button, on every screen header, shows or hides the sidebar (the chat and goal
// screens share the choice). Wide windows collapse it and remember; narrow windows slide it
// over the content and always start closed.
function setupSidebarToggle() {
    const container = document.querySelector('.aim-container');
    const overlay = document.getElementById('sidebarOverlay');
    const narrow = window.matchMedia('(max-width: 600px)');
    const setOpen = (open) => {
        container.classList.toggle('sidebar-open', open);
        overlay.classList.toggle('sidebar-open', open);
    };

    document.addEventListener('click', (e) => {
        if (e.target.closest('.sidebar-toggle-btn')) {
            if (narrow.matches) return setOpen(!container.classList.contains('sidebar-open'));
            const hidden = container.classList.toggle('sidebar-hidden');
            fetch(`${API_BASE}/api/ui-state`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sidebar_hidden: hidden }) });
        } else if (narrow.matches && e.target.closest('.chat-item, .project-item, .goal-item, #goalNewBtn, #goalBackBtn, #manageGoalBtn')) {
            setOpen(false); // something was picked from the drawer
        }
    });
    overlay.addEventListener('click', () => setOpen(false));
    narrow.addEventListener('change', () => setOpen(false));

    fetch(`${API_BASE}/api/ui-state`)
        .then((r) => r.json())
        .then((state) => container.classList.toggle('sidebar-hidden', state.sidebar_hidden === true))
        .catch((error) => logger.warn('[SIDEBAR] Could not restore state:', error));
}

// Setup event listeners
function setupEventListeners() {
    if (window.setupPromptEffortSelect) window.setupPromptEffortSelect();
    // Send / Stop / Steer — the button's class reflects its current state.
    const dispatchSendButton = () => {
        if (sendBtn.classList.contains("btn-steer")) {
            enqueueSteer();
        } else if (sendBtn.classList.contains("btn-stop")) {
            stopGeneration();
        } else {
            onSubmitRequest();
        }
    };
    sendBtn.addEventListener('click', dispatchSendButton);

    // Enter key to send (Shift+Enter for new line). The slash-command palette gets
    // first crack at navigation/completion keys and consumes them when open.
    messageInput.addEventListener('keydown', function(e) {
        if (typeof handleSlashKeydown === "function" && handleSlashKeydown(e)) {
            return;
        }
        if (e.key === 'Enter' && !e.shiftKey) {
            e.preventDefault();
            // While compacting, Enter must not count as pressing Stop.
            if (streamManager.getStream(currentChatId)?.compaction) return;
            dispatchSendButton();
        }
    });

    // Keep the button in sync (Stop⇄Steer) as the user types while streaming, and
    // drive the slash-command palette off the current input value.
    let draftAutosaveTimer = null;
    messageInput.addEventListener('input', () => {
        if (typeof streamManager !== "undefined") streamManager.refreshSendButton();
        if (typeof handleSlashInput === "function") handleSlashInput();

        // Debounced persist so a draft survives an app close, not just a chat switch.
        if (typeof saveDraftForCurrentChat === "function") {
            clearTimeout(draftAutosaveTimer);
            draftAutosaveTimer = setTimeout(saveDraftForCurrentChat, 800);
        }
    });

    // Escape key stops AI generation for the current chat.
    // In Electron, the find-bar library registers ESC as a global shortcut
    // that swallows the keydown event, so we also listen for an IPC message
    // from the main process. The keydown listener covers browser mode.
    const handleEscapeStop = () => {
        if (document.querySelector('.aim-modal:not(.hidden), .image-modal:not(.hidden), .modal-overlay, .confirm-overlay')) return;
        if (typeof streamManager === 'undefined' || !streamManager.isStreaming(currentChatId)) return;
        stopGeneration();
    };
    window.addEventListener('keydown', (e) => {
        if (e.key !== 'Escape') return;
        handleEscapeStop();
    });
    if (window.electronAPI && window.electronAPI.onEscapePressed) {
        window.electronAPI.onEscapePressed(handleEscapeStop);
    }

    // Settings modal (old settings button removed from sidebar, kept for compatibility)
    if (settingsBtn) {
        settingsBtn.addEventListener('click', async () => {
            settingsModal.classList.remove('hidden');
            loadSettingsIntoModal();
        });
    }
    
    closeModalBtn.addEventListener('click', () => {
        settingsModal.classList.add('hidden');
    });
    
    // Modal only closes via X button - no outside click closing
    
    // Save settings
    saveSettingsBtn.addEventListener('click', handleSaveSettings);
    
    // Test connection
    testConnectionBtn.addEventListener('click', handleTestConnection);
    
    // Debug panels toggle - show/hide existing debug toggles immediately
    debugPanelsInput.addEventListener('change', () => {
        const show = debugPanelsInput.checked;
        const debugToggles = document.querySelectorAll('.debug-toggle');
        debugToggles.forEach(toggle => {
            toggle.style.display = show ? 'block' : 'none';
        });
        logger.info(`Debug panels ${show ? 'enabled' : 'disabled'} - ${debugToggles.length} toggles updated`);
    });
    
    // System blocks toggle - show/hide system message blocks immediately
    systemBlocksInput.addEventListener('change', () => {
        const show = systemBlocksInput.checked;
        const systemBlocks = document.querySelectorAll('.system-block');
        systemBlocks.forEach(block => {
            block.style.display = show ? 'block' : 'none';
        });
        logger.info(`System blocks ${show ? 'enabled' : 'disabled'} - ${systemBlocks.length} blocks toggled`);
    });
    
    // Thinking mode controls are now handled in settings.js
    
    // Model selection from dropdown (settings modal)
    modelSelectDropdown.addEventListener('change', () => {
        if (modelSelectDropdown.value) {
            modelNameInput.value = modelSelectDropdown.value;
            // Also update main dropdown
            if (mainModelSelect) {
                mainModelSelect.value = modelSelectDropdown.value;
            }
            logger.info('Model selected from settings dropdown:', modelSelectDropdown.value);
        }
    });
    
    // Model selection from main dropdown
    if (mainModelSelect) {
        mainModelSelect.addEventListener('change', async () => {
            if (mainModelSelect.value) {
                // Update settings inputs
                modelNameInput.value = mainModelSelect.value;
                modelSelectDropdown.value = mainModelSelect.value;
                
                // Auto-save the setting
                const settings = loadSettings();
                settings.modelName = mainModelSelect.value;
                window.setCachedSettings(settings);
                if (window.refreshPromptEffort) window.refreshPromptEffort(settings);
                
                // Save to backend
                try {
                    await fetch(`${window.location.origin}/api/settings`, {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify(settings)
                    });
                    logger.info('Model auto-saved from main dropdown:', mainModelSelect.value);
                } catch (error) {
                    logger.warn('Failed to auto-save model setting:', error);
                }
            }
        });
    }
    
    // Auto-fetch models when API URL changes (with debounce)
    let apiUrlTimeout;
    apiUrlInput.addEventListener('input', () => {
        clearTimeout(apiUrlTimeout);
        // Auto-infer adapter type immediately as user types (if not user-set)
        if (typeof updateAdapterTypeFromUrl === 'function') {
            updateAdapterTypeFromUrl(apiUrlInput.value.trim());
        }
        // Also update thinking controls visibility
        if (typeof updateThinkingControlsVisibility === 'function') {
            const adapterSel = document.getElementById('adapterType');
            updateThinkingControlsVisibility(adapterSel ? adapterSel.value : 'auto', apiUrlInput.value.trim());
        }
        apiUrlTimeout = setTimeout(async () => {
            const apiUrl = apiUrlInput.value.trim();
            const apiKey = apiKeyInput.value.trim();

            if (apiUrl) {
                logger.info('API URL changed - auto-fetching models');
                try {
                    await fetchAvailableModels(apiUrl, apiKey);
                } catch (error) {
                    // Silently fail - user might still be typing
                    logger.warn('Auto-fetch models failed (URL might be incomplete):', error.message);
                }
            } else {
                // Clear dropdowns if API URL is empty
                if (mainModelSelect) {
                    mainModelSelect.innerHTML = '<option value="">Configure API URL first</option>';
                }
                modelSelectDropdown.innerHTML = '<option value="">-- Select a model --</option>';
            }
        }, 1000); // Wait 1 second after user stops typing
    });
    
    // Refresh models button
    refreshModelsBtn.addEventListener('click', handleRefreshModels);
    
    // Profile management event listeners
    profileSelect.addEventListener('change', () => {
        switchToProfile(profileSelect.value);
    });
    saveAsProfileBtn.addEventListener('click', handleSaveAsProfile);
    deleteProfileBtn.addEventListener('click', handleDeleteProfile);
    
    // New chat (kept for compatibility)
    if (newChatBtn) {
        newChatBtn.addEventListener('click', handleNewChat);
    }
    
    // Bottom bar plus button
    if (bottomBarPlusBtn) {
        bottomBarPlusBtn.addEventListener('click', () => {
            if (typeof handleBottomBarPlus === 'function') handleBottomBarPlus();
        });
    }
    
    // Bottom bar back button
    if (bottomBarBackBtn) {
        bottomBarBackBtn.addEventListener('click', () => {
            if (typeof closeProject === 'function') closeProject();
        });
    }
    
    // Settings button in input bar
    if (settingsBtnInput) {
        settingsBtnInput.addEventListener('click', async () => {
            settingsModal.classList.remove('hidden');
            loadSettingsIntoModal();
        });
    }
    
    // Sidebar tabs (Chat / Code)
    const sidebarTabBtns = document.querySelectorAll('.sidebar-tab-btn');
    sidebarTabBtns.forEach(btn => {
        btn.addEventListener('click', (e) => {
            if (typeof switchSidebarView === 'function') switchSidebarView(e.target.dataset.view);
        });
    });
    // File upload functionality
    addFileBtn.addEventListener('click', () => {
        fileInput.click();
    });
    
 
    fileInput.addEventListener('change', handleFileSelect);
    
    // Drag and drop for files
    // Expand drag/drop to entire input area instead of just bottom bar
    const inputContainer = document.getElementById('inputContainer');
    inputContainer.addEventListener('dragover', (e) => {
        e.preventDefault();
        inputContainer.classList.add('drag-over');
    });
    
    inputContainer.addEventListener('dragleave', (e) => {
        e.preventDefault();
        // Only remove if we're actually leaving the container
        if (!inputContainer.contains(e.relatedTarget)) {
            inputContainer.classList.remove('drag-over');
        }
    });
    
    inputContainer.addEventListener('drop', (e) => {
        e.preventDefault();
        inputContainer.classList.remove('drag-over');
        const files = Array.from(e.dataTransfer.files);
        if (files.length > 0) {
            handleFiles(files);
        }
    });
    // Clipboard paste support for images
    document.addEventListener('paste', (e) => {
        // Only handle paste when the message input is focused or in the input area
        const isInputFocused = document.activeElement === messageInput;
        const isInInputArea = imageArea.contains(document.activeElement) || 
                              document.getElementById('inputContainer').contains(document.activeElement);
        
        if (!isInputFocused && !isInInputArea) {
            return; // Don't intercept paste events outside input area
        }
        
        const clipboardData = e.clipboardData || window.clipboardData;
        const items = clipboardData.items;
        
        let hasFiles = false;
        const pastedFiles = [];
        
        // Check for file items in clipboard
        for (let i = 0; i < items.length; i++) {
            const item = items[i];
            if (item.kind === 'file') {
                hasFiles = true;
                const file = item.getAsFile();
                if (file) {
                    pastedFiles.push(file);
                }
            }
        }
        
        // If we found files, prevent default paste and handle them
        if (hasFiles && pastedFiles.length > 0) {
            e.preventDefault();
            handleFiles(pastedFiles, 'paste');
            logger.info(`Pasted ${pastedFiles.length} file(s) from clipboard`);
        }
    });
    
    // MCP Config modal
    mcpConfigBtn.addEventListener('click', () => {
        loadMCPConfigIntoModal();
        mcpConfigModal.classList.remove('hidden');
    });
    
    closeMcpModalBtn.addEventListener('click', () => {
        mcpConfigModal.classList.add('hidden');
    });
    
    // MCP modal only closes via X button - no outside click closing
    
    // Save MCP config
    saveMcpConfigBtn.addEventListener('click', handleSaveMCPConfig);
    
    // Test MCP config
    testMcpConfigBtn.addEventListener('click', handleTestMCPConfig);
    
    // MCP refresh
    const refreshMcpBtn = document.getElementById('refreshMcpBtn');
    if (refreshMcpBtn) {
        refreshMcpBtn.addEventListener('click', handleRefreshMCP);
    }
    
    // Tab switching
    const tabButtons = document.querySelectorAll('.btn-tab');
    tabButtons.forEach(button => {
        button.addEventListener('click', (e) => {
            switchTab(e.target.dataset.tab);
        });
    });
}

// Tab switching functionality
function switchTab(tabName) {
    // Hide all tab contents
    const tabContents = document.querySelectorAll('.tab-content');
    tabContents.forEach(content => {
        content.classList.remove('active');
    });
    
    // Remove active class from all tab buttons
    const tabButtons = document.querySelectorAll('.btn-tab');
    tabButtons.forEach(button => {
        button.classList.remove('active');
    });
    
    // Show selected tab content
    const selectedTab = document.getElementById(tabName + 'Tab');
    if (selectedTab) {
        selectedTab.classList.add('active');
    }
    
    // Add active class to clicked button
    const selectedButton = document.querySelector(`[data-tab="${tabName}"]`);
    if (selectedButton) {
        selectedButton.classList.add('active');
    }
    
    logger.info(`Switched to ${tabName} tab`);
}

// Open settings modal directly to MCP tab for tool management
async function openToolsSettings() {
    try {
        await loadSettingsIntoModal();
        settingsModal.classList.remove('hidden');
        switchTab('mcp'); // Switch to MCP tab
        logger.info('Opened tools settings via tools button');
    } catch (error) {
        logger.error('Error opening tools settings:', error);
        showError('Failed to open tools settings');
    }
}

// Auto-focus input on load
window.addEventListener('load', () => {
    if (messageInput) {
        messageInput.focus();
    }
});

// ===== FILE HANDLING FUNCTIONS =====

// Store selected files
let selectedImages = [];
let selectedDocuments = [];

function handleFileSelect(event) {
    const files = Array.from(event.target.files);
    handleFiles(files);
    // Clear the input so the same file can be selected again
    event.target.value = '';
}

function handleFiles(files, source = 'file') {
    const imageFiles = files.filter(file => file.type.startsWith('image/'));
    const documentFiles = files.filter(file => !file.type.startsWith('image/'));
    
    // Process images (existing logic)
    if (imageFiles.length > 0) {
        handleImageFiles(imageFiles, source);
    }
    
    // Process documents (new logic)
    if (documentFiles.length > 0) {
        handleDocumentFiles(documentFiles, source);
    }
}

function handleImageFiles(files, source = 'file') {
    const imageFiles = files.filter(file => file.type.startsWith('image/'));
    
    if (imageFiles.length === 0) {
        logger.warn('No valid image files selected');
        return;
    }
    
    // Show brief visual feedback for paste operations
    if (source === 'paste' || source === 'clipboard') {
        const hint = document.querySelector('.action-hint');
        if (hint) {
            const originalText = hint.textContent;
            hint.textContent = `✓ Pasted ${imageFiles.length} image${imageFiles.length > 1 ? 's' : ''}`;
            hint.style.color = '#4a9d4a';
            setTimeout(() => {
                hint.textContent = originalText;
                hint.style.color = '';
            }, 2000);
        }
    }
    
    imageFiles.forEach(async (file) => {
        try {
            // Use shared image processing logic (from edit modal)
            const imageData = await processImageFile(file);
            
            selectedImages.push(imageData);
            createImagePreview(imageData, selectedImages.length - 1);
            updateImageAreaVisibility();
            
            logger.info(`Added image: ${imageData.name} (${(imageData.originalSize / 1024).toFixed(1)}KB → ${(imageData.size / 1024).toFixed(1)}KB)`);
            
        } catch (error) {
            logger.error(`Error processing image ${file.name}:`, error);
        }
    });
}

function createImagePreview(imageData, index) {
    const preview = document.createElement('div');
    preview.className = 'image-preview';
    preview.dataset.index = index;
    
    const img = document.createElement('img');
    img.src = `data:${imageData.mimeType};base64,${imageData.data}`;
    img.alt = imageData.name;
    img.title = `${imageData.name} (${(imageData.size / 1024).toFixed(1)}KB)`;
    
    const removeBtn = document.createElement('button');
    removeBtn.className = 'remove-btn';
    removeBtn.innerHTML = '<span class="x-icon"></span>';
    removeBtn.title = 'Remove image';
    removeBtn.onclick = () => removeImage(index);
    
    preview.appendChild(img);
    preview.appendChild(removeBtn);
    imagePreviews.appendChild(preview);
}

function removeImage(index) {
    selectedImages.splice(index, 1);
    
    // Rebuild all previews with correct indices
    imagePreviews.innerHTML = '';
    selectedImages.forEach((imageData, newIndex) => {
        createImagePreview(imageData, newIndex);
    });
    
    updateImageAreaVisibility();
    logger.info(`Removed image at index ${index}`);
}

function updateImageAreaVisibility() {
    const hasImages = selectedImages.length > 0;
    const hasDocuments = selectedDocuments.length > 0;
    imagePreviews.style.display = hasImages ? 'flex' : 'none';
    
    // Update input container height smoothly
    const inputContainer = document.getElementById('inputContainer');
    if (hasImages) {
        inputContainer.classList.add('has-images');
    } else {
        inputContainer.classList.remove('has-images');
    }
    
    if (hasDocuments) {
        inputContainer.classList.add('has-documents');
    } else {
        inputContainer.classList.remove('has-documents');
    }

    // Attaching/removing files counts as content — keep Stop⇄Steer in sync.
    if (typeof streamManager !== "undefined") streamManager.refreshSendButton();
}

function getSelectedImages() {
    return selectedImages;
}

function clearSelectedImages() {
    selectedImages = [];
    imagePreviews.innerHTML = '';
    updateImageAreaVisibility();
}

// ===== DOCUMENT HANDLING FUNCTIONS =====

async function handleDocumentFiles(files, source = 'file') {
    if (files.length === 0) {
        logger.warn('No document files selected');
        return;
    }
    
    // Show upload feedback
    const hint = document.querySelector('.action-hint');
    const originalText = hint ? hint.textContent : '';
    
    if (hint) {
        if (source === 'paste' || source === 'clipboard') {
            hint.textContent = `✓ Pasted ${files.length} document${files.length > 1 ? 's' : ''} - Processing...`;
        } else {
            hint.textContent = `Processing ${files.length} document${files.length > 1 ? 's' : ''}...`;
        }
        hint.style.color = '#4a90e2';
    }
    
    try {
        // Upload documents to server for processing
        const result = await processDocumentFiles(files);
        
        // Handle successful results
        for (const docData of result.results) {
            selectedDocuments.push(docData);
            createDocumentPreview(docData, selectedDocuments.length - 1);
            logger.info(`Added document: ${docData.fileName} (${(docData.size / 1024).toFixed(1)}KB)`);
        }
        
        // Handle errors
        for (const error of result.errors || []) {
            logger.error(`Error processing document ${error.fileName}:`, error.error);
        }
        
        updateDocumentAreaVisibility();
        
        // Show completion feedback
        if (hint) {
            if (result.failed > 0) {
                hint.textContent = `✓ Processed ${result.processed}/${files.length} documents (${result.failed} failed)`;
                hint.style.color = '#ffa500';
            } else {
                hint.textContent = `✓ Processed ${result.processed} document${result.processed > 1 ? 's' : ''}`;
                hint.style.color = '#4a9d4a';
            }
        }
        
    } catch (error) {
        logger.error('Error uploading documents:', error);
        
        // Show error to user
        if (hint) {
            hint.textContent = `Error: ${error.message}`;
            hint.style.color = '#ff4444';
        }
    }
    
    // Reset hint after delay
    if (hint) {
        setTimeout(() => {
            hint.textContent = originalText;
            hint.style.color = '';
        }, 3000);
    }
}

function createDocumentPreview(docData, index) {
    const preview = document.createElement('div');
    preview.className = 'document-preview';
    preview.dataset.index = index;
    
    const icon = document.createElement('span');
    icon.className = 'doc-icon';
    icon.textContent = getFileIcon(docData.fileName);
    
    const info = document.createElement('div');
    info.className = 'doc-info';
    
    const name = document.createElement('div');
    name.className = 'doc-name';
    name.textContent = docData.fileName;
    name.title = docData.fileName;
    
    const size = document.createElement('div');
    size.className = 'doc-size';
    size.textContent = `${(docData.size / 1024).toFixed(1)}KB`;
    
    info.appendChild(name);
    info.appendChild(size);
    
    const removeBtn = document.createElement('button');
    removeBtn.className = 'remove-btn';
    removeBtn.innerHTML = '×';
    removeBtn.title = 'Remove document';
    removeBtn.onclick = () => removeDocument(index);
    
    preview.appendChild(icon);
    preview.appendChild(info);
    preview.appendChild(removeBtn);
    documentPreviews.appendChild(preview);
}

function removeDocument(index) {
    selectedDocuments.splice(index, 1);
    
    // Rebuild all previews with correct indices
    documentPreviews.innerHTML = '';
    selectedDocuments.forEach((docData, newIndex) => {
        createDocumentPreview(docData, newIndex);
    });
    
    updateDocumentAreaVisibility();
    logger.info(`Removed document at index ${index}`);
}

function updateDocumentAreaVisibility() {
    const hasDocuments = selectedDocuments.length > 0;
    documentPreviews.style.display = hasDocuments ? 'flex' : 'none';
    
    // Update the main visibility function to handle both images and documents
    updateImageAreaVisibility();
}

function getSelectedDocuments() {
    return selectedDocuments;
}

function clearSelectedDocuments() {
    selectedDocuments = [];
    documentPreviews.innerHTML = '';
    updateDocumentAreaVisibility();
}