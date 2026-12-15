// Chat Stream Service - Streaming request orchestration, cancellation, and tool execution continuation.
// Handles the full lifecycle of an AI provider streaming response.

const https = require("https");
const http = require("http");
const crypto = require("crypto");
const { log } = require("../utils/logger");
const { getCurrentSettings } = require("./settingsService");
const { executeMCPTool, getAvailableToolsForChat } = require("./mcpService");
const simpleTools = require("./simpleToolsService");
const backgroundJobs = require("./backgroundJobsService");
const browserTool = require("./browserToolService");
const shellService = require("./shellService");
const projectService = require("./projectService");
const { addToolEvent, initializeToolEvents } = require("./toolEventService");
const { stepTokens } = require("./contextUsageService");

const { saveMessage, setMessageDebugByTurn, setLatestMessageDebug } = require("./messageRepository");
const { getTurnInfo } = require("./turnService");
const checkpointService = require("./checkpointService");
const responseAdapterFactory = require("../adapters/ResponseAdapterFactory");
const { refreshLlamaServerDetection } = require("../adapters/providerRegistry");
const UnifiedResponse = require("../adapters/UnifiedResponse");
const { callKey, findToolLoop, findTextLoop } = require("../utils/loopDetection");

// Hang error wire-debug on the error message just saved for this turn (its latest
// row) — the per-message debug model. Callers save the assistant error message
// first, then call this.
async function pushTurnError(chatId, turnInfo, responsePayload, errorPayload) {
    setLatestMessageDebug(chatId, turnInfo.turn_id, { response: responsePayload, error: errorPayload });
}

// RESPONSE turn barrier: fire a checkpoint once a response has fully
// finished (no more tool rounds pending). Fire-and-forget by design — never
// awaited by callers, never delays the HTTP response. Only project-scoped
// chats get a cwd from resolveCwdForChat's project lookup; freeform chats
// (defaultCwd/home fallback) are intentionally excluded from checkpointing.
function checkpointOnResponseEnd(chatId, cwd, turnInfo) {
    if (!chatId || !cwd) return;
    const projectService = require("./projectService");
    if (!projectService.getProjectPathForChat(chatId)) return;

    checkpointService
        .maybeCreateCheckpoint(chatId, cwd, {
            turnId: turnInfo?.turn_id || null,
            kind: "response",
            message: `Response checkpoint: ${turnInfo?.turn_id || Date.now()}`
        })
        .catch((err) => {
            log(`[CHECKPOINT] response checkpoint failed for chat ${chatId}: ${err.message}`);
        });
}

// In-flight chat requests, keyed by requestId.
const inFlightRequests = new Map();

// requestIds for which the user has steered and asked the agentic loop to stop
// at its next message boundary (tool-round boundary). Keyed by requestId because
// the requestId is stable across all rounds of one response, whereas the
// per-round in-flight state is recreated/deleted each round.
// requestIds whose mid-turn compaction failed (not retried within the same response).
const compactionFailed = new Set();
const steerBreakRequested = new Set();

// Flag an in-flight request to end at its next tool-round boundary (steering).
function flagSteerBreak(requestId) {
    if (!requestId) return { found: false };
    steerBreakRequested.add(requestId);
    log(`[STEER] Break requested at next boundary for requestId=${requestId}`);
    return { found: true };
}

// Debug data lives per-message in messages.debug_data (its own column). Shapes:
//   request message:  { sequence: [ ... ] }                         // the 3-step request timeline
//   assistant message: { response: { content, toolCalls, status, rawBody } }
//   error message:    { response: { ... }, error: { type, message, status_code } }
// The frontend assembles a turn's panel from its messages' debug_data — no side table.

// Helper: Write SSE event to response
function writeSSEEvent(res, eventType, data) {
    const jsonData = typeof data === 'string' ? data : JSON.stringify(data);
    res.write(`event: ${eventType}\ndata: ${jsonData}\n\n`);
}

// Validate tool call arguments — strip any tool call whose arguments
// are not valid JSON (incomplete/truncated from cancellation/error).
function validateToolCalls(toolCalls) {
    if (!toolCalls || !Array.isArray(toolCalls) || toolCalls.length === 0) return null;
    const valid = toolCalls.filter(tc => {
        if (!tc.function || typeof tc.function.arguments !== 'string') return false;
        try {
            JSON.parse(tc.function.arguments);
            return true;
        } catch (_) {
            log(`[VALIDATE-TOOL] Stripping tool call "${tc.function.name}" with invalid JSON arguments`);
            return false;
        }
    });
    return valid.length > 0 ? valid : null;
}

// Loops found by the optional detection (goals only), by requestId. The goal loop reads and
// clears its entry once the reply has ended.
const loopsFound = new Map();
const toolHistory = new Map(); // requestId -> recent tool calls with their results

function takeLoop(requestId) {
    const found = loopsFound.get(requestId) || null;
    loopsFound.delete(requestId);
    toolHistory.delete(requestId);
    return found;
}

function noteToolCall(req, requestId, name, args, result) {
    const settings = req.body?.loop_detect;
    if (!settings?.tool_repeats || !requestId) return;
    const history = toolHistory.get(requestId) || [];
    history.push(callKey(name, args, result));
    if (history.length > 100) history.splice(0, history.length - 100);
    toolHistory.set(requestId, history);
}

// Cancel an in-flight chat request by requestId.
// Stop has to work in every phase of a response: before the provider call, while it streams
// (inFlightRequests), and while tools run between calls (activeResponses).
const stoppedRequests = new Set();
const activeResponses = new Map(); // requestId -> { chatId, turnInfo, cwd, recorded }
const runningTools = new Map(); // requestId -> AbortController of the tool running now

// Save the usual user_stopped error on the response turn, once.
async function recordStopped(requestId) {
    const entry = activeResponses.get(requestId);
    if (!entry || entry.recorded || !entry.chatId) return;
    entry.recorded = true;
    await saveMessage(entry.chatId, { role: "assistant", content: "" }, entry.turnInfo, "user_stopped");
    try {
        await pushTurnError(entry.chatId, entry.turnInfo,
            { content: "", toolCalls: [], hasToolCalls: false, status: null, rawBody: "" },
            { type: "user_stopped", message: "Generation stopped by user." });
    } catch (error) {
        log(`[CANCEL] Failed to save user_stopped debug data: ${error.message}`);
    }
    checkpointOnResponseEnd(entry.chatId, entry.cwd, entry.turnInfo);
}

async function cancelInFlightRequest(requestId) {
    const state = inFlightRequests.get(requestId);
    if (!state) {
        // Between tool rounds the thing in flight can be a compaction summary.
        const compaction = require('./compactionService').cancelCompaction(requestId);
        if (compaction) {
            await compaction; // the stopped block is saved before the client reloads
            return { found: true, reason: "compaction_cancelled" };
        }
        // Tools are running, or the response has not reached the provider yet.
        stoppedRequests.add(requestId);
        const tool = runningTools.get(requestId);
        if (tool) {
            tool.abort();
            await tool.done; // its result is saved before the client redraws
        }
        await recordStopped(requestId);
        return { found: activeResponses.has(requestId), reason: "stopped" };
    }
    if (state.saved) {
        return { found: true, reason: "already_handled" };
    }
    stoppedRequests.add(requestId);
    const active = activeResponses.get(requestId);
    if (active) active.recorded = true;
    state.cancelledByUser = true;
    state.saved = true;
    inFlightRequests.delete(requestId);
    steerBreakRequested.delete(requestId);

    const streamedSoFar = state.streamedContent || "";
    const ur = state.unifiedResponse;
    const toolCalls = (ur && ur.toolCalls && ur.toolCalls.length > 0) ? validateToolCalls(ur.toolCalls) : null;
    const reasoning = (ur && ur.reasoning) || null;
    const errorMessage = {
        role: "assistant",
        content: streamedSoFar,
        reasoning,
        tool_calls: toolCalls
    };
    saveMessage(state.chatId, errorMessage, state.turnInfo, "user_stopped")
        .then(async () => {
            // Append error to responses array in turn_debug (with any streamed content)
            if (state.turnInfo) {
                try {
                    await pushTurnError(state.chatId, state.turnInfo, {
                        content: streamedSoFar,
                        reasoning: reasoning || null,
                        toolCalls: toolCalls || [],
                        hasToolCalls: !!toolCalls,
                        status: null,
                        rawBody: state.rawResponseBody || ""
                    }, { type: "user_stopped", message: "Generation stopped by user." });
                } catch (debugError) {
                    log(`[CANCEL] Failed to save user_stopped debug data: ${debugError.message}`);
                }
            }
            if (streamedSoFar && streamedSoFar.trim() !== "" && getCurrentSettings().injectErrorSystemMessage === true) {
                await saveMessage(state.chatId, { role: "system", content: "Generation stopped by user." }, state.turnInfo);
            }
            log(`[CANCEL] Saved user_stopped for requestId=${requestId}`);
        })
        .catch((saveError) => {
            log(`[CANCEL] Failed to save user_stopped for requestId=${requestId}: ${saveError.message}`);
        });

    // Response checkpoint: the user stopped mid-generation, but tools may
    // have already run and modified files on disk. Snapshot whatever state
    // the project is in so it's recoverable — same rationale as the success
    // path's checkpointOnResponseEnd. Fire-and-forget, never blocks.
    checkpointOnResponseEnd(state.chatId, state.cwd, state.turnInfo);

    // Tear down the upstream.
    if (state.apiReq) {
        try { state.apiReq.destroy(); } catch (_) {}
    } else {
        state.destroyWhenCreated = true;
    }
    return { found: true, reason: "cancelled" };
}

// Mid-turn auto-compaction, between tool rounds. A compaction cannot sit inside a response
// turn (anything saved to that turn afterwards would be above the hard boundary), so the
// turn ends where it is, the compaction pair hangs off it, and the response continues in a
// new turn under the compaction response. Returns { messages, turnInfo } for the
// continuation, or null to carry on unchanged.
async function maybeCompactMidTurn(chatId, turnInfo, requestId, res, tools, effort, silenceMs) {
    const s = getCurrentSettings() || {};
    if (s.autoCompactEnabled !== true || !chatId || !turnInfo?.turn_id) return null;
    if (compactionFailed.has(requestId)) return null;
    const { getContextUsage } = require('./contextUsageService');
    const { compactChat, applyCompaction, cancelCompaction } = require('./compactionService');
    const { getChatHistoryForAPI } = require('./messageRepository');
    try {
        const u = await getContextUsage(chatId, turnInfo.turn_id);
        const pct = Number.isFinite(s.autoCompactThresholdPct) ? s.autoCompactThresholdPct : 85;
        if (!u.window || !u.measured || u.projected < u.window * pct / 100) return null;

        // On the response stream, so the client sees these in order with the response.
        const emit = (type, data) => { if (!res.destroyed) writeSSEEvent(res, type, data); };
        const onClose = () => cancelCompaction(requestId);
        res.once('close', onClose);
        const result = await compactChat(chatId, { anchorTurnId: turnInfo.turn_id, requestId, tools, effort, emit, silenceMs });
        res.off('close', onClose);
        if (result.reason === 'cancelled') return { cancelled: true };
        if (!result.ok) {
            log(`[AUTO-COMPACT] Mid-turn compaction did not run (${result.reason}).`);
            // Do not retry on every following tool round.
            compactionFailed.add(requestId);
            return null;
        }
        const boundaryTurnId = result.record.turn_id;
        const next = { turn_id: getTurnInfo(boundaryTurnId).turn_id, parent_turn_id: boundaryTurnId, turn_type: 'response' };
        log(`[AUTO-COMPACT] Mid-turn compaction done; continuing in turn ${next.turn_id}`);
        return { messages: applyCompaction(getChatHistoryForAPI(chatId, boundaryTurnId)), turnInfo: next };
    } catch (err) {
        log(`[AUTO-COMPACT] Mid-turn compaction failed: ${err.message}`);
        compactionFailed.add(requestId);
        return null;
    }
}

function emitStepContextUsage(requestId, response) {
    if (!requestId || !response) return;
    const tokens = stepTokens(response.usage, response.timings);
    if (tokens) addToolEvent(requestId, { type: 'context_usage', data: { used: tokens.prompt + tokens.completion } });
}

function buildMessageDebugData({ requestId, chatId, turnId, parentTurnId, targetUrl, requestData, apiRes, unifiedResponse, rawResponseBody }) {
    const data = {
        requestId,
        turnId,
        parentTurnId
    };

    if (targetUrl) {
        data.request = { url: targetUrl, body: requestData };
    }

    if (unifiedResponse) {
        data.response = {
            content: unifiedResponse.content || "",
            toolCalls: unifiedResponse.toolCalls || [],
            reasoning: unifiedResponse.reasoning || "",
            hasToolCalls: unifiedResponse.hasToolCalls(),
            status: apiRes ? apiRes.statusCode : null,
            rawBody: rawResponseBody || "",
            usage: Object.keys(unifiedResponse.usage || {}).length ? unifiedResponse.usage : null,
            timings: unifiedResponse.timings || null
        };
    }

    return data;
}

// Handle chat with potential tool calls
async function executeStreamingLoop(
    req,
    res,
    messages,
    tools,
    chatId,
    debugData = null,
    responseCounter = 1,
    requestId = null,
    existingDebugData = null,
    parentTurnId = null,
    requestTurnId = null,
    enabledToolsFilter = null,
    shellInfo = null,
    cwd = null
) {
    const currentSettings = getCurrentSettings();

    if (!currentSettings.modelName) {
        res.status(400).json({ error: "No model specified. Please configure a model in settings." });
        return;
    }

    // Probe llama-server (cached per URL) so auto profiles pick the right adapter
    await refreshLlamaServerDetection(currentSettings.apiUrl);
    // Get the appropriate adapter for current settings
    const adapter = responseAdapterFactory.getAdapter(currentSettings);
    log(`[ADAPTER] Using ${adapter.providerName} adapter`);

    adapter.setToolEventEmitter((eventType, data, reqId) => {
        if (reqId) {
            addToolEvent(reqId, { type: eventType, data: data });
        }
    });

    // Generate turn info for this conversation turn. The response owns its
    // identity — the backend mints the response turn_id here and announces it via
    // the X-Response-Turn-Id header; the request never carries it. Tool rounds
    // (responseCounter > 1) reuse the round-1 turn_id via the recursion's
    // `turnInfo`.
    let turnInfo;
    if (responseCounter > 1 && requestTurnId) {
        turnInfo = getTurnInfo(parentTurnId, requestTurnId);
    } else if (requestTurnId) {
        turnInfo = getTurnInfo(requestTurnId);
    } else {
        turnInfo = getTurnInfo(null);
    }
    turnInfo.turn_type = 'response';
    if (requestId) {
        activeResponses.set(requestId, { chatId, turnInfo, cwd, recorded: false });
        // A finished response can no longer be stopped.
        if (responseCounter === 1) res.once('finish', () => activeResponses.delete(requestId));
        if (stoppedRequests.has(requestId)) {
            await recordStopped(requestId);
            res.end();
            return;
        }
    }

    // Create unified request
    const unifiedRequest = responseAdapterFactory.createUnifiedRequest(messages, tools, currentSettings.modelName);

    // llama-server: pass the template's declared effort levels so the adapter only
    // sends reasoning_effort for levels the model accepts.
    let requestSettings = currentSettings;
    // Per-prompt effort from the input-area select (sent with each request, never saved in Settings).
    const thinkingEffort = req.body?.effort || 'default';
    requestSettings = { ...currentSettings, thinkingEffort };

    // Convert to provider-specific format (settings injected for thinking, etc.)
    const requestData = adapter.convertRequest(unifiedRequest, requestSettings);

    // Build the 3-step request sequence for the request debug panel
    const requestSequence = [
        {
            type: 'user_http_request',
            step: 1,
            timestamp: new Date().toISOString(),
            data: {
                requestBody: req.body || {}
            }
        },
        {
            type: 'unified_request',
            step: 2,
            timestamp: new Date().toISOString(),
            data: {
                requestBody: unifiedRequest
            }
        },
        {
            type: 'ai_http_request',
            step: 3,
            timestamp: new Date().toISOString(),
            data: {
                requestBody: requestData
            }
        }
    ];

    if (requestId) {
        addToolEvent(requestId, {
            type: "request_debug",
            data: { sequence: requestSequence }
        });
    }

    // Set up streaming response headers FIRST.
    if (!res.headersSent) {
        res.setHeader("Content-Type", "text/plain");
        res.setHeader("Transfer-Encoding", "chunked");

        if (requestId) {
            res.setHeader("X-Request-Id", requestId);
        }

        // Response turn identifiers in response headers
        if (turnInfo?.turn_id) {
            res.setHeader("X-Response-Turn-Id", turnInfo.turn_id);
        }
        if (turnInfo?.parent_turn_id) {
            res.setHeader("X-Response-Parent-Turn-Id", turnInfo.parent_turn_id);
        }
    }

    // Get provider-specific URL and headers
    const targetUrl = adapter.getEndpointUrl(currentSettings);
    const headers = adapter.getHeaders(currentSettings);
    headers["Content-Length"] = Buffer.byteLength(JSON.stringify(requestData));

    const DEBUG_ADAPTERS = process.env.DEBUG === "1";
    if (DEBUG_ADAPTERS) {
        log(`[${adapter.providerName.toUpperCase()}-DEBUG] URL:`, targetUrl);
        log(`[${adapter.providerName.toUpperCase()}-DEBUG] Request Body:`, JSON.stringify(requestData, null, 2));
    }

    // Store the request sequence on the REQUEST message itself (its own debug_data).
    // The request message was already persisted before this call, so we update it.
    if (chatId && requestTurnId) {
        try {
            setMessageDebugByTurn(chatId, requestTurnId, 'request', { sequence: requestSequence });
        } catch (error) {
            log("[DEBUG-STORE] ERROR:", error.message);
        }
    }

    // The request is fully built and persisted, but we have not yet contacted
    // the AI provider — this is the "request is complete, response has not
    // begun" point. Push the request's debug data on the request-scoped event
    // channel so the frontend can render the request's debug panel immediately,
    // decoupled from the response. Events are buffered, so this is safe whether
    // or not the frontend's listener has connected yet.
    log("[ACTUAL-REQUEST] Sending to API:", JSON.stringify(requestData, null, 2));

    const url = new URL(targetUrl);
    const options = {
        hostname: url.hostname,
        port: url.port,
        path: url.pathname + url.search,
        method: "POST",
        headers: headers
    };

    // Create unified response object
    const unifiedResponse = new UnifiedResponse().setProvider(adapter.providerName);

    // Build thinking config for adapters that need it during streaming
    const thinkingConfig = {
        anthropic: { enabled: thinkingEffort !== 'off' },
        google: { enabled: thinkingEffort !== 'off' }
    };
    const context = adapter.createContext(currentSettings.modelName, thinkingConfig[adapter.providerName]);

    // Make HTTP request
    const httpModule = url.protocol === "https:" ? https : http;

    // Track streamed content for error handling
    let streamedContent = "";
    // Track raw response body for debug
    let rawResponseBody = "";

    // Register the in-flight state
    const inFlightState = {
        apiReq: null,
        chatId,
        turnInfo,
        cwd,
        unifiedResponse,
        cancelledByUser: false,
        saved: false,
        destroyWhenCreated: false,
        streamedContent: "",
        rawResponseBody: ""
    };
    if (requestId) {
        inFlightRequests.set(requestId, inFlightState);
    }

    res.on("close", () => {
        if (res.writableEnded) return;
        // A Stop is not a connection error; it has already been recorded.
        if (stoppedRequests.has(requestId)) return;
        if (inFlightState.saved) return;
        inFlightState.saved = true;
        if (requestId) inFlightRequests.delete(requestId);
        if (inFlightState.apiReq) {
            try { inFlightState.apiReq.destroy(); } catch (_) {}
        }
        const streamedSoFar = inFlightState.streamedContent || "";
        const toolCalls = (unifiedResponse && unifiedResponse.toolCalls && unifiedResponse.toolCalls.length > 0) ? validateToolCalls(unifiedResponse.toolCalls) : null;
        const reasoning = (unifiedResponse && unifiedResponse.reasoning) || null;
        const errorMessage = {
            role: "assistant",
            content: streamedSoFar,
            reasoning,
            tool_calls: toolCalls
        };
        saveMessage(chatId, errorMessage, turnInfo, "connection_error")
            .then(async () => {
                // Append error to responses array in turn_debug
                if (turnInfo) {
                    try {
                        await pushTurnError(chatId, turnInfo, {
                            content: streamedSoFar,
                            toolCalls: toolCalls || [],
                            hasToolCalls: !!toolCalls,
                            status: null,
                            rawBody: inFlightState.rawResponseBody || ""
                        }, { type: "connection_error", message: "Client disconnected" });
                    } catch (debugError) {
                        log(`[ERROR-HANDLING] Failed to save connection error debug data: ${debugError.message}`);
                    }
                }
                if (streamedSoFar && streamedSoFar.trim() !== "" && getCurrentSettings().injectErrorSystemMessage === true) {
                    await saveMessage(chatId, { role: "system", content: "Connection error while receiving response." }, turnInfo);
                }
                log(`[ERROR-HANDLING] Saved connection error`);
            })
            .catch((saveError) => {
                log(`[ERROR-HANDLING] Failed to save connection error: ${saveError.message}`);
            });

        // Snapshot whatever tools may have written to disk before the
        // client disconnected — fire-and-forget, same as all checkpoints.
        checkpointOnResponseEnd(chatId, cwd, turnInfo);
    });

    let lostReason = "The connection dropped mid-reply";
    const apiReq = httpModule.request(options, (apiRes) => {
        inFlightState.apiReq = apiReq;
        // A connection that dies mid-reply never emits 'end'; hand it to the error path.
        apiRes.on("close", () => { if (!apiRes.complete) apiReq.emit("error", new Error(lostReason)); });
        if (inFlightState.destroyWhenCreated) {
            apiReq.destroy();
        }

        if (apiRes.statusCode !== 200) {
            let errorData = "";
            apiRes.on("data", (chunk) => {
                errorData += chunk.toString();
            });
            apiRes.on("end", () => {
                log(`[${adapter.providerName.toUpperCase()}-ERROR] Status:`, apiRes.statusCode);
                log(`[${adapter.providerName.toUpperCase()}-ERROR] Response:`, errorData);

                // Parse and show the actual API error message to the user
                let userErrorMessage = `API error: ${apiRes.statusCode} ${apiRes.statusMessage}`;
                try {
                    const errorObj = JSON.parse(errorData);
                    if (errorObj.error && errorObj.error.message) {
                        userErrorMessage = `[${apiRes.statusCode}] ${errorObj.error.message}`;
                    } else if (errorObj.message) {
                        userErrorMessage = `[${apiRes.statusCode}] ${errorObj.message}`;
                    } else if (errorObj.detail) {
                        userErrorMessage = `[${apiRes.statusCode}] ${errorObj.detail}`;
                    }
                } catch (parseError) {
                    if (errorData && errorData.length < 500) {
                        userErrorMessage = `[${apiRes.statusCode}] ${errorData.trim()}`;
                    }
                }

                if (chatId) {
                    const toolCalls = (unifiedResponse && unifiedResponse.toolCalls && unifiedResponse.toolCalls.length > 0) ? unifiedResponse.toolCalls : null;
                    const reasoning = (unifiedResponse && unifiedResponse.reasoning) || null;
                    const errorMessage = {
                        role: "assistant",
                        content: "",
                        reasoning,
                        tool_calls: toolCalls
                    };
                    saveMessage(chatId, errorMessage, turnInfo, "api_error")
                        .then(async () => {
                            // Append error to responses array in turn_debug
                            if (turnInfo) {
                                try {
                                    await pushTurnError(chatId, turnInfo, {
                                        content: "",
                                        toolCalls: toolCalls || [],
                                        hasToolCalls: !!toolCalls,
                                        status: apiRes.statusCode,
                                        rawBody: errorData
                                    }, {
                                        type: "api_error",
                                        status_code: apiRes.statusCode,
                                        status_message: apiRes.statusMessage,
                                        message: userErrorMessage
                                    });
                                } catch (debugError) {
                                    log(`[ERROR-HANDLING] Failed to save error debug data: ${debugError.message}`);
                                }
                            }
                            log(`[ERROR-HANDLING] Saved API error message`);
                        })
                        .catch((saveError) => {
                            log(`[ERROR-HANDLING] Failed to save error message: ${saveError.message}`);
                        });
                }

                if (!res.headersSent) {
                    res.setHeader("X-Stream-Error", "api_error");
                }
                res.write(userErrorMessage);
                res.end();

                // Snapshot project files even on API error — tools from a
                // prior round in this turn may have modified files.
                checkpointOnResponseEnd(chatId, cwd, turnInfo);
            });
            return;
        }

        // Stream response processing
        let loopCheckedAt = 0;
        apiRes.on("data", (chunk) => {
            if (loopsFound.has(requestId)) return; // already being cut off
            try {
                const result = adapter.processChunk(chunk, unifiedResponse, context);

                for (const event of result.events) {
                    if (event.type === "tool_call_detected" && DEBUG_ADAPTERS) {
                        log(`[ADAPTER-TOOL-EVENT] Tool call detected:`, event.data.toolName);
                    }
                    if (requestId) {
                        if (event.type === "tool_call_detected") {
                            addToolEvent(requestId, {
                                type: "tool_call_detected",
                                data: { name: event.data.toolName, id: event.data.toolId }
                            });
                        }
                        if (event.type === "tool_call_arguments_delta") {
                            addToolEvent(requestId, {
                                type: "tool_call_arguments_delta",
                                data: { id: event.data.toolId, name: event.data.toolName, arguments: event.data.arguments }
                            });
                        }
                    }
                    // Forward live timing stats to the frontend so the footer
                    // can update in real time during streaming.
                    if (event.type === "stats_update") {
                        writeSSEEvent(res, "stats_update", event.data);
                    }
                }

                Object.assign(context, result.context);

                // Track reasoning phase - emit events when reasoning content appears/disappears
                const hasReasoningNow = unifiedResponse.reasoning.length > (context.prevReasoningLength || 0);
                
                if (hasReasoningNow && !context.inReasoningPhase) {
                    // Entering reasoning phase
                    const blockId = `reasoning_${Date.now()}`;
                    writeSSEEvent(res, 'reasoning_start', { blockId });
                    context.reasoningBlockId = blockId;
                    context.inReasoningPhase = true;
                }

                if (hasReasoningNow) {
                    // Emit delta for new reasoning content
                    const delta = unifiedResponse.reasoning.slice(context.prevReasoningLength || 0);
                    if (delta) {
                        writeSSEEvent(res, 'reasoning_delta', {
                            blockId: context.reasoningBlockId,
                            text: delta
                        });
                        context.prevReasoningLength = unifiedResponse.reasoning.length;
                    }
                } else if (context.inReasoningPhase && !hasReasoningNow) {
                    // Exiting reasoning phase (content appeared, no more reasoning)
                    if (unifiedResponse.content.length > 0) {
                        writeSSEEvent(res, 'reasoning_end', { blockId: context.reasoningBlockId });
                        context.inReasoningPhase = false;
                    }
                }

                // Emit content deltas
                if (unifiedResponse.content && context.lastContentLength !== unifiedResponse.content.length) {
                    const newContent = unifiedResponse.content.slice(context.lastContentLength || 0);
                    if (newContent) {
                        writeSSEEvent(res, 'content_delta', { text: newContent });
                        context.lastContentLength = unifiedResponse.content.length;
                        streamedContent += newContent;
                        inFlightState.streamedContent = streamedContent;
                    }
                }

                // Accumulate raw response body for debug
                rawResponseBody += chunk.toString();
                inFlightState.rawResponseBody = rawResponseBody;

                // Text going round in circles, in the reply or in its thinking.
                const repeats = req.body?.loop_detect?.text_repeats;
                const grown = unifiedResponse.content.length + unifiedResponse.reasoning.length;
                if (repeats && requestId && grown - loopCheckedAt >= 200) {
                    loopCheckedAt = grown;
                    const found = findTextLoop(unifiedResponse.content, repeats) || findTextLoop(unifiedResponse.reasoning, repeats);
                    if (found) {
                        log(`[LOOP] Text loop in request ${requestId}: ${found.what}`);
                        loopsFound.set(requestId, found);
                        // Ended like a Stop, so what was written so far is kept.
                        cancelInFlightRequest(requestId).then(() => { if (!res.writableEnded) res.end(); });
                    }
                }
            } catch (error) {
                console.error(`[${adapter.providerName.toUpperCase()}-ADAPTER] Error processing chunk:`, error);
            }
        });

        apiRes.on("end", async () => {
            log(`[${adapter.providerName.toUpperCase()}-ADAPTER] Stream ended`);

            if (inFlightState.saved) {
                if (requestId) inFlightRequests.delete(requestId);
                return;
            }
            // With no one watching, a reply cut short must not pass as finished.
            if (req.body?.require_finish && !unifiedResponse.finished && !unifiedResponse.truncated) {
                apiReq.emit("error", new Error("The provider ended the reply before it was finished"));
                return;
            }
            inFlightState.saved = true;
            if (requestId) inFlightRequests.delete(requestId);

             // Handle tool calls if any
            if (unifiedResponse.hasToolCalls()) {
                log(`[ADAPTER] Processing ${unifiedResponse.toolCalls.length} tool calls`);

                await executeToolCallsAndContinue(
                    req,
                    res,
                    unifiedResponse.toolCalls,
                    messages,
                    tools,
                    chatId,
                    unifiedResponse.content,
                    unifiedResponse.reasoning,
                    requestId,
                    turnInfo,
                    targetUrl,
                    requestData,
                    apiRes,
                    rawResponseBody,
                    enabledToolsFilter,
                    shellInfo,
                    cwd,
                    unifiedResponse
                );
            } else {
                // Save final assistant response to history
                if (chatId && unifiedResponse.content) {
                    log(`[CHAT-SAVE] reasoning content: "${unifiedResponse.reasoning.substring(0, 100)}..."`);
                    log(`[CHAT-SAVE] Content length: ${unifiedResponse.content.length}`);
                    log(`[CHAT-SAVE] Content preview: "${unifiedResponse.content.substring(0, 200)}..."`);
                    // Build this round's wire-debug and store it ON the assistant
                    // message itself (its own debug_data). Persisted for reload and
                    // emitted live over the SSE channel below.
                    const debugPayload = buildMessageDebugData({
                        requestId,
                        chatId,
                        turnId: turnInfo?.turn_id,
                        parentTurnId: turnInfo?.parent_turn_id,
                        targetUrl,
                        requestData,
                        apiRes,
                        unifiedResponse,
                        rawResponseBody
                    });
                    const responseDebugEntry = { response: debugPayload.response };
                    emitStepContextUsage(requestId, debugPayload.response);
                    const finalResponseMessage = {
                        role: "assistant",
                        content: unifiedResponse.content,
                        reasoning: unifiedResponse.reasoning || null,
                        debug_data: responseDebugEntry
                    };
                    try {
                        await saveMessage(chatId, finalResponseMessage, turnInfo);
                        log(`[CHAT-SAVE] Successfully saved final response to history`);
                    } catch (error) {
                        log(`[CHAT-SAVE] Error saving final response: ${error.message}`);
                    }
                    // Emit on the MAIN stream (not the tool channel) so it's ordered
                    // before `done` on the same connection — the tool channel races
                    // `done` and gets closed before delivery.
                    writeSSEEvent(res, 'response_debug', responseDebugEntry);
                } else {
                    log(
                        `[CHAT-SAVE] NOT saving final response - chatId: ${chatId}, content length: ${unifiedResponse.content ? unifiedResponse.content.length : "null"}`
                    );
                }

                // Finish any active reasoning phase
                if (context.inReasoningPhase) {
                    writeSSEEvent(res, 'reasoning_end', { blockId: context.reasoningBlockId });
                }

                // Emit done event with complete response
                writeSSEEvent(res, 'done', unifiedResponse.toJSON());

                // The turn reached its natural end; drop any steer-break flag
                // (the queued steer will drain on this terminal `done` anyway).
                if (requestId) steerBreakRequested.delete(requestId);

                checkpointOnResponseEnd(chatId, cwd, turnInfo);

                // Finish response
                res.end();
            }
        });
    });

    apiReq.on("error", (error) => {
        log(`[${adapter.providerName.toUpperCase()}] Request error:`, error);

        if (inFlightState.saved) {
            return;
        }
        inFlightState.saved = true;
        if (requestId) inFlightRequests.delete(requestId);

        if (chatId) {
            const streamedSoFar = inFlightState.streamedContent || "";
            const toolCalls = (unifiedResponse && unifiedResponse.toolCalls && unifiedResponse.toolCalls.length > 0) ? validateToolCalls(unifiedResponse.toolCalls) : null;
            const reasoning = (unifiedResponse && unifiedResponse.reasoning) || null;
            const errorMessage = {
                role: "assistant",
                content: streamedSoFar,
                reasoning,
                tool_calls: toolCalls
            };
saveMessage(chatId, errorMessage, turnInfo, "connection_error")
                .then(async () => {
                    // Append error to responses array in turn_debug
                    if (turnInfo) {
                        try {
                            const streamedSoFar = inFlightState.streamedContent || "";
                            await pushTurnError(chatId, turnInfo, {
                                content: streamedSoFar,
                                toolCalls: toolCalls || [],
                                hasToolCalls: !!toolCalls,
                                status: null,
                                rawBody: inFlightState.rawResponseBody || ""
                            }, { type: "connection_error", message: error.message });
                        } catch (debugError) {
                            log(`[ERROR-HANDLING] Failed to save connection error debug data: ${error.message}`);
                        }
                    }
                    if (streamedSoFar && streamedSoFar.trim() !== "" && getCurrentSettings().injectErrorSystemMessage === true) {
                    await saveMessage(chatId, { role: "system", content: "Connection error while receiving response." }, turnInfo);
                    }
                    log(`[ERROR-HANDLING] Saved connection error`);
                })
                .catch((saveError) => {
                    log(`[ERROR-HANDLING] Failed to save connection error: ${saveError.message}`);
                });
        }

        if (!res.headersSent) {
            res.setHeader("X-Stream-Error", "connection_error");
        }
        res.write(`Connection error: ${error.message}`);
        res.end();

        // Snapshot project files even on connection error — tools from a
        // prior round in this turn may have modified files.
        checkpointOnResponseEnd(chatId, cwd, turnInfo);
    });

    // Set only by callers with no one watching. Times the provider, not tools.
    if (req.body?.silence_ms) apiReq.setTimeout(req.body.silence_ms, () => {
        lostReason = `The provider was silent for ${req.body.silence_ms / 60000} minute(s)`;
        apiReq.destroy(new Error(lostReason));
    });

    const actualRequestPayload = JSON.stringify(requestData);
    apiReq.write(actualRequestPayload);
    apiReq.end();
}

// Execute tool calls and continue conversation
async function executeToolCallsAndContinue(
    req,
    res,
    toolCalls,
    messages,
    tools,
    chatId,
    assistantMessage,
    reasoning,
    requestId,
    turnInfo = null,
    targetUrl = null,
    requestData = null,
    apiRes = null,
    rawResponseBody = "",
    enabledToolsFilter = null,
    shellInfo = null,
    cwd = null,
    streamedResponse = null
) {
    // Build this round's wire-debug and store it ON this assistant message (its own
    // debug_data) — persisted for reload, emitted live below. Tool RESULTS are NOT
    // here; they're their own tool messages (the single source the panel reads).
    let responseDebugEntry = null;
    if (chatId && targetUrl) {
        const debugPayload = buildMessageDebugData({
            requestId,
            chatId,
            turnId: turnInfo?.turn_id,
            parentTurnId: turnInfo?.parent_turn_id,
            targetUrl,
            requestData,
            apiRes,
            // Carry the streamed round's usage/timings through so tool-call rounds persist them.
            unifiedResponse: {
                content: assistantMessage || "",
                toolCalls,
                hasToolCalls: () => true,
                reasoning: reasoning || "",
                usage: streamedResponse?.usage || null,
                timings: streamedResponse?.timings || null
            },
            rawResponseBody
        });
        responseDebugEntry = { response: debugPayload.response };
        emitStepContextUsage(requestId, debugPayload.response);
    }

    // Validate tool calls before saving/executing: strip any whose arguments
    // are not valid JSON (incomplete/truncated from a streaming parse issue).
    // This prevents malformed tool_calls from being saved to the DB and sent
    // back to the provider in the continuation round, which would cause a 500
    // from providers like llama-server that validate tool call arguments.
    const validToolCalls = validateToolCalls(toolCalls) || [];
    if (validToolCalls.length < toolCalls.length) {
        log(`[TOOL-EXECUTION] Stripped ${toolCalls.length - validToolCalls.length} tool call(s) with invalid JSON arguments`);
    }

    // Add assistant message with tool calls to conversation
    const assistantMessageWithTools = {
        role: "assistant",
        content: assistantMessage || "",
        tool_calls: validToolCalls,
        reasoning: reasoning || null,
        debug_data: responseDebugEntry
    };
    log(`[CHAT-SAVE] Saving tool message with reasoning: "${reasoning ? reasoning.substring(0, 100) : 'null'}..."`);
    messages.push(assistantMessageWithTools);

    // Save assistant message with tool calls FIRST (before tool results)
    if (chatId) {
        await saveMessage(chatId, assistantMessageWithTools, turnInfo);
        log(`[CHAT-SAVE] Saved response message with ${validToolCalls.length} tool calls`);
    }
    // Emit this round's debug on the MAIN stream (ordered with content/done on the same
    // connection — the tool channel races `done` and can be closed before delivery).
    if (responseDebugEntry) {
        writeSSEEvent(res, 'response_debug', responseDebugEntry);
    }

    // Execute each tool call. Results are persisted as tool-role messages (saveMessage
    // below) and streamed live via tool events — that is the single source the UI reads.
    for (const toolCall of validToolCalls) {
        // After a Stop the remaining calls are not run, but each still needs a result
        // for the history to stay valid.
        if (stoppedRequests.has(requestId)) {
            const skipped = {
                role: "tool",
                tool_call_id: toolCall.id,
                tool_name: toolCall.function.name,
                content: JSON.stringify({ error: "Not run: stopped by user." })
            };
            messages.push(skipped);
            if (chatId) await saveMessage(chatId, skipped, turnInfo);
            continue;
        }
        log(`[TOOL-EXECUTION] Executing tool: ${toolCall.function.name}`);

        let toolArgs;
        try {
            toolArgs = JSON.parse(toolCall.function.arguments);
        } catch (parseError) {
            log(`[TOOL-EXECUTION] Invalid arguments for tool ${toolCall.function.name}: ${parseError.message}`);
            const errorMessage = {
                role: "tool",
                tool_call_id: toolCall.id,
                tool_name: toolCall.function.name,
                content: JSON.stringify({ error: `Invalid tool call arguments: ${parseError.message}` })
            };
            messages.push(errorMessage);
            if (chatId) {
                await saveMessage(chatId, errorMessage, turnInfo);
            }
            if (requestId) {
                addToolEvent(requestId, {
                    type: "tool_execution_complete",
                    data: { name: toolCall.function.name, id: toolCall.id, status: "error", error: parseError.message }
                });
            }
            continue;
        }

        if (requestId) {
            addToolEvent(requestId, {
                type: "tool_execution_start",
                data: { name: toolCall.function.name, id: toolCall.id, arguments: toolArgs }
            });
        }

        const running = new AbortController();
        running.done = new Promise((resolve) => { running.finished = resolve; });
        runningTools.set(requestId, running);
        const { signal } = running;

        try {

            let toolResult;
            if (toolCall.function.name.startsWith('mcp__')) {
                toolResult = await executeMCPTool(toolCall.function.name, toolArgs, { signal });
            } else if (toolCall.function.name === 'shell_run' && toolArgs && toolArgs.background) {
                // Background mode: hand off to backgroundJobsService instead of
                // simpleTools' blocking doShellRun. Returns immediately with a
                // job_id — the process keeps running after this tool result
                // is already sent back to the model.
                const bgConfig = backgroundJobs.loadConfig();
                const jobId = backgroundJobs.startBackgroundShell({
                    command: toolArgs.command,
                    chatId,
                    cwd,
                    shellInfo,
                    config: bgConfig
                });
                toolResult = { success: true, job_id: jobId, status: 'running' };
            } else if (toolCall.function.name === 'shell_run') {
                // Stream stdout/stderr chunks to the live console as they arrive.
                // The resolved result (capped) is still what the model sees.
                const onChunk = requestId
                    ? (stream, chunk) => addToolEvent(requestId, {
                        type: "shell_output_chunk",
                        data: { id: toolCall.id, name: toolCall.function.name, stream, chunk }
                    })
                    : undefined;
                const settings = getCurrentSettings();
                const defaultTimeoutSec = Number.isFinite(settings.shellTimeoutSec) ? settings.shellTimeoutSec : 360;
                toolResult = await simpleTools.executeSimpleTool(toolCall.function.name, toolArgs, { shellInfo, cwd, onChunk, defaultTimeoutSec, signal });
            } else if (toolCall.function.name === 'job_list' || toolCall.function.name === 'job_output' || toolCall.function.name === 'job_kill') {
                toolResult = await backgroundJobs.executeBackgroundJobTool(toolCall.function.name, toolArgs, { chatId });
            } else if (toolCall.function.name.startsWith('browser_')) {
                // A browser action cannot be interrupted; on Stop, stop waiting for it.
                toolResult = await Promise.race([
                    browserTool.executeBrowserTool(toolCall.function.name, toolArgs, { chatId }),
                    new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('Stopped by user.')), { once: true })),
                ]);
            } else {
                toolResult = await simpleTools.executeSimpleTool(toolCall.function.name, toolArgs, { shellInfo, cwd });
            }

            // view_image: strip the raw base64 from the tool result text (the model
            // can't decode it as text tokens). The actual image is pushed as a
            // synthetic user-role message below — same pattern as browser screenshots.
            let toolResultForModel = toolResult;
            if (toolCall.function.name === 'view_image' && toolResult && toolResult._image_base64) {
                toolResultForModel = { ...toolResult };
                delete toolResultForModel._image_base64;
                delete toolResultForModel._image_mime;
            }

            const toolMessage = {
                role: "tool",
                tool_call_id: toolCall.id,
                tool_name: toolCall.function.name,
                content: JSON.stringify(toolResultForModel)
            };
            noteToolCall(req, requestId, toolCall.function.name, toolArgs, toolMessage.content);
            messages.push(toolMessage);

            // Save tool message to database
            if (chatId) {
                await saveMessage(chatId, toolMessage, turnInfo);
                log(`[CHAT-SAVE] Saved tool response for ${toolCall.function.name}`);
            }

            // view_image: push the image as a synthetic user-role message so both
            // the model (via adapters) and the UI (via chatRenderer) see it inline.
            if (toolCall.function.name === 'view_image' && toolResult && toolResult._image_base64) {
                const imageMessage = {
                    role: "user",
                    content: [
                        { type: "image", imageData: toolResult._image_base64, mimeType: toolResult._image_mime || 'image/png' }
                    ]
                };
                messages.push(imageMessage);
                if (chatId) {
                    await saveMessage(chatId, imageMessage, turnInfo);
                    log(`[CHAT-SAVE] Saved synthetic image message for view_image`);
                }
                // Push the image to the frontend via SSE so it renders live
                if (requestId) {
                    addToolEvent(requestId, {
                        type: "image_content",
                        data: { imageData: toolResult._image_base64, mimeType: toolResult._image_mime || 'image/png' }
                    });
                }
            }

            // browser_screenshot / browser_zoom_screenshot: the screenshot bytes
            // never ride the tool result (they'd be text tokens the model can't
            // decode). The tool result carries only metadata + the job_id; the
            // actual image is fetched from the browser tool's internal cache and
            // pushed as a synthetic user-role message with a real image content
            // part — the SAME shape/path a human's uploaded image goes through
            // (see main.js's buildMessageContentFromInput) — so every adapter's
            // already-correct image handling picks it up with no adapter changes.
            if ((toolCall.function.name === 'browser_screenshot' || toolCall.function.name === 'browser_zoom_screenshot')
                && toolResult && toolResult.success && toolResult.job_id) {
                const lastShot = browserTool.getLastScreenshot(toolResult.job_id);
                if (lastShot && lastShot.base64) {
                    const screenshotMessage = {
                        role: "user",
                        content: [
                            { type: "image", imageData: lastShot.base64, mimeType: lastShot.mimeType || 'image/jpeg' }
                        ]
                    };
                    messages.push(screenshotMessage);
                    if (chatId) {
                        await saveMessage(chatId, screenshotMessage, turnInfo);
                        log(`[CHAT-SAVE] Saved synthetic image message for ${toolCall.function.name}`);
                    }
                    // Push the image to the frontend via SSE so it renders live
                    if (requestId) {
                        addToolEvent(requestId, {
                            type: "image_content",
                            data: { imageData: lastShot.base64, mimeType: lastShot.mimeType || 'image/jpeg' }
                        });
                    }
                }
            }

            if (requestId) {
                addToolEvent(requestId, {
                    type: "tool_execution_complete",
                    data: { name: toolCall.function.name, id: toolCall.id, status: "success", result: toolResult }
                });
            }

        } catch (error) {
            log(`[TOOL-EXECUTION] Error executing tool ${toolCall.function.name}:`, error);

            const errorMessage = {
                role: "tool",
                tool_call_id: toolCall.id,
                tool_name: toolCall.function.name,
                content: JSON.stringify({ error: error.message })
            };
            noteToolCall(req, requestId, toolCall.function.name, toolArgs, errorMessage.content);
            messages.push(errorMessage);

            // Save tool error message to database
            if (chatId) {
                await saveMessage(chatId, errorMessage, turnInfo);
                log(`[CHAT-SAVE] Saved tool error for ${toolCall.function.name}`);
            }


            if (requestId) {
                addToolEvent(requestId, {
                    type: "tool_execution_complete",
                    data: { name: toolCall.function.name, id: toolCall.id, status: "error", error: error.message }
                });
            }

        }
        running.finished();
    }

    runningTools.delete(requestId);

    // The same calls with the same results, over and over: end the reply here, as steering does.
    const toolLoop = req.body?.loop_detect?.tool_repeats
        && findToolLoop(toolHistory.get(requestId) || [], req.body.loop_detect.tool_repeats);
    if (toolLoop && !loopsFound.has(requestId)) {
        log(`[LOOP] Tool loop in request ${requestId}: ${toolLoop.what}`);
        loopsFound.set(requestId, toolLoop);
        flagSteerBreak(requestId);
    }

    // (Round wire-debug was already attached to the assistant message above.)

    // Steering break: if the user steered during this round, end the turn at this
    // message boundary instead of continuing the agentic loop. The round's tools
    // have already run and been saved, so the conversation is in a valid state
    // (every tool_use has its tool_result) — a safe place to hand the turn over
    // to the queued steer(s).
    if (stoppedRequests.has(requestId)) {
        if (!res.destroyed) res.end();
        return;
    }
    if (steerBreakRequested.has(requestId)) {
        steerBreakRequested.delete(requestId);
        log(`[STEER] Breaking at tool-round boundary for requestId=${requestId}`);
        writeSSEEvent(res, 'done', { content: assistantMessage || "" });
        checkpointOnResponseEnd(chatId, cwd, turnInfo);
        res.end();
        return;
    }

    const continuation = await maybeCompactMidTurn(chatId, turnInfo, requestId, res, tools, req.body?.effort, req.body?.silence_ms);
    if (continuation?.cancelled) {
        steerBreakRequested.delete(requestId);
        if (!res.destroyed) res.end();
        checkpointOnResponseEnd(chatId, cwd, turnInfo);
        return;
    }
    if (continuation) {
        messages.splice(0, messages.length, ...continuation.messages);
        turnInfo = continuation.turnInfo;
        // Steers typed during the compaction are waiting for this id.
        if (!res.destroyed) writeSSEEvent(res, 'turn_continued', turnInfo);
    }
    // Stopped while the summary was being written.
    if (res.destroyed) return;

    // Continue conversation with tool results — same turn unless it was just compacted
    await executeStreamingLoop(
        req,
        res,
        messages,
        tools,
        chatId,
        null,  // debugData — tool calls don't need it
        2,     // responseCounter — reuse original turn_id via getTurnInfo(parent, request)
        requestId,
        null,  // existingDebugData
        turnInfo?.parent_turn_id,
        turnInfo?.turn_id,
        enabledToolsFilter,
        shellInfo,
        cwd
    );
}

// Every tool offered to the model for a chat turn. Compaction sends the same list, so the
// provider's prompt cache still matches.
function buildChatTools(enabledTools) {
    const tools = getAvailableToolsForChat(enabledTools);
    const currentSettings = getCurrentSettings();
    const shellInfo = shellService.getPreferredShell(currentSettings.shell);
    const asTool = (def) => ({
        type: 'function',
        function: { name: def.name, description: def.description, parameters: def.input_schema }
    });

    const simpleConfig = simpleTools.loadConfig();
    const shellTimeoutSec = Number.isFinite(currentSettings.shellTimeoutSec) ? currentSettings.shellTimeoutSec : 360;
    for (const def of simpleTools.getToolDefinitions(shellInfo, simpleConfig, shellTimeoutSec)) {
        if (simpleTools.isToolEnabled(def.name, simpleConfig)) tools.push(asTool(def));
    }
    // Background job tools, only when background jobs are enabled.
    for (const def of backgroundJobs.getToolDefinitions(backgroundJobs.loadConfig())) tools.push(asTool(def));
    // Browser tools, only when enabled.
    for (const def of browserTool.getToolDefinitions(browserTool.loadConfig())) tools.push(asTool(def));
    return tools;
}

// Process chat request (entry point from routes)
async function processRequest(req, res) {
    const { db } = require("../config/database");
    const { chat_id, enabled_tools, request_id, parent_turn_id, turn_id, history_anchor_turn_id, tools_disabled } = req.body || {};
    // Hoisted so the error path (catch below) can still see it; null = no checkpoint.
    let cwd = null;
    try {

        // Build messages for API from chat history.
        // `history_anchor_turn_id` (set by frontend for retry/edit-retry) filters
        // history to that turn's lineage. For normal chat it's null — full history.
        log(`[CHAT] Request body: parent_turn_id=${parent_turn_id}, history_anchor_turn_id=${history_anchor_turn_id}`);
        let historyMaxTurnId = null;
        if (history_anchor_turn_id) {
            const anchorMsg = db
                .prepare("SELECT turn_id FROM messages WHERE chat_id = ? AND turn_id = ? LIMIT 1")
                .get(chat_id, history_anchor_turn_id);
            if (anchorMsg) {
                historyMaxTurnId = history_anchor_turn_id;
                log(
                    `[CHAT] Filtering history to selected turn lineage (maxTurnId=${historyMaxTurnId})`
                );
            }
        }

        const { getChatHistoryForAPI } = require('./messageRepository');
        const rawMessages = getChatHistoryForAPI(chat_id, historyMaxTurnId);

        // Compaction transform: if this branch has a compaction boundary, drop the
        // turns it covers and inject the summary in their place. No-op otherwise.
        const { applyCompaction } = require('./compactionService');
        const messages = applyCompaction(rawMessages);
        if (messages.length !== rawMessages.length) {
            log(`[CHAT-DEBUG] Compaction applied: ${rawMessages.length} -> ${messages.length} messages`);
        }

        log(`[CHAT-DEBUG] Current history count: ${messages.length}`);

        if (messages.length === 0) {
            throw new Error("No chat history available for this chat");
        }

        // Resolve shell from settings (always a concrete binary name after
        // init-time detection) for shell-aware tool descriptions + execution.
        const currentSettings = getCurrentSettings();
        const shellInfo = shellService.getPreferredShell(currentSettings.shell);

        // Resolve the working directory for shell_run on a per-chat basis.
        // Priority: project dir (project-scoped chat) -> defaultCwd -> home.
        // process.cwd() is never considered.
        cwd = projectService.resolveCwdForChat(chat_id, currentSettings);

        // REQUEST turn barrier: checkpoint the project dir before this
        // request is processed, so any change (AI or user-made, made since
        // the last checkpoint) is captured before this turn's tools run.
        // Project-scoped chats only; fire-and-forget, never blocks the request.
        if (chat_id && projectService.getProjectPathForChat(chat_id)) {
            checkpointService
                .maybeCreateCheckpoint(chat_id, cwd, {
                    turnId: turn_id || null,
                    kind: "request",
                    message: `Request checkpoint: ${turn_id || Date.now()}`
                })
                .catch((err) => {
                    log(`[CHECKPOINT] request checkpoint failed for chat ${chat_id}: ${err.message}`);
                });
        }

        const tools = buildChatTools(enabled_tools);

        // Internal bypass (tests/tooling): send the turn with no tools at all. Applied after
        // every tool source is merged; user settings are never changed.
        if (tools_disabled === true) {
            tools.length = 0;
        }

        const requestId = request_id || 'req_' + Date.now() + '_' + Math.random().toString(36).substr(2, 9);

        log(`[CHAT] Using request ID: ${requestId} (provided: ${!!request_id})`);
        initializeToolEvents(requestId);

        await executeStreamingLoop(
            req,
            res,
            messages,
            tools,
            chat_id,
            null,  // debugData — no longer accumulates state
            1,
            requestId,
            null,
            parent_turn_id,
            turn_id,
            enabled_tools,
            shellInfo,
            cwd
        );
    } catch (error) {
        log("[CHAT] Error:", error);

        const turnInfo = getTurnInfo(parent_turn_id, turn_id);
        turnInfo.turn_type = 'response';
        if (chat_id) {
            const errorMessage = {
                role: "assistant",
                content: ""
            };
            saveMessage(chat_id, errorMessage, turnInfo, "processing_error")
                .then(async () => {
                    // Append error to responses array in turn_debug
                    if (turnInfo) {
                        try {
                            await pushTurnError(chat_id, turnInfo, {
                                content: "",
                                toolCalls: [],
                                hasToolCalls: false,
                                status: null,
                                rawBody: ""
                            }, { type: "processing_error", message: error.message });
                        } catch (debugError) {
                            log(`[ERROR-HANDLING] Failed to save processing error debug data: ${debugError.message}`);
                        }
                    }
                    log(`[ERROR-HANDLING] Saved processing error`);
                })
                .catch((saveError) => {
                    log(`[ERROR-HANDLING] Failed to save processing error: ${saveError.message}`);
                });
        }

        if (!res.headersSent) {
            res.setHeader("X-Stream-Error", "processing_error");
            if (turnInfo?.turn_id) res.setHeader("X-Response-Turn-Id", turnInfo.turn_id);
            if (turnInfo?.parent_turn_id) res.setHeader("X-Response-Parent-Turn-Id", turnInfo.parent_turn_id);
            res.status(500).json({ error: error.message });
        } else {
            res.write(`\n[ERROR] ${error.message}`);
            res.end();
        }

        // Snapshot project files even on processing error — tools from a
        // prior round in this turn may have modified files.
        checkpointOnResponseEnd(chat_id, cwd, turnInfo);
    }
}

module.exports = {
    executeStreamingLoop,
    cancelInFlightRequest,
    executeToolCallsAndContinue,
    processRequest,
    buildChatTools,
    flagSteerBreak,
    takeLoop
};
