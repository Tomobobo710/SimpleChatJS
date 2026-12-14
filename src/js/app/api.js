// API layer - handles all backend communication

const API_BASE = window.location.origin;

// Turn data functions keyed on turn_id for sibling safety.
async function saveTurnData(chatId, turnId, data) {
    try {
        const response = await fetch(`${API_BASE}/api/chat/${chatId}/turns/${turnId}`, {
            method: "POST",
            headers: {
                "Content-Type": "application/json"
            },
            body: JSON.stringify({ data })
        });

        if (!response.ok) {
            throw new Error(`HTTP ${response.status}: ${response.statusText}`);
        }

        return await response.json();
    } catch (error) {
        logger.error("Error saving turn data:", error);
        throw error;
    }
}

// Initiate a request without awaiting the response (returns controller and requestId).
// Request omits `message` — the backend builds the messages array from DB history only.
function initiateMessageRequest(
    enabledToolsData = null,
    requestId = null,
    parentTurnId = null,
    turnId = null,
    historyAnchorTurnId = null
) {
    try {
        // Require a requestId; missing requestId is a programmer error.
        if (!requestId) {
            throw new Error("initiateMessageRequest: requestId is required");
        }
        const generatedRequestId = requestId;

        const requestBody = {
            chat_id: currentChatId,
            enabled_tools: enabledToolsData,
            request_id: generatedRequestId,
            parent_turn_id: parentTurnId,
            turn_id: turnId,
            history_anchor_turn_id: historyAnchorTurnId,
            effort: window.getPromptEffort ? window.getPromptEffort() : 'default'
        };

        // Create abort controller for this request
        const abortController = new AbortController();
        currentAbortController = abortController;
        currentRequestId = generatedRequestId;

        // Log request size for debugging
        const requestBodyString = JSON.stringify(requestBody);
        const requestSizeMB = (requestBodyString.length / 1024 / 1024).toFixed(2);
        logger.debug(`[API] Request size: ${requestSizeMB}MB`);

        if (requestSizeMB > 50) {
            logger.warn(`[API] Large request detected: ${requestSizeMB}MB - this may cause "headers too big" errors`);
            showError(`Warning: Large request (${requestSizeMB}MB) may fail. Consider reducing image sizes.`);
        }

        if (requestSizeMB > 100) {
            throw new Error(`Request too large (${requestSizeMB}MB). Please reduce image sizes or remove some images.`);
        }

        // Start the request but don't await it
        const fetchPromise = fetch(`${API_BASE}/api/chat`, {
            method: "POST",
            headers: {
                "Content-Type": "application/json"
            },
            body: requestBodyString,
            signal: abortController.signal
        });

        logger.debug("[API] Initiated message request with requestId:", generatedRequestId);

        // Return the information needed to track and await this request
        return {
            requestId: generatedRequestId,
            controller: abortController,
            fetchPromise: fetchPromise
        };
    } catch (error) {
        logger.error("[API] Error initiating message request:", error);
        throw error;
    }
}

// Tool state management
let cachedEnabledTools = null;

function loadEnabledTools() {
    // Return cached tools or default empty object
    return cachedEnabledTools || {};
}

async function loadEnabledToolsFromBackend() {
    try {
        const response = await fetch(`${window.location.origin}/api/enabled-tools`);
        if (response.ok) {
            cachedEnabledTools = await response.json();
            logger.info("Loaded enabled tools from file storage");
        } else {
            cachedEnabledTools = {};
        }
        return cachedEnabledTools;
    } catch (error) {
        logger.warn("Failed to load enabled tools from backend:", error);
        cachedEnabledTools = {};
        return {};
    }
}

async function saveEnabledToolsToBackend(enabledTools) {
    try {
        const response = await fetch(`${window.location.origin}/api/enabled-tools`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(enabledTools)
        });

        if (!response.ok) {
            throw new Error(`HTTP ${response.status}: ${response.statusText}`);
        }

        logger.info("Saved enabled tools to file storage");
    } catch (error) {
        logger.warn("Failed to save enabled tools to backend:", error);
    }
}

function isToolEnabled(serverName, toolName) {
    const enabledTools = loadEnabledTools();
    const toolKey = `${serverName}.${toolName}`;
    const isEnabled = enabledTools[toolKey] === true; // Default to disabled

    return isEnabled;
}

function setToolEnabled(serverName, toolName, enabled) {
    const enabledTools = loadEnabledTools();
    const toolKey = `${serverName}.${toolName}`;

    if (enabled) {
        enabledTools[toolKey] = true; // Explicitly enable
    } else {
        delete enabledTools[toolKey]; // Remove from storage (default is disabled)
    }

    cachedEnabledTools = enabledTools;
}

function getEnabledToolsForServer(serverName, allTools) {
    return allTools.filter((tool) => isToolEnabled(serverName, tool));
}

// SimpleTools config
async function loadSimpleToolsConfig() {
    try {
        const response = await fetch(`${window.location.origin}/api/simple-tools/config`);
        if (response.ok) {
            return await response.json();
        }
    } catch (error) {
        logger.warn("Failed to load SimpleTools config:", error);
    }
    return { read_file: true, write_file: true, edit_file: true, shell_run: true, output_limit_kb: 99 };
}

async function saveSimpleToolsConfig(config) {
    try {
        const response = await fetch(`${window.location.origin}/api/simple-tools/config`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(config)
        });
        return response.ok;
    } catch (error) {
        logger.warn("Failed to save SimpleTools config:", error);
        return false;
    }
}

// Background jobs config (shell_run background:true, job_list/job_output/job_kill)
async function loadBackgroundJobsConfig() {
    try {
        const response = await fetch(`${window.location.origin}/api/background-jobs/config`);
        if (response.ok) {
            return await response.json();
        }
    } catch (error) {
        logger.warn("Failed to load background jobs config:", error);
    }
    return { enabled: true, max_concurrent_jobs: 5, max_runtime_sec: 0, output_buffer_kb: 512 };
}

async function saveBackgroundJobsConfig(config) {
    try {
        const response = await fetch(`${window.location.origin}/api/background-jobs/config`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(config)
        });
        return response.ok;
    } catch (error) {
        logger.warn("Failed to save background jobs config:", error);
        return false;
    }
}

// Browser tool config (browser_open/navigate/read_page/close/click/type/
// screenshot/read_console/set_cache)
async function loadBrowserToolConfig() {
    try {
        const response = await fetch(`${window.location.origin}/api/browser-tool/config`);
        if (response.ok) {
            return await response.json();
        }
    } catch (error) {
        logger.warn("Failed to load browser tool config:", error);
    }
    return {
        enabled: true,
        max_concurrent_tabs: 3,
        default_cache_enabled: true,
        cache_control_user_locked: false,
        allow_file_protocol: true,
        allow_js_execution: true,
        allow_hard_refresh: true,
        background_throttling_disabled: true,
        screenshot_enabled: true,
        max_console_log_lines: 500,
        screenshot_max_long_edge_px: 1568,
        screenshot_max_base64_kb: 75,
        tab_width_px: 1280,
        tab_height_px: 720,
        tab_dimensions_user_locked: false
    };
}

async function saveBrowserToolConfig(config) {
    try {
        const response = await fetch(`${window.location.origin}/api/browser-tool/config`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(config)
        });
        return response.ok;
    } catch (error) {
        logger.warn("Failed to save browser tool config:", error);
        return false;
    }
}

// Shell config — reads detected + configured shell, saves the configured shell.
async function loadShellConfig() {
    try {
        const response = await fetch(`${API_BASE}/api/shell`);
        if (response.ok) {
            return await response.json();
        }
    } catch (error) {
        logger.warn("Failed to load shell config:", error);
    }
    return { shell: "auto", detected: null, available: [] };
}

async function saveShellConfig(shell) {
    try {
        const response = await fetch(`${API_BASE}/api/shell`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ shell })
        });
        if (response.ok) {
            return await response.json();
        }
    } catch (error) {
        logger.warn("Failed to save shell config:", error);
    }
    return null;
}

// Resolve the auto-detected shell name without changing the saved setting.
async function resetShell() {
    const shellConfig = await loadShellConfig();
    return shellConfig.detected?.name || "bash";
}


// Get the project path for a chat (if project-scoped).
// Returns { projectId, projectPath } or null on failure.
async function getChatProjectPath(chatId) {
    try {
        const response = await fetch(`${API_BASE}/api/chat/${chatId}/project`);
        if (response.ok) {
            const data = await response.json();
            return data.projectPath || null;
        }
    } catch (error) {
        logger.warn("Failed to get chat project path:", error);
    }
    return null;
}
// ===== Checkpoints (shadow-git snapshots for project-scoped chats) =====

async function fetchCheckpoints(chatId) {
    const response = await fetch(`${API_BASE}/api/chat/${chatId}/checkpoints`);
    if (!response.ok) throw new Error(`HTTP ${response.status}: ${response.statusText}`);
    const data = await response.json();
    return data.checkpoints || [];
}

async function restoreCheckpoint(chatId, checkpointId) {
    const response = await fetch(`${API_BASE}/api/chat/${chatId}/checkpoints/${checkpointId}/restore`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({})
    });
    if (!response.ok) {
        const err = await response.json().catch(() => ({}));
        throw new Error(err.error || `HTTP ${response.status}: ${response.statusText}`);
    }
    return await response.json();
}

async function loadCheckpointConfig() {
    try {
        const response = await fetch(`${window.location.origin}/api/checkpoint-config`);
        if (response.ok) {
            return await response.json();
        }
    } catch (error) {
        logger.warn("Failed to load checkpoint config:", error);
    }
    return {
        enabled: false,
        warningAccepted: false,
        excludePatterns: ['node_modules/', '.git/', 'dist/', 'build/', '.venv/', '__pycache__/', 'target/', '*.log'],
        gitAvailable: true
    };
}

async function saveCheckpointConfig(config) {
    try {
        const response = await fetch(`${window.location.origin}/api/checkpoint-config`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(config)
        });
        return response.ok;
    } catch (error) {
        logger.warn("Failed to save checkpoint config:", error);
        return false;
    }
}

// Compact a chat's context (summarize-only). anchorTurnId restricts to the active
// branch lineage (pass the terminal turn). Keep-mode/budget + estimation knobs live in
// the settings profile (read server-side). Returns { success, record } or
// { success:false, reason }.
// The tools and effort a chat turn goes out with; a summary request must match them.
function chatShape() {
    return { enabled_tools: loadEnabledTools(), effort: window.getPromptEffort ? window.getPromptEffort() : 'default' };
}

async function compactChatContext(chatId, { anchorTurnId = null, requestId = null, promptOverride = null } = {}) {
    const response = await fetch(`${API_BASE}/api/chat/compact`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
            chat_id: chatId,
            anchor_turn_id: anchorTurnId,
            request_id: requestId,
            prompt_override: promptOverride,
            ...chatShape(),
        }),
    });
    if (!response.ok) {
        let msg = `HTTP ${response.status}`;
        try { const j = await response.json(); msg = j.error || msg; } catch (_) {}
        throw new Error(msg);
    }
    return await response.json();
}

// Retry a compaction RESPONSE: regenerate the summary under an existing request turn.
// Returns { success, record } or { success:false, reason }.
async function retryCompactionResponse(chatId, { requestTurnId, requestId = null } = {}) {
    const response = await fetch(`${API_BASE}/api/chat/compact/retry-response`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ chat_id: chatId, request_turn_id: requestTurnId, request_id: requestId, ...chatShape() }),
    });
    if (!response.ok) {
        let msg = `HTTP ${response.status}`;
        try { const j = await response.json(); msg = j.error || msg; } catch (_) {}
        throw new Error(msg);
    }
    return await response.json();
}

// Stream response reader
async function* streamResponse(response) {
    const reader = response.body.getReader();
    const decoder = new TextDecoder();

    try {
        while (true) {
            const { done, value } = await reader.read();
            if (done) break;

            const chunk = decoder.decode(value, { stream: true });
            yield chunk;
        }
    } catch (error) {
        if (error.name === "AbortError") {
            logger.info("Stream aborted by user");
            throw error; // Re-throw AbortError so it reaches the chat handler
        }
        throw error; // Re-throw other errors
    } finally {
        reader.releaseLock();
        // Clean up abort controller when streaming is done
        if (currentAbortController) {
            currentAbortController = null;
        }
        if (currentRequestId) {
            currentRequestId = null;
        }
    }
}

// Parse structured SSE events from response
async function* streamSSEEvents(response) {
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';

    try {
        while (true) {
            const { done, value } = await reader.read();
            if (done) break;

            buffer += decoder.decode(value, { stream: true });

            // Process complete events (terminated by blank line)
            const events = buffer.split('\n\n');
            
            // Keep the last incomplete event in buffer
            buffer = events.pop() || '';

            for (const eventText of events) {
                if (!eventText.trim()) continue;
                
                const lines = eventText.split('\n');
                let eventType = null;
                let eventData = [];

                for (const line of lines) {
                    if (line.startsWith('event: ')) {
                        eventType = line.slice(7).trim();
                    } else if (line.startsWith('data: ')) {
                        eventData.push(line.slice(6));
                    }
                }

                // Yield complete event
                if (eventType && eventData.length > 0) {
                    try {
                        const jsonStr = eventData.join('\n');
                        yield {
                            type: eventType,
                            data: JSON.parse(jsonStr)
                        };
                    } catch (e) {
                        logger.error('Failed to parse SSE event:', { eventType, data: eventData.join('\n'), error: e.message });
                    }
                }
            }
        }

        // Process remaining buffer
        if (buffer.trim()) {
            const lines = buffer.split('\n');
            let eventType = null;
            let eventData = [];

            for (const line of lines) {
                if (line.startsWith('event: ')) {
                    eventType = line.slice(7).trim();
                } else if (line.startsWith('data: ')) {
                    eventData.push(line.slice(6));
                }
            }

            // Yield final event if we have one
            if (eventType && eventData.length > 0) {
                try {
                    const jsonStr = eventData.join('\n');
                    yield {
                        type: eventType,
                        data: JSON.parse(jsonStr)
                    };
                } catch (e) {
                    logger.error('Failed to parse final SSE event:', { eventType, data: eventData.join('\n'), error: e.message });
                }
            }
        }
    } catch (error) {
        if (error.name === "AbortError") {
            logger.info("Stream aborted by user");
            throw error;
        }
        throw error;
    } finally {
        reader.releaseLock();
        if (currentAbortController) {
            currentAbortController = null;
        }
        if (currentRequestId) {
            currentRequestId = null;
        }
    }
}

// Get chat history
async function getChatHistory(chatId = null) {
    try {
        const url = chatId
            ? `${API_BASE}/api/chat/${chatId}/history`
            : `${API_BASE}/api/chat/${currentChatId}/history`;
        const response = await fetch(url);

        if (!response.ok) {
            throw new Error(`HTTP ${response.status}: ${response.statusText}`);
        }

        return await response.json();
    } catch (error) {
        logger.error("Error getting chat history:", error, true);
        throw error;
    }
}

// Fetch the FULL debug payload for a single turn (on demand, when its debug panel
// is opened). History responses only carry a lightweight `debug` summary.
async function getTurnDebug(chatId, turnId) {
    try {
        const response = await fetch(`${API_BASE}/api/chat/${chatId}/turn/${turnId}/debug`);
        if (!response.ok) {
            throw new Error(`HTTP ${response.status}: ${response.statusText}`);
        }
        return await response.json();
    } catch (error) {
        logger.error("Error getting turn debug data:", error, true);
        throw error;
    }
}

// Save (or clear) a chat's unsent-message draft
async function saveChatDraft(chatId, draft) {
    try {
        const response = await fetch(`${API_BASE}/api/chat/${chatId}/draft`, {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ draft })
        });
        if (!response.ok) {
            throw new Error(`HTTP ${response.status}: ${response.statusText}`);
        }
        return await response.json();
    } catch (error) {
        logger.error("Error saving chat draft:", error, true);
        throw error;
    }
}

// Get available MCP servers status
async function getMCPStatus() {
    try {
        const response = await fetch(`${API_BASE}/api/mcp/status`);

        if (!response.ok) {
            throw new Error(`HTTP ${response.status}: ${response.statusText}`);
        }

        return await response.json();
    } catch (error) {
        logger.error("Error getting MCP status:", error, true);
        throw error;
    }
}

// Connect to MCP servers
async function connectToMCPServers() {
    try {
        const response = await fetch(`${API_BASE}/api/mcp/connect`, {
            method: "POST",
            headers: {
                "Content-Type": "application/json"
            }
        });

        const result = await response.json();

        if (!response.ok) {
            throw new Error(result.error || `HTTP ${response.status}: ${response.statusText}`);
        }

        return result;
    } catch (error) {
        logger.error("Error connecting to MCP servers:", error, true);
        throw error;
    }
}

// Disconnect from MCP servers
async function disconnectFromMCPServers() {
    try {
        const response = await fetch(`${API_BASE}/api/mcp/disconnect`, {
            method: "POST",
            headers: {
                "Content-Type": "application/json"
            }
        });

        if (!response.ok) {
            throw new Error(`HTTP ${response.status}: ${response.statusText}`);
        }

        return await response.json();
    } catch (error) {
        logger.error("Error disconnecting from MCP servers:", error, true);
        throw error;
    }
}

// Save settings to backend
async function saveSettingsToBackend(settings) {
    try {
        const response = await fetch(`${API_BASE}/api/settings`, {
            method: "POST",
            headers: {
                "Content-Type": "application/json"
            },
            body: JSON.stringify(settings)
        });

        if (!response.ok) {
            throw new Error(`HTTP ${response.status}: ${response.statusText}`);
        }

        return await response.json();
    } catch (error) {
        logger.error("Error saving settings:", error, true);
        throw error;
    }
}

// Load settings from backend
async function loadSettingsFromBackend() {
    try {
        const response = await fetch(`${API_BASE}/api/settings`);

        if (!response.ok) {
            throw new Error(`HTTP ${response.status}: ${response.statusText}`);
        }

        return await response.json();
    } catch (error) {
        logger.warn("Error loading settings from backend:", error, true);
        // Return local settings as fallback
        return loadSettings();
    }
}

// Create new chat
function createNewChat() {
    currentChatId = generateId();
    logger.info(`Created new chat: ${currentChatId}`);
    return currentChatId;
}
// Update chat title in database
async function updateChatTitleInDatabase(chatId, title) {
    try {
        // We'll use a PATCH request to partially update the chat record
        const response = await fetch(`${API_BASE}/api/chat/${chatId}/title`, {
            method: "PATCH",
            headers: {
                "Content-Type": "application/json"
            },
            body: JSON.stringify({
                title: title
            })
        });

        if (!response.ok) {
            throw new Error(`HTTP ${response.status}: ${response.statusText}`);
        }

        return await response.json();
    } catch (error) {
        logger.error("Error updating chat title in database:", error, true);
        throw error;
    }
}

// Create new chat in database
async function createNewChatInDatabase(chatId, title = "New Chat", projectId = null) {
    try {
        const body = { chat_id: chatId, title: title };
        if (projectId) {
            body.project_id = projectId;
        }
        const response = await fetch(`${API_BASE}/api/chats`, {
            method: "POST",
            headers: {
                "Content-Type": "application/json"
            },
            body: JSON.stringify(body)
        });

        if (!response.ok) {
            throw new Error(`HTTP ${response.status}: ${response.statusText}`);
        }

        return await response.json();
    } catch (error) {
        logger.error("Error creating chat in database:", error, true);
        throw error;
    }
}

// Save complete message using unified approach
async function saveCompleteMessage(chatId, messageData, turnInfo = null) {
    try {
        const requestData = {
            chat_id: chatId,
            role: messageData.role,
            content: messageData.content
        };

        // Add tool-specific fields if present
        if (messageData.tool_calls) requestData.tool_calls = messageData.tool_calls;
        if (messageData.tool_call_id) requestData.tool_call_id = messageData.tool_call_id;
        if (messageData.tool_name) requestData.tool_name = messageData.tool_name;
        // Add new file handling fields if present
        if (messageData.original_content !== undefined) requestData.original_content = messageData.original_content;
        if (messageData.file_metadata !== undefined) requestData.file_metadata = messageData.file_metadata;
        if (messageData.turn_type) requestData.turn_type = messageData.turn_type;
        if (messageData.error_state) requestData.error_state = messageData.error_state;
        if (turnInfo?.turn_id) requestData.turn_id = turnInfo.turn_id;
        if (turnInfo?.parent_turn_id !== undefined) requestData.parent_turn_id = turnInfo.parent_turn_id;

        const response = await fetch(`${API_BASE}/api/message`, {
            method: "POST",
            headers: {
                "Content-Type": "application/json"
            },
            body: JSON.stringify(requestData)
        });

        if (!response.ok) {
            throw new Error(`HTTP ${response.status}: ${response.statusText}`);
        }

        return await response.json();
    } catch (error) {
        logger.error("Error saving complete message:", error, true);
        throw error;
    }
}

// MCP Config management
async function loadMCPConfig() {
    try {
        const response = await fetch(`${API_BASE}/api/mcp/config`);

        if (!response.ok) {
            throw new Error(`HTTP ${response.status}: ${response.statusText}`);
        }

        return await response.text(); // Return as text to preserve formatting
    } catch (error) {
        logger.error("Error loading MCP config:", error, true);
        throw error;
    }
}

async function saveMCPConfig(configText) {
    try {
        // Parse to validate JSON format
        JSON.parse(configText);

        // Send the config as a string (not parsed object)
        const response = await fetch(`${API_BASE}/api/mcp/config`, {
            method: "POST",
            headers: {
                "Content-Type": "application/json"
            },
            body: JSON.stringify({ config: configText })
        });

        if (!response.ok) {
            throw new Error(`HTTP ${response.status}: ${response.statusText}`);
        }

        return await response.json();
    } catch (error) {
        logger.error("Error saving MCP config:", error, true);
        throw error;
    }
}

// Load persisted branch navigation selections for a chat. Returns a
// { parentKey: selectedTurnId } map, or {} if none.
async function loadBranchSelections(chatId) {
    try {
        const response = await fetch(`${API_BASE}/api/chat/${chatId}/branch-selections`);

        if (!response.ok) {
            throw new Error(`HTTP ${response.status}: ${response.statusText}`);
        }

        return await response.json();
    } catch (error) {
        logger.error(`Error loading branch selections for chat ${chatId}:`, error);
        throw error;
    }
}

// Save the full per-chat branch navigation map. Caller filters to
// current chat keys. Throws on failure.
async function saveBranchSelections(chatId, selections) {
    try {
        const response = await fetch(`${API_BASE}/api/chat/${chatId}/branch-selections`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ selections })
        });

        if (!response.ok) {
            throw new Error(`HTTP ${response.status}: ${response.statusText}`);
        }

        return await response.json();
    } catch (error) {
        logger.error(`Error saving branch selections for chat ${chatId}:`, error);
        throw error;
    }
}

// Get messages for a specific turn by turn_id
async function getTurnMessages(chatId, turnId) {
    try {
        const response = await fetch(`${API_BASE}/api/chat/${chatId}/turn/${turnId}`);

        if (!response.ok) {
            throw new Error(`HTTP ${response.status}: ${response.statusText}`);
        }

        return await response.json();
    } catch (error) {
        logger.error("Error getting turn messages:", error);
        throw error;
    }
}
// Edit all messages in a turn — accepts an array of edits for every message in the turn.
// The messageId is any message in the turn (used only to find the turn_id).
async function editMessage(messageId, allMessageEdits) {
    try {
        const requestData = { all_message_edits: allMessageEdits };

        const response = await fetch(`${API_BASE}/api/message/${messageId}`, {
            method: "PATCH",
            headers: {
                "Content-Type": "application/json"
            },
            body: JSON.stringify(requestData)
        });

        if (!response.ok) {
            throw new Error(`HTTP ${response.status}: ${response.statusText}`);
        }

        return await response.json();
    } catch (error) {
        logger.error("Error editing message:", error);
        throw error;
    }
}

// Ask an in-flight request to end at its next message boundary (steering).
// Fire-and-forget: if it fails, the steer still drains at the terminal `done`.
async function requestSteerBreak(requestId) {
    if (!requestId) return;
    try {
        await fetch(`${API_BASE}/api/chat/steer/${requestId}`, { method: "POST" });
    } catch (error) {
        logger.warn("[STEER] Failed to signal steer break:", error);
    }
}

// Get message by ID
async function getMessage(messageId) {
    try {
        const response = await fetch(`${API_BASE}/api/message/${messageId}`);

        if (!response.ok) {
            throw new Error(`HTTP ${response.status}: ${response.statusText}`);
        }

        return await response.json();
    } catch (error) {
        logger.error("Error getting message:", error);
        throw error;
    }
}

// ===== PROJECT API =====

// Load all projects
async function loadProjects() {
    try {
        const response = await fetch(`${API_BASE}/api/projects`);
        if (!response.ok) {
            throw new Error(`HTTP ${response.status}: ${response.statusText}`);
        }
        return await response.json();
    } catch (error) {
        logger.error("Error loading projects:", error);
        throw error;
    }
}

// Create a new project
async function createProject(name, path) {
    try {
        const response = await fetch(`${API_BASE}/api/projects`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ name, path })
        });
        if (!response.ok) {
            throw new Error(`HTTP ${response.status}: ${response.statusText}`);
        }
        return await response.json();
    } catch (error) {
        logger.error("Error creating project:", error);
        throw error;
    }
}

// Delete a project
async function deleteProject(projectId) {
    try {
        const response = await fetch(`${API_BASE}/api/projects/${projectId}`, {
            method: "DELETE"
        });
        if (!response.ok) {
            throw new Error(`HTTP ${response.status}: ${response.statusText}`);
        }
        return await response.json();
    } catch (error) {
        logger.error("Error deleting project:", error);
        throw error;
    }
}
