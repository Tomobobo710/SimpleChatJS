// Compaction Service - Context compaction for chats.
//
// A compaction is persisted as an ordinary message row with turn_type='compaction'.
// It carries the (optional) summary text in `content` and a `debug_data.compaction`
// blob describing HOW it was made (which turns it covers/keeps, the prompt, and the
// model used). Because it lives in the
// normal lineage (its own turn_id, parent_turn_id = the last turn it covers), it:
//   - survives reload for free,
//   - participates in branch/steer/retry lineage ordering,
//   - is returned by both the UI history endpoint and getChatHistoryForAPI.
//
// applyCompaction() is the history transform: given the already-assembled linear AI
// message array (from getChatHistoryForAPI), it finds the latest compaction boundary
// and drops the messages the boundary replaces, keeping [summary?, ...messagesAfter].
// The compaction record itself is strategy-agnostic to the transform — the record just
// declares its boundary and (optionally) a summary system message to inject.

const https = require("https");
const http = require("http");
const { log } = require("../utils/logger");
const { getCurrentSettings, numberSetting, DEFAULT_COMPACTION_TEMPLATE } = require("./settingsService");
const { saveMessage, getChatHistoryForAPI, setMessageDebugByTurn } = require("./messageRepository");
const { getTurnInfo, getAncestorTurnIds } = require("./turnService");
const responseAdapterFactory = require("../adapters/ResponseAdapterFactory");
const { refreshLlamaServerDetection } = require("../adapters/providerRegistry");
const UnifiedResponse = require("../adapters/UnifiedResponse");
const { addToolEvent } = require("./toolEventService");


// Only for error text in messages and logs.
function truncate(str, max) {
    if (typeof str !== "string") str = JSON.stringify(str ?? "");
    return str.length <= max ? str : str.slice(0, max) + "\n[truncated]";
}

// Flatten one AI message into a readable transcript line for the summary prompt.
function serializeMessage(msg) {
    const textOf = (content) => {
        if (typeof content === "string") return content;
        if (Array.isArray(content)) {
            return content
                .map((p) => (p.type === "text" ? p.text : `[${p.type}]`))
                .filter(Boolean)
                .join("\n");
        }
        return "";
    };

    if (msg.role === "user") return `[User]: ${textOf(msg.content)}`;
    if (msg.role === "system") return `[System]: ${textOf(msg.content)}`;
    if (msg.role === "tool") return `[Tool result]: ${textOf(msg.content)}`;
    if (msg.role === "assistant") {
        const parts = [];
        const text = textOf(msg.content);
        if (text) parts.push(`[Assistant]: ${text}`);
        if (msg.reasoning) parts.push(`[Assistant reasoning]: ${msg.reasoning}`);
        if (Array.isArray(msg.tool_calls)) {
            for (const tc of msg.tool_calls) {
                const name = tc.function?.name || "tool";
                const args = tc.function?.arguments || "";
                parts.push(`[Assistant tool call]: ${name}(${args})`);
            }
        }
        return parts.join("\n");
    }
    return "";
}

// The compaction prompt TEMPLATE — user-editable (System tab, compactionPromptTemplate);
// falls back to the shipped default. It's the instruction/template/rules middle of the
// prompt; the dynamic head and history wrapper are added around it below.
function summaryTemplate() {
    const s = getCurrentSettings() || {};
    const t = typeof s.compactionPromptTemplate === "string" ? s.compactionPromptTemplate.trim() : "";
    return t || DEFAULT_COMPACTION_TEMPLATE;
}

// Build the prompt SHELL: the dynamic instruction (create / update-with-previous-summary)
// + the editable template/rules. The SHELL contains NO transcript and no placeholder —
// the conversation history is appended AFTER it at model-call time (expandSummaryPrompt).
// This is what's stored on the request row, shown in the dropdown, and edited by Edit &
// Retry — so the transcript is uneditable by construction (it isn't in the shell).
function buildSummaryPromptShell(previousSummary) {
    const head = previousSummary
        ? `Update the anchored summary below using the conversation history that follows.\nPreserve still-true details, remove stale details, and merge in the new facts.\n<previous-summary>\n${previousSummary}\n</previous-summary>`
        : "Create a new anchored summary from the conversation history that follows.";
    return `${head}\n\n${summaryTemplate()}`;
}

// The actual prompt sent to the model = the shell, then the transcript wrapped in a
// <conversation-history> block appended after it.
function expandSummaryPrompt(shell, transcript) {
    return `${shell}\n\n<conversation-history>\n${transcript}\n</conversation-history>`;
}

// STREAM a summary completion from the active provider, invoking onDelta(text) for
// each new chunk of assistant text as it arrives, and resolving with the full text.
// Reuses the adapter's request conversion + streaming chunk parser (processChunk),
// so it handles every provider the normal response path does. onDelta lets callers
// forward the summary to the UI live (SSE), the same way tool dropdowns stream.
async function requestSummary(promptText, onDelta, signal) {
    const settings = getCurrentSettings();
    await refreshLlamaServerDetection(settings.apiUrl);
    return new Promise((resolve, reject) => {
        if (signal?.aborted) return reject(new Error("Stopped by user"));
        signal?.addEventListener("abort", () => reject(new Error("Stopped by user")), { once: true });
        const adapter = responseAdapterFactory.getAdapter(settings);

        const unified = responseAdapterFactory.createUnifiedRequest(
            [{ role: "user", content: promptText }],
            [],
            settings.modelName
        );
        const requestData = adapter.convertRequest(unified, settings);
        requestData.stream = true;
        // Never let tools sneak into a summary call.
        delete requestData.tools;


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
        const context = adapter.createContext(settings.modelName, null);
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

        const apiReq = transport.request(options, (apiRes) => {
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
                const text = (response.content || "").trim();
                if (!text) return reject(new Error("Summary provider returned empty text"));
                resolve(text);
            });
        });
        apiReq.on("error", reject);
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
    promptShell, expandedPrompt, parentTurnId, coveredTurnIds, keptTurnIds, model,
    keptMessages, note,
}) {
    const reqInfo = getTurnInfo(parentTurnId, null);
    reqInfo.turn_type = "compaction_request";
    const requestMeta = {
        coveredTurnIds, keptTurnIds,
        model: model || null,
        expandedPrompt,          // the real prompt sent — surfaced in the debug panel
        keptMessages,            // reused when the response is retried
        note,                    // what was shortened to fit, shown on the block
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

// Group a linear AI-message array into turns (by turn_id), preserving order. Each
// turn carries its parent_turn_id and turn_type. Used to decide the compaction split.
function groupTurns(messages) {
    const turns = [];
    const index = new Map();
    for (const m of messages) {
        const key = m.turn_id || "__none__";
        if (!index.has(key)) {
            const t = { turnId: m.turn_id || null, parentTurnId: m.parent_turn_id || null, turnType: m.turn_type || null, messages: [] };
            index.set(key, t);
            turns.push(t);
        }
        index.get(key).messages.push(m);
    }
    return turns;
}

// Boundary turn types a compaction emits: the request, the response (summary), and the
// copied kept messages. They are NOT source conversation content — they define/carry the
// boundary. Excluded from what a re-compaction folds, and stripped when no boundary
// applies. (compaction_kept rows share the response's turn_id, so at the TURN level they
// group under the response; this set matters at the message level.)
const BOUNDARY_TURN_TYPES = new Set(["compaction_request", "compaction_response", "compaction_kept"]);
function isBoundaryTurnType(t) { return BOUNDARY_TURN_TYPES.has(t); }

// Latest summary text on the SAME BRANCH as the anchor (newest compaction_response
// among the anchor's ancestor turn IDs wins), or null. Lineage-scoped so a summary
// from a different branch never leaks into this branch's prompt shell. Returns null
// if the anchor has no compaction ancestor (first compaction on this branch).
function getLatestSummary(chatId, anchorTurnId = null) {
    const { db } = require("../config/database");
    if (!anchorTurnId) return null;
    const ancestorIds = getAncestorTurnIds(chatId, anchorTurnId);
    if (!ancestorIds.length) return null;
    const placeholders = ancestorIds.map(() => "?").join(",");
    const row = db
        .prepare(`SELECT content FROM messages WHERE chat_id = ? AND turn_type = 'compaction_response' AND error_state IS NULL AND content != '' AND turn_id IN (${placeholders}) ORDER BY id DESC LIMIT 1`)
        .get(chatId, ...ancestorIds);
    return row ? row.content : null;
}

// Estimated tokens of a turn's text, matching contextUsageService.
function turnTokens(turn) {
    let chars = 0;
    for (const m of turn.messages) chars += serializeMessage(m).length;
    return Math.ceil(chars / numberSetting("charsPerToken"));
}

// Room kept for the summary reply. A window too small for the minimum keeps only the share.
function summaryReserve(window) {
    const min = numberSetting("summaryReserveMinTokens");
    return Math.max(Math.floor(window * numberSetting("summaryReservePct") / 100), window >= 2 * min ? min : 0);
}

// Each rejected summary request retries at the next of these shares of the rejected size.
function shrinkSteps() {
    const text = getCurrentSettings().summaryRetrySizes ?? "85, 70, 50, 35";
    return String(text).split(",").map(Number).filter((n) => n > 0 && n < 100).map((n) => n / 100);
}

const MARKER = "[...earlier conversation omitted to fit the summary request...]\n\n";

async function summaryWindow() {
    const { detectWindow } = require("./contextUsageService");
    const settings = getCurrentSettings() || {};
    return (await detectWindow(settings.apiUrl, settings)) || Number(settings.contextWindowOverride) || 0;
}

// Tokens of recent turns kept verbatim: a share of the context window,
// never more than the room left for the summary request, so the kept tail always fits.
// An unknown window uses the token setting instead.
async function keepBudget(settings) {
    const window = await summaryWindow();
    const share = Number.isFinite(settings.compactionKeepPct) ? settings.compactionKeepPct : 15;
    if (!(window > 0)) return numberSetting("compactionKeepTokens");
    const reserve = summaryReserve(window);
    const room = window - reserve;
    return Math.min(Math.floor(window * share / 100), room);
}

// The summarizer reads everything whole. Only when that cannot fit in `maxChars` is anything
// shortened: tool results first, oldest first and only as far as needed, then the oldest text.
// Returns the transcript and a note saying what was done (null when nothing was).
function fitTranscript(messages, maxChars) {
    const lines = messages.map(serializeMessage);
    const join = () => lines.filter(Boolean).join("\n\n");
    let transcript = join();
    if (transcript.length <= maxChars) return { transcript, note: null };

    let over = transcript.length - maxChars;
    let trimmed = 0;
    for (let i = 0; i < messages.length && over > 0; i++) {
        if (messages[i].role !== "tool") continue;
        const stub = "[Tool result]: [left out to fit the summary request]";
        const cut = lines[i].length - stub.length;
        if (cut <= 0) continue;
        if (cut <= over) {
            lines[i] = stub;
            over -= cut;
        } else {
            const keep = Math.max(stub.length, lines[i].length - over - stub.length);
            lines[i] = `${lines[i].slice(0, keep)}\n[rest left out to fit the summary request]`;
            over = 0;
        }
        trimmed++;
    }
    const notes = [];
    if (trimmed) notes.push(`${trimmed} tool result(s) shortened`);
    transcript = join();
    if (transcript.length > maxChars) {
        const kept = transcript.slice(transcript.length - Math.max(0, maxChars - MARKER.length));
        const boundary = kept.indexOf("\n\n");
        transcript = MARKER + (boundary >= 0 ? kept.slice(boundary + 2) : kept);
        notes.push("oldest conversation left out");
    }
    return { transcript, note: `To fit the summary request: ${notes.join(", ")}.` };
}

// Characters available to the transcript, keeping room in the window for the reply.
async function transcriptRoom(promptShell) {
    const window = await summaryWindow();
    if (!(window > 0)) return Infinity;
    const reserve = summaryReserve(window);
    return (window - reserve) * numberSetting("charsPerToken") - expandSummaryPrompt(promptShell, "").length;
}

// Newest turns kept verbatim, by token budget. Walks back from the newest
// turn while the running total fits `keepTokens`. Turns are the lineage unit, so the cut is
// at a turn boundary: a tool call and its result always stay together. If everything fits,
// keep only the latest user exchange rather than duplicating the whole chat beside the summary.
function selectTailByTokens(contentTurns, keepTokens) {
    let total = 0;
    let start = contentTurns.length;
    while (start > 0) {
        const next = total + turnTokens(contentTurns[start - 1]);
        if (next > keepTokens) break;
        total = next;
        start--;
    }
    if (start > 0) return start;
    // Everything fits: keep from the latest user turn on (or summarize all if there is none).
    const latestUser = contentTurns.findLastIndex((t) => t.messages.some((m) => m.role === "user"));
    return latestUser > 0 ? latestUser : contentTurns.length;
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

// The latest request, plus the latest tool round when it fits the keep budget. Nothing is
// shortened: a round that does not fit is summarized like everything else.
function currentWork(messages, keepTokens) {
    const request = messages.findLast((m) => m.role === "user" && m.turn_type === "request");
    const at = messages.findLastIndex((m) => m.role === "assistant" && m.tool_calls);
    let round = at < 0 ? [] : messages.slice(at);
    if (turnTokens({ messages: round }) > keepTokens) round = [];
    const keepRequest = request && (getCurrentSettings().compactionKeepRequest !== false
        || turnTokens({ messages: [request, ...round] }) <= keepTokens);
    return keepRequest ? [request, ...round] : round;
}

// Run a compaction for a chat on the active branch. `anchorTurnId` restricts history to that
// lineage (pass the current terminal turn); null = full history. The newest turns within
// `keepTokens` (default: keepBudget from settings) stay verbatim; older turns are summarized.
// Returns { ok, record, reason }. `promptOverride` (optional): an edited prompt SHELL used
// instead of the templated one (Edit & Retry on a compaction request).
async function runCompactChat(chatId, { keepTokens, anchorTurnId = null, requestId = null, promptOverride = null, continuing = false, emit = null, signal = null } = {}) {
    // Progress events go to the request's tool channel, or to `emit` when the caller has a
    // stream of its own (mid-response compaction).
    const send = emit || ((type, data) => { if (requestId) addToolEvent(requestId, { type, data }); });
    const s = getCurrentSettings() || {};
    const budget = Number.isFinite(keepTokens) ? keepTokens : await keepBudget(s);

    const messages = getChatHistoryForAPI(chatId, anchorTurnId);
    if (!messages.length) return { ok: false, reason: "empty_history" };

    // Content turns only (prior compaction boundary turns aren't content).
    const turns = groupTurns(messages);
    const contentTurns = turns.filter((t) => !isBoundaryTurnType(t.turnType));
    if (contentTurns.length === 0) return { ok: false, reason: "empty_history" };

    const splitAt = selectTailByTokens(contentTurns, Math.max(0, budget));
    const headTurns = contentTurns.slice(0, splitAt);
    const tailTurns = contentTurns.slice(splitAt);

    // Nothing older than the kept tail — the budget already covers the whole chat.
    if (headTurns.length === 0) return { ok: false, reason: "nothing_to_compact" };

    const coveredTurnIds = headTurns.map((t) => t.turnId).filter(Boolean);
    const keptTurnIds = tailTurns.map((t) => t.turnId).filter(Boolean);
    // The kept tail's messages — these get COPIED into the response turn (the hard
    // boundary carries everything below it). Roles/tool fields preserved.
    let tail = tailTurns.flatMap((t) => t.messages);
    // Mid-response: the model needs the request it is working on and its latest tool round,
    // even when the turn holding them is too big to keep whole.
    if (continuing && !tail.some((m) => m.turn_type === "request")) {
        tail = currentWork(contentTurns.flatMap((t) => t.messages), budget);
    }
    // The system prompt is a message of the first turn; it must survive the boundary.
    const systemPrompt = messages.find((m) => m.role === "system" && !isBoundaryTurnType(m.turn_type));
    if (systemPrompt && !tail.includes(systemPrompt)) tail = [systemPrompt, ...tail];
    const keptMessages = tail.map(copyMessage);
    // Parent = the terminal turn of the branch, so the compaction pair threads inline at
    // the tip (it becomes the new leaf); the next user message parents onto it.
    const parentTurnId =
        anchorTurnId ||
        keptTurnIds[keptTurnIds.length - 1] ||
        coveredTurnIds[coveredTurnIds.length - 1] ||
        null;

    // Find a previous summary to update rather than start fresh. Compaction records
    // are lineage-transparent (their parent is the last covered turn, not on the tail's
    // ancestor chain), so the anchored history query may not include them — look the
    // latest one up directly instead of scanning `turns`.
    const previousSummary = getLatestSummary(chatId, anchorTurnId);

    // Compaction is summarize-only. Build the prompt SHELL (stored on the request), then
    // append the transcript for the model call. An edited shell (Edit & Retry) is used
    // verbatim; the transcript is appended after it either way.
    const headMessages = headTurns.flatMap((t) => t.messages);
    const promptShell = (promptOverride && promptOverride.trim())
        ? promptOverride
        : buildSummaryPromptShell(previousSummary);
    // The summary call must itself fit the model window.
    const fit = fitTranscript(headMessages, await transcriptRoom(promptShell));
    const expandedPrompt = expandSummaryPrompt(promptShell, fit.transcript);
    const model = getCurrentSettings().modelName || null;

    log(`[COMPACT] Summarizing ${headMessages.length} message(s) across ${headTurns.length} turn(s) for chat ${chatId}`);

    // 1) Persist the REQUEST up front — it's the call we're about to make. It exists in
    //    the DB (and renders) before the model responds, just like a normal request.
    const req = await saveCompactionRequest(chatId, {
        promptShell, expandedPrompt, parentTurnId, coveredTurnIds, keptTurnIds, model,
        keptMessages, note: fit.note,
    });

    // Announce start WITH the request turn so the client can render the request turn
    // immediately, then stream the response beneath it.
    send("compaction_start", {
                strategy: "summarize", model, coveredTurnCount: headTurns.length,
                request_turn_id: req.request_turn_id,
                parent_turn_id: req.parent_turn_id,
                shell: promptShell, note: fit.note,
                coveredTurnIds, keptTurnIds, expandedPrompt,
            });

    // 2) Stream the summary. On failure the request row STAYS (orphan, retryable) — we
    //    surface the error and let the caller decide; applyCompaction ignores it.
    let summary;
    let reasoning = "";
    try {
        summary = await requestSummaryShrinking(promptShell, headMessages, expandedPrompt, (delta, kind) => {
            if (kind === "reasoning") {
                reasoning += delta;
                send("compaction_reasoning", { text: delta });
            } else {
                send("compaction_delta", { text: delta });
            }
        }, signal, (shrunk) => {
            // The provider refused the first size: record what was actually sent.
            setMessageDebugByTurn(chatId, req.request_turn_id, "compaction_request",
                { compaction: { ...req.meta, expandedPrompt: shrunk.prompt, note: shrunk.note } });
        });
        if (signal?.aborted) throw new Error("Stopped by user");
    } catch (err) {
        log(`[COMPACT] Summary failed; leaving orphan request ${req.request_turn_id}: ${err.message}`);
        send("compaction_failed", { request_turn_id: req.request_turn_id, message: err.message });
        await saveStoppedCompaction(chatId, req.request_turn_id, err, signal);
        return { ok: false, reason: signal?.aborted ? "cancelled" : "summary_failed", request: req, error: err.message };
    }

    // 3) Persist the RESPONSE parented on the request — summary + copied kept messages.
    const res = await saveCompactionResponse(chatId, {
        summary, reasoning, requestTurnId: req.request_turn_id, keptMessages, coveredTurnIds, keptTurnIds, model,
    });

    send("compaction_done", {
                turn_id: res.turn_id,
                parent_turn_id: res.parent_turn_id,
                request_turn_id: req.request_turn_id,
                summary, coveredTurnIds, keptTurnIds, model,
            });

    log(`[COMPACT] Saved compaction for chat ${chatId} (response turn ${res.turn_id})`);
    return { ok: true, record: { request_turn_id: req.request_turn_id, turn_id: res.turn_id, parent_turn_id: res.parent_turn_id, meta: res.meta } };
}

// A rejected summary (context overflow) is retried with a smaller transcript: the target is the
// rejected size times the next retry size, and the oldest transcript is dropped first.
async function requestSummaryShrinking(promptShell, messages, prompt, onDelta, signal, onShrink) {
    const window = await summaryWindow();
    let current = prompt;
    for (let rejections = 0; ; rejections++) {
        try {
            return await requestSummary(current, onDelta, signal);
        } catch (err) {
            const overflow = /context|too large|exceed|maximum/i.test(err.message || "");
            const step = shrinkSteps()[rejections];
            if (!overflow || step === undefined || !(window > 0)) throw err;
            const shellChars = expandSummaryPrompt(promptShell, "").length;
            const fit = fitTranscript(messages, Math.floor(current.length * step) - shellChars);
            current = expandSummaryPrompt(promptShell, fit.transcript);
            log(`[COMPACT] Summary rejected (${err.message.slice(0, 120)}); shrinking to ${step * 100}%`);
            onShrink({ prompt: current, note: fit.note });
        }
    }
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
async function runRetryCompactionResponse(chatId, { requestTurnId, requestId = null, signal = null } = {}) {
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
    const expandedPrompt = meta.expandedPrompt;
    const coveredTurnIds = meta.coveredTurnIds || [];
    const keptTurnIds = meta.keptTurnIds || [];
    const model = meta.model || getCurrentSettings().modelName || null;
    if (!expandedPrompt) return { ok: false, reason: "no_prompt" };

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
                shell: reqRow.content, coveredTurnIds, keptTurnIds, expandedPrompt,
            },
        });
    }

    let reasoning = "";
    let summary;
    try {
        summary = await requestSummary(expandedPrompt, (delta, kind) => {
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

    // Everything from the boundary onward. Drop the compaction REQUEST (a stray earlier
    // one could sit after the boundary in unusual orderings) — it's prompt bookkeeping.
    const result = [];
    for (let i = boundaryIdx; i < messages.length; i++) {
        const m = messages[i];
        if (m.turn_type === "compaction_request") continue;
        if (i === boundaryIdx) {
            // The summary row → a clean system message. (Skip if somehow empty.)
            if (m.content && String(m.content).trim()) {
                result.push({ role: "system", content: `[Summary of earlier conversation]\n${m.content}` });
            }
            continue;
        }
        if (m.turn_type === "compaction_kept") {
            // A copied kept message → send it as its real role, without the marker.
            result.push({
                role: m.role,
                content: m.content,
                ...(m.tool_calls ? { tool_calls: m.tool_calls } : {}),
                ...(m.tool_call_id ? { tool_call_id: m.tool_call_id } : {}),
                ...(m.tool_name ? { tool_name: m.tool_name } : {}),
                ...(m.reasoning ? { reasoning: m.reasoning } : {}),
            });
            continue;
        }
        // Any real turn after the boundary (new conversation) passes through as-is.
        result.push(m);
    }
    // Providers expect one leading system message: fold the carried system prompt into it.
    const prompt = result.findIndex((m, i) => i > 0 && m.role === "system" && typeof m.content === "string");
    if (prompt > 0 && result[0].role === "system") {
        result[0] = { role: "system", content: `${result[prompt].content}\n\n${result[0].content}` };
        result.splice(prompt, 1);
    }
    return result;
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
    // exported for potential reuse/testing
    groupTurns,
};
