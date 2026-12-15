// Goal mode: keeps sending a prompt to one project's agent, lap after lap, until a stop
// rule or the user ends it. A lap is one prompt plus everything the agent does until it
// stops replying. See detachedResponse.js for how a lap runs without a window.

const crypto = require('crypto');
const { log } = require('../utils/logger');
const { startDetachedResponse } = require('./detachedResponse');
const { flagSteerBreak, takeLoop } = require('./chatStreamService');
const { saveMessage } = require('./messageRepository');
const { getTurnInfo } = require('./turnService');
const { getCurrentSettings } = require('./settingsService');
const { loadEnabledTools } = require('./mcpService');
const checkpointService = require('./checkpointService');
const projectService = require('./projectService');
const { isContextOverflow } = require('../utils/contextOverflow');

const DEFAULTS = {
    goal: 'Describe what you want built, and what makes it good.',
    guidelines: [
        'You are working alone on this project over many laps. Nobody is watching and nobody can answer questions, so make reasonable decisions and write down the ones that matter.',
        '',
        'Keep your memory in files, because your context can be cleared or summarized at any time:',
        '- GOAL_PLAN.md: the task list, checked off as you go.',
        '- GOAL_NOTES.md: decisions, how to build and run the project, and what you learned the hard way.',
        'Read both before doing anything else, and create them if they are missing.',
        '',
        'Maintain a git repository for this project. Make sure all work is committed, with messages that say what changed and why. Never push.',
        '',
        'Work in small steps that leave the project working. Run builds and tests in the foreground and wait for them. Call something done only after you have seen it work, and say so plainly when you could not check it.',
        'You are responsible for the system resources you use. Never leave unknown background jobs running: keep track of every job you start with shell_run in background mode, stop it with job_kill when you are done with it, and check job_list before starting more.',
        'If something fails twice the same way, write down what you know, then try a different approach or move to another task.',
    ].join('\n'),
    eachLap: [
        'This lap:',
        '1. Read the plan and notes, and check that the project still works.',
        '2. Pick the most valuable unfinished task. Split it if it is too big for one lap.',
        '3. Do it and verify it.',
        '4. Update the plan and notes so the next lap can continue from them.',
        '5. If no task is left, try the result the way a user would, and add tasks for its weakest parts.',
        '',
        'Start your final reply with one line saying what you did.',
    ].join('\n'),
    freshChat: false,   // false: every lap adds to the same chat
    maxLaps: 50,        // for all limits, 0 = unlimited / off
    noChangeLaps: 5,
    maxErrors: 5,
    retries: 5,         // provider unreachable
    retryDelaySec: 30,
    silenceMinutes: 10, // give up on a model that sends nothing for this long
    loopToolRepeats: 10, // same tool calls with the same results this many times through
    loopTextRepeats: 10, // same block of text this many times in a row
    maxLoopedLaps: 5,    // laps in a row that end in a loop
    nudge: 'You are repeating yourself: {what} has happened {count} times in a row. Stop doing that. Say in one line what is blocking you, then try a different approach or move to another task.',
    effort: 'default',
};
const LIMITS = ['maxLaps', 'noChangeLaps', 'maxErrors', 'retries', 'retryDelaySec', 'loopToolRepeats', 'loopTextRepeats', 'maxLoopedLaps'];

const MAX_TIMER_MS = 2147483000;

const running = new Map(); // goalId -> { stopMode, response, requestId, wake, done }

const db = () => require('../config/database').db;
const now = () => new Date().toISOString();

function cleanConfig(input, base = DEFAULTS) {
    const config = { ...base };
    for (const key of ['goal', 'guidelines', 'eachLap', 'nudge', 'effort']) {
        if (typeof input?.[key] === 'string') config[key] = input[key];
    }
    if (typeof input?.freshChat === 'boolean') config.freshChat = input.freshChat;
    for (const key of LIMITS) {
        const n = Number(input?.[key]);
        if (input?.[key] !== '' && input?.[key] != null && Number.isInteger(n) && n >= 0) config[key] = n;
    }
    const silence = Number(input?.silenceMinutes);
    if (input?.silenceMinutes !== '' && input?.silenceMinutes != null && silence >= 0) config.silenceMinutes = silence;
    // Timers longer than this fire at once.
    config.retryDelaySec = Math.min(config.retryDelaySec, MAX_TIMER_MS / 1000);
    config.silenceMinutes = Math.min(config.silenceMinutes, MAX_TIMER_MS / 60000);
    return config;
}

// A lap's saved messages, in the shape the chat history route returns.
function lapMessages(id, number) {
    const goal = readGoal(id);
    const lap = goal && db().prepare('SELECT * FROM goal_laps WHERE goal_id = ? AND number = ?').get(id, number);
    if (!lap) return null;
    const next = db().prepare('SELECT after_message_id AS id FROM goal_laps WHERE goal_id = ? AND number > ? ORDER BY number LIMIT 1').get(id, number);
    const { parseDbRowToMessage, safeJsonParse } = require('../utils/messageConversions');
    const rows = db().prepare('SELECT * FROM messages WHERE chat_id = ? AND id > ? AND id <= ? ORDER BY id')
        .all(goal.chat_id, lap.after_message_id, next ? next.id : Number.MAX_SAFE_INTEGER);
    return rows.map((row) => {
        const message = parseDbRowToMessage(row, { includeFileFields: true, includeErrorState: true, includeDebugData: false });
        if (row.debug_summary) message.debug = safeJsonParse(row.debug_summary, 'debug_summary') || undefined;
        return message;
    });
}

// What a lap would be able to call, with the tool switches as they are now.
function availableTools() {
    const { buildChatTools } = require('./chatStreamService');
    return buildChatTools(loadEnabledTools()).map((tool) => tool.function.name);
}

// Puts the project files back as they were before or after a lap.
async function restoreLap(id, number, when) {
    const goal = readGoal(id);
    const lap = goal && db().prepare('SELECT * FROM goal_laps WHERE goal_id = ? AND number = ?').get(id, number);
    if (!lap) return null;
    // A running goal in this project would be writing the same files.
    assertProjectFree(goal.project_id);
    const commit = when === 'after' ? lap.after_commit : lap.before_commit;
    const dir = projectService.getProjectPathForChat(goal.chat_id);
    if (!commit || !dir) throw new Error('There is no checkpoint for this lap.');
    await checkpointService.restoreCheckpoint(goal.chat_id, dir, commit);
    return { success: true };
}

// The exact message sent each lap: the boxes, and nothing else.
function composePrompt(config) {
    return [config.goal, config.guidelines, config.eachLap].map((s) => s.trim()).filter(Boolean).join('\n\n');
}

function readGoal(id) {
    const row = db().prepare('SELECT * FROM goals WHERE id = ?').get(id);
    if (!row) return null;
    // Goals made before a setting existed get its default.
    return { ...row, config: { ...DEFAULTS, ...JSON.parse(row.config) }, queued: JSON.parse(row.queued) };
}

function updateGoal(id, fields) {
    const columns = Object.keys(fields);
    db().prepare(`UPDATE goals SET ${columns.map((c) => `${c} = ?`).join(', ')}, updated_at = CURRENT_TIMESTAMP WHERE id = ?`)
        .run(...columns.map((c) => fields[c]), id);
}

function updateLap(goalId, number, fields) {
    const columns = Object.keys(fields);
    db().prepare(`UPDATE goal_laps SET ${columns.map((c) => `${c} = ?`).join(', ')} WHERE goal_id = ? AND number = ?`)
        .run(...columns.map((c) => fields[c]), goalId, number);
}

// Each lap with the number of compactions that happened in it. One pass over the chat,
// since this is asked for on every refresh.
function listLaps(goalId, chatId) {
    const laps = db().prepare('SELECT * FROM goal_laps WHERE goal_id = ? ORDER BY number').all(goalId);
    const boundaries = db().prepare(
        "SELECT id FROM messages WHERE chat_id = ? AND turn_type = 'compaction_response' AND error_state IS NULL ORDER BY id"
    ).all(chatId);
    return laps.map((lap, i) => {
        const end = laps[i + 1]?.after_message_id ?? Infinity;
        return { ...lap, compactions: boundaries.filter((r) => r.id > lap.after_message_id && r.id <= end).length };
    });
}

function getGoal(id) {
    const goal = readGoal(id);
    if (!goal) return null;
    return {
        ...goal,
        prompt: composePrompt(goal.config),
        laps: listLaps(id, goal.chat_id),
        requestId: running.get(id)?.requestId || null,
        compacting: Boolean(running.get(id)?.requestId && !running.get(id)?.response),
        stopping: running.get(id)?.stopMode || null,
    };
}

function listGoals(projectId) {
    return db().prepare(`
        SELECT g.id, g.status, g.reason, g.config, g.created_at, g.updated_at,
               (SELECT COUNT(*) FROM goal_laps l WHERE l.goal_id = g.id) AS laps
        FROM goals g WHERE g.project_id = ? ORDER BY g.created_at DESC, g.rowid DESC
    `).all(projectId).map((row) => ({ ...row, config: JSON.parse(row.config) }));
}

function assertProjectFree(projectId) {
    const busy = [...running.keys()].some((id) => readGoal(id)?.project_id === projectId);
    if (busy) throw new Error('This project already has a running goal.');
}

function createGoal(projectId, input) {
    if (!db().prepare('SELECT id FROM projects WHERE id = ?').get(projectId)) throw new Error('Project not found.');
    assertProjectFree(projectId);
    const config = cleanConfig(input);
    if (!composePrompt(config)) throw new Error('The prompt is empty.');
    const id = crypto.randomUUID();
    const chatId = `goal_${id}`;
    const title = config.goal.trim().split('\n')[0].slice(0, 80) || 'Goal';
    db().prepare('INSERT INTO chats (id, title, project_id) VALUES (?, ?, ?)').run(chatId, title, projectId);
    db().prepare('INSERT INTO goals (id, project_id, chat_id, config, status) VALUES (?, ?, ?, ?, ?)')
        .run(id, projectId, chatId, JSON.stringify(config), 'stopped');
    start(id);
    return getGoal(id);
}

function editGoal(id, input) {
    const goal = readGoal(id);
    if (!goal) throw new Error('Goal not found.');
    const config = cleanConfig(input, goal.config);
    if (!composePrompt(config)) throw new Error('The prompt is empty.');
    updateGoal(id, { config: JSON.stringify(config) });
    // A reply in progress picks these up with its next request.
    const settings = running.get(id)?.response?.settings;
    if (settings) {
        settings.effort = config.effort;
        settings.silence_ms = config.silenceMinutes * 60000;
        settings.loop_detect = { tool_repeats: config.loopToolRepeats, text_repeats: config.loopTextRepeats };
    }
    return getGoal(id);
}

// A message either joins the running lap at its next tool boundary, as steering does in
// chat (`now`), or waits to go ahead of the next lap's prompt.
function queueMessage(id, text, now = false) {
    const goal = readGoal(id);
    if (!goal) throw new Error('Goal not found.');
    if (!text?.trim()) throw new Error('The message is empty.');
    const control = running.get(id);
    updateGoal(id, { queued: JSON.stringify([...goal.queued, now && control ? { text, now: true } : text]) });
    if (now && control?.response) flagSteerBreak(control.requestId);
    return getGoal(id);
}

const textOf = (entry) => (typeof entry === 'string' ? entry : entry.text);

// Says so in the lap and saves the nudge as the next request of the running lap.
async function saveNudge(goal, number, parentTurnId, found) {
    const text = (readGoal(goal.id)?.config.nudge ?? goal.config.nudge).replaceAll('{what}', found.what).replaceAll('{count}', String(found.count));
    const turn = { ...getTurnInfo(parentTurnId), turn_type: 'request' };
    await saveMessage(goal.chat_id, { role: 'user', content: text }, turn);
    const lap = db().prepare('SELECT nudge_turns FROM goal_laps WHERE goal_id = ? AND number = ?').get(goal.id, number);
    updateLap(goal.id, number, { nudge_turns: JSON.stringify([...JSON.parse(lap.nudge_turns), turn.turn_id]) });
    return turn.turn_id;
}

// Takes the messages meant for the running lap off the queue and saves them as its next
// request. Returns that turn's id, or null when there are none.
async function saveSteers(goalId, parentTurnId) {
    const goal = readGoal(goalId);
    const steers = goal.queued.filter((e) => e.now);
    if (!steers.length) return null;
    updateGoal(goalId, { queued: JSON.stringify(goal.queued.filter((e) => !e.now)) });
    const turn = { ...getTurnInfo(parentTurnId), turn_type: 'request' };
    for (const { text } of steers) await saveMessage(goal.chat_id, { role: 'user', content: text }, turn);
    return turn.turn_id;
}

function start(id) {
    const goal = readGoal(id);
    if (!goal) throw new Error('Goal not found.');
    if (running.has(id)) return;
    assertProjectFree(goal.project_id);
    const control = { stopMode: null, response: null, requestId: null, wake: null };
    running.set(id, control);
    updateGoal(id, { status: 'running', reason: null });
    control.done = loop(id, control)
        .catch((error) => {
            log(`[GOAL] ${id} failed: ${error.stack || error.message}`);
            db().prepare("UPDATE goal_laps SET status = 'error', error = ?, ended_at = ? WHERE goal_id = ? AND status = 'running'")
                .run(error.message, now(), id);
            return { status: 'paused', reason: error.message };
        })
        .then((end) => {
            running.delete(id);
            if (readGoal(id)) updateGoal(id, end);
            log(`[GOAL] ${id} ${end.status}: ${end.reason}`);
        });
}

function resume(id) {
    start(id);
    return getGoal(id);
}

// mode 'now' ends the current lap; 'after_lap' lets it finish.
async function stop(id, mode = 'now') {
    const control = running.get(id);
    if (!control) return getGoal(id);
    if (mode === 'cancel_after_lap') {
        if (control.stopMode === 'after_lap') control.stopMode = null;
        return getGoal(id);
    }
    control.stopMode = mode === 'after_lap' ? 'after_lap' : 'now';
    if (control.stopMode === 'now') {
        control.wake?.();
        if (control.requestId) {
            const { cancelCompaction } = require('./compactionService');
            if (control.response) await control.response.stop();
            else await cancelCompaction(control.requestId);
        }
        await control.done;
    }
    return getGoal(id);
}

async function deleteGoal(id) {
    const goal = readGoal(id);
    if (!goal) return;
    await stop(id, 'now');
    db().transaction(() => {
        db().prepare('DELETE FROM messages WHERE chat_id = ?').run(goal.chat_id);
        db().prepare('DELETE FROM chats WHERE id = ?').run(goal.chat_id);
        db().prepare('DELETE FROM goal_laps WHERE goal_id = ?').run(id);
        db().prepare('DELETE FROM goals WHERE id = ?').run(id);
    })();
    checkpointService.deleteChatCheckpoints(goal.chat_id);
}

// A deleted project keeps its chats, so its goals become ordinary chats.
async function releaseProject(projectId) {
    for (const { id } of listGoals(projectId)) {
        await stop(id, 'now');
        db().prepare('DELETE FROM goal_laps WHERE goal_id = ?').run(id);
        db().prepare('DELETE FROM goals WHERE id = ?').run(id);
    }
}

// Nothing restarts on its own after the app closes.
function markInterrupted() {
    db().prepare("UPDATE goal_laps SET status = 'interrupted', ended_at = ? WHERE status = 'running'").run(now());
    db().prepare("UPDATE goals SET status = 'interrupted', reason = 'The app closed while this goal was running.' WHERE status = 'running'").run();
}

// Waits, unless Stop wakes it.
function pause(control, ms) {
    return new Promise((resolve) => {
        const timer = setTimeout(resolve, ms);
        control.wake = () => { clearTimeout(timer); resolve(); };
    });
}

// One compaction of the branch ending at `anchorTurnId`, stoppable like any other.
async function compact(goalId, control, anchorTurnId, keepNothing = false) {
    const goal = readGoal(goalId);
    const { compactChat } = require('./compactionService');
    const { buildChatTools } = require('./chatStreamService');
    const { initializeToolEvents } = require('./toolEventService');
    control.requestId = `goalcmp_${crypto.randomUUID()}`;
    initializeToolEvents(control.requestId);
    try {
        const result = await compactChat(goal.chat_id, {
            anchorTurnId, requestId: control.requestId, keepNothing,
            silenceMs: goal.config.silenceMinutes * 60000,
            tools: buildChatTools(loadEnabledTools()), effort: goal.config.effort,
        });
        if (result.ok) {
            updateGoal(goalId, { last_turn_id: result.record.turn_id });
            return { anchor: result.record.turn_id };
        }
        log(`[GOAL] ${goalId}: compaction did not run (${result.reason}).`);
        // Nothing old enough to fold is not a failure.
        if (result.reason === 'nothing_to_compact' || result.reason === 'empty_history') return { anchor: anchorTurnId };
        return { error: result.error || result.reason };
    } catch (error) {
        return { error: error.message };
    } finally {
        control.requestId = null;
    }
}

// Where the next lap continues from. Compacts first when the branch is over the threshold,
// or when the last lap was rejected for being too large (`overflow`). Returns { anchor }
// or { error }.
async function prepareHistory(goalId, control, overflow) {
    const goal = readGoal(goalId);
    const anchor = goal.last_turn_id;
    const s = getCurrentSettings() || {};
    if (s.autoCompactEnabled !== true || !anchor) return { anchor };

    if (!overflow) {
        const { getContextUsage } = require('./contextUsageService');
        const u = await getContextUsage(goal.chat_id, anchor);
        const pct = Number.isFinite(s.autoCompactThresholdPct) ? s.autoCompactThresholdPct : 85;
        if (!u.window || !u.measured || u.projected < u.window * pct / 100) return { anchor };
        return compact(goalId, control, anchor);
    }

    const whole = await compact(goalId, control, overflow.turnId, true);
    if (!whole.error || !isContextOverflow(whole.error)) return whole;
    // The failed lap makes it too large even to summarize, so continue from before it.
    // Its work is still on disk.
    if (!overflow.before) return { anchor: null };
    return compact(goalId, control, overflow.before, true);
}

// The system message a new chat in this project starts with, from the same Settings the
// window uses (see the send path in src/js/app/main.js). Null when it is turned off.
function systemPrompt(projectPath) {
    const s = getCurrentSettings() || {};
    if (!s.enableSystemPrompt || !s.systemPrompt?.trim()) return null;
    const on = s.envToggles || {};
    const context = [
        on.platform && `Platform: ${process.platform}`,
        on.cwd && `Working directory: ${projectPath}`,
        on.shell && s.shell && `Shell: ${s.shell}`,
        on.date && `Date: ${new Date().toDateString()}`,
    ].filter(Boolean).join('\n');
    return s.systemPrompt.trim() + (context ? `\n\n${context}` : '');
}

function projectSystemPrompt(projectId) {
    const project = db().prepare('SELECT path FROM projects WHERE id = ?').get(projectId);
    return { text: project ? systemPrompt(project.path) : null };
}

// Saves the lap's request: anything the user typed, then the prompt.
async function saveLapRequest(goal, parentTurnId) {
    const turn = { ...getTurnInfo(parentTurnId), turn_type: 'request' };
    // Only where a chat begins: the first lap, or every lap in fresh mode.
    const system = parentTurnId ? null : systemPrompt(projectService.getProjectPathForChat(goal.chat_id));
    if (system) await saveMessage(goal.chat_id, { role: 'system', content: system }, turn);
    for (const text of [...goal.queued.map(textOf), composePrompt(goal.config)]) {
        await saveMessage(goal.chat_id, { role: 'user', content: text }, turn);
    }
    // Messages typed while this ran stay queued for the next lap.
    updateGoal(goal.id, { queued: JSON.stringify(readGoal(goal.id).queued.slice(goal.queued.length)) });
    return turn.turn_id;
}

function lapTitle(chatId, turnId) {
    const row = db().prepare(
        "SELECT content FROM messages WHERE chat_id = ? AND turn_id = ? AND role = 'assistant' AND content != '' ORDER BY id DESC LIMIT 1"
    ).get(chatId, turnId);
    return row ? row.content.trim().split('\n')[0].slice(0, 120) : null;
}

// The provider's own words for a rejected request.
function errorMessage(chatId, turnId) {
    const row = db().prepare(
        'SELECT debug_data FROM messages WHERE chat_id = ? AND turn_id = ? AND error_state IS NOT NULL ORDER BY id DESC LIMIT 1'
    ).get(chatId, turnId);
    const data = row?.debug_data ? JSON.parse(row.debug_data) : null;
    return data ? `${data.error?.message || ''} ${data.response?.rawBody || ''}`.trim().slice(0, 500) : null;
}

async function loop(id, control) {
    let laps = 0;        // counted since start or resume
    let errors = 0;
    let unchanged = 0;
    let retries = 0;
    let retryTurnId = null;
    let overflow = null;     // set when a lap was rejected for being too large
    let loopedLaps = 0;      // laps in a row that ended in a loop
    let compactFails = 0;

    while (true) {
        let goal = readGoal(id);
        if (!goal) return { status: 'stopped', reason: 'Deleted.' };
        const dir = projectService.getProjectPathForChat(goal.chat_id);
        if (!dir) return { status: 'paused', reason: 'The project folder is not available.' };

        const number = (db().prepare('SELECT MAX(number) AS n FROM goal_laps WHERE goal_id = ?').get(id).n || 0) + 1;
        let anchor = null;
        if (!goal.config.freshChat && !retryTurnId) {
            const history = await prepareHistory(id, control, overflow);
            if (control.stopMode) return { status: 'stopped', reason: 'Stopped by user.' };
            if (history.error) {
                // Running on without it would only fill the window further.
                const { config } = readGoal(id);
                if (config.retries && compactFails >= config.retries) {
                    return { status: 'paused', reason: `Compaction failed: ${history.error}` };
                }
                compactFails++;
                await pause(control, config.retryDelaySec * 1000);
                if (control.stopMode) return { status: 'stopped', reason: 'Stopped by user.' };
                continue;
            }
            anchor = history.anchor;
        }
        overflow = null;
        compactFails = 0;

        // Snapshot failures only cost the changed-file count.
        const snapshot = () => checkpointService.snapshot(goal.chat_id, dir, `Goal lap ${number}`)
            .catch((error) => { log(`[GOAL] snapshot failed: ${error.message}`); return null; });
        const before = await snapshot();

        goal = readGoal(id);
        // Checked before saving, so a saved request is always sent.
        if (control.stopMode) return { status: 'stopped', reason: 'Stopped by user.' };
        const afterMessageId = db().prepare('SELECT MAX(id) AS id FROM messages WHERE chat_id = ?').get(goal.chat_id).id || 0;
        const requestTurnId = retryTurnId || await saveLapRequest(goal, anchor);
        retryTurnId = null;
        const lastRequestRow = db().prepare('SELECT MAX(id) AS id FROM messages WHERE chat_id = ?').get(goal.chat_id).id;
        db().prepare('INSERT INTO goal_laps (goal_id, number, request_turn_id, status, after_message_id, started_at) VALUES (?, ?, ?, ?, ?, ?)')
            .run(id, number, requestTurnId, 'running', afterMessageId, now());

        let askTurnId = requestTurnId;
        let turnId;
        let errorState;
        let loopedAt = null;   // what the lap was stuck on, if it had to be ended for it
        let nudged = false;
        while (true) {
            // Settings as they are now, since each ask in a lap can come after an edit.
            const current = readGoal(id)?.config || goal.config;
            control.requestId = `goal_${crypto.randomUUID()}`;
            control.response = startDetachedResponse({
                chat_id: goal.chat_id,
                turn_id: askTurnId,
                // Limits history to this lap's lineage, which in fresh mode is the lap alone.
                history_anchor_turn_id: askTurnId,
                request_id: control.requestId,
                enabled_tools: loadEnabledTools(),
                effort: current.effort,
                silence_ms: current.silenceMinutes * 60000,
                require_finish: true,
                loop_detect: { tool_repeats: current.loopToolRepeats, text_repeats: current.loopTextRepeats },
            });
            const askId = control.requestId;
            ({ turnId, errorState } = await control.response.done);
            control.response = null;
            control.requestId = null;

            // Stuck: say so once; if it happens again, the lap is over.
            const found = takeLoop(askId);
            if (found && control.stopMode !== 'now') {
                if (errorState === 'user_stopped') errorState = null; // that was the loop cut-off, not the user
                if (nudged) { loopedAt = found; break; }
                nudged = true;
                askTurnId = await saveNudge(goal, number, turnId, found);
                continue;
            }

            // Anything sent to this lap is answered before it ends.
            const steerTurnId = !errorState && control.stopMode !== 'now' ? await saveSteers(id, turnId) : null;
            if (!steerTurnId) break;
            askTurnId = steerTurnId;
        }
        // Whatever could not be delivered waits for the next lap.
        updateGoal(id, { queued: JSON.stringify(readGoal(id).queued.map(textOf)) });

        const after = before && await snapshot();
        const filesChanged = after
            ? await checkpointService.countChangedFiles(goal.chat_id, dir, before, after).catch(() => null)
            : null;
        const failure = errorState === 'api_error' ? errorMessage(goal.chat_id, turnId) : null;
        updateLap(id, number, {
            before_commit: before,
            after_commit: after,
            response_turn_id: turnId,
            status: loopedAt ? 'looped' : errorState === 'user_stopped' ? 'stopped' : errorState ? 'error' : 'done',
            error: loopedAt ? `Stuck on ${loopedAt.what}` : failure || errorState,
            files_changed: filesChanged,
            title: lapTitle(goal.chat_id, turnId),
            ended_at: now(),
        });
        updateGoal(id, { last_turn_id: turnId || requestTurnId });

        // Limits may have been edited during the lap.
        const { config } = readGoal(id);

        if (errorState === 'user_stopped' || control.stopMode) {
            return { status: 'stopped', reason: control.stopMode === 'after_lap' ? 'Stopped after the lap, as asked.' : 'Stopped by user.' };
        }

        if (errorState === 'connection_error') {
            if (config.retries && retries >= config.retries) {
                return { status: 'paused', reason: `Provider unreachable after ${retries} retries.` };
            }
            retries++;
            // Ask again for the same request, unless the agent had already done work in it.
            // Looks across turns: a mid-lap compaction moves the response to a new one.
            const worked = db().prepare("SELECT 1 FROM messages WHERE chat_id = ? AND id > ? AND role = 'tool' LIMIT 1")
                .get(goal.chat_id, lastRequestRow);
            if (!worked) retryTurnId = askTurnId;
            await pause(control, config.retryDelaySec * 1000);
            if (control.stopMode) return { status: 'stopped', reason: 'Stopped by user.' };
            continue;
        }
        retries = 0;
        laps++;
        loopedLaps = loopedAt ? loopedLaps + 1 : 0;
        errors = errorState ? errors + 1 : 0;
        if (failure && isContextOverflow(failure) && !config.freshChat) {
            const row = db().prepare('SELECT parent_turn_id FROM messages WHERE chat_id = ? AND turn_id = ? LIMIT 1')
                .get(goal.chat_id, requestTurnId);
            overflow = { turnId, before: row?.parent_turn_id || null };
        }
        unchanged = filesChanged === 0 ? unchanged + 1 : 0;

        if (config.maxErrors && errors >= config.maxErrors) return { status: 'paused', reason: `${errors} errors in a row.` };
        if (config.maxLoopedLaps && loopedLaps >= config.maxLoopedLaps) {
            return { status: 'paused', reason: `${loopedLaps} laps in a row ended stuck in a loop.` };
        }
        if (config.noChangeLaps && unchanged >= config.noChangeLaps) {
            return { status: 'finished', reason: `No files changed for ${unchanged} laps.` };
        }
        if (config.maxLaps && laps >= config.maxLaps) return { status: 'finished', reason: `Reached ${laps} laps.` };
    }
}

module.exports = {
    DEFAULTS,
    composePrompt,
    lapMessages,
    availableTools,
    projectSystemPrompt,
    restoreLap,
    createGoal,
    getGoal,
    listGoals,
    editGoal,
    queueMessage,
    resume,
    stop,
    deleteGoal,
    releaseProject,
    markInterrupted,
    watch: (id) => running.get(id)?.response || null,
};
