// Compaction Service - Context compaction for chats.
//
// The summary is requested by sending the conversation exactly as the model last read it
// (same system prompt, tools and messages, so the provider's prompt cache is reused) with the
// compaction prompt appended. The newest steps that fit the keep budget are also carried over
// as written, after the summary. Nothing is rewritten, shortened or trimmed.
//
// It is persisted as a request/response pair of ordinary message rows. The response turn is
// a hard boundary: it holds the summary followed by copies of the kept messages, and
// applyCompaction() reads nothing above it.

const https = require("https");
const http = require("http");
const { log } = require("../utils/logger");
const { getCurrentSettings, DEFAULT_COMPACTION_TEMPLATE } = require("./settingsService");
const { saveMessage, getChatHistoryForAPI, setMessageDebugByTurn } = require("./messageRepository");
const { getTurnInfo } = require("./turnService");
const responseAdapterFactory = require("../adapters/ResponseAdapterFactory");
const { refreshLlamaServerDetection } = require("../adapters/providerRegistry");
const UnifiedResponse = require("../adapters/UnifiedResponse");
const { addToolEvent } = require("./toolEventService");


// Only for error text in messages and logs.
function truncate(str, max) {
    if (typeof str !== "string") str = JSON.stringify(str ?? "");
    return str.length <= max ? str : str.slice(0, max) + "\n[truncated]";
}

// The compaction prompt, user-editable in the System tab. It is the only thing added to the
// conversation, and it is shown on the request block.
function compactionPrompt() {
    const custom = String((getCurrentSettings() || {}).compactionPromptTemplate || "").trim();
    return custom || DEFAULT_COMPACTION_TEMPLATE;
}

// STREAM a summary completion from the active provider, invoking onDelta(text) for
// each new chunk of assistant text as it arrives, and resolving with the full text.
// Reuses the adapter's request conversion + streaming chunk parser (processChunk),
// so it handles every provider the normal response path does. onDelta lets callers
// forward the summary to the UI live (SSE), the same way tool dropdowns stream.
async function requestSummary(messages, { tools, effort, silenceMs = 0 }, onDelta, signal) {
    // The same settings a chat turn is built with, so the cached prefix still matches.
    const settings = { ...getCurrentSettings(), thinkingEffort: effort || "default" };
    await refreshLlamaServerDetection(settings.apiUrl);
    return new Promise((resolve, reject) => {
        if (signal?.aborted) return reject(new Error("Stopped by user"));
        signal?.addEventListener("abort", () => reject(new Error("Stopped by user")), { once: true });
        const adapter = responseAdapterFactory.getAdapter(settings);

        const unified = responseAdapterFactory.createUnifiedRequest(messages, tools, settings.modelName);
        const requestData = adapter.convertRequest(unified, settings);
        requestData.stream = true;

        const targetUrl = adapter.getEndpointUrl(settings);
        const headers = { ...adapter.getHeaders(settings) };
        const body = JSON.stringify(requestData);
        headers["Content-Length"] = Buffer.byteLength(body);

        const url = new URL(targetUrl);
        const options = {
            hostname: url.hostname,
            port: url.port,
            path: url.pathname + url.search,
            method: "POST",
            headers,
            signal,
        };
        const transport = url.protocol === "https:" ? https : http;

        const response = new UnifiedResponse().setProvider(adapter.providerName);
        const context = adapter.createContext(settings.modelName, { enabled: settings.thinkingEffort !== "off" });
        let emitted = 0; // chars of response.content already forwarded via onDelta
        let thought = 0; // same, for response.reasoning

        const flushDelta = () => {
            const reasoning = response.reasoning || "";
            if (reasoning.length > thought) {
                const delta = reasoning.slice(thought);
                thought = reasoning.length;
                try { onDelta?.(delta, "reasoning"); } catch (_) {}
            }
            const full = response.content || "";
            if (full.length > emitted) {
                const delta = full.slice(emitted);
                emitted = full.length;
                if (typeof onDelta === "function") {
                    try { onDelta(delta); } catch (_) {}
                }
            }
        };

        let lostReason = "The connection dropped before the summary finished";
        const apiReq = transport.request(options, (apiRes) => {
            // A connection that dies mid-reply never emits 'end'.
            apiRes.on("close", () => { if (!apiRes.complete) reject(new Error(lostReason)); });
            if (apiRes.statusCode !== 200) {
                let errRaw = "";
                apiRes.on("data", (c) => (errRaw += c));
                apiRes.on("end", () => reject(new Error(`Summary provider error [${apiRes.statusCode}]: ${truncate(errRaw, 500)}`)));
                return;
            }
            apiRes.on("data", (chunk) => {
                try {
                    adapter.processChunk(chunk, response, context);
                    flushDelta();
                } catch (e) {
                    // A malformed chunk shouldn't abort the whole summary; keep going.
                    log(`[COMPACT] summary chunk parse error: ${e.message}`);
                }
            });
            apiRes.on("end", () => {
                flushDelta();
                // How much of the request the provider already had cached (llama-server).
                if (response.timings) log(`[COMPACT] Summary prompt: ${response.timings.cache_n} tokens cached, ${response.timings.prompt_n} processed`);
                const text = (response.content || "").trim();
                if (!text) return reject(new Error("Summary provider returned empty text"));
                // Half a summary must not replace the conversation.
                if (response.truncated) return reject(new Error("The summary was cut off by the reply limit"));
                if (!response.finished) return reject(new Error("The provider ended the summary before it was finished"));
                resolve(text);
            });
        });
        apiReq.on("error", reject);
        if (silenceMs) apiReq.setTimeout(silenceMs, () => {
            lostReason = "The provider went silent";
            apiReq.destroy(new Error(lostReason));
        });
        apiReq.write(body);
        apiReq.end();
    });
}

// A compaction is a request/response PAIR of ordinary message rows, exactly like a
// normal user/assistant exchange — and, like one, the REQUEST is persisted FIRST (it's
// the call we're about to make), then the RESPONSE is persisted when it comes back.
//   - compaction_request: role 'user'. content = the prompt SHELL (instruction +
//     template; NO transcript — that's appended at send time). OWNS the boundary metadata
//     (coveredTurnIds/keptTurnIds/model) + the expanded prompt (debug panel).
//   - compaction_response: role 'system'. content = the summary. Links back to its
//     request (requestTurnId); where applyCompaction starts collection.
// Request and response are related but NOT the same node. A request may exist WITHOUT a
// response (the summary call failed) — that orphan stays, is retryable, and is ignored
// by applyCompaction (which keys off the response).

// Persist the compaction request up front, before the model call.
async function saveCompactionRequest(chatId, {
    promptShell, parentTurnId, coveredTurnIds, keptTurnIds, model, keptMessages,
}) {
    const reqInfo = getTurnInfo(parentTurnId, null);
    reqInfo.turn_type = "compaction_request";
    const requestMeta = {
        coveredTurnIds, keptTurnIds,
        model: model || null,
        expandedPrompt: promptShell, // what the debug panel shows as sent
        keptMessages,            // reused when the response is retried
        createdAt: new Date().toISOString(),
    };
    await saveMessage(chatId, {
        role: "user",
        content: promptShell || "",
        turn_type: "compaction_request",
        debug_data: { compaction: requestMeta },
    }, reqInfo, null);
    return { request_turn_id: reqInfo.turn_id, parent_turn_id: reqInfo.parent_turn_id, meta: requestMeta };
}

// Persist the compaction response after the summary streams, parented on the request.
// The response turn is SELF-CONTAINED — it holds everything below the hard boundary:
//   1. the summary as a `system` message (first), then
//   2. a COPY of each kept-tail message (roles preserved), as its own new row sharing
//      this turn's turn_id.
// This is what makes the boundary hard: collection never looks above the line — it takes
// this turn's messages (summary + kept copies) + everything after. The originals above
// stay as frozen archive. `keptMessages` = the raw kept-tail message objects to copy.
async function saveCompactionResponse(chatId, {
    summary, reasoning, requestTurnId, keptMessages, coveredTurnIds, keptTurnIds, model,
}) {
    const resInfo = getTurnInfo(requestTurnId, null);
    resInfo.turn_type = "compaction_response";
    const responseMeta = {
        requestTurnId,
        // Informational only now (debug panel / "what was folded/kept"); NOT used by
        // collection, which slices at the boundary rather than subtracting by id.
        coveredTurnIds, keptTurnIds,
        model: model || null,
        createdAt: new Date().toISOString(),
    };

    // 1) The summary (system), first message of the turn.
    await saveMessage(chatId, {
        role: "system",
        content: summary || "",
        reasoning: reasoning || null,
        turn_type: "compaction_response",
        debug_data: { compaction: responseMeta },
    }, resInfo, null);

    // 2) A copy of each kept-tail message, sharing this turn's turn_id (so they belong to
    //    the response turn). compaction_kept marks them as boundary-carried copies —
    //    rendered only inside the dropdown, never as standalone chat turns.
    for (const km of (keptMessages || [])) {
        await saveMessage(chatId, {
            role: km.role,
            content: km.content,
            tool_calls: km.tool_calls || null,
            tool_call_id: km.tool_call_id || null,
            tool_name: km.tool_name || null,
            reasoning: km.reasoning || null,
            turn_type: "compaction_kept",
        }, resInfo, null);
    }

    return { turn_id: resInfo.turn_id, parent_turn_id: resInfo.parent_turn_id, meta: responseMeta };
}

// Boundary turn types a compaction emits: the request, the response (summary), and the
// copied kept messages. They are NOT source conversation content — they define/carry the
// boundary. Excluded from what a re-compaction folds, and stripped when no boundary
// applies. (compaction_kept rows share the response's turn_id, so at the TURN level they
// group under the response; this set matters at the message level.)
const BOUNDARY_TURN_TYPES = new Set(["compaction_request", "compaction_response", "compaction_kept"]);
function isBoundaryTurnType(t) { return BOUNDARY_TURN_TYPES.has(t); }

// Real token counts of each model step, read from the saved provider usage.
function measuredTokens(messageId) {
    const { db } = require("../config/database");
    const { stepTokens } = require("./contextUsageService");
    if (!messageId) return null;
    const row = db.prepare("SELECT debug_data FROM messages WHERE id = ?").get(messageId);
    try {
        const response = JSON.parse(row?.debug_data || "{}").response;
        return stepTokens(response?.usage, response?.timings);
    } catch (_) {
        return null;
    }
}

// A step is what can be kept on its own: a user message, or an assistant message with the
// tool results after it. A tool call is never separated from its result.
function stepStarts(view) {
    const starts = [];
    view.forEach((m, i) => {
        const toolImage = m.role === "user" && m.turn_type === "response"; // view_image output
        if (m.role === "assistant" || (m.role === "user" && !toolImage)) starts.push(i);
    });
    return starts;
}

// Index where the kept part begins: the newest steps whose measured size fits `budget`.
// view.length when nothing is kept; null when every step fits, so there is nothing to fold.
// `tailEstimate` covers messages after the last measured step.
function keptFrom(view, budget, usageOf, tailEstimate = 0) {
    const counts = view.map((m) => (m.role === "assistant" ? usageOf(m.id) : null));
    const last = counts.findLastIndex(Boolean);
    if (last < 0) return view.length; // no real counts yet: keep nothing rather than guess
    const total = counts[last].prompt + counts[last].completion + tailEstimate;
    // Tokens the conversation held before view[i].
    const sizeBefore = (i) => {
        if (counts[i]) return counts[i].prompt;
        for (let j = i - 1; j >= 0; j--) if (counts[j]) return counts[j].prompt + counts[j].completion;
        return null;
    };
    const starts = stepStarts(view);
    let cut = view.length;
    for (let s = starts.length - 1; s > 0; s--) {
        const before = sizeBefore(starts[s]);
        if (before === null || total - before > budget) return cut;
        cut = starts[s];
    }
    return starts.length > 1 ? null : cut;
}

async function summaryWindow() {
    const { detectWindow } = require("./contextUsageService");
    const settings = getCurrentSettings() || {};
    return (await detectWindow(settings.apiUrl, settings)) || Number(settings.contextWindowOverride) || 0;
}

// Tokens of the newest steps kept as written: the Keep % of the window. None if unknown.
async function keepBudget() {
    const share = Number((getCurrentSettings() || {}).compactionKeepPct);
    return Math.floor((await summaryWindow()) * (Number.isFinite(share) ? share : 15) / 100);
}

function copyMessage(m) {
    return {
        role: m.role,
        content: m.content,
        tool_calls: m.tool_calls || null,
        tool_call_id: m.tool_call_id || null,
        tool_name: m.tool_name || null,
        reasoning: m.reasoning || null,
    };
}

// Run a compaction for a chat on the branch ending at `anchorTurnId` (default: the newest
// turn). `tools` and `effort` must match what chat turns are sent with. `promptOverride` is an
// edited prompt from Edit & Retry on a compaction request. Returns { ok, record, reason }.
async function runCompactChat(chatId, { anchorTurnId = null, requestId = null, promptOverride = null, tools = [], effort = null, emit = null, signal = null, keepNothing = false, silenceMs = 0 } = {}) {
    // Progress events go to the request's tool channel, or to `emit` when the caller has a
    // stream of its own (mid-response compaction).
    const send = emit || ((type, data) => { if (requestId) addToolEvent(requestId, { type, data }); });

    const { db } = require("../config/database");
    const anchor = anchorTurnId
        || db.prepare("SELECT turn_id FROM messages WHERE chat_id = ? ORDER BY id DESC LIMIT 1").get(chatId)?.turn_id;
    if (!anchor) return { ok: false, reason: "empty_history" };

    const view = applyCompaction(getChatHistoryForAPI(chatId, anchor));
    if (!stepStarts(view).length) return { ok: false, reason: "empty_history" };

    const { estimateTokens } = require("./contextUsageService");
    const lastStep = view.findLastIndex((m) => m.role === "assistant" && measuredTokens(m.id));
    // keepNothing: the provider already rejected this size, so fold all of it.
    const cut = keepNothing ? view.length
        : keptFrom(view, await keepBudget(), measuredTokens, estimateTokens(view.slice(lastStep + 1)));
    if (cut === null) return { ok: false, reason: "nothing_to_compact" };

    // The summary reads the whole conversation; the newest steps are also copied after it.
    const tail = view.slice(cut);
    const turnIds = (list) => [...new Set(list.map((m) => m.turn_id).filter(Boolean))];
    const coveredTurnIds = turnIds(view);
    const keptTurnIds = turnIds(tail);
    // The system prompt is carried over with the kept messages.
    const system = view.find((m) => m.role === "system");
    const keptMessages = [...(system ? [system] : []), ...tail].map(copyMessage);
    const promptShell = (promptOverride && promptOverride.trim()) ? promptOverride : compactionPrompt();
    const model = getCurrentSettings().modelName || null;

    log(`[COMPACT] Summarizing ${view.length} message(s), keeping ${tail.length}, for chat ${chatId}`);

    // 1) Persist the REQUEST up front, so it renders before the model responds.
    const req = await saveCompactionRequest(chatId, {
        promptShell, parentTurnId: anchor, coveredTurnIds, keptTurnIds, model,
        keptMessages,
    });
    send("compaction_start", {
        strategy: "summarize", model, coveredTurnCount: coveredTurnIds.length,
        request_turn_id: req.request_turn_id, parent_turn_id: req.parent_turn_id,
        shell: promptShell, coveredTurnIds, keptTurnIds, expandedPrompt: promptShell,
    });

    // 2) Stream the summary.
    let summary;
    let reasoning = "";
    try {
        summary = await requestSummary([...view, { role: "user", content: promptShell }], { tools, effort, silenceMs }, (delta, kind) => {
            if (kind === "reasoning") reasoning += delta;
            send(kind === "reasoning" ? "compaction_reasoning" : "compaction_delta", { text: delta });
        }, signal);
        if (signal?.aborted) throw new Error("Stopped by user");
    } catch (err) {
        log(`[COMPACT] Summary failed for request ${req.request_turn_id}: ${err.message}`);
        send("compaction_failed", { request_turn_id: req.request_turn_id, message: err.message });
        await saveStoppedCompaction(chatId, req.request_turn_id, err, signal);
        return { ok: false, reason: signal?.aborted ? "cancelled" : "summary_failed", request: req, error: err.message };
    }

    // 3) Persist the RESPONSE parented on the request: summary + copied kept messages.
    const res = await saveCompactionResponse(chatId, {
        summary, reasoning, requestTurnId: req.request_turn_id, keptMessages, coveredTurnIds, keptTurnIds, model,
    });
    send("compaction_done", {
        turn_id: res.turn_id, parent_turn_id: res.parent_turn_id,
        request_turn_id: req.request_turn_id, summary, coveredTurnIds, keptTurnIds, model,
    });

    log(`[COMPACT] Saved compaction for chat ${chatId} (response turn ${res.turn_id})`);
    return { ok: true, record: { request_turn_id: req.request_turn_id, turn_id: res.turn_id, parent_turn_id: res.parent_turn_id, meta: res.meta } };
}

// A stopped or failed summary is saved as a response carrying the usual error state, so it
// renders with the error block and can be retried.
async function saveStoppedCompaction(chatId, requestTurnId, error, signal) {
    const info = getTurnInfo(requestTurnId, null);
    info.turn_type = "compaction_response";
    await saveMessage(chatId, {
        role: "system",
        content: "",
        turn_type: "compaction_response",
        debug_data: {
            compaction: { requestTurnId },
            error: { message: signal?.aborted ? "Generation stopped by user." : error.message },
        },
    }, info, signal?.aborted ? "user_stopped" : "api_error");
}

// Retry a compaction RESPONSE: regenerate ONLY the summary, parented on the EXISTING
// request — a new response sibling under the same request, exactly like retrying a normal
// assistant response makes a new response under the same user turn. The request is NOT
// touched (no new request row), so the branch happens on the response, not the request.
// Reuses the request's stored prompt + boundary metadata verbatim.
async function runRetryCompactionResponse(chatId, { requestTurnId, requestId = null, tools = [], effort = null, signal = null } = {}) {
    const { db } = require("../config/database");
    if (!requestTurnId) return { ok: false, reason: "no_request" };

    // Load the existing request row: its content is the prompt shell; debug_data.compaction
    // holds the exact expanded prompt sent, plus the covered/kept boundary ids.
    const reqRow = db
        .prepare("SELECT turn_id, parent_turn_id, content, debug_data FROM messages WHERE chat_id = ? AND turn_id = ? AND turn_type = 'compaction_request' LIMIT 1")
        .get(chatId, requestTurnId);
    if (!reqRow) return { ok: false, reason: "no_request" };

    let meta = {};
    try { meta = (JSON.parse(reqRow.debug_data || "{}").compaction) || {}; } catch (_) {}
    const prompt = reqRow.content;
    const coveredTurnIds = meta.coveredTurnIds || [];
    const keptTurnIds = meta.keptTurnIds || [];
    const model = meta.model || getCurrentSettings().modelName || null;
    if (!prompt) return { ok: false, reason: "no_prompt" };
    // What the original request summarized: the conversation above it.
    const view = applyCompaction(getChatHistoryForAPI(chatId, reqRow.parent_turn_id));

    // The kept messages were recorded on the request. Older requests only have turn ids.
    const keptMessages = meta.keptMessages ? [...meta.keptMessages] : [];
    for (const tid of meta.keptMessages ? [] : keptTurnIds) {
        const rows = db
            .prepare("SELECT role, content, tool_calls, tool_call_id, tool_name, reasoning FROM messages WHERE chat_id = ? AND turn_id = ? AND (error_state IS NULL OR (role='assistant' AND content!='')) ORDER BY id ASC")
            .all(chatId, tid);
        keptMessages.push(...rows.map(copyMessage));
    }

    if (requestId) {
        addToolEvent(requestId, {
            type: "compaction_start",
            data: {
                strategy: "summarize", model,
                // No NEW request — the live path threads the new response under the EXISTING
                // request turn. request_turn_id IS that existing request; parent_turn_id is
                // its parent (the anchor) so the branch-switch keys correctly.
                request_turn_id: reqRow.turn_id,
                parent_turn_id: reqRow.parent_turn_id,
                retryResponse: true,
                shell: prompt, coveredTurnIds, keptTurnIds, expandedPrompt: prompt,
            },
        });
    }

    let reasoning = "";
    let summary;
    try {
        summary = await requestSummary([...view, { role: "user", content: prompt }], { tools, effort }, (delta, kind) => {
            if (kind === "reasoning") reasoning += delta;
            const type = kind === "reasoning" ? "compaction_reasoning" : "compaction_delta";
            if (requestId) addToolEvent(requestId, { type, data: { text: delta } });
        }, signal);
        if (signal?.aborted) throw new Error("Stopped by user");
    } catch (err) {
        log(`[COMPACT] Response retry summary failed for request ${requestTurnId}: ${err.message}`);
        if (requestId) {
            addToolEvent(requestId, { type: "compaction_failed", data: { request_turn_id: requestTurnId, message: err.message } });
        }
        await saveStoppedCompaction(chatId, requestTurnId, err, signal);
        return { ok: false, reason: signal?.aborted ? "cancelled" : "summary_failed", error: err.message };
    }

    const res = await saveCompactionResponse(chatId, {
        summary, reasoning, requestTurnId, keptMessages, coveredTurnIds, keptTurnIds, model,
    });

    if (requestId) {
        addToolEvent(requestId, {
            type: "compaction_done",
            data: {
                turn_id: res.turn_id, parent_turn_id: res.parent_turn_id,
                request_turn_id: requestTurnId, summary, coveredTurnIds, keptTurnIds, model,
            },
        });
    }

    log(`[COMPACT] Retried response for request ${requestTurnId} (new response turn ${res.turn_id})`);
    return { ok: true, record: { request_turn_id: requestTurnId, turn_id: res.turn_id, parent_turn_id: res.parent_turn_id, meta: res.meta } };
}

// History transform — HARD BOUNDARY. The compaction_response turn is self-contained: it
// holds the summary (system) followed by copies of the kept-tail messages. So collection
// is a simple slice: find the newest compaction_response, take IT + everything after,
// drop everything before. Nothing above the line is ever read. Runs after
// getChatHistoryForAPI.
function applyCompaction(messages) {
    if (!messages || !messages.length) return messages;

    // The boundary is the newest compaction_response (the summary row). The kept copies
    // (turn_type 'compaction_kept') immediately follow it, sharing its turn_id.
    let boundaryIdx = -1;
    for (let i = messages.length - 1; i >= 0; i--) {
        if (messages[i].turn_type === "compaction_response") { boundaryIdx = i; break; }
    }
    if (boundaryIdx === -1) {
        // No boundary reached — strip any stray boundary rows (an orphaned request from an
        // aborted run, or stray kept copies) so they never hit the model.
        return messages.filter((m) => !isBoundaryTurnType(m.turn_type));
    }

    // The system prompt, then the summary as a user-side message (so there is always one),
    // then the kept copies and everything said after the boundary.
    const system = [];
    const rest = [];
    for (let i = boundaryIdx + 1; i < messages.length; i++) {
        const m = messages[i];
        if (m.turn_type === "compaction_request") continue;
        if (m.turn_type !== "compaction_kept") {
            rest.push(m);
            continue;
        }
        (m.role === "system" ? system : rest).push({
            role: m.role,
            content: m.content,
            ...(m.tool_calls ? { tool_calls: m.tool_calls } : {}),
            ...(m.tool_call_id ? { tool_call_id: m.tool_call_id } : {}),
            ...(m.tool_name ? { tool_name: m.tool_name } : {}),
            ...(m.reasoning ? { reasoning: m.reasoning } : {}),
        });
    }
    const summary = String(messages[boundaryIdx].content || "").trim();
    return [
        ...system,
        ...(summary ? [{ role: "user", content: `[Summary of earlier conversation]\n${summary}` }] : []),
        ...rest,
    ];
}

// Summaries in progress, so Stop can cancel them: requestId -> AbortController.
const activeSummaries = new Map();

function cancellable(requestId, run) {
    const controller = new AbortController();
    const done = run(controller.signal).finally(() => activeSummaries.delete(requestId));
    if (requestId) activeSummaries.set(requestId, { controller, done });
    return done;
}

const compactChat = (chatId, options = {}) =>
    cancellable(options.requestId, (signal) => runCompactChat(chatId, { ...options, signal }));
const retryCompactionResponse = (chatId, options = {}) =>
    cancellable(options.requestId, (signal) => runRetryCompactionResponse(chatId, { ...options, signal }));

function cancelCompaction(requestId) {
    const active = activeSummaries.get(requestId);
    if (!active) return null;
    active.controller.abort();
    // Resolves once the stopped response has been saved.
    return active.done.catch(() => {});
}

module.exports = {
    cancelCompaction,
    compactChat,
    retryCompactionResponse,
    applyCompaction,
    keptFrom,
};
