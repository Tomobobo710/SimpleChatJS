// Chat Manager - Chat list management, switching, and history

// Sidebar and project state (shared with main.js)
window.sidebarView = "chat";
window.currentProjectId = null;
window.projects = [];

// Turn navigation state: maps `${chatId}::${parentTurnId}` → selected sibling
// turn_id. Scoped per-chat.
let selectedSiblings = {};

// Utility function to safely extract text content from multimodal or string content
function getTextContent(content) {
    if (typeof content === "string") {
        // Check if it's a JSON string that needs parsing
        if (content.startsWith("[") || content.startsWith("{")) {
            try {
                const parsed = JSON.parse(content);
                return getTextContent(parsed); // Recursively process parsed content
            } catch (e) {
                // If parsing fails, return the string as-is
                return content;
            }
        }
        return content;
    }
    if (Array.isArray(content)) {
        // Extract text from multimodal array
        const textPart = content.find((part) => part.type === "text");
        const filesPart = content.find((part) => part.type === "files");
        const imageParts = content.filter((part) => part.type === "image");

        // Priority: text content first
        if (textPart && textPart.text) {
            // If there's text plus other content, show text with indicators
            const extras = [];
            if (filesPart && filesPart.files && filesPart.files.length > 0) {
                if (filesPart.files.length === 1) {
                    const file = filesPart.files[0];
                    const fileName = file.fileName || file.name || file.originalName || "Unknown file";
                    extras.push(`[File] ${fileName}`);
                } else {
                    extras.push(`[${filesPart.files.length} files]`);
                }
            }
            if (imageParts.length > 0) {
                if (imageParts.length === 1) {
                    extras.push("[Image]");
                } else {
                    extras.push(`[${imageParts.length} images]`);
                }
            }

            if (extras.length > 0) {
                return `${textPart.text} + ${extras.join(" + ")}`;
            }
            return textPart.text;
        }
        // No text content, show files/images only
        else {
            const parts = [];
            if (filesPart && filesPart.files && filesPart.files.length > 0) {
                if (filesPart.files.length === 1) {
                    const file = filesPart.files[0];
                    const fileName = file.fileName || file.name || file.originalName || "Unknown file";
                    parts.push(`[File] ${fileName}`);
                } else {
                    parts.push(`[${filesPart.files.length} files]`);
                }
            }
            if (imageParts.length > 0) {
                if (imageParts.length === 1) {
                    parts.push("[Image]");
                } else {
                    parts.push(`[${imageParts.length} images]`);
                }
            }
            if (parts.length > 0) {
                return parts.join(" + ");
            } else {
                return "[Multimodal content]";
            }
        }
    }
    // Handle any other data types gracefully
    if (typeof content === "object" && content !== null) {
        // Try to extract something meaningful from unknown objects
        if (content.type) {
            return `[${content.type}]`;
        }
        if (content.name || content.fileName) {
            return `[File] ${content.name || content.fileName}`;
        }
        if (Array.isArray(content)) {
            return content.map((item) => getTextContent(item)).join(" + ");
        }
        return "[Content]";
    }
    const result = String(content || "");
    // Prevent [object Object] from ever appearing
    if (result === "[object Object]") {
        return "[Content]";
    }
    return result;
}

// Utility function to get preview text with length limit
function getPreviewText(content, maxLength = 50) {
    const textContent = getTextContent(content);
    if (textContent.length > maxLength) {
        return textContent.substring(0, maxLength) + "...";
    }
    return textContent;
}

// Load chat list from backend
async function loadChatList() {
    try {
        const url = window.sidebarView === "chat" ? `${API_BASE}/api/chats?freeform=true` : `${API_BASE}/api/chats`;
        const response = await fetch(url);
        if (!response.ok) {
            throw new Error(`HTTP ${response.status}: ${response.statusText}`);
        }

        const chats = await response.json();

        // Clear existing list
        chatList.innerHTML = "";

        if (chats.length === 0) {
            // No existing chats, create an initial one
            currentChatId = generateId();
            try {
                await createNewChatInDatabase(
                    currentChatId,
                    "New Chat",
                    sidebarView === "code" && currentProjectId ? currentProjectId : null
                );
                addChatToList(currentChatId, "New Chat", "", new Date()); // This is already local time
                selectChat(currentChatId);
                updateChatTitle("New Chat");
                chatInfo.textContent = `Chat ID: ${currentChatId}`;
                if (typeof ChatCheckpoints !== "undefined") {
                    ChatCheckpoints.onChatLoaded(currentChatId).catch(() => {});
                }
            } catch (error) {
                logger.error("Failed to create initial chat:", error, true);
                chatList.innerHTML =
                    '<div class="sidebar-empty">Error creating initial chat.</div>';
            }
            return;
        }

        // Add each chat to the list (backend returns newest-first, so append to maintain order)
        chats.forEach((chat) => {
            addChatToListAtEnd(chat.chat_id, chat.title, chat.last_message, new Date(chat.last_updated));
        });

        // Restore last active chat, falling back to most recent
        if (chats.length > 0) {
            let targetId = chats[0].chat_id;
            try {
                const uiState = await fetch(`${API_BASE}/api/ui-state`).then(r => r.json());
                if (uiState.last_chat_id && chats.some(c => c.chat_id === uiState.last_chat_id)) {
                    targetId = uiState.last_chat_id;
                }
            } catch {}
            currentChatId = targetId;
            selectChat(currentChatId);
            // Checkpoint data must be indexed BEFORE history renders — see the
            // matching comment in switchToChat for why.
            if (typeof ChatCheckpoints !== "undefined") {
                await ChatCheckpoints.onChatLoaded(currentChatId).catch(() => {});
            }
            // Reconnect after the history renders so an in-flight live turn re-attaches
            // (switchToChat does this; the restore path must too).
            await loadChatHistory(currentChatId);
            restoreDraftForCurrentChat();
            streamManager.reconnectStreaming(currentChatId);
        }
        streamManager.reapplyIndicators();
    } catch (error) {
        logger.error("Error loading chat list:", error, true);
        chatList.innerHTML =
            '<div class="sidebar-empty">No chats available.</div>';
    }
}

// Add chat to the sidebar list
// Helper function to format date/time smartly
function formatChatDateTime(date) {
    const now = new Date();
    const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const yesterday = new Date(today.getTime() - 24 * 60 * 60 * 1000);
    const chatDate = new Date(date.getFullYear(), date.getMonth(), date.getDate());

    const timeStr = date.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });

    if (chatDate.getTime() === today.getTime()) {
        return `Today ${timeStr}`;
    } else if (chatDate.getTime() === yesterday.getTime()) {
        return `Yesterday ${timeStr}`;
    } else {
        const dateStr = date.toLocaleDateString("en-US", {
            month: "numeric",
            day: "numeric",
            year: "numeric"
        });
        return `${dateStr} ${timeStr}`;
    }
}

function createChatItemElement(chatId, title, lastMessage, lastUpdated) {
    const chatItem = document.createElement("div");
    chatItem.className = "chat-item";
    chatItem.dataset.chatId = chatId;

    const dateTimeStr = formatChatDateTime(lastUpdated);

    chatItem.innerHTML = `
        <div class="chat-item-header">
            <div class="chat-item-datetime">${dateTimeStr}</div>
            <button class="chat-delete-btn" title="Delete chat"><span class="x-icon"></span></button>
        </div>
        <div class="chat-item-content">
            <div class="chat-item-title">${escapeHtml(title)}</div>
            <div class="chat-item-preview">${escapeHtml(getPreviewText(lastMessage, 50))}</div>
        </div>
    `;

    const chatContent = chatItem.querySelector(".chat-item-content");
    chatContent.addEventListener("click", () => {
        switchToChat(chatId);
    });

    chatItem.addEventListener("click", (e) => {
        if (!e.target.closest(".chat-item-header")) {
            switchToChat(chatId);
        }
    });

    const deleteBtn = chatItem.querySelector(".chat-delete-btn");
    deleteBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        handleDeleteChat(chatId, title);
    });

    return chatItem;
}

function addChatToList(chatId, title, lastMessage, lastUpdated) {
    const chatItem = createChatItemElement(chatId, title, lastMessage, lastUpdated);
    chatList.insertBefore(chatItem, chatList.firstChild);
}

function addChatToListAtEnd(chatId, title, lastMessage, lastUpdated) {
    const chatItem = createChatItemElement(chatId, title, lastMessage, lastUpdated);
    chatList.appendChild(chatItem);
}

// Handle chat deletion with confirmation
async function handleDeleteChat(chatId, title) {
    // Use custom confirm instead of browser popup
    showCustomConfirm(
        `Delete chat "${title}"?\n\nThis will permanently delete all messages in this chat.`,
        async () => {
            await performChatDeletion(chatId, title);
        }
    );
}

// Perform the actual chat deletion
async function performChatDeletion(chatId, title) {
    try {
        const response = await fetch(`${API_BASE}/api/chat/${chatId}`, {
            method: "DELETE"
        });

        if (!response.ok) {
            throw new Error(`HTTP ${response.status}: ${response.statusText}`);
        }

        const chatItem = document.querySelector(`[data-chat-id="${chatId}"]`);
        if (chatItem) {
            chatItem.remove();
        }

        if (currentChatId === chatId) {
            const remainingChats = document.querySelectorAll(".chat-item");
            if (remainingChats.length > 0) {
                const firstChatId = remainingChats[0].dataset.chatId;
                await switchToChat(firstChatId);
            } else {
                turnsContainer.innerHTML = "";
                updateChatTitle("No chats yet");
                chatInfo.textContent = "";
                if (window.currentProjectId) {
                    await loadProjectChats(window.currentProjectId);
                } else {
                    await loadChatList();
                }
            }
        }

        logger.info("Chat deleted successfully:", chatId);
    } catch (error) {
        logger.error("Failed to delete chat:", error, true);
        showError(`Failed to delete chat: ${error.message}`);
    }
}

// Select a chat in the UI
function selectChat(chatId) {
    // Remove active class from all chat items
    document.querySelectorAll(".chat-item").forEach((item) => {
        item.classList.remove("active");
    });

    // Add active class to selected chat
    const selectedItem = document.querySelector(`[data-chat-id="${chatId}"]`);
    if (selectedItem) {
        selectedItem.classList.add("active");
    }
}

// Switch to a different chat
async function switchToChat(chatId) {
    if (chatId === currentChatId) return;

    saveDraftForCurrentChat();
    currentChatId = chatId;
    selectChat(chatId);
    fetch(`${API_BASE}/api/ui-state`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ last_chat_id: chatId }) });

    // Checkpoint data must be indexed BEFORE history renders — addMessageActions
    // (chatRenderer.js) reads ChatCheckpoints synchronously while building each
    // turn's action bar, so a late-populated map means every button is skipped.
    if (typeof ChatCheckpoints !== "undefined") {
        await ChatCheckpoints.onChatLoaded(chatId).catch(() => {});
    }

    // Load chat history
    await loadChatHistory(chatId);
    restoreDraftForCurrentChat();

    streamManager.reconnectStreaming(chatId);
    streamManager.refreshSendButton();

    // Focus input
    messageInput.focus();
}

// Save the message-input textarea's current text as chatId's draft (or clear it
// if empty), so it comes back when the user returns to this chat — locally right
// away, and persisted server-side so it survives an app restart.
function saveDraftForCurrentChat() {
    if (!currentChatId || !messageInput) return;
    const chatId = currentChatId;
    const text = messageInput.value;
    if (text) {
        chatDrafts.set(chatId, text);
    } else {
        chatDrafts.delete(chatId);
    }
    saveChatDraft(chatId, text).catch(() => {});
}

// Restore currentChatId's saved draft text into the message-input textarea.
function restoreDraftForCurrentChat() {
    if (!messageInput) return;
    messageInput.value = chatDrafts.get(currentChatId) || "";
}

// Group messages by turn_id into Turn instances
function groupMessagesByTurn(messages) {
    const groups = new Map();
    for (const msg of messages) {
        const key = `${msg.turn_id || "missing"}::${msg.parent_turn_id || "root"}`;
        if (!groups.has(key)) {
            groups.set(key, []);
        }
        groups.get(key).push(msg);
    }
    return Array.from(groups.entries())
        .map(([key, msgs]) => {
            const [turnId, parentTurnId] = key.split("::");
            // Identity is the turn's type. A compaction_response turn also contains
            // compaction_kept copies (same turn_id); if one of those sorts first, don't
            // let it hijack the identity — the response is identified by its summary row.
            const summaryRow = msgs.find((m) => m.turn_type === "compaction_response");
            const identity = summaryRow ? "compaction_response" : (msgs.length > 0 ? (msgs[0].turn_type || null) : null);
            return new Turn(
                msgs.map((m) => Message.fromObject(m)),
                turnId,
                parentTurnId === "root" ? null : parentTurnId,
                null,
                identity
            );
        });
}

// Check if a message has tool calls
function hasToolCalls(msg) {
    // Check if tool_calls field exists
    if (msg.tool_calls && Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) {
        return true;
    }

    // Check if content mentions tool calls (legacy format)
    if (msg.content && msg.content.includes("tool_calls")) {
        return true;
    }

    return false;
}

// Track if we're already loading to prevent concurrent calls
let isLoadingHistory = false;

// Group turns by parent (childrenByParent) and resolve the selected sibling at
// every parent key, writing defaults into selectedSiblings for unpicked parents.
// Shared by buildRenderedTurns and buildBranchMap so a reload only walks the
// turn DAG once instead of twice.
function groupTurnsByParentAndSelectSiblings(allTurns, chatId) {
    const scopeKey = (parentKey) => `${chatId}::${parentKey}`;

    // A compaction record threads inline at the tip: its parent is the branch's
    // terminal turn, and the next user turn parents onto the compaction turn. So it
    // IS a walked lineage node (excluding it would break the chain to post-compaction
    // turns). The render loop renders it as a marker instead of a normal turn.
    const childrenByParent = new Map();
    for (const turn of allTurns) {
        const parentKey = turn.parentTurnId || "root";
        if (!childrenByParent.has(parentKey)) {
            childrenByParent.set(parentKey, []);
        }
        childrenByParent.get(parentKey).push(turn);
    }

    for (const [parentKey, children] of childrenByParent) {
        const selectedTurnId = selectedSiblings[scopeKey(parentKey)] ?? null;
        const matched = selectedTurnId
            ? children.find((c) => c.turnId === selectedTurnId)
            : null;
        const chosen = matched ?? children[children.length - 1];
        selectedSiblings[scopeKey(parentKey)] = chosen.turnId;
    }

    return childrenByParent;
}

// Build rendered turn list using lineage-based filtering. Selects
// siblings per chat-scoped selections.
function buildRenderedTurns(allTurns, chatId, childrenByParent = null) {
    return walkActiveBranch(allTurns, chatId, childrenByParent);
}

// Walk the turn DAG from 'root', selecting siblings and returning
// turns in render order. Writes default selections for unpicked
// parents. Chat-scoped.
function walkActiveBranch(allTurns, chatId, childrenByParent = null) {
    childrenByParent = childrenByParent || groupTurnsByParentAndSelectSiblings(allTurns, chatId);

    const rendered = [];
    // `visited` guards against DB cycles: skip if a turn_id is revisited.
    const visited = new Set();
    const walk = (parentKey) => {
        if (visited.has(parentKey)) {
            console.warn(`[RENDER-CYCLE] Skipping parentKey="${parentKey}" — already visited. Likely a DB cycle.`);
            return;
        }
        visited.add(parentKey);

        const children = childrenByParent.get(parentKey) || [];
        if (children.length === 0) return;

        const scopeKey = `${chatId}::${parentKey}`;
        const selectedTurnId = selectedSiblings[scopeKey] ?? null;
        const matched = selectedTurnId ? children.find((child) => child.turnId === selectedTurnId) : null;
        const chosen = matched ?? children[children.length - 1];

        if (chosen) {
            rendered.push(chosen);
            if (chosen.turnId) walk(chosen.turnId);
        }
    };

    walk("root");

    return rendered;
}

// Build a Map<turnId, {siblings, currentIndex, hasPrev, hasNext, total}>
// for every turn in `allTurns` that has more than one sibling under the
// same parent. Honors `selectedSiblings` and writes default selections
// for unkeyed parents, mirroring walkActiveBranch. DOM-independent.
function buildBranchMap(allTurns, chatId, childrenByParent = null) {
    childrenByParent = childrenByParent || groupTurnsByParentAndSelectSiblings(allTurns, chatId);

    const map = new Map();
    for (const children of childrenByParent.values()) {
        if (children.length <= 1) continue;
        const siblingIds = children.map((c) => c.turnId);
        children.forEach((turn, index) => {
            if (!turn.turnId) return;
            map.set(turn.turnId, {
                siblings: siblingIds,
                currentIndex: index,
                hasPrev: index > 0,
                hasNext: index < children.length - 1,
                total: children.length
            });
        });
    }
    return map;
}

// Resolve the deepest leaf turn_id on the selected branch. Used as
// parent_turn_id for new messages. Returns null for empty chats.
// DOM-independent. Pass a pre-fetched `history` (from getChatHistory) to skip the
// fetch when the caller already has it — avoids re-fetching the whole chat twice.
async function getActiveTerminalTurnId(chatId, history = null) {
    if (!chatId) return null;
    history = history || await getChatHistory(chatId);
    if (!history?.messages || !Array.isArray(history.messages)) return null;

    if (history.messages.length === 0) return null;

    const allTurns = groupMessagesByTurn(history.messages);
    const active = walkActiveBranch(allTurns, chatId);
    if (active.length === 0) return null;
    return active[active.length - 1].turnId || null;
}

// Load chat history for a specific chat. skipBranchSelectionsReload: true when the
// caller (navigateBranch) already updated selectedSiblings in memory AND persisted
// it via saveBranchSelections moments earlier — re-fetching would just read back the
// exact same data we already have, so it's safe to skip.
// Context-usage meter under the input. The saved value comes from the server for the branch
// on screen; while a response streams, setContextMeter is fed the live counts.
let contextMeterWindow = null;

function setContextMeter(chatId, used, measured = true) {
    const meter = document.getElementById('contextMeter');
    if (!meter || chatId !== currentChatId) return;
    const fmt = n => n >= 1000 ? `${(n / 1000).toFixed(n >= 10000 ? 0 : 1)}k` : `${n}`;
    const percent = contextMeterWindow ? Math.min(100, Math.round((used / contextMeterWindow) * 100)) : null;
    const value = `${measured ? '' : '~'}${fmt(used)}`;
    meter.textContent = contextMeterWindow
        ? `${value} / ${fmt(contextMeterWindow)} · ${percent}%`
        : `${value} tokens (window unknown)`;
    meter.className = 'context-meter' + (percent >= 90 ? ' danger' : percent >= 70 ? ' warn' : '');
    meter.title = measured ? 'Context used, as reported by the model' : 'Estimate: no token count from the model yet';
    meter.hidden = false;
}
window.setContextMeter = setContextMeter;

// Fire-and-forget; never blocks rendering.
async function refreshContextMeter(chatId) {
    const meter = document.getElementById('contextMeter');
    if (!meter) return;
    if (!chatId) { meter.hidden = true; return; }
    try {
        const turnId = await getActiveTerminalTurnId(chatId);
        const res = await fetch(`${API_BASE}/api/chat/${chatId}/context-usage?turn=${encodeURIComponent(turnId || '')}`);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const u = await res.json();
        if (chatId !== currentChatId) return;
        contextMeterWindow = u.window;
        setContextMeter(chatId, u.used, u.measured);
    } catch (e) {
        logger.warn('Context meter refresh failed:', e);
        meter.hidden = true;
    }
}
window.refreshContextMeter = refreshContextMeter;

async function loadChatHistory(chatId, { skipBranchSelectionsReload = false } = {}) {
    // Set loading indicator before the guard so duplicate clicks during
    // a load show feedback.
    setLoading(true);

    if (isLoadingHistory) {
        console.warn(`[LOAD-GUARD] Already loading history, ignoring duplicate call for chatId: ${chatId}`);
        return;
    }

    isLoadingHistory = true;

    try {
        const P = window.Profiler;
        P.beginBuild();
        const histFetchStart = P.tstart();
        const history = await getChatHistory(chatId);
        P.timing('hist.fetch', P.tend(histFetchStart));

        if (!history || !history.messages || !Array.isArray(history.messages)) {
            console.error("[LOAD-HISTORY] Invalid history data received:", history);
            throw new Error("Invalid chat history data received from server");
        }

        const validMessages = history.messages.filter((msg) => {
            if (!msg || !msg.role) {
                console.warn("[LOAD-HISTORY] Skipping malformed message:", msg);
                return false;
            }
            return true;
        });

        if (validMessages.length !== history.messages.length) {
            console.warn(
                `[LOAD-HISTORY] Filtered out ${history.messages.length - validMessages.length} malformed messages`
            );
        }

        history.messages = validMessages;

        // Seed the draft cache from the server so restoreDraftForCurrentChat (called
        // right after loadChatHistory by every caller) picks up the persisted value.
        if (history.draft) {
            chatDrafts.set(chatId, history.draft);
        } else {
            chatDrafts.delete(chatId);
        }

        // Load persisted branch selections and seed the selection map, unless the
        // caller just wrote the exact same data itself (see skipBranchSelectionsReload).
        // loadBranchSelections returns scoped keys already; errors throw.
        if (!skipBranchSelectionsReload) {
            const persistedSelections = await loadBranchSelections(chatId);
            for (const [parentKey, selectedTurnId] of Object.entries(persistedSelections)) {
                selectedSiblings[parentKey] = selectedTurnId;
            }
            if (Object.keys(persistedSelections).length > 0) {
                console.log(
                    `[LOAD-HISTORY] Restored ${Object.keys(persistedSelections).length} branch selection(s) for chat ${chatId}`
                );
            }
        }

        turnsContainer.innerHTML = "";
        isUserAtBottom = true;

        const chatItem = document.querySelector(`[data-chat-id="${chatId}"]`);
        const title = chatItem ? chatItem.querySelector(".chat-item-title").textContent : "Chat";
        chatTitle.textContent = title;
        chatInfo.textContent = `Chat ID: ${chatId} | ${history.messages.length} messages`;

        window.updateChatMessageCount = () => {
            if (!currentChatId) return;
            const count = document.querySelectorAll('#messages .request-turn, #messages .response-turn').length;
            chatInfo.textContent = `Chat ID: ${currentChatId} | ${count} turns`;
        };

        logger.info("[UNIFIED-RENDERING] Loading chat history through Turn.renderable()");

        const P2 = window.Profiler;
        const histProcessStart = P2.tstart();
        const allTurns = groupMessagesByTurn(history.messages);
        const childrenByParent = groupTurnsByParentAndSelectSiblings(allTurns, chatId);
        const renderedTurns = buildRenderedTurns(allTurns, chatId, childrenByParent);
        const branchMap = buildBranchMap(allTurns, chatId, childrenByParent);
        P2.timing('hist.process', P2.tend(histProcessStart));

        // A compaction is a request/response PAIR of turns (walked inline at the tip);
        // each renders as its own dropdown turn. The response turn is self-contained —
        // its messages are the summary + copied kept-tail messages (they share its
        // turn_id, so groupMessagesByTurn folds them into this one turn) — so it needs no
        // lookup above the boundary.
        const histRenderStart = P2.tstart();
        renderedTurns.forEach((turn) => {
            P2.count('render.turns', 1);
            const turnDomStart = P2.tstart();
            if (turn.identity === "compaction_request" || turn.identity === "compaction_response") {
                chatRenderer.renderCompactionTurn(turn, false, branchMap);
                P2.timing('render.turn.dom', P2.tend(turnDomStart));
                return;
            }
            // Split the RTO parse (StreamingMessageProcessor work — the "build the user's
            // request object" step) from the DOM construction it feeds, so we can tell
            // which one blows up as the chat grows.
            const turnParseStart = P2.tstart();
            const rto = turn.renderable();
            P2.timing('turn.parse', P2.tend(turnParseStart));
            chatRenderer.renderTurn(rto, false, branchMap);
            P2.timing('render.turn.dom', P2.tend(turnDomStart));
        });
        P2.timing('hist.render', P2.tend(histRenderStart));

        window.updateChatMessageCount();
        scrollToBottom(scrollContainer);

        let nodeCount = 0;
        try { nodeCount = document.querySelectorAll('#messages .request-turn, #messages .response-turn, #messages *').length; } catch (e) { nodeCount = 0; }
        P2.endBuild({
            chatId,
            messages: history.messages.length,
            turns: renderedTurns.length,
            nodes: nodeCount
        });
    } catch (error) {
        logger.error("Error loading chat history:", error, true);
        showError(`Failed to load chat history: ${error.message}`);
    } finally {
        streamManager.refreshSendButton();
        isLoadingHistory = false;
        refreshContextMeter(chatId);
    }
}

// Update chat title
async function updateChatTitle(title) {
    // Convert objects properly using text extraction
    let cleanTitle = title;

    // If title is an object/array, extract text content
    if (typeof title === "object") {
        cleanTitle = getTextContent(title) || "New Chat";
    }

    // Fallback for invalid strings
    if (!cleanTitle || cleanTitle === "undefined" || cleanTitle === "null" || cleanTitle.includes("[object Object]")) {
        cleanTitle = "New Chat";
    }

    chatTitle.textContent = cleanTitle;

    // Update the chat item in the list too
    const chatItem = document.querySelector(`[data-chat-id="${currentChatId}"]`);
    if (chatItem) {
        const titleEl = chatItem.querySelector(".chat-item-title");
        if (titleEl) {
            titleEl.textContent = cleanTitle;

            // Update the title in the database
            try {
                await updateChatTitleInDatabase(currentChatId, cleanTitle);
            } catch (error) {
                logger.error("Error updating chat title in database:", error);
                // Continue anyway - UI is updated even if DB update fails
            }
        }
    }
}

// Update chat preview in the list
function updateChatPreview(chatId, message) {
    const chatItem = document.querySelector(`[data-chat-id="${chatId}"]`);
    if (chatItem) {
        const previewEl = chatItem.querySelector(".chat-item-preview");
        if (previewEl) {
            // Process the message through getTextContent first to handle multimodal content
            const processedText = getTextContent(message);
            previewEl.textContent = getPreviewText(processedText, 50);
        }

        // Update timestamp
        const timeEl = chatItem.querySelector(".chat-item-datetime");
        if (timeEl) {
            timeEl.textContent = formatChatDateTime(new Date());
        }

        // Keep chat in its original position (ordered by creation time)
    }
}

// ===== PROJECT MANAGEMENT =====

// Sidebar and project state (shared with main.js)
window.sidebarView = "chat";
window.currentProjectId = null;
window.projects = [];

// Get current bottom bar state
function getBottomBarState() {
    if (window.currentProjectId) {
        return "projectChat";
    }
    if (window.sidebarView === "code") {
        return "newProject";
    }
    return "newChat";
}

// Update bottom bar label based on current state
function updateBottomBar() {
    window.updateGoalButton?.();
    const bar = document.getElementById("sidebarBottomBar");
    const label = document.getElementById("bottomBarLabel");
    const backBtn = document.getElementById("bottomBarBackBtn");
    const backLabel = document.getElementById("bottomBarBackLabel");
    const state = getBottomBarState();

    if (!label) return;

    // The right-side label always describes the + button; the left-side back label +
    // arrow only appear inside a project (where + makes a new chat in that project).
    // `.compact` shrinks the labels so both fit alongside each other in that state.
    const inProject = state === "projectChat";
    if (bar) bar.classList.toggle("compact", inProject);

    switch (state) {
        case "newChat":
            label.textContent = "New Chat";
            if (backBtn) backBtn.style.display = "none";
            if (backLabel) backLabel.style.display = "none";
            break;
        case "newProject":
            label.textContent = "New Project";
            if (backBtn) backBtn.style.display = "none";
            if (backLabel) backLabel.style.display = "none";
            break;
        case "projectChat":
            label.textContent = "New Chat";
            if (backBtn) backBtn.style.display = "flex";
            if (backLabel) backLabel.style.display = "block";
            break;
    }
}

// Load projects from backend
async function loadProjects() {
    try {
        const response = await fetch(`${API_BASE}/api/projects`);
        if (!response.ok) {
            throw new Error(`HTTP ${response.status}: ${response.statusText}`);
        }
        window.projects = await response.json();
        renderProjects();
    } catch (error) {
        logger.error("Error loading projects:", error);
    }
}

// Render projects list
function renderProjects() {
    const container = document.getElementById("projectsContainer");
    if (!container) return;

    container.innerHTML = "";

    if (window.projects.length === 0) {
        container.innerHTML =
            '<div class="sidebar-empty">No projects yet.</div>';
        return;
    }

    window.projects.forEach((project) => {
        const projectItem = document.createElement("div");
        projectItem.className = "project-item";
        projectItem.dataset.projectId = project.id;
        projectItem.title = project.path; // full path on hover (the row only shows the tail)

        const projectName = project.name || project.path.split("\\").pop().split("/").pop();

        projectItem.innerHTML = `
            <div class="project-item-header">
                <div class="project-item-name">${escapeHtml(projectName)}</div>
                <button class="project-delete-btn" title="Delete project"><span class="x-icon"></span></button>
            </div>
            <div class="project-item-content">
                <div class="project-item-path">${escapeHtml(project.path)}</div>
            </div>
        `;

        // Click to open project's chat list
        projectItem.addEventListener("click", (e) => {
            if (!e.target.closest(".project-delete-btn")) {
                openProject(project.id);
            }
        });

        // Delete button
        const deleteBtn = projectItem.querySelector(".project-delete-btn");
        deleteBtn.addEventListener("click", (e) => {
            e.stopPropagation();
            handleDeleteProject(project.id, projectName);
        });

        container.appendChild(projectItem);
    });
    streamManager.reapplyIndicators();
}

// Open a project's chat list
function openProject(projectId) {
    window.currentProjectId = projectId;
    window.sidebarView = "code";
    document.querySelectorAll(".sidebar-tab-btn").forEach((btn) => {
        btn.classList.toggle("active", btn.dataset.view === "code");
    });

    const project = window.projects.find((p) => p.id === projectId);
    const projectName = project ? project.path.split("\\").pop().split("/").pop() || project.name : "Project";

    // Show project chat header
    const projectChatHeader = document.getElementById("projectChatHeader");
    const projectChatTitle = document.getElementById("projectChatTitle");
    if (projectChatHeader) projectChatHeader.style.display = "flex";
    if (projectChatTitle) projectChatTitle.textContent = projectName;

    // Show project chat list, hide projects list
    const chatList = document.getElementById("chatList");
    const projectsList = document.getElementById("projectsList");
    const chatListHeader = document.querySelector(".chat-list-header");
    if (chatList) chatList.style.display = "block";
    if (projectsList) projectsList.style.display = "none";
    // Hide chat-list-header since projectChatHeader shows the project name
    if (chatListHeader) chatListHeader.style.display = "none";

    // Load project-scoped chats
    loadProjectChats(projectId);
    fetch(`${API_BASE}/api/ui-state`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ last_project_id: projectId }) });

    // Update bottom bar
    updateBottomBar();

    logger.info(`Opened project: ${projectName} (${projectId})`);
}

// Close current project, go back to projects list
function closeProject() {
    window.currentProjectId = null;
    fetch(`${API_BASE}/api/ui-state`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ last_project_id: null, last_chat_id: null }) });

    // Hide project chat header
    const projectChatHeader = document.getElementById("projectChatHeader");
    if (projectChatHeader) projectChatHeader.style.display = "none";

    // Show projects list, hide chat list
    const chatList = document.getElementById("chatList");
    const projectsList = document.getElementById("projectsList");
    const chatListHeader = document.querySelector(".chat-list-header");
    if (chatList) chatList.style.display = "none";
    if (projectsList) projectsList.style.display = "flex";

    // Show the list-header bar over the projects list (openProject hid it for the
    // project's own name header).
    if (chatListHeader) chatListHeader.style.display = "flex";
    const sidebarListTitle = document.getElementById("sidebarListTitle");
    if (sidebarListTitle) sidebarListTitle.textContent = "Projects";

    // Re-fetch so the project just worked in re-sorts to the top by recent activity.
    loadProjects();

    // Update bottom bar
    updateBottomBar();

    logger.info("Closed project, showing projects list");
}

// Load chats for a specific project
async function loadProjectChats(projectId) {
    try {
        const response = await fetch(`${API_BASE}/api/chats?project_id=${projectId}`);
        if (!response.ok) {
            throw new Error(`HTTP ${response.status}: ${response.statusText}`);
        }

        const chats = await response.json();

        const chatList = document.getElementById("chatList");
        chatList.innerHTML = "";

        if (chats.length === 0) {
            currentChatId = generateId();
            try {
                await createNewChatInDatabase(currentChatId, "New Chat", projectId);
                addChatToList(currentChatId, "New Chat", "", new Date());
                selectChat(currentChatId);
                updateChatTitle("New Chat");
                chatInfo.textContent = `Chat ID: ${currentChatId}`;
                turnsContainer.innerHTML = "";
                if (typeof ChatCheckpoints !== "undefined") {
                    ChatCheckpoints.onChatLoaded(currentChatId).catch(() => {});
                }
            } catch (error) {
                logger.error("Failed to create initial project chat:", error, true);
                chatList.innerHTML =
                    '<div class="sidebar-empty">Error creating initial chat.</div>';
            }
            return;
        }

        chats.forEach((chat) => {
            addChatToListAtEnd(chat.chat_id, chat.title, chat.last_message, new Date(chat.last_updated));
        });

        let targetId = chats[0].chat_id;
        try {
            const uiState = await fetch(`${API_BASE}/api/ui-state`).then(r => r.json());
            if (uiState.last_chat_id && chats.some(c => c.chat_id === uiState.last_chat_id)) {
                targetId = uiState.last_chat_id;
            }
        } catch {}
        currentChatId = targetId;
        selectChat(currentChatId);
        // Checkpoint data must be indexed BEFORE history renders — see the
        // matching comment in switchToChat for why.
        if (typeof ChatCheckpoints !== "undefined") {
            await ChatCheckpoints.onChatLoaded(currentChatId).catch(() => {});
        }
        // Reconnect after the history renders so an in-flight live turn re-attaches
        // (switchToChat does this; the restore path must too).
        await loadChatHistory(currentChatId);
        restoreDraftForCurrentChat();
        streamManager.reconnectStreaming(currentChatId);

        streamManager.reapplyIndicators();
    } catch (error) {
        logger.error("Error loading project chats:", error);
        const chatList = document.getElementById("chatList");
        chatList.innerHTML =
            '<div class="sidebar-empty">Error loading chats.</div>';
    }
}

// Handle bottom bar plus button action
async function handleBottomBarPlus() {
    const state = getBottomBarState();

    switch (state) {
        case "newChat":
            await handleNewChat();
            break;
        case "newProject":
            await handleNewProject();
            break;
        case "projectChat":
            await handleNewChat();
            break;
    }
}

// Handle new chat creation (with project context)
async function handleNewChat() {
    try {
        saveDraftForCurrentChat();
        const chatId = generateId();

        await createNewChatInDatabase(chatId, "New Chat", window.currentProjectId);

        currentChatId = chatId;
        restoreDraftForCurrentChat();
        turnsContainer.innerHTML = "";

        updateChatTitle("New Chat");
        chatInfo.textContent = `Chat ID: ${chatId}`;

        addChatToList(chatId, "New Chat", "", new Date());
        selectChat(chatId);
        if (typeof ChatCheckpoints !== "undefined") {
            ChatCheckpoints.onChatLoaded(chatId).catch(() => {});
        }
    } catch (error) {
        logger.error("Failed to create new chat:", error, true);
        showError("Failed to create new chat");
    }

    messageInput.focus();
}

// Handle new project creation (opens folder picker via Electron)
async function handleNewProject() {
    let name, path;

    if (window.electronAPI && window.electronAPI.pickFolder) {
        try {
            const result = await window.electronAPI.pickFolder();
            if (!result) return;
            name = result.name;
            path = result.path;
        } catch (err) {
            showError("Folder picker error: " + err.message);
            return;
        }
    } else {
        name = prompt("Project name:");
        if (!name) return;
        path = prompt("Project path:");
        if (!path) return;
    }

    try {
        const project = await createProject(name, path);
        window.projects.unshift(project);
        renderProjects();
        logger.info(`Created project: ${name} (${path})`);
    } catch (error) {
        logger.error("Failed to create project:", error, true);
        showError(`Failed to create project: ${error.message}`);
    }
}

// Handle project deletion
async function handleDeleteProject(projectId, projectName) {
    showCustomConfirm(
        `Delete project "${projectName}"?\n\nThis will keep all chats in the project but unlink them.`,
        async () => {
            try {
                await deleteProject(projectId);
                window.projects = window.projects.filter((p) => p.id !== projectId);

                if (window.currentProjectId === projectId) {
                    closeProject();
                }

                renderProjects();
                logger.info(`Deleted project: ${projectName}`);
            } catch (error) {
                logger.error("Failed to delete project:", error, true);
                showError(`Failed to delete project: ${error.message}`);
            }
        }
    );
}

// Switch sidebar view (Chat / Code tab)
function switchSidebarView(view) {
    // If inside a project, close it first
    if (window.currentProjectId) {
        closeProject();
    }

    window.sidebarView = view;

    document.querySelectorAll(".sidebar-tab-btn").forEach((btn) => {
        btn.classList.toggle("active", btn.dataset.view === view);
    });

    const chatList = document.getElementById("chatList");
    const projectsList = document.getElementById("projectsList");
    const chatListHeader = document.querySelector(".chat-list-header");
    const sidebarListTitle = document.getElementById("sidebarListTitle");

    if (view === "chat") {
        chatList.style.display = "block";
        projectsList.style.display = "none";
        if (chatListHeader) chatListHeader.style.display = "flex";
        if (sidebarListTitle) sidebarListTitle.textContent = "Chat History";
        loadChatList();
    } else {
        chatList.style.display = "none";
        projectsList.style.display = "flex";
        if (chatListHeader) chatListHeader.style.display = "flex";
        if (sidebarListTitle) sidebarListTitle.textContent = "Projects";
        loadProjects();
    }

    updateBottomBar();
}

// Make functions globally available for UI
window.handleNewChat = handleNewChat;
window.handleNewProject = handleNewProject;
window.switchSidebarView = switchSidebarView;
window.closeProject = closeProject;
window.handleBottomBarPlus = handleBottomBarPlus;
window.updateBottomBar = updateBottomBar;
