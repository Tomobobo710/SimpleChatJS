// Goal screen: a project's goals, the settings for a new one, and a lap-by-lap view.
// The loop itself runs in the backend; this only watches and controls it.
(() => {
    const api = async (method, url, body) => {
        const response = await fetch(`${API_BASE}/api${url}`, {
            method, headers: { 'Content-Type': 'application/json' }, body: body && JSON.stringify(body),
        });
        const data = await response.json();
        if (!response.ok || data?.error) throw new Error(data?.error || `HTTP ${response.status}`);
        return data;
    };
    const el = (tag, className, text) => {
        const node = document.createElement(tag);
        if (className) node.className = className;
        if (text !== undefined) node.textContent = text;
        return node;
    };
    const fail = (error) => showError(error.message);
    const sidebarToggle = () => {
        const node = el('button', 'sidebar-toggle-btn', '☰');
        node.title = 'Toggle sidebar';
        return node;
    };
    // A screen without a header of its own still needs the sidebar button.
    const toggleBar = () => {
        const bar = el('div', 'goal-bar');
        bar.append(sidebarToggle());
        return bar;
    };
    const button = (text, onClick) => {
        const node = el('button', 'btn', text);
        node.addEventListener('click', async () => {
            node.disabled = true;
            try { await onClick(); } catch (error) { fail(error); }
            node.disabled = false;
        });
        return node;
    };

    const FIELDS = [['goal', 'Goal', 3], ['guidelines', 'Guidelines', 6], ['eachLap', 'Each lap', 4],
        ['nudge', 'Loop nudge: sent when he repeats himself ({what} and {count} are filled in)', 3]];
    const PROMPT_FIELDS = 3; // the first three make up the lap message
    const LIMITS = [
        ['maxLaps', 'Maximum laps'],
        ['noChangeLaps', 'Laps with no file changes'],
        ['maxErrors', 'Errors in a row'],
        ['retries', 'Retries when unreachable'],
        ['retryDelaySec', 'Seconds between retries'],
        ['silenceMinutes', 'Give up after silence (minutes)'],
        ['loopToolRepeats', 'Same tool calls and results, times in a row'],
        ['loopTextRepeats', 'Same text, times in a row'],
        ['maxLoopedLaps', 'Laps in a row ending in a loop'],
    ];

    let projectId = null;
    let goal = null;          // the goal on screen
    let selectedLap = null;
    let followLatest = true;
    let timer = null;
    let view = null;          // DOM of the goal view
    let shown = null;         // key of what the lap pane currently holds
    let watcher = null;       // live stream of the running lap
    let generation = 0;       // drops late answers after the screen changes
    let answeredCalls = new Map(); // tool call id -> finished calls already drawn

    const container = () => document.querySelector('.aim-container');

    // The chat's own meter and panels are moved here while a goal is shown, and they follow
    // currentChatId, so it points at the goal's chat until the screen is left.
    const BORROWED = ['contextMeter', 'processesPanelToggleBtn', 'webTabsPanelToggleBtn', 'processesPanel', 'webTabsPanel'];
    const homes = new Map(); // id -> placeholder left where the element was
    let chatBefore = null;

    function borrow(id, parent) {
        const node = document.getElementById(id);
        const home = document.createComment(id);
        node.replaceWith(home);
        homes.set(id, home);
        parent.append(node);
    }

    function giveBack() {
        for (const [id, home] of homes) home.replaceWith(document.getElementById(id));
        homes.clear();
    }

    function leaveGoal() {
        generation++;
        clearTimeout(timer);
        watcher?.close();
        watcher = null;
        goal = null;
        view = null;
        shown = null;
        giveBack();
        document.querySelectorAll('.goal-item.active').forEach((n) => n.classList.remove('active'));
    }

    function close() {
        leaveGoal();
        container().classList.remove('goal-view');
        const back = chatBefore;
        currentChatId = null;
        if (back) switchToChat(back).catch(fail);
        window.updateGoalButton();
    }

    async function open() {
        projectId = window.currentProjectId;
        if (!projectId) return;
        leaveGoal();
        // Only on the way in from a chat; this also runs after deleting a goal.
        if (!container().classList.contains('goal-view')) {
            saveDraftForCurrentChat();
            chatBefore = currentChatId;
        }
        currentChatId = null;
        await ChatCheckpoints.onChatLoaded(null); // no chat checkpoint buttons here
        document.getElementById('goalMain').replaceChildren(toggleBar());
        container().classList.add('goal-view');
        const goals = await refreshList();
        const current = goals.find((g) => g.status === 'running') || goals[0];
        if (current) await showGoal(current.id);
        else showBlank();
    }

    async function refreshList() {
        const goals = await api('GET', `/projects/${projectId}/goals`);
        document.getElementById('goalList').replaceChildren(...goals.map((g) => {
            const item = el('div', `goal-item${g.id === goal?.id ? ' active' : ''}`);
            item.append(el('div', 'goal-item-title', g.config.goal), el('div', 'goal-item-meta', `${g.status} · ${g.laps} lap(s)`));
            item.addEventListener('click', () => showGoal(g.id).catch(fail));
            return item;
        }));
        return goals;
    }

    function showBlank() {
        leaveGoal();
        const box = el('div', 'goal-form');
        box.append(el('div', 'goal-note', 'No goal yet.'), button('Goal settings', () => showForm()));
        document.getElementById('goalMain').replaceChildren(toggleBar(), box);
    }

    // ---- settings form ----

    async function showForm(existing = null) {
        leaveGoal();
        const mine = generation;
        const goals = await api('GET', `/projects/${projectId}/goals`);
        const config = existing?.config || goals[0]?.config || await api('GET', '/goal-defaults');
        if (mine !== generation) return;

        const form = el('div', 'goal-form');
        const inputs = {};
        const preview = el('div', 'goal-preview');
        const updatePreview = () => {
            preview.textContent = FIELDS.slice(0, PROMPT_FIELDS).map(([key]) => inputs[key].value.trim()).filter(Boolean).join('\n\n');
        };
        for (const [key, label, rows] of FIELDS) {
            inputs[key] = el('textarea');
            inputs[key].rows = rows;
            inputs[key].value = config[key];
            inputs[key].addEventListener('input', updatePreview);
            form.append(el('label', null, label), inputs[key]);
        }
        updatePreview();
        const system = await api('GET', `/projects/${projectId}/goal-system-prompt`);
        if (mine !== generation) return;
        form.append(
            el('label', null, 'System prompt at the start of each chat (from Settings)'),
            el('div', 'goal-preview', system.text || 'Off in Settings. The model is not told the working directory.'),
            el('label', null, 'Exact message sent each lap'), preview);

        const chat = el('select');
        chat.append(new Option('Continue one chat', 'false'), new Option('Fresh chat each lap', 'true'));
        chat.value = String(config.freshChat);
        form.append(el('label', null, 'Chat per lap'), chat);

        // The same choices as the chat's effort menu, which follows the model in use.
        const effort = el('select');
        const chatEffort = document.getElementById('promptEffortSelect');
        for (const option of chatEffort ? [...chatEffort.options] : [new Option('Default', 'default')]) {
            effort.append(new Option(option.textContent.replace(/^Effort:\s*/, ''), option.value));
        }
        effort.value = [...effort.options].some((o) => o.value === config.effort) ? config.effort : 'default';
        form.append(el('label', null, 'Reasoning effort (Default = the model\'s own setting)'), effort);

        const limits = el('div', 'goal-limits');
        for (const [key, label] of LIMITS) {
            const wrap = el('div');
            inputs[key] = el('input');
            inputs[key].type = 'number';
            inputs[key].min = 0;
            inputs[key].value = config[key];
            wrap.append(el('label', null, label), inputs[key]);
            limits.append(wrap);
        }
        form.append(el('label', null, 'Limits (0 = unlimited / off)'), limits);

        const warnings = el('div');
        form.append(warnings);
        await showWarnings(warnings);
        if (mine !== generation) return;

        const values = () => ({
            ...Object.fromEntries(FIELDS.map(([key]) => [key, inputs[key].value])),
            ...Object.fromEntries(LIMITS.map(([key]) => [key, inputs[key].value])),
            freshChat: chat.value === 'true',
            effort: effort.value,
        });
        const actions = el('div', 'goal-actions');
        if (existing) {
            const applied = el('span', 'goal-note');
            actions.append(
                button('Apply', async () => {
                    await api('PATCH', `/goals/${existing.id}`, values());
                    applied.textContent = 'Applied.';
                }),
                button('Back to goal', () => showGoal(existing.id)),
                applied,
            );
            form.append(el('div', 'goal-note',
                'Reasoning effort, silence timeout, loop settings and limits apply from the next request. '
                + 'The Goal, Guidelines and Each lap boxes make up the lap message, which is sent when a lap starts, so edits reach the next lap.'));
        } else {
            actions.append(button('Start goal', async () => {
                const created = await api('POST', `/projects/${projectId}/goals`, values());
                await showGoal(created.id);
            }));
        }
        actions.append(button('Use default text', async () => {
            const defaults = await api('GET', '/goal-defaults');
            for (const [key] of FIELDS) inputs[key].value = defaults[key];
            updatePreview();
        }));
        form.append(actions);
        document.getElementById('goalMain').replaceChildren(toggleBar(), form);
    }

    async function showWarnings(target) {
        const [checkpoints, settings, ui, tools] = await Promise.all([
            api('GET', '/checkpoint-config'), api('GET', '/settings'), api('GET', '/ui-state'), api('GET', '/goal-tools'),
        ]);
        target.replaceChildren(el('div', 'goal-warning',
            'A goal runs without asking. It can run anything you can, and checkpoints only undo changes inside the project.'));
        target.append(el('div', 'goal-note', `Tools this goal can use: ${tools.join(', ') || 'none'}`));
        const missing = [
            !tools.some((t) => t === 'write_file' || t === 'edit_file' || t === 'shell_run') && 'change files',
            !tools.includes('shell_run') && 'run anything to test its work',
        ].filter(Boolean);
        if (missing.length) {
            target.append(el('div', 'goal-warning',
                `With the current tool switches the goal cannot ${missing.join(' or ')}. Turn tools on under Settings > Tools.`));
        }

        if (!checkpoints.enabled && !ui.goal_hide_checkpoint_warning) {
            const box = el('div', 'goal-warning');
            box.append(el('span', null, checkpoints.gitAvailable
                ? 'Recommended: turn on checkpoints. Without them there is no undo, no changed-file count, and the "no file changes" limit does nothing.'
                : 'Checkpoints need git, which was not found. There is no undo, and the "no file changes" limit does nothing.'));
            if (checkpoints.gitAvailable) {
                box.append(button('Turn on checkpoints', async () => {
                    const turnOn = async () => {
                        const { gitAvailable, ...config } = checkpoints;
                        await api('POST', '/checkpoint-config', { ...config, enabled: true, warningAccepted: true });
                        await showWarnings(target);
                    };
                    if (checkpoints.warningAccepted) return turnOn();
                    showCustomConfirm('The checkpoint system is NOT a guarantee. Back up your project before relying on it. Turn it on?',
                        () => turnOn().catch(fail), 'Turn on');
                }));
            }
            box.append(button("Don't remind me", async () => {
                await api('POST', '/ui-state', { goal_hide_checkpoint_warning: true });
                await showWarnings(target);
            }));
            target.append(box);
        }
        if (settings.autoCompactEnabled !== true) {
            const box = el('div', 'goal-warning');
            box.append(
                el('span', null, 'Recommended: turn on Auto-compact. Without it a long goal stops when the context window fills.'),
                button('Turn on Auto-compact', async () => {
                    await saveSettingsToBackend({ ...settings, autoCompactEnabled: true });
                    await loadSettingsFromBackend();
                    await showWarnings(target);
                }),
            );
            target.append(box);
        }
    }

    // ---- goal view ----

    async function showGoal(id) {
        leaveGoal();
        const mine = generation;
        const data = await api('GET', `/goals/${id}`);
        if (mine !== generation) return;
        goal = data;
        selectedLap = null;
        followLatest = true;

        const header = el('div', 'goal-header');
        const text = el('div', 'goal-header-text');
        const title = el('div', 'goal-header-title', data.config.goal);
        title.title = data.prompt;
        const status = el('div', 'goal-item-meta');
        text.append(title, status);
        const controls = el('div', 'goal-actions');
        controls.style.marginTop = '0';
        header.append(sidebarToggle(), text, controls);

        const laps = el('div', 'goal-laps');
        const pane = el('div', 'goal-lap-view');
        const body = el('div', 'goal-body');
        body.append(laps, pane);

        const input = el('textarea');
        input.rows = 2;
        input.placeholder = 'Message the agent. Enter sends, Shift+Enter adds a line.';
        const pending = el('div', 'goal-pending');
        const row = el('div', 'goal-message-row');
        const send = async (now) => {
            const text = input.value;
            if (!text.trim()) return;
            input.value = '';
            try {
                await api('POST', `/goals/${id}/messages`, { text, now });
            } catch (error) {
                input.value = text;
                throw error;
            }
            await poll();
        };
        input.addEventListener('keydown', (e) => {
            if (e.key !== 'Enter' || e.shiftKey || e.isComposing) return;
            e.preventDefault();
            send(true).catch(fail);
        });
        const sendNow = button('Send', () => send(true));
        sendNow.title = 'Delivered at the next tool boundary of this lap';
        row.append(input, sendNow, button('Send next lap', () => send(false)));

        view = { status, controls, laps, pane, pending, controlsKey: null, meterKey: null, pendingKey: null, rows: new Map() };
        const main = document.getElementById('goalMain');
        main.replaceChildren(header, body, pending, row);
        currentChatId = data.chat_id;
        borrow('processesPanelToggleBtn', header);
        borrow('webTabsPanelToggleBtn', header);
        // The panels start below this screen's header, not the hidden chat one.
        // Observed, because the header grows once its status line is filled in.
        new ResizeObserver(() => main.style.setProperty('--chat-header-height', `${header.offsetHeight}px`)).observe(header);
        borrow('processesPanel', main);
        borrow('webTabsPanel', main);
        const meterSlot = el('div');
        main.insertBefore(meterSlot, pending);
        borrow('contextMeter', meterSlot);
        document.getElementById('contextMeter').hidden = true;
        await refreshList();
        await render();
    }

    async function poll() {
        if (!goal) return;
        const mine = generation;
        clearTimeout(timer);
        try {
            const data = await api('GET', `/goals/${goal.id}`);
            if (mine !== generation) return;
            const changed = data.status !== goal.status || data.laps.length !== goal.laps.length;
            goal = data;
            if (changed) await refreshList();
            await render();
        } catch (error) {
            logger.warn('[GOAL] refresh failed:', error);
            if (mine === generation) timer = setTimeout(poll, 3000);
        }
    }

    async function render() {
        if (!view) return;
        const running = goal.status === 'running';
        const latest = goal.laps.at(-1);
        if (followLatest || !goal.laps.some((l) => l.number === selectedLap)) selectedLap = latest?.number ?? null;

        view.status.textContent = [
            goal.status,
            latest && `lap ${latest.number}`,
            running && goal.config.maxLaps && `limit ${goal.config.maxLaps}`,
            goal.compacting && 'compacting',
            goal.stopping === 'after_lap' && 'stopping after this lap',
            goal.queued.length && `${goal.queued.length} message(s) waiting`,
            goal.reason,
        ].filter(Boolean).join(' · ');

        // Messages waiting to be delivered, like a queued steer in chat.
        const pendingKey = JSON.stringify(goal.queued);
        if (view.pendingKey !== pendingKey) {
            view.pendingKey = pendingKey;
            view.pending.replaceChildren(...goal.queued.map((entry) => {
                const now = typeof entry !== 'string';
                const item = el('div', 'goal-pending-item');
                item.append(
                    el('span', 'goal-pending-label', now
                        ? (running ? 'Queued for this lap, delivered at its next tool boundary' : 'Queued')
                        : 'Queued ahead of the next lap\'s prompt'),
                    el('div', null, now ? entry.text : entry));
                return item;
            }));
        }

        // Rebuilt only when they change, so a click is never lost to a refresh.
        const controlsKey = `${goal.status}|${goal.stopping}`;
        if (view.controlsKey !== controlsKey) {
            view.controlsKey = controlsKey;
            const id = goal.id;
            const act = (path, body) => async () => { await api('POST', `/goals/${id}/${path}`, body); await poll(); };
            const finishing = goal.stopping === 'after_lap';
            const buttons = running
                ? [
                    finishing
                        ? button("Don't stop", act('stop', { mode: 'cancel_after_lap' }))
                        : button('Finish this lap', act('stop', { mode: 'after_lap' })),
                    ...(finishing ? [el('span', 'goal-note', 'Stopping after this lap...')] : []),
                    button('Stop', act('stop', { mode: 'now' })),
                ]
                : [button('Resume', act('resume')), button('Delete', () => showCustomConfirm(
                    'Delete this goal, its history and its checkpoints? Project files are not touched, but you can no longer undo its laps.',
                    () => api('DELETE', `/goals/${id}`).then(open).catch(fail),
                    'Delete'))];
            view.controls.replaceChildren(...buttons, button('Settings', () => showForm(goal)));
        }

        const marks = { running: '●', done: '✓', error: '✗', stopped: '■', interrupted: '!', looped: '↺' };
        // Newest first. Only rows that changed are rebuilt, so long goals stay quick.
        const rows = [...goal.laps].reverse().map((lap) => {
            const key = `${lap.number}|${lap.status}|${lap.title}|${lap.files_changed}|${lap.compactions}|${lap.number === selectedLap}|${lap.ended_at || Math.floor(Date.now() / 1000)}`;
            const old = view.rows.get(lap.number);
            if (old?.key === key) return old.item;
            const item = el('div', `goal-lap-item${lap.number === selectedLap ? ' active' : ''}`);
            const seconds = Math.round((new Date(lap.ended_at || Date.now()) - new Date(lap.started_at)) / 1000);
            const time = seconds < 60 ? `${seconds}s` : `${Math.round(seconds / 60)}m`;
            item.append(
                el('div', 'goal-lap-title', `${marks[lap.status] || ''} ${lap.number}. ${lap.title || lap.status}`),
                el('div', 'goal-lap-meta', [time, lap.files_changed != null && `${lap.files_changed} file(s)`, lap.compactions > 0 && 'compacted'].filter(Boolean).join(' · ')),
            );
            item.addEventListener('click', () => {
                selectedLap = lap.number;
                followLatest = lap.number === goal.laps.at(-1).number;
                render().catch(fail);
            });
            view.rows.set(lap.number, { key, item });
            return item;
        });
        rows.forEach((item, i) => {
            if (view.laps.children[i] !== item) view.laps.insertBefore(item, view.laps.children[i] || null);
        });
        while (view.laps.children.length > rows.length) view.laps.lastChild.remove();

        clearTimeout(timer);
        if (running) timer = setTimeout(poll, 1500);
        refreshMeter().catch((error) => logger.warn('[GOAL] context meter:', error));
        await renderLap();
    }

    // Context used by the latest finished lap; the live view updates it between rounds.
    async function refreshMeter() {
        // Asked before the first lap ends too: the live view needs the window size.
        const turnId = goal.last_turn_id || '';
        if (view.meterKey === turnId) return;
        view.meterKey = turnId;
        const usage = await api('GET', `/chat/${goal.chat_id}/context-usage?turn=${encodeURIComponent(turnId)}`);
        contextMeterWindow = usage.window;
        setContextMeter(currentChatId, usage.used, usage.measured);
    }

    async function renderLap() {
        const lap = goal.laps.find((l) => l.number === selectedLap);
        const live = lap?.status === 'running' && goal.status === 'running';
        const key = lap ? `${goal.id}|${lap.number}|${live ? `live|${goal.requestId}` : `${lap.status}|${lap.compactions}|${goal.status === 'running'}`}` : `${goal.id}|none`;
        if (key === shown) return;
        shown = key;
        watcher?.close();
        watcher = null;
        const pane = view.pane;
        if (!lap) {
            pane.replaceChildren(el('div', 'goal-note', 'No laps yet.'));
            return;
        }
        const mine = generation;
        const goalId = goal.id;
        const messages = await api('GET', `/goals/${goalId}/laps/${lap.number}`);
        if (mine !== generation || shown !== key) return;
        drawSaved(pane, messages, live, lap.request_turn_id, JSON.parse(lap.nudge_turns || '[]'));
        const undo = lapTools(lap);
        if (undo) pane.prepend(undo);
        if (live) watcher = watchLive(goalId, pane);
        pane.scrollTop = pane.scrollHeight;
    }

    function lapTools(lap) {
        if (goal.status === 'running' || !lap.before_commit) return null;
        const row = el('div', 'goal-lap-tools');
        const restore = (when, label) => button(label, () => showCustomConfirm(
            `Restore the project files to how they were ${when} lap ${lap.number}? This overwrites changes made since, including ones made outside the app.`,
            () => api('POST', `/goals/${goal.id}/laps/${lap.number}/restore`, { when })
                .then(() => showNotification('Project files restored.', 'info'))
                .catch(fail),
            'Restore'));
        row.append(restore('before', 'Undo to before this lap'), restore('after', 'Restore to after this lap'));
        return row;
    }

    // Draws saved messages with the chat's own renderer. The prompt is left out (it is in
    // the header); anything the user typed is shown.
    function drawSaved(pane, messages, live, promptTurnId, nudges = []) {
        const renderer = new ChatRenderer(pane);
        renderer.handleTurnMeta = () => {}; // would retitle the open chat
        pane.replaceChildren();
        const answered = new Set(messages.filter((m) => m.role === 'tool').map((m) => m.tool_call_id));
        // Counted, because some providers reuse call ids from round to round.
        answeredCalls = new Map();
        for (const m of messages) {
            if (m.role === 'tool') answeredCalls.set(m.tool_call_id, (answeredCalls.get(m.tool_call_id) || 0) + 1);
        }
        // A call still running is drawn by the live view instead.
        const saved = !live ? messages : messages.map((m) => (m.tool_calls
            ? { ...m, tool_calls: m.tool_calls.filter((c) => answered.has(c.id)) }
            : m));
        for (const turn of groupMessagesByTurn(saved)) {
            if (turn.identity === 'compaction_request' || turn.identity === 'compaction_response') {
                renderer.renderCompactionTurn(turn, false, null);
            } else if (turn.identity === 'request') {
                let typed = saved.filter((m) => m.turn_id === turn.turnId && m.role === 'user');
                if (turn.turnId === promptTurnId) typed = typed.slice(0, -1); // the prompt
                const who = nudges.includes(turn.turnId) ? 'Loop nudge' : 'You';
                for (const m of typed) pane.append(el('div', 'goal-note', `${who}: ${m.content}`));
            } else {
                renderer.renderTurn(turn.renderable(), false, null);
            }
        }
    }

    // Follows the running lap, rendering it as a chat does.
    function watchLive(goalId, pane) {
        const abort = new AbortController();
        let events = null;
        let processor;
        let box;
        let scheduled = false;
        const saved = new Map(answeredCalls);
        const newSegment = () => {
            processor = new StreamingMessageProcessor();
            processor._live = true;
            box = el('div', 'live-stream-container');
            const turn = el('div', 'turn response-turn');
            turn.append(box);
            pane.append(turn);
        };
        const paint = () => {
            if (scheduled) return;
            scheduled = true;
            requestAnimationFrame(() => {
                scheduled = false;
                if (abort.signal.aborted) return;
                const atBottom = pane.scrollHeight - pane.scrollTop - pane.clientHeight < 80;
                updateLiveRendering(processor, new ChatRenderer(box), box);
                if (atBottom) pane.scrollTop = pane.scrollHeight;
            });
        };
        newSegment();

        (async () => {
            const response = await fetch(`${API_BASE}/api/goals/${goalId}/stream`, { signal: abort.signal });
            // Between laps, or compacting: try again on the next refresh.
            if (response.status === 204) { shown = null; return; }
            events = new EventSource(`${window.location.origin}/api/tools/${response.headers.get('X-Request-Id')}`);
            events.onmessage = (event) => {
                const toolEvent = JSON.parse(event.data);
                if (toolEvent.type === 'connected') return;
                if (toolEvent.type === 'context_usage') {
                    setContextMeter(currentChatId, toolEvent.data.used);
                    return;
                }
                // The channel replays from the start, in order; skip what is already drawn.
                const callId = toolEvent.data?.id;
                if (saved.get(callId) > 0) {
                    if (toolEvent.type === 'tool_execution_complete') saved.set(callId, saved.get(callId) - 1);
                    return;
                }
                processor.handleToolEvent(toolEvent);
                paint();
            };
            for await (const event of streamSSEEvents(response)) {
                switch (event.type) {
                    case 'reasoning_start': processor.startReasoningBlock(event.data.blockId); break;
                    case 'reasoning_delta': processor.addReasoningDelta(event.data.blockId, event.data.text); break;
                    case 'reasoning_end': processor.finishReasoningBlock(event.data.blockId); break;
                    case 'content_delta': processor.addContentDelta(event.data.text); break;
                    case 'compaction_start': pane.append(el('div', 'goal-note', 'Compacting...')); break;
                    // Draw the compaction blocks as saved, then follow the new turn.
                    case 'turn_continued': shown = null; return;
                }
                paint();
            }
        })().catch((error) => {
            if (!abort.signal.aborted) logger.warn('[GOAL] live view failed:', error);
        });

        return { close() { abort.abort(); events?.close(); } };
    }

    // The button sits under a project's chat list and shows when its goal is running.
    window.updateGoalButton = async () => {
        const btn = document.getElementById('manageGoalBtn');
        const id = window.currentProjectId;
        btn.style.display = id ? '' : 'none';
        if (!id) return;
        const goals = await api('GET', `/projects/${id}/goals`).catch(() => []);
        btn.textContent = goals.some((g) => g.status === 'running') ? '● Manage Project Goal' : 'Manage Project Goal';
    };

    // A goal starts and ends on its own, so the running dot is refreshed while it is showing.
    setInterval(() => { if (window.currentProjectId) window.updateGoalButton(); }, 3000);

    document.getElementById('manageGoalBtn').addEventListener('click', () => open().catch(fail));
    document.getElementById('goalBackBtn').addEventListener('click', close);
    document.getElementById('goalNewBtn').addEventListener('click', () => showForm().catch(fail));
})();
