// ChatRenderer.js

// ===== Live shell console (shell_run tool blocks) =====
// shell_run renders as a terminal-style console rather than an Arguments/Result
// dropdown. The same builder/updater serve all three states (live streaming,
// post-stream, reload) — they read everything from the block's metadata.

// Strip ANSI/VT escape sequences (colors, cursor moves). Phase 1 drops color;
// a real emulator (xterm.js) would interpret them — that's a later upgrade.
function shellStripAnsi(s) {
    // CSI sequences (e.g. \x1b[31m), plus stray OSC and single-char escapes.
    return s
        .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '')
        .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
        .replace(/\x1b[@-Z\\-_]/g, '');
}

// Resolve carriage returns the way a terminal does: within a line, content after
// the last \r overwrites what came before (this is how progress bars repaint a
// single line). Good enough without a full cursor model.
function shellResolveCarriageReturns(text) {
    return text.replace(/\r\n/g, '\n').split('\n').map(line => {
        const i = line.lastIndexOf('\r');
        return i === -1 ? line : line.slice(i + 1);
    }).join('\n');
}

// Phase 1.5: convert ANSI SGR color codes to styled spans (foreground + bold),
// escape everything else, and drop non-color escape sequences. Not a full terminal
// (no cursor addressing) but covers typical colored output — git, npm, ls, etc.
const SHELL_ANSI_FG = {
    30: '#555555', 31: '#f14c4c', 32: '#23d18b', 33: '#e5e510', 34: '#3b8eea', 35: '#d670d6', 36: '#29b8db', 37: '#e5e5e5',
    90: '#888888', 91: '#f14c4c', 92: '#23d18b', 93: '#f5f543', 94: '#3b8eea', 95: '#d670d6', 96: '#29b8db', 97: '#ffffff'
};

function shellAnsiToHtml(raw) {
    const s = shellResolveCarriageReturns(raw);
    let html = '';
    let fg = null, bold = false, open = false;
    const closeSpan = () => { if (open) { html += '</span>'; open = false; } };
    const openSpan = () => {
        closeSpan();
        const styles = [];
        if (fg) styles.push('color:' + fg);
        if (bold) styles.push('font-weight:bold');
        if (styles.length) { html += `<span style="${styles.join(';')}">`; open = true; }
    };
    let i = 0;
    while (i < s.length) {
        const next = s.indexOf('\x1b', i);
        if (next === -1) { html += escapeHtml(s.slice(i)); break; }
        if (next > i) html += escapeHtml(s.slice(i, next));
        i = next;
        const sgr = s.slice(i).match(/^\x1b\[([0-9;]*)m/);
        if (sgr) {
            const codes = sgr[1] ? sgr[1].split(';').map(Number) : [0];
            for (const c of codes) {
                if (c === 0) { fg = null; bold = false; }
                else if (c === 1) bold = true;
                else if (c === 22) bold = false;
                else if (c === 39) fg = null;
                else if (SHELL_ANSI_FG[c]) fg = SHELL_ANSI_FG[c];
            }
            openSpan();
            i += sgr[0].length;
            continue;
        }
        // Non-color escape (cursor moves, OSC, etc.) — skip it.
        const csi = s.slice(i).match(/^\x1b\[[0-9;?]*[ -/]*[@-~]/);
        if (csi) { i += csi[0].length; continue; }
        const osc = s.slice(i).match(/^\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/);
        if (osc) { i += osc[0].length; continue; }
        const single = s.slice(i).match(/^\x1b[@-Z\\-_]/);
        if (single) { i += single[0].length; continue; }
        i += 1; // lone ESC
    }
    closeSpan();
    return html;
}

function shellConsoleStatusHtml(metadata) {
    const status = metadata.shellStatus;
    if (status === 'done') {
        const code = metadata.shellExitCode;
        if (metadata.shellSuccess && (code === 0 || code === null)) {
            return `<span class="shell-console-status ok">exit ${code === null ? 0 : code}</span>`;
        }
        const label = (code === null || code === undefined) ? 'error' : `exit ${code}`;
        return `<span class="shell-console-status err">${escapeHtml(label)}</span>`;
    }
    return `<span class="shell-console-status running">running<span class="shell-console-spinner"></span></span>`;
}

// Raw view: the Arguments + Result JSON, same as the other tool dropdowns show,
// for transparency behind the pretty terminal. Reuses the .tool-section/.tool-content
// styling so it looks identical to the rest.
function shellConsoleRawHtml(metadata) {
    const args = metadata.arguments || {};
    const result = metadata.shellResult || (metadata.shellStatus === 'done'
        ? { success: metadata.shellSuccess, exit_code: metadata.shellExitCode }
        : { status: 'running' });
    // Render through the SAME formatter the other tool dropdowns use, so multiline
    // output is deep-unescaped + pretty-printed identically (real line breaks, not
    // literal \n) instead of a raw JSON.stringify.
    const content = `[shell_run]:\nArguments: ${JSON.stringify(args)}\nResult: ${JSON.stringify(result)}`;
    // Wrapped in .dropdown-inner to match the other tools' nesting (the grey boxes).
    return '<div class="dropdown-inner">' + formatToolContent(content, 'shell_run', args) + '</div>';
}

// Body HTML: the command goes at the TOP of the terminal (as a `$ cmd` line —
// readable and full, unlike the truncated header), followed by the output.
function shellConsoleBodyHtml(metadata) {
    if (metadata.shellShowRaw) return shellConsoleRawHtml(metadata);

    const rawOut = metadata.shellOutput || '';
    const hasOutput = shellStripAnsi(rawOut).trim().length > 0;
    let bodyOut = hasOutput ? shellAnsiToHtml(rawOut) : '';

    // Done-state notes (error / truncation) appended as plain escaped text.
    let extras = '';
    if (metadata.shellStatus === 'done') {
        if (metadata.shellError && !metadata.shellSuccess) extras += metadata.shellError;
        if (metadata.shellTruncated) extras += (extras ? '\n' : '') + '[output truncated — older lines omitted]';
    }
    if (extras) bodyOut = (bodyOut ? bodyOut + '\n' : '') + escapeHtml(extras);

    // No output: placeholder wording depends on whether it's still running.
    if (!bodyOut) {
        bodyOut = `<span class="shell-console-empty">${metadata.shellStatus === 'done' ? '(no output)' : '(no output yet)'}</span>`;
    }

    const cmd = metadata.command || '';
    const cmdLine = cmd
        ? `<div class="shell-console-cmdline"><span class="shell-console-prompt">$</span> ${escapeHtml(cmd)}</div>`
        : '';
    if (!cmdLine) return bodyOut;
    return cmdLine + `<div class="shell-console-out">${bodyOut}</div>`;
}


// Collapse state. User's explicit click always wins. Otherwise driven by the per-tool
// display settings: while running, open only if Auto Expand; once done, collapsed only
// after the auto-collapse grace period has fired.
function shellConsoleIsCollapsed(metadata) {
    if (metadata.shellUserToggled) return !!metadata.shellCollapsed;
    const opts = getToolDisplaySettings('shell_run');
    if (metadata.shellStatus !== 'done') return !opts.autoExpand;
    return !!metadata.shellAutoCollapsed;
}

// Collapse/expand the console by tweening the clip's pixel height (Web Animations
// API), matching the tool dropdowns. No-ops when already in the target state, so it's
// safe to call from the per-chunk live update. Pass animate=false for an instant
// change (initial render / reload). The .collapsed class holds the resting state
// (clip height 0 vs auto) and flips the chevron.
function setShellCollapsed(el, collapsed, animate) {
    if (!el) return;
    if (el.classList.contains('collapsed') === collapsed) return; // already there
    const clip = el.querySelector('.shell-console-clip');
    if (el._shellAnim) { el._shellAnim.cancel(); el._shellAnim = null; }
    const reduce = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (!clip || animate === false || reduce || !clip.animate) {
        el.classList.toggle('collapsed', collapsed);
        return;
    }
    if (collapsed) {
        const start = clip.scrollHeight;
        el.classList.add('collapsed');                 // resting height = 0
        el._shellAnim = clip.animate([{ height: start + 'px' }, { height: '0px' }], { duration: 180, easing: 'ease' });
    } else {
        el.classList.remove('collapsed');              // resting height = auto
        const target = clip.scrollHeight;
        el._shellAnim = clip.animate([{ height: '0px' }, { height: target + 'px' }], { duration: 180, easing: 'ease' });
    }
    el._shellAnim.onfinish = el._shellAnim.oncancel = () => { el._shellAnim = null; };
}

// Schedule the auto-collapse of a finished console. Uses the absolute shellDoneAt
// timestamp so each (re)rendered element collapses at the right moment even if an
// earlier element was replaced mid-grace-period. shellDoneAt = 0 (reload) → now.
function armShellCollapse(el, metadata) {
    if (metadata.shellUserToggled || metadata.shellAutoCollapsed) return;
    if (metadata.shellStatus !== 'done') return;
    const opts = getToolDisplaySettings('shell_run');
    if (!opts.autoCollapse) return;          // user disabled auto-collapse for shell_run
    if (el._collapseArmed) return;
    el._collapseArmed = true;
    const doneAt = metadata.shellDoneAt || 0;
    const remaining = doneAt ? (opts.autoCollapseSec * 1000) - (Date.now() - doneAt) : 0;
    if (remaining <= 0) {
        metadata.shellAutoCollapsed = true;
        setShellCollapsed(el, true, false); // grace already elapsed / reload → instant
        return;
    }
    setTimeout(() => {
        if (metadata.shellUserToggled) return;
        metadata.shellAutoCollapsed = true;
        setShellCollapsed(el, true, true);  // animate the auto-collapse
    }, remaining);
}

// Sticky-bottom follow for a streaming scroll body whose innerHTML is rebuilt every
// chunk. The naive "if near the bottom, snap to the bottom" recomputed per chunk fights
// the reader: the innerHTML rebuild resets scrollTop to 0, so someone who scrolled up is
// yanked to the top (or snapped back down if they were within the threshold) on EVERY
// chunk — the glitchy auto-scroll.
//
// Instead we keep ONE persistent "pinned" flag (the page-level model): it starts pinned
// (follow the stream), unpins the instant the user scrolls UP, and re-pins only when they
// return to the very bottom. rebuild() masks the transient scrollTop=0 from our own write
// so it can't be mistaken for a user scroll, then restores the reader's exact offset
// (pinned → bottom). metadata[scrollKey], when given, persists the offset so the
// finalize/reload rebuild (a brand-new element) can restore it too.
function attachFollowBody(body, metadata, scrollKey) {
    let pinned = true;
    let lastTop = body.scrollTop;
    let masking = false;
    body.addEventListener('scroll', () => {
        if (!body.isConnected) return;
        if (masking) { lastTop = body.scrollTop; return; }   // ignore our own writes
        const st = body.scrollTop;
        const atBottom = body.scrollHeight - st - body.clientHeight < 6;
        if (st < lastTop - 2) pinned = false;                // genuine upward scroll → unpin
        else if (atBottom) pinned = true;                    // back at the bottom → resume
        lastTop = st;
        if (scrollKey && metadata) metadata[scrollKey] = st; // persist for finalize/reload
    });
    return {
        isPinned: () => pinned,
        // Rebuild the body content while preserving scroll: pinned → bottom, else keep the
        // exact prior offset. Our own scrollTop writes are masked from the listener.
        rebuild: (fn) => {
            const prevTop = body.scrollTop;
            masking = true;
            fn();                                            // innerHTML reset → scrollTop 0
            body.scrollTop = pinned ? body.scrollHeight : prevTop;
            lastTop = body.scrollTop;
            requestAnimationFrame(() => { masking = false; });
        },
        // Jump to an absolute offset (finalize/reload restore, or "open → bottom"),
        // re-deriving pinned from where we land. Masked so it doesn't self-trigger.
        restore: (top) => {
            masking = true;
            body.scrollTop = top;
            pinned = body.scrollHeight - body.scrollTop - body.clientHeight < 6;
            lastTop = body.scrollTop;
            requestAnimationFrame(() => { masking = false; });
        }
    };
}

// "Locate" button (section 9.3 of web-tool-plan.md): only shown for a shell
// console tracking a background job (metadata.jobId set — see
// streamingMessageProcessor.js's background branch). Jumps to/flashes the
// matching row in the Processes panel, or disables itself if the job is no
// longer known to the registry (cleared, or the app restarted since — jobs
// don't survive a restart, per the "dies with the client" design decision).
function shellConsoleLocateHtml(metadata) {
    if (!metadata.jobId) return '';
    return `<button class="shell-console-locate-btn" title="Locate in Processes panel">Locate</button>`;
}

function wireShellConsoleLocateButton(el, metadata) {
    const btn = el.querySelector('.shell-console-locate-btn');
    if (!btn) return;
    btn.addEventListener('click', async (e) => {
        e.stopPropagation();
        if (typeof JobsPanel === 'undefined') return;
        const exists = await JobsPanel.jobExists(metadata.jobId);
        if (!exists) {
            btn.disabled = true;
            btn.title = 'Job no longer available';
            return;
        }
        JobsPanel.locateJob(metadata.jobId);
    });
}

function buildShellConsoleElement(metadata) {
    const el = document.createElement('div');
    el.className = 'shell-console';
    el.innerHTML = `
        <div class="shell-console-header">
            <span class="shell-console-chevron"></span>
            <span class="shell-console-title">shell_run</span>
            ${shellConsoleLocateHtml(metadata)}
            <button class="shell-console-raw-toggle" title="Toggle raw JSON">{ }</button>
            ${shellConsoleStatusHtml(metadata)}
        </div>
        <div class="shell-console-clip"><div class="shell-console-body"></div></div>
    `;
    const body = el.querySelector('.shell-console-body');
    body.innerHTML = shellConsoleBodyHtml(metadata);
    el.classList.toggle('raw-mode', !!metadata.shellShowRaw);
    if (shellConsoleIsCollapsed(metadata)) el.classList.add('collapsed');
    armShellCollapse(el, metadata);
    wireShellConsoleLocateButton(el, metadata);

    // Raw JSON toggle (Arguments/Result, like the other tools). Lives left of the
    // status badge, only visible when expanded (CSS). stopPropagation so it doesn't
    // also trigger the header's collapse handler.
    const rawBtn = el.querySelector('.shell-console-raw-toggle');
    rawBtn.classList.toggle('active', !!metadata.shellShowRaw);
    rawBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        metadata.shellShowRaw = !metadata.shellShowRaw;
        rawBtn.classList.toggle('active', metadata.shellShowRaw);
        el.classList.toggle('raw-mode', metadata.shellShowRaw);
        body.innerHTML = shellConsoleBodyHtml(metadata);
        // Engaging with the raw view counts as taking control — keep the row open
        // so the auto-collapse timer doesn't yank it shut while you're reading.
        metadata.shellUserToggled = true;
        metadata.shellCollapsed = false;
    });

    // Sticky-bottom follow that survives the per-chunk innerHTML rebuilds without
    // fighting an upward scroll (see attachFollowBody).
    const follow = attachFollowBody(body, null, null);
    el._shellFollow = follow;

    // Header click toggles, and pins the user's choice (mutates the shared block
    // metadata so later re-renders/updates respect it).
    el.querySelector('.shell-console-header').addEventListener('click', () => {
        const nowCollapsed = !el.classList.contains('collapsed');
        metadata.shellUserToggled = true;
        metadata.shellCollapsed = nowCollapsed;
        setShellCollapsed(el, nowCollapsed, true);
        if (!nowCollapsed) follow.restore(body.scrollHeight); // open → jump to latest, re-pin
    });

    // Defer scroll until attached; harmless if not yet in the DOM.
    requestAnimationFrame(() => follow.restore(body.scrollHeight));
    return el;
}

function updateShellConsoleElement(el, metadata) {
    if (!el) return;
    const header = el.querySelector('.shell-console-header');
    if (header) {
        const oldStatus = header.querySelector('.shell-console-status');
        if (oldStatus) oldStatus.outerHTML = shellConsoleStatusHtml(metadata);
        const rawBtn = header.querySelector('.shell-console-raw-toggle');
        if (rawBtn) rawBtn.classList.toggle('active', !!metadata.shellShowRaw);
    }
    const body = el.querySelector('.shell-console-body');
    if (body) {
        const rebuild = () => {
            body.innerHTML = shellConsoleBodyHtml(metadata);
            el.classList.toggle('raw-mode', !!metadata.shellShowRaw);
        };
        if (el._shellFollow) el._shellFollow.rebuild(rebuild);
        else rebuild();
    }
    // Re-apply auto collapse/expand (running→open, done→collapsed) unless the user
    // has taken control, then arm the delayed auto-collapse for a fresh finish.
    // setShellCollapsed no-ops when the state is unchanged, so this is cheap on the
    // per-chunk live update.
    setShellCollapsed(el, shellConsoleIsCollapsed(metadata), true);
    armShellCollapse(el, metadata);
}

// ===== Edit diff view (edit_file tool blocks) =====
// edit_file renders as a unified diff (the whole point of the tool is "what
// changed"), with a { } toggle to the raw Arguments/Result JSON — same pattern as
// the shell console. Args ({path, edits:[{old_string,new_string}]}) arrive parsed at
// execution-start (live and reload-replay), so the diff renders straight from them.

// Line-level unified diff (LCS) between two strings. Returns [{t:'ctx'|'add'|'del', text}].
function editLineDiff(a, b) {
    const A = String(a == null ? '' : a).split('\n');
    const B = String(b == null ? '' : b).split('\n');
    const m = A.length, n = B.length;
    const dp = Array.from({ length: m + 1 }, () => new Int32Array(n + 1));
    for (let i = m - 1; i >= 0; i--) {
        for (let j = n - 1; j >= 0; j--) {
            dp[i][j] = A[i] === B[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
        }
    }
    const out = [];
    let i = 0, j = 0;
    while (i < m && j < n) {
        if (A[i] === B[j]) { out.push({ t: 'ctx', text: A[i] }); i++; j++; }
        else if (dp[i + 1][j] >= dp[i][j + 1]) { out.push({ t: 'del', text: A[i] }); i++; }
        else { out.push({ t: 'add', text: B[j] }); j++; }
    }
    while (i < m) out.push({ t: 'del', text: A[i++] });
    while (j < n) out.push({ t: 'add', text: B[j++] });
    return out;
}

// STABLE streaming view: all old lines removed, then all (partial) new lines added — no
// interleaving. The precise LCS diff (editLineDiff) reorders as partial content arrives —
// a line flips del→ctx→add mid-stream and the whole body reflows ("flips out") every
// chunk. This append-only shape never reorders: the del block is fixed (old_string
// arrives complete first) and the add block only grows as new_string streams. We swap to
// the real interleaved diff once the edit completes (a single, final reflow).
function editStreamingDiff(a, b) {
    const out = [];
    const A = a == null ? '' : String(a);
    const B = b == null ? '' : String(b);
    if (A.length) A.split('\n').forEach(t => out.push({ t: 'del', text: t }));
    if (B.length) B.split('\n').forEach(t => out.push({ t: 'add', text: t }));
    return out;
}

// Just the filename for the header (full path goes in the title tooltip).
function editFileName(p) {
    if (!p) return '';
    const parts = String(p).split(/[\\/]/);
    return parts[parts.length - 1] || String(p);
}

// Total +N -N across all edits, for the header summary. Uses the same diff function
// the body uses (streaming vs done) so the numbers match what's rendered below.
function editDiffCounts(metadata) {
    const args = metadata.arguments;
    const edits = args && Array.isArray(args.edits) ? args.edits : null;
    if (!edits || edits.length === 0) return null;
    const done = editDiffIsDone(metadata);
    let adds = 0, dels = 0;
    for (const edit of edits) {
        const diff = done ? editLineDiff(edit.old_string, edit.new_string)
                          : editStreamingDiff(edit.old_string, edit.new_string);
        for (const d of diff) {
            if (d.t === 'add') adds++;
            else if (d.t === 'del') dels++;
        }
    }
    return { adds, dels };
}

function editDiffCountsHtml(metadata) {
    const c = editDiffCounts(metadata);
    if (!c) return '';
    return `<span class="edit-diff-header-counts"><span class="add">+${c.adds}</span><span class="del">-${c.dels}</span></span>`;
}

function editDiffStatusHtml(metadata) {
    const s = metadata.status;
    if (s === 'success') return `<span class="edit-diff-status ok">applied</span>`;
    if (s === 'error') return `<span class="edit-diff-status err">failed</span>`;
    return `<span class="edit-diff-status running">editing<span class="shell-console-spinner"></span></span>`;
}

// Raw view: Arguments + Result JSON through the SAME formatter the other tools use.
function editDiffRawHtml(metadata) {
    const args = metadata.arguments || {};
    const result = metadata.result != null ? metadata.result
        : (metadata.error != null ? { error: metadata.error }
        : (metadata.status === 'success' ? { success: true } : { status: 'running' }));
    const content = `[edit_file]:\nArguments: ${JSON.stringify(args)}\nResult: ${JSON.stringify(result)}`;
    return '<div class="dropdown-inner">' + formatToolContent(content, 'edit_file', args) + '</div>';
}

// Pretty diff body: one hunk per edit, unified +/- lines.
function editDiffBodyHtml(metadata) {
    if (metadata.editShowRaw) return editDiffRawHtml(metadata);
    const args = metadata.arguments;
    const edits = args && Array.isArray(args.edits) ? args.edits : null;
    if (!edits || edits.length === 0) {
        return `<span class="edit-diff-empty">${metadata.status === 'executing' ? '(preparing edit…)' : '(no edits)'}</span>`;
    }
    // Real file line where each edit matched (from the backend result). Until the
    // result lands (mid-stream), fall back to 1 (snippet-relative).
    const editLines = (metadata.result && Array.isArray(metadata.result.edit_lines)) ? metadata.result.edit_lines : null;
    // While streaming, use the STABLE append-only view (no reflow); switch to the precise
    // interleaved LCS diff once the edit completes.
    const done = editDiffIsDone(metadata);
    let html = '';
    edits.forEach((edit, idx) => {
        const diff = done ? editLineDiff(edit.old_string, edit.new_string)
                          : editStreamingDiff(edit.old_string, edit.new_string);
        let adds = 0, dels = 0;
        // Two-gutter unified diff: old-side col for context+removed, new-side for
        // context+added. Real file line comes from the backend result; until it lands
        // (mid-stream) we DON'T know it — show "?" rather than fake 1-based numbers.
        const known = !!(editLines && editLines[idx]);
        let oldNo = known ? editLines[idx] : 0, newNo = known ? editLines[idx] : 0;
        const lines = diff.map(d => {
            if (d.t === 'add') adds++; else if (d.t === 'del') dels++;
            const sign = d.t === 'add' ? '+' : d.t === 'del' ? '-' : ' ';
            const oldCell = d.t === 'add' ? '' : (known ? oldNo++ : '?');
            const newCell = d.t === 'del' ? '' : (known ? newNo++ : '?');
            return `<div class="edit-diff-line ${d.t}">`
                + `<span class="edit-diff-ln old">${oldCell}</span>`
                + `<span class="edit-diff-ln new">${newCell}</span>`
                + `<span class="edit-diff-sign">${sign}</span>`
                + `<span class="edit-diff-text">${escapeHtml(d.text)}</span></div>`;
        }).join('');
        const label = edits.length > 1
            ? `<div class="edit-diff-hunk-label">Edit ${idx + 1} of ${edits.length} <span class="edit-diff-counts"><span class="add">+${adds}</span> <span class="del">−${dels}</span></span></div>`
            : '';
        html += `<div class="edit-diff-hunk">${label}${lines}</div>`;
    });
    return html;
}

// Collapse policy — mirrors the shell console. User's click wins; otherwise driven by
// the per-tool display settings: open while executing if Auto Expand; collapsed once
// done after the auto-collapse grace fires.
function editDiffIsDone(metadata) { return metadata.status === 'success' || metadata.status === 'error'; }
function editDiffIsCollapsed(metadata) {
    if (metadata.editUserToggled) return !!metadata.editCollapsed;
    const opts = getToolDisplaySettings('edit_file');
    if (!editDiffIsDone(metadata)) return !opts.autoExpand;
    return !!metadata.editAutoCollapsed;
}
// Initial-build collapse state — mirrors editDiffIsCollapsed but resolves the done case
// up front (before the body is built) using armEditCollapse's grace logic, so a done edit
// whose collapse already fired (reload) starts collapsed without rendering its diff first.
function editDiffBuildsCollapsed(metadata) {
    if (metadata.editUserToggled) return !!metadata.editCollapsed;
    const opts = getToolDisplaySettings('edit_file');
    if (!editDiffIsDone(metadata)) return !opts.autoExpand;
    if (!opts.autoCollapse) return false;
    const doneAt = metadata.editDoneAt || 0;
    return doneAt ? (opts.autoCollapseSec * 1000) - (Date.now() - doneAt) <= 0 : true;
}
function armEditCollapse(el, metadata) {
    if (metadata.editUserToggled || metadata.editAutoCollapsed) return;
    if (!editDiffIsDone(metadata)) return;
    const opts = getToolDisplaySettings('edit_file');
    if (!opts.autoCollapse) return;
    if (el._editCollapseArmed) return;
    el._editCollapseArmed = true;
    const doneAt = metadata.editDoneAt || 0;
    const remaining = doneAt ? (opts.autoCollapseSec * 1000) - (Date.now() - doneAt) : 0;
    if (remaining <= 0) {
        metadata.editAutoCollapsed = true;
        setEditDiffCollapsed(el, true, false);
        return;
    }
    setTimeout(() => {
        if (metadata.editUserToggled) return;
        metadata.editAutoCollapsed = true;
        setEditDiffCollapsed(el, true, true);
    }, remaining);
}

// Auto-collapse a finished thinking dropdown. Mirrors armEditCollapse: re-derives
// remaining time from a persisted thinkingDoneAt timestamp instead of a one-shot
// timer, so it's safe to call on every render. User's manual toggle always wins.
function armThinkingCollapse(dropdown, metadata) {
    if (dropdown._userToggled || dropdown._thinkingCollapseArmed) return;
    if (metadata.isComplete === false) return;
    const opts = getToolDisplaySettings('thinking');
    if (!opts.autoCollapse) return;
    dropdown._thinkingCollapseArmed = true;
    const doneAt = metadata.thinkingDoneAt || 0;
    const remaining = doneAt ? (opts.autoCollapseSec * 1000) - (Date.now() - doneAt) : 0;
    if (remaining <= 0) {
        if (dropdown.element.classList.contains('dd-open')) dropdown.toggleOpen(dropdown.element);
        return;
    }
    setTimeout(() => {
        if (dropdown._userToggled) return;
        if (dropdown.element.classList.contains('dd-open')) dropdown.toggleOpen(dropdown.element);
    }, remaining);
}

// Collapse/expand by tweening the clip height (WAAPI), mirroring the shell console.
function setEditDiffCollapsed(el, collapsed, animate) {
    if (!el) return;
    if (el.classList.contains('collapsed') === collapsed) return;
    const clip = el.querySelector('.edit-diff-clip');
    if (el._editAnim) { el._editAnim.cancel(); el._editAnim = null; }
    const reduce = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (!clip || animate === false || reduce || !clip.animate) { el.classList.toggle('collapsed', collapsed); return; }
    if (collapsed) {
        const start = clip.scrollHeight;
        el.classList.add('collapsed');
        el._editAnim = clip.animate([{ height: start + 'px' }, { height: '0px' }], { duration: 180, easing: 'ease' });
    } else {
        el.classList.remove('collapsed');
        const target = clip.scrollHeight;
        el._editAnim = clip.animate([{ height: '0px' }, { height: target + 'px' }], { duration: 180, easing: 'ease' });
    }
    el._editAnim.onfinish = el._editAnim.oncancel = () => { el._editAnim = null; };
}

function buildEditDiffElement(metadata) {
    const el = document.createElement('div');
    el.className = 'edit-diff';
    el.dataset.tool = 'edit_file';
    const path = (metadata.arguments && metadata.arguments.path) || '';
    el.innerHTML = `
        <div class="edit-diff-header">
            <span class="edit-diff-chevron"></span>
            <span class="edit-diff-title">edit_file</span>
            <span class="edit-diff-path" title="${escapeHtml(path)}">${escapeHtml(editFileName(path))}</span>
            <button class="edit-diff-raw-toggle" title="Toggle raw JSON">{ }</button>
            ${editDiffCountsHtml(metadata)}
            ${editDiffStatusHtml(metadata)}
        </div>
        <div class="edit-diff-clip"><div class="edit-diff-body"></div></div>
    `;
    const body = el.querySelector('.edit-diff-body');
    body.innerHTML = editDiffBodyHtml(metadata);
    el.classList.toggle('raw-mode', !!metadata.editShowRaw);
    // Open/closed driven by per-tool display settings (Auto Expand/Collapse), with the
    // user's explicit toggle persisted in metadata so it survives the finalize rebuild.
    if (editDiffBuildsCollapsed(metadata)) el.classList.add('collapsed');

    // Sticky-bottom follow that survives the per-chunk innerHTML rebuilds without fighting
    // an upward scroll, and persists the offset in metadata.editScrollTop so the
    // finalize/reload rebuild (a brand-new element) restores it instead of jumping to the
    // top (see attachFollowBody).
    const follow = attachFollowBody(body, metadata, 'editScrollTop');
    el._editFollow = follow;
    if (!editDiffIsCollapsed(metadata) && metadata.editScrollTop != null) {
        // Double rAF: a freshly-appended body isn't scrollable on the first frame, so a
        // single-rAF restore would clamp to 0. Wait for layout to flush.
        requestAnimationFrame(() => requestAnimationFrame(() => follow.restore(metadata.editScrollTop)));
    }

    const rawBtn = el.querySelector('.edit-diff-raw-toggle');
    rawBtn.classList.toggle('active', !!metadata.editShowRaw);
    rawBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        metadata.editShowRaw = !metadata.editShowRaw;
        rawBtn.classList.toggle('active', metadata.editShowRaw);
        el.classList.toggle('raw-mode', metadata.editShowRaw);
        body.innerHTML = editDiffBodyHtml(metadata);
    });

    el.querySelector('.edit-diff-header').addEventListener('click', () => {
        const collapsed = !el.classList.contains('collapsed');
        metadata.editUserToggled = true;       // user's choice now wins over auto policy
        metadata.editCollapsed = collapsed;    // persisted so the finalize rebuild keeps it
        setEditDiffCollapsed(el, collapsed, true);
        // On open, jump to the latest so it starts following the stream (re-pins).
        if (!collapsed) follow.restore(body.scrollHeight);
    });

    // Apply the auto-collapse timer if this build is already in a done state (reload, or
    // a finalize rebuild after completion).
    armEditCollapse(el, metadata);
    return el;
}

function updateEditDiffElement(el, metadata) {
    if (!el) return;
    const header = el.querySelector('.edit-diff-header');
    if (header) {
        const oldStatus = header.querySelector('.edit-diff-status');
        if (oldStatus) oldStatus.outerHTML = editDiffStatusHtml(metadata);
        const oldCounts = header.querySelector('.edit-diff-header-counts');
        const newCounts = editDiffCountsHtml(metadata);
        if (oldCounts) {
            if (newCounts) oldCounts.outerHTML = newCounts;
            else oldCounts.remove();
        } else if (newCounts) {
            const statusEl = header.querySelector('.edit-diff-status');
            if (statusEl) statusEl.insertAdjacentHTML('beforebegin', newCounts);
        }
        const pathEl = header.querySelector('.edit-diff-path');
        const path = (metadata.arguments && metadata.arguments.path) || '';
        const name = editFileName(path);
        if (pathEl && pathEl.textContent !== name) { pathEl.textContent = name; pathEl.title = path; }
        const rawBtn = header.querySelector('.edit-diff-raw-toggle');
        if (rawBtn) rawBtn.classList.toggle('active', !!metadata.editShowRaw);
    }
    const body = el.querySelector('.edit-diff-body');
    if (body) {
        // Sticky-bottom follow: stays pinned to the stream until the user scrolls up,
        // then holds their exact position across each rebuild (no fighting/glitching).
        const rebuild = () => {
            body.innerHTML = editDiffBodyHtml(metadata);
            el.classList.toggle('raw-mode', !!metadata.editShowRaw);
        };
        if (el._editFollow) el._editFollow.rebuild(rebuild);
        else rebuild();
    }
    // Re-apply open/closed from policy (executing→open if Auto Expand) and arm the
    // auto-collapse once the edit finishes. No-ops once the user has taken control.
    setEditDiffCollapsed(el, editDiffIsCollapsed(metadata), true);
    armEditCollapse(el, metadata);
}

// ===== File view (read_file / write_file tool blocks) =====
// read_file and write_file render the file contents with a line-number gutter and
// light syntax highlighting, plus a { } toggle to the raw Arguments/Result JSON —
// the same frame and collapse/scroll machinery as the edit diff and shell console.
// write_file streams its content live as the model types it (_partialWriteArgs);
// read_file fills in once the backend result lands. Both render straight from the
// block metadata so live, post-stream, and reload share one path.

const FILE_VIEW_TITLES = { read_file: 'read_file', write_file: 'write_file' };

// File extension → SimpleSyntax language token (its aliases already accept most
// raw extensions: js/ts/py/go/css/sql/sh/...). Empty when there's no extension,
// which makes SimpleSyntax return plain escaped text rather than guessing.
function fileViewLang(p) {
    const m = String(p || '').match(/\.([a-z0-9_+]+)$/i);
    return m ? m[1].toLowerCase() : '';
}

// Resolve { text, firstLine, status, errText } for display. read: from the backend
// result (content + start_line). write: from the (possibly partial, streaming)
// arguments.content. status: 'running' | 'ok' | 'err'.
function fileViewData(metadata, toolName) {
    const args = metadata.arguments || {};
    if (toolName === 'write_file') {
        const text = typeof args.content === 'string' ? args.content : '';
        if (metadata.status === 'error') return { text: '', firstLine: 1, status: 'err', errText: metadata.error };
        const done = metadata.status === 'success';
        return { text, firstLine: 1, status: done ? 'ok' : 'running' };
    }
    // read_file
    const result = metadata.result;
    if (result && typeof result === 'object') {
        // read_file can succeed-the-call but refuse (file/range too large): success:false.
        if (result.success === false) return { text: '', firstLine: 1, status: 'err', errText: result.message || result.error };
        if (typeof result.content === 'string') return { text: result.content, firstLine: result.start_line || 1, status: 'ok' };
    }
    if (metadata.status === 'error') return { text: '', firstLine: 1, status: 'err', errText: metadata.error };
    return { text: '', firstLine: 1, status: 'running' };
}

function fileViewStatusHtml(metadata, toolName) {
    const d = fileViewData(metadata, toolName);
    if (d.status === 'running') {
        const verb = toolName === 'write_file' ? 'writing' : 'reading';
        return `<span class="file-view-status running">${verb}<span class="shell-console-spinner"></span></span>`;
    }
    if (d.status === 'err') return `<span class="file-view-status err">failed</span>`;
    const lines = d.text ? d.text.replace(/\n$/, '').split('\n').length : 0;
    let label;
    if (toolName === 'write_file') {
        const bytes = (metadata.result && metadata.result.bytes_written != null) ? metadata.result.bytes_written : null;
        label = bytes != null ? `${bytes} B · ${lines} ln` : `${lines} ln`;
    } else {
        const size = (metadata.result && metadata.result.size != null) ? metadata.result.size : d.text.length;
        label = `${size} B · ${lines} ln`;
    }
    return `<span class="file-view-status ok">${escapeHtml(label)}</span>`;
}

// Raw view: Arguments + Result JSON through the SAME formatter the other tools use.
function fileViewRawHtml(metadata, toolName) {
    const args = metadata.arguments || {};
    const result = metadata.result != null ? metadata.result
        : (metadata.error != null ? { error: metadata.error }
        : (metadata.status === 'success' ? { success: true } : { status: 'running' }));
    const content = `[${toolName}]:\nArguments: ${JSON.stringify(args)}\nResult: ${JSON.stringify(result)}`;
    return '<div class="dropdown-inner">' + formatToolContent(content, toolName, args) + '</div>';
}

// One gutter+text row. Shared by the full render and the append-only streaming path so
// they produce byte-identical markup.
function fileViewRowHtml(lineNo, htmlText) {
    return `<div class="file-view-line"><span class="file-view-ln">${lineNo}</span>`
        + `<span class="file-view-text">${htmlText || ''}</span></div>`;
}

// Pretty body: file contents with a line-number gutter and light highlighting.
function fileViewBodyHtml(metadata, toolName) {
    if (metadata.fileShowRaw) return fileViewRawHtml(metadata, toolName);
    const d = fileViewData(metadata, toolName);
    if (d.status === 'err') return `<div class="file-view-error">${escapeHtml(d.errText || 'failed')}</div>`;
    let text = d.text;
    if (!text) {
        const verb = toolName === 'write_file' ? 'writing' : 'reading';
        const msg = d.status === 'running' ? `(${verb}…)` : '(empty file)';
        return `<span class="file-view-empty">${msg}</span>`;
    }
    // Drop one trailing newline so a file ending in "\n" doesn't show a blank last row.
    text = text.replace(/\n$/, '');
    const lang = fileViewLang((metadata.arguments && metadata.arguments.path) || '');
    // Per-line highlighted HTML. While STREAMING (write_file), re-highlighting the whole
    // file each chunk is O(n²); use a persisted streaming highlighter that caches completed
    // lines and only highlights new ones (+ the growing tail) — O(n) overall. Once done (or
    // for read_file's one-shot result), a single full highlight is fine.
    let hlLines;
    if (!window.SimpleSyntax || !lang) {
        hlLines = text.split('\n').map(escapeHtml);
    } else if (metadata.status === 'executing') {
        let s = metadata._fileHl;
        if (!s || s.lang !== lang) s = metadata._fileHl = { stream: SimpleSyntax.createStreamingHighlighter(lang), lines: [], lang };
        const { lines, tail } = s.stream.push(text);
        if (lines.length) s.lines.push(...lines);
        hlLines = s.lines.concat(tail);   // cached complete lines + freshly-highlighted tail
    } else {
        // Highlight the whole text once (so block-comment state carries across lines),
        // then split — highlight() joins lines with "\n" so the counts line up.
        hlLines = SimpleSyntax.highlight(text, lang).split('\n');
    }
    let html = '';
    for (let i = 0; i < hlLines.length; i++) html += fileViewRowHtml(d.firstLine + i, hlLines[i]);
    return html;
}

// Append-only streaming body for write_file. Rebuilding ALL rows every chunk is the O(n²)
// DOM teardown that makes streaming a big file crawl. Instead we FREEZE completed line-rows
// (never touch them again) and each chunk only append the newly-completed rows + update the
// single growing tail row — O(1) amortized per token. Returns true if it handled the render
// (so the caller skips the full rebuild), false to fall back (raw view, read_file, done,
// error, empty). State lives on body._fvRows so it survives across update calls.
function fileViewStreamAppend(body, metadata, toolName) {
    if (toolName !== 'write_file' || metadata.status !== 'executing' || metadata.fileShowRaw) return false;
    const d = fileViewData(metadata, toolName);
    if (d.status !== 'running' || !d.text) return false;     // placeholder/error/empty → full path
    const lang = fileViewLang((metadata.arguments && metadata.arguments.path) || '');

    // (Re)initialize the row state when first streaming, or if the language / starting line
    // changed (would invalidate frozen rows). The highlighter handles no-lang via plain escape.
    let st = body._fvRows;
    if (!st || st.lang !== lang || st.firstLine !== d.firstLine) {
        body.innerHTML = '';
        st = body._fvRows = {
            lang, firstLine: d.firstLine, committed: 0, tailEl: null,
            hl: SimpleSyntax.createStreamingHighlighter(lang)
        };
    }

    // Incremental: only the new suffix is scanned/highlighted (O(new chars)). Pass the full
    // content as-is — the highlighter tracks how far it has consumed.
    const { lines: newLines, tail } = st.hl.push(d.text);

    // Freeze the new committed rows by appending them BEFORE the tail (or at the end if the
    // tail doesn't exist yet). insertAdjacentHTML appends without re-parsing what's there.
    if (newLines.length) {
        let h = '';
        for (let k = 0; k < newLines.length; k++) h += fileViewRowHtml(st.firstLine + st.committed + k, newLines[k]);
        if (st.tailEl) st.tailEl.insertAdjacentHTML('beforebegin', h);
        else body.insertAdjacentHTML('beforeend', h);
        st.committed += newLines.length;
    }

    // Update the single tail row in place — nothing above it is touched. An empty tail
    // (content ended exactly on a newline this chunk) shows no row; it reappears on the next
    // character. This matches the done render, which strips a single trailing newline.
    const tailLn = st.firstLine + st.committed;
    if (!tail) {
        if (st.tailEl) { st.tailEl.remove(); st.tailEl = null; }
    } else if (!st.tailEl) {
        body.insertAdjacentHTML('beforeend', fileViewRowHtml(tailLn, tail));
        st.tailEl = body.lastElementChild;
    } else {
        st.tailEl.querySelector('.file-view-ln').textContent = tailLn;
        st.tailEl.querySelector('.file-view-text').innerHTML = tail;
    }
    return true;
}

// Collapse policy — mirrors the edit diff. User's click wins; otherwise driven by the
// per-tool display settings (Auto Expand while running, Auto Collapse after done).
function fileViewIsDone(metadata) { return metadata.status === 'success' || metadata.status === 'error'; }
function fileViewIsCollapsed(metadata, toolName) {
    if (metadata.fileUserToggled) return !!metadata.fileCollapsed;
    const opts = getToolDisplaySettings(toolName);
    if (!fileViewIsDone(metadata)) return !opts.autoExpand;
    return !!metadata.fileAutoCollapsed;
}
// Initial-BUILD collapse state. armFileCollapse derives the same decision AFTER the body is
// built — but a done tool whose auto-collapse grace already elapsed (reload: fileDoneAt
// absent → 0; or doneAt in the past) gets collapsed a moment later, so rendering its full
// highlighted body first is wasted work. Mirror armFileCollapse's timing exactly: the live
// grace period is untouched (a done-at-finalize rebuild stays open until its timer fires).
function fileViewBuildsCollapsed(metadata, toolName) {
    if (metadata.fileUserToggled) return !!metadata.fileCollapsed;
    const opts = getToolDisplaySettings(toolName);
    if (!fileViewIsDone(metadata)) return !opts.autoExpand;
    if (!opts.autoCollapse) return false;
    const doneAt = metadata.fileDoneAt || 0;
    return doneAt ? (opts.autoCollapseSec * 1000) - (Date.now() - doneAt) <= 0 : true;
}
function armFileCollapse(el, metadata, toolName) {
    if (metadata.fileUserToggled || metadata.fileAutoCollapsed) return;
    if (!fileViewIsDone(metadata)) return;
    const opts = getToolDisplaySettings(toolName);
    if (!opts.autoCollapse) return;
    if (el._fileCollapseArmed) return;
    el._fileCollapseArmed = true;
    const doneAt = metadata.fileDoneAt || 0;
    const remaining = doneAt ? (opts.autoCollapseSec * 1000) - (Date.now() - doneAt) : 0;
    if (remaining <= 0) { metadata.fileAutoCollapsed = true; setFileViewCollapsed(el, true, false); return; }
    setTimeout(() => {
        if (metadata.fileUserToggled) return;
        metadata.fileAutoCollapsed = true;
        setFileViewCollapsed(el, true, true);
    }, remaining);
}

// Collapse/expand by tweening the clip height (WAAPI), mirroring the edit diff.
function setFileViewCollapsed(el, collapsed, animate) {
    if (!el) return;
    if (el.classList.contains('collapsed') === collapsed) return;
    const clip = el.querySelector('.file-view-clip');
    if (el._fileAnim) { el._fileAnim.cancel(); el._fileAnim = null; }
    const reduce = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (!clip || animate === false || reduce || !clip.animate) { el.classList.toggle('collapsed', collapsed); return; }
    if (collapsed) {
        const start = clip.scrollHeight;
        el.classList.add('collapsed');
        el._fileAnim = clip.animate([{ height: start + 'px' }, { height: '0px' }], { duration: 180, easing: 'ease' });
    } else {
        el.classList.remove('collapsed');
        const target = clip.scrollHeight;
        el._fileAnim = clip.animate([{ height: '0px' }, { height: target + 'px' }], { duration: 180, easing: 'ease' });
    }
    el._fileAnim.onfinish = el._fileAnim.oncancel = () => { el._fileAnim = null; };
}

function buildFileViewElement(metadata, toolName) {
    const el = document.createElement('div');
    el.className = 'file-view';
    el.dataset.tool = toolName;
    const path = (metadata.arguments && metadata.arguments.path) || '';
    el.innerHTML = `
        <div class="file-view-header">
            <span class="file-view-chevron"></span>
            <span class="file-view-title">${FILE_VIEW_TITLES[toolName] || escapeHtml(toolName)}</span>
            <span class="file-view-path" title="${escapeHtml(path)}">${escapeHtml(editFileName(path))}</span>
            <button class="file-view-raw-toggle" title="Toggle raw JSON">{ }</button>
            ${fileViewStatusHtml(metadata, toolName)}
        </div>
        <div class="file-view-clip"><div class="file-view-body"></div></div>
    `;
    const body = el.querySelector('.file-view-body');
    el.classList.toggle('raw-mode', !!metadata.fileShowRaw);
    // Lazy body: on reload a done read_file/write_file view is collapsed by default, so
    // rendering the full per-line highlighted body (SimpleSyntax over the whole file — a
    // ~90ms hit for a 100KB file) for a block the viewer may never expand is wasted work.
    // Build it only on first open / raw-toggle. Live + streaming paths populate the body
    // directly instead.
    const collapsed = fileViewBuildsCollapsed(metadata, toolName);
    el._fileBodyBuilt = false;
    const buildBody = () => {
        if (el._fileBodyBuilt) return;
        el._fileBodyBuilt = true;
        body.innerHTML = fileViewBodyHtml(metadata, toolName);
    };
    el._buildFileBody = buildBody;
    if (!collapsed) buildBody();
    if (collapsed) el.classList.add('collapsed');

    // Sticky-bottom follow that survives the per-chunk innerHTML rebuilds without fighting
    // an upward scroll, persisting the offset in metadata.fileScrollTop for the
    // finalize/reload rebuild (see attachFollowBody).
    const follow = attachFollowBody(body, metadata, 'fileScrollTop');
    el._fileFollow = follow;
    if (!collapsed && metadata.fileScrollTop != null) {
        requestAnimationFrame(() => requestAnimationFrame(() => follow.restore(metadata.fileScrollTop)));
    }

    const rawBtn = el.querySelector('.file-view-raw-toggle');
    rawBtn.classList.toggle('active', !!metadata.fileShowRaw);
    rawBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        metadata.fileShowRaw = !metadata.fileShowRaw;
        rawBtn.classList.toggle('active', metadata.fileShowRaw);
        el.classList.toggle('raw-mode', metadata.fileShowRaw);
        el._fileBodyBuilt = true;
        body.innerHTML = fileViewBodyHtml(metadata, toolName);
    });

    el.querySelector('.file-view-header').addEventListener('click', () => {
        const collapsed = !el.classList.contains('collapsed');
        metadata.fileUserToggled = true;
        metadata.fileCollapsed = collapsed;
        if (!collapsed) buildBody();      // populate before expanding open
        setFileViewCollapsed(el, collapsed, true);
        if (!collapsed) follow.restore(body.scrollHeight); // open → jump to latest, re-pin
    });

    armFileCollapse(el, metadata, toolName);
    return el;
}

function updateFileViewElement(el, metadata, toolName) {
    if (!el) return;
    const header = el.querySelector('.file-view-header');
    if (header) {
        const oldStatus = header.querySelector('.file-view-status');
        if (oldStatus) oldStatus.outerHTML = fileViewStatusHtml(metadata, toolName);
        const pathEl = header.querySelector('.file-view-path');
        const path = (metadata.arguments && metadata.arguments.path) || '';
        const name = editFileName(path);
        if (pathEl && pathEl.textContent !== name) { pathEl.textContent = name; pathEl.title = path; }
        const rawBtn = header.querySelector('.file-view-raw-toggle');
        if (rawBtn) rawBtn.classList.toggle('active', !!metadata.fileShowRaw);
    }
    const body = el.querySelector('.file-view-body');
    if (body) {
        const wasPinned = el._fileFollow ? el._fileFollow.isPinned() : true;
        if (fileViewStreamAppend(body, metadata, toolName)) {
            // Append-only path: rows were frozen/appended (no teardown), so the render itself
            // is O(n) total. The ONLY remaining superlinear cost is the auto-scroll: setting
            // scrollTop forces a full layout reflow of every in-DOM row (O(n)), so doing it
            // every frame re-introduces the quadratic. Throttle it to ~8×/sec — the reader
            // can't perceive the difference, and it keeps the scroll cost small. The final
            // position is corrected by the full rebuild on completion.
            el._fileBodyBuilt = true;
            el.classList.toggle('raw-mode', false);
            if (el._fileFollow && wasPinned) {
                const now = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
                if (!el._fvFollowAt || now - el._fvFollowAt >= 120) {
                    el._fileFollow.restore(body.scrollHeight);
                    el._fvFollowAt = now;
                }
            }
        } else {
            // Full rebuild (raw view, read_file, done, error, empty). Drop the append state
            // so a later stream re-inits cleanly, and keep the scroll-safe rebuild wrapper.
            body._fvRows = null;
            const rebuild = () => {
                el._fileBodyBuilt = true;
                body.innerHTML = fileViewBodyHtml(metadata, toolName);
                el.classList.toggle('raw-mode', !!metadata.fileShowRaw);
            };
            if (el._fileFollow) el._fileFollow.rebuild(rebuild);
            else rebuild();
        }
    }
    setFileViewCollapsed(el, fileViewIsCollapsed(metadata, toolName), true);
    armFileCollapse(el, metadata, toolName);
}

// ===== Deterministic MCP accent color =====
// Each MCP tool gets a stable color seeded by its name, kept clear of the hues
// already used by the built-in tools so they never clash. Fed to CSS via the
// --mcp-bar / --mcp-tint custom properties (not a raw inline border).
function hueCircularDist(a, b) {
    const d = Math.abs(a - b) % 360;
    return Math.min(d, 360 - d);
}

function mcpBarHue(name) {
    let h = 0;
    for (let i = 0; i < name.length; i++) h = (h * 31 + name.charCodeAt(i)) >>> 0;
    let hue = h % 360;
    // Reserved hues: red(0)/orange(25)/yellow(43)/green(134)/blue(213)/purple(258).
    // Nudge the hash away from any of them so MCP colors stay distinct from the
    // built-in tool accents.
    const reserved = [0, 25, 43, 134, 213, 258, 330]; // + pink for thinking accent
    let guard = 0;
    while (reserved.some(r => hueCircularDist(hue, r) < 22) && guard < 36) {
        hue = (hue + 11) % 360;
        guard++;
    }
    return hue;
}

// ===== Streaming code block (shared) =====
// THE single way a live code block renders, used by both the main response (liveRenderer)
// and thinking blocks. While streaming it's append-only: highlight only newly-completed
// lines into a frozen committed node and re-render just the growing tail line (O(n)). On
// finish, one clean full highlight. Operates on an existing <code> element.
function renderStreamingCode(codeEl, content, language, isStreaming) {
    if (!codeEl) return;
    content = content == null ? '' : String(content);
    if (isStreaming) {
        if (!window.SimpleSyntax) { codeEl.textContent = content; return; }
        if (!codeEl._hlStream || codeEl._hlLang !== language) {
            codeEl._hlLang = language;
            codeEl._hlStream = SimpleSyntax.createStreamingHighlighter(language);
            codeEl.innerHTML = '<span class="hl-committed"></span><span class="hl-tail"></span><span class="code-cursor">|</span>';
            codeEl._hlCommitted = codeEl.querySelector('.hl-committed');
            codeEl._hlTail = codeEl.querySelector('.hl-tail');
        }
        const { lines, tail, committedBefore } = codeEl._hlStream.push(content);
        if (lines.length) {
            let html = '';
            for (let k = 0; k < lines.length; k++) html += ((committedBefore + k) > 0 ? '\n' : '') + lines[k];
            codeEl._hlCommitted.insertAdjacentHTML('beforeend', html);
        }
        const committedNow = committedBefore + lines.length;
        codeEl._hlTail.innerHTML = (committedNow > 0 ? '\n' : '') + tail;
    } else {
        codeEl.className = `language-${language}`;
        codeEl.innerHTML = window.SimpleSyntax ? SimpleSyntax.highlight(content, language) : escapeHtml(content);
        codeEl._hlStream = null;
    }
}

// A .live-code-block shell (matches renderCodeBlock's markup so thinking code blocks look
// identical to the main ones) wrapping a <pre><code> the streaming renderer writes into.
function makeCodeShell(lang) {
    const div = document.createElement('div');
    div.className = 'live-code-block' + (lang ? ' has-lang' : '');
    if (lang) { const l = document.createElement('div'); l.className = 'code-lang'; l.textContent = lang; div.appendChild(l); }
    const pre = document.createElement('pre');
    const code = document.createElement('code');
    if (lang) code.className = 'language-' + lang;
    pre.appendChild(code);
    div.appendChild(pre);
    return div;
}
function syncCodeShellLang(div, lang) {
    if (!lang) return;
    div.classList.add('has-lang');
    let l = div.querySelector('.code-lang');
    if (!l) { l = document.createElement('div'); l.className = 'code-lang'; l.textContent = lang; div.insertBefore(l, div.firstChild); }
    else if (l.textContent !== lang) l.textContent = lang;
}

// ===== Thinking content renderer (shared) =====
// Splits thinking markdown into ordered prose / code-fence segments, in document order.
// Mirrors the processor's fence detection so live and reload agree.
function parseThinkingSegments(content) {
    const segs = [];
    const regex = /```(\w*)\r?\n?/g;
    let lastIndex = 0, match;
    while ((match = regex.exec(content)) !== null) {
        const before = content.slice(lastIndex, match.index);
        if (before.trim()) segs.push({ type: 'text', text: before });
        const lang = match[1] || '';
        const rest = content.slice(match.index + match[0].length);
        const close = rest.match(/\n```/) || rest.match(/```/);
        if (close) {
            segs.push({ type: 'code', code: rest.slice(0, close.index), lang, open: false });
            lastIndex = match.index + match[0].length + close.index + close[0].length;
            regex.lastIndex = lastIndex;
        } else {
            segs.push({ type: 'code', code: rest, lang, open: true });
            lastIndex = content.length;
            break;
        }
    }
    const tailText = content.slice(lastIndex);
    if (tailText.trim()) segs.push({ type: 'text', text: tailText });
    return segs;
}

// Render thinking content into a container INCREMENTALLY: each segment is rendered into its
// own element (kept by index across frames). Code segments go through the shared append-only
// renderStreamingCode; prose segments re-render only when their text actually changed. So a
// finished segment is never re-done — only the live tail advances. This is what gives
// thinking the same O(n) streaming as the main response (and reuses one code renderer).
function renderThinkingInto(container, content) {
    if (!content || !content.trim()) { container.innerHTML = '<em>Thinking...</em>'; container._tseg = null; return; }
    const segs = parseThinkingSegments(content);
    let state = container._tseg;
    if (!state) { container.innerHTML = ''; state = container._tseg = []; }

    for (let i = 0; i < segs.length; i++) {
        const seg = segs[i];
        let entry = state[i];
        if (!entry || entry.type !== seg.type) {
            const el = seg.type === 'code' ? makeCodeShell(seg.lang) : document.createElement('div');
            if (seg.type === 'text') el.className = 'thinking-text';
            if (entry && entry.el) entry.el.replaceWith(el); else container.appendChild(el);
            entry = state[i] = { type: seg.type, el, sig: null };
        }
        // Cheap change signature — content only grows, so length + open-state catch every change.
        const sig = seg.type === 'code' ? `${seg.lang}|${seg.open ? 'o' : 'c'}|${seg.code.length}` : `t|${seg.text.length}`;
        if (entry.sig === sig) continue;
        entry.sig = sig;
        if (seg.type === 'text') {
            entry.el.innerHTML = formatMessage(escapeHtml(seg.text));
        } else {
            syncCodeShellLang(entry.el, seg.lang);
            renderStreamingCode(entry.el.querySelector('code'), seg.code, seg.lang, seg.open);
        }
    }
    // Defensive: drop any trailing segments if the parse ever yields fewer (shouldn't happen).
    while (state.length > segs.length) { const e = state.pop(); if (e && e.el) e.el.remove(); }
}

class ChatRenderer {
    constructor(containerElement) {
        this.container = containerElement;
    }

    // Main render method - handles only blocks - no more content parsing
    renderTurn(turnData, shouldScroll = true, branchMap = null) {
        try {
            const {
                id,
                identity,
                blocks,
                content,
                debugData,
                responseDebugData,
                turnMessages,
                debugComplete,
                dropdownStates = {},
                originalContent,
                turnId,
                parentTurnId,
                editCount,
                activeEditVersion = 0,
                editedAt
            } = turnData;

            // Validate required data
            if (!identity) {
                console.error("[RENDER-ERROR] Missing required turn data:", { identity, turnData });
                return null;
            }

// Handle blocks: Required for assistant messages, optional for user messages
            let finalBlocks;
            if (!blocks) {
                if (identity === "response") {
                    // Auto-generate blocks for response turns when missing
                    console.warn("[AUTO-BLOCKS] Creating blocks for response turn from content");
                    finalBlocks = this.createBlocksFromContent(content);
                } else {
                    // Request turns can render without blocks
                    finalBlocks = [{ type: "chat", content: content || "", metadata: {} }];
                }
            } else {
                finalBlocks = blocks;
            }

            const turnDiv = document.createElement("div");
            const domId = `turn_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;

            // Use the new turn-based class names
            if (identity === "request") {
                turnDiv.className = "turn request-turn";
            } else if (identity === "response") {
                turnDiv.className = "turn response-turn";
            } else if (identity === "compaction_request") {
                // The compaction request borrows the request-turn frame (it IS a request).
                turnDiv.className = "turn request-turn compaction-turn compaction-request-turn";
            } else if (identity === "compaction_response") {
                // The compaction response borrows the response-turn frame.
                turnDiv.className = "turn response-turn compaction-turn compaction-response-turn";
            } else {
                turnDiv.className = `turn ${identity}-turn`; // Fallback for other identities
            }

           if (id) {
                turnDiv.dataset.messageId = id;
            }
            if (turnId) {
                turnDiv.dataset.turnId = turnId;
            }
            // Always write data-parent-turn-id; empty string is the sentinel for
            // "root". Readers convert with `|| null`.
            turnDiv.dataset.parentTurnId = parentTurnId || "";

            // Create content container
            const contentDiv = document.createElement("div");
            contentDiv.className = "turn-content";

            // Always render blocks - no conditionals needed
            let thinkingIndex = 0;
            let toolIndex = 0;

            finalBlocks.forEach((blockData) => {
                let stateKey;
                let isOpen = false;

                if (blockData.type === "thinking") {
                    stateKey = "thinking_" + thinkingIndex;
                    thinkingIndex++;
                } else if (blockData.type === "tool"
                        && blockData.metadata?.toolName !== "shell_run"
                        && blockData.metadata?.toolName !== "edit_file"
                        && blockData.metadata?.toolName !== "read_file"
                        && blockData.metadata?.toolName !== "write_file") {
                    // shell_run (console), edit_file (diff), and read_file/write_file (file
                    // view) aren't .streaming-dropdowns, so they're excluded from the ordinal
                    // state keys (the post-stream capture skips them too). Keep indices aligned.
                    stateKey = "tool_" + toolIndex;
                    toolIndex++;
                }

                if (stateKey) {
                    isOpen = dropdownStates[stateKey] || false;
                }

                const blockElement = this.renderBlock(blockData, isOpen, identity);
                contentDiv.appendChild(blockElement);
            });

            turnDiv.appendChild(contentDiv);

            const isCompaction = identity === "compaction_request" || identity === "compaction_response";

            // Actions bar — the standard one for everyone. addMessageActions special-cases
            // the compaction identities (request has no plain Edit; both get branch nav).
            this.addMessageActions(turnDiv, identity, id, turnId, parentTurnId, branchMap);

            // Turn footer (token counts + timing) — normal turns only. Compaction turns
            // show their token delta in the dropdown badge instead.
            if (!isCompaction) {
                const usageData = responseDebugData?.[responseDebugData.length - 1]?.response?.usage
                    || debugData?.responseDebugData?.[debugData.responseDebugData.length - 1]?.response?.usage;
                const timingsData = responseDebugData?.[responseDebugData.length - 1]?.response?.timings
                    || debugData?.responseDebugData?.[debugData.responseDebugData.length - 1]?.response?.timings;
                if (usageData || timingsData) {
                    this.addTurnFooter(turnDiv, usageData, timingsData);
                }
            }

            // Debug panel: ON for normal turns (when they have debug data) AND for
            // compaction turns (the request panel shows covered/kept id lists + the real
            // expanded prompt; assembled by the sub-renderer and passed via debugData).
            // For reloaded turns debugComplete is false and the panel lazy-fetches its
            // full payload from /chat/:id/turn/:turnId/debug on first open.
            if (debugData || responseDebugData || identity === "request" || identity === "response") {
                this.addDebugPanel(turnDiv, domId, { ...debugData, responseDebugData, turnMessages }, debugComplete);
            }

            // Edit badge: edit_count is incremented only by in-place edits
            // (the PATCH path), never by edit-retry carry-forward. The
            // badge therefore reflects "this row was directly edited N
            // times" and persists across reloads/branch switches because
            // it's read from the DB on every render.
            if (editCount > 0) {
                // Find the message ID from turnMessages (contains all message data including id)
                // For turns with tool calls, there may be multiple messages - find the one that was edited
                const editedMessage = turnMessages && Array.isArray(turnMessages) 
                    ? turnMessages.find(m => m.id && m.editCount > 0) 
                    : null;
                const messageId = editedMessage?.id;
                this.addEditIndicator(turnDiv, editCount, activeEditVersion, messageId);
            }

            this.container.appendChild(turnDiv);

            // Handle scrolling
            if (shouldScroll) {
                smartScrollToBottom(scrollContainer);
            }

            // Update chat preview and handle title generation
            this.handleTurnMeta(
                identity,
                finalBlocks
                    .filter((b) => b.type === "chat" && typeof b.content === "string")
                    .map((b) => b.content)
                    .join(" ")
            );

            return turnDiv;
        } catch (error) {
            console.error("[RENDER-ERROR] Error rendering turn:", error, turnData);

            // Create a simple error message instead of crashing
            const errorDiv = document.createElement("div");
            errorDiv.className = "turn response-turn error";
            errorDiv.innerHTML = `
                <div class="turn-content">
                    <div class="error-message">Error rendering message: ${error.message}</div>
                </div>
            `;
            return errorDiv;
        }
    }

    // Start a LIVE compaction dropdown at the bottom of the chat area. It's a real
    // StreamingDropdown (type 'compaction') that starts open with a spinner in its
    // title; the summarize call streams text into it delta-by-delta, exactly like a
    // tool/thinking dropdown. Returns a controller:
    //   { el, appendSummary(text), finalize(meta), fail(msg), remove() }
    // `ids` = { turnId?, parentTurnId } — the response's own turn_id isn't known until
    // it's saved (post-stream), but its parent (the compaction request turn) IS known at
    // start; stamping the parent lets DOM lineage ops reach this node.
    startCompactionStream(ids = {}) {
        this.removeCompactionProgress();

        const ddId = `compaction_live_${Date.now()}`;
        // The live view IS the Compaction Response dropdown — the summary streams into
        // it delta-by-delta, exactly like a tool dropdown streams its output. Starts open.
        const dropdown = new StreamingDropdown(ddId, "Compaction Response", "compaction", false, null);

        // Response-turn wrapper so the live view matches the reloaded response turn. It
        // MUST carry its lineage datasets (turn id + parent = the compaction request) so
        // that DOM lineage operations — e.g. a retry's descendant removal — can see and
        // reap it. Without these it's an orphan node that survives a retry and strands
        // the compaction above the retried turn.
        const marker = document.createElement("div");
        marker.className = "turn response-turn compaction-turn compaction-response-turn compaction-live";
        marker.dataset.compactionProgress = "1";
        if (ids.turnId) marker.dataset.turnId = ids.turnId;
        if (ids.parentTurnId) marker.dataset.parentTurnId = ids.parentTurnId;
        const contentDiv = document.createElement("div");
        contentDiv.className = "turn-content";
        contentDiv.appendChild(dropdown.element);
        marker.appendChild(contentDiv);

        // Spinner in the title while streaming.
        const titleEl = dropdown.element.querySelector(".dropdown-title");
        if (titleEl) {
            const spin = document.createElement("span");
            spin.className = "stream-spinner compaction-title-spinner";
            titleEl.prepend(spin);
        }
        const inner = dropdown.element.querySelector(".dropdown-inner");
        if (inner) inner.classList.add("compaction-body");

        this.container.appendChild(marker);
        if (typeof smartScrollToBottom === "function") smartScrollToBottom(scrollContainer);

        // Append-only summary accumulation (per streaming-render-perf).
        let summaryText = "";
        let thinking = null; // "Thinking Process" dropdown, made on the first thought
        const collapseThinking = () => {
            if (thinking && !thinking._userToggled && thinking.element.classList.contains("dd-open")) {
                thinking.toggleOpen(thinking.element);
            }
        };
        return {
            el: marker,
            appendReasoning(text) {
                if (!text) return;
                if (!thinking) {
                    thinking = new StreamingDropdown(`${ddId}_thinking`, "Thinking Process", "thinking", false);
                    contentDiv.insertBefore(thinking.element, dropdown.element);
                }
                thinking.appendContent(text);
                if (typeof smartScrollToBottom === "function") smartScrollToBottom(scrollContainer);
            },
            appendSummary(text) {
                if (!text) return;
                if (!summaryText) collapseThinking();
                summaryText += text;
                dropdown.appendContent(text);
                if (typeof smartScrollToBottom === "function") smartScrollToBottom(scrollContainer);
            },
            // Drop the spinner and auto-collapse after the configurable delay.
            finalize(meta) {
                const spin = marker.querySelector(".compaction-title-spinner");
                if (spin) spin.remove();
                marker.classList.remove("compaction-live");
                // Auto-collapse after the configured delay (default 3s). 0 = stay open.
                const settings = (typeof loadSettings === "function" ? loadSettings() : {}) || {};
                const sec = Number.isFinite(settings.compactionAutoCollapseSec) ? settings.compactionAutoCollapseSec : 3;
                if (sec > 0) {
                    setTimeout(() => {
                        if (dropdown._userToggled) return; // user toggled it — respect that
                        const wrapper = dropdown.element;
                        const isOpen = wrapper.open || wrapper.classList.contains("dd-open");
                        if (isOpen && typeof dropdown.toggleOpen === "function") {
                            dropdown.toggleOpen(wrapper);
                        }
                    }, sec * 1000);
                }
            },
            fail(message) {
                const spin = marker.querySelector(".compaction-title-spinner");
                if (spin) spin.remove();
                if (titleEl) titleEl.textContent = "Compaction Response — failed";
                dropdown.setContent(`Compaction failed: ${message || "unknown error"}`);
            },
            remove() { marker.remove(); },
        };
    }

    removeCompactionProgress() {
        const existing = this.container.querySelectorAll('[data-compaction-progress="1"]');
        existing.forEach((e) => e.remove());
    }

    // Dispatch a compaction turn (the request or the response of the pair) to its
    // renderer. Request and response are related but NOT the same node — the prompt +
    // boundary live on the request, the summary lives on the response.
    renderCompactionTurn(turn, shouldScroll = false, branchMap = null) {
        try {
            if (turn.identity === "compaction_request") return this._renderCompactionRequestTurn(turn, shouldScroll, branchMap);
            if (turn.identity === "compaction_response") return this._renderCompactionResponseTurn(turn, shouldScroll, branchMap);
            return null;
        } catch (error) {
            console.error("[RENDER-ERROR] Error rendering compaction turn:", error);
            return null;
        }
    }

    // Render the compaction REQUEST turn live, from the `compaction_start` SSE payload —
    // the request is already persisted, so this shows it immediately (before the summary
    // streams). Shapes the payload into the same Turn form the reload path uses.
    renderLiveCompactionRequest(startData = {}) {
        const turn = {
            identity: "compaction_request",
            turnId: startData.request_turn_id || null,
            parentTurnId: startData.parent_turn_id || null,
            messages: [{
                content: startData.shell || "",
                debugData: { compaction: {
                    coveredTurnIds: startData.coveredTurnIds,
                    keptTurnIds: startData.keptTurnIds,
                    model: startData.model,
                    expandedPrompt: startData.expandedPrompt,
                    note: startData.note,
                } },
            }],
        };
        return this._renderCompactionRequestTurn(turn, true);
    }

    // Mark a live compaction request turn as failed (its summary call errored). The
    // request stays (it's a real, retryable turn); we just add a failed note.
    markCompactionRequestFailed(el, message) {
        if (!el) return;
        el.classList.add("compaction-failed");
        if (el.querySelector(".compaction-fail-note")) return;
        const note = document.createElement("div");
        note.className = "compaction-fail-note";
        note.textContent = `Summary failed${message ? `: ${message}` : ""}. Use Edit & Retry to try again.`;
        const content = el.querySelector(".turn-content") || el;
        content.appendChild(note);
    }

    // The compaction REQUEST turn: renders as a tool-style "Compaction Request" dropdown.
    // Dropdown body = the prompt SHELL (instruction + template; no transcript — that's
    // appended at send time). Debug panel (+) shows the id lists + the real expanded
    // prompt (with the transcript). Gets
    // Edit & Retry (no plain Edit — its content isn't collected; only regenerating the
    // summary matters).
    _renderCompactionRequestTurn(turn, shouldScroll = false, branchMap = null) {
        const msg = turn.messages?.[0] || {};
        const meta = (msg.debugData && msg.debugData.compaction) || (msg.debug && msg.debug.compaction) || {};
        const shell = typeof msg.content === "string" ? msg.content : "";
        const rto = new RenderableTurnObject({
            identity: "compaction_request",
            content: "",
            blocks: [new Block({
                type: "compaction_request",
                content: "",
                metadata: {
                    shell,
                    coveredTurnIds: meta.coveredTurnIds,
                    keptTurnIds: meta.keptTurnIds,
                    expandedPrompt: meta.expandedPrompt,
                    model: meta.model,
                    turnId: turn.turnId,
                },
            })],
            turnId: turn.turnId,
            parentTurnId: turn.parentTurnId,
            debugData: { compactionDebug: {
                role: "request",
                coveredTurnIds: meta.coveredTurnIds,
                keptTurnIds: meta.keptTurnIds,
                model: meta.model,
                expandedPrompt: meta.expandedPrompt,
            } },
            debugComplete: true,
        });
        const element = this.renderTurn(rto, shouldScroll, branchMap);
        if (meta.note && element) {
            const note = document.createElement("div");
            note.className = "compaction-fail-note";
            note.textContent = meta.note;
            (element.querySelector(".turn-content") || element).appendChild(note);
        }
        return element;
    }

    // The compaction RESPONSE turn is SELF-CONTAINED: its messages are the summary
    // (first) followed by copies of the kept-tail messages. The dropdown renders both —
    // summary, then the kept copies — mirroring exactly what the model sees below the
    // boundary. No lookups above the line. Gets Edit + Retry.
    _renderCompactionResponseTurn(turn, shouldScroll = false, branchMap = null) {
        const msgs = Array.isArray(turn.messages) ? turn.messages : [];
        // The summary message is the compaction_response row; the rest are compaction_kept.
        const summaryMsg = msgs.find((m) => m.turnType === "compaction_response") || msgs[0] || {};
        const meta = (summaryMsg.debugData && summaryMsg.debugData.compaction) || (summaryMsg.debug && summaryMsg.debug.compaction) || {};
        // Stopped or failed: the same error block a response gets.
        if (summaryMsg.errorState) {
            return this.renderTurn(new RenderableTurnObject({
                identity: "compaction_response",
                content: "",
                blocks: [new Block({
                    type: "error",
                    content: resolveErrorBlockContent(summaryMsg),
                    metadata: { error_type: summaryMsg.errorState, debug_data: summaryMsg.debugData },
                })],
                turnId: turn.turnId,
                parentTurnId: turn.parentTurnId,
                debugData: summaryMsg.debugData,
                debugComplete: true,
            }), shouldScroll, branchMap);
        }
        const summary = typeof summaryMsg.content === "string" ? summaryMsg.content : "";
        const keptTurns = msgs
            .filter((m) => m.turnType === "compaction_kept")
            .map((m) => ({ role: m.role || "user", text: this._plainTextOfContent(m.content) }))
            .filter((k) => k.text && k.text.trim());
        const rto = new RenderableTurnObject({
            identity: "compaction_response",
            content: "",
            blocks: [new Block({
                type: "compaction_response",
                content: "",
                metadata: { summary, reasoning: summaryMsg.reasoning, keptTurns, model: meta.model, turnId: turn.turnId },
            })],
            turnId: turn.turnId,
            parentTurnId: turn.parentTurnId,
            debugData: { compactionDebug: {
                role: "response",
                requestTurnId: meta.requestTurnId,
                coveredTurnIds: meta.coveredTurnIds,
                keptTurnIds: meta.keptTurnIds,
                model: meta.model,
            } },
            debugComplete: true,
        });
        return this.renderTurn(rto, shouldScroll, branchMap);
    }

    // Flatten a message content field (string or multimodal array) to plain text.
    _plainTextOfContent(content) {
        if (typeof content === "string") return content;
        if (Array.isArray(content)) {
            return content.map((p) => (p && p.type === "text" ? p.text : "")).filter(Boolean).join("\n");
        }
        return "";
    }

    // Render individual block based on type. identity ("request" | "response") is passed
    // so chat blocks can apply response-only formatting (blank-line collapse). The live
    // renderer always streams a response, so it passes "response".
    renderBlock(blockData, isOpen = false, identity = null) {
        const P = window.Profiler;
        const blockRenderStart = P.tstart();
        try {
            const { type, content, metadata = {} } = blockData;

            switch (type) {
                case "thinking":
                    return this.renderThinkingBlock(content, { ...metadata, isComplete: blockData.isComplete, thinkingDoneAt: blockData.thinkingDoneAt }, isOpen);
                case "tool":
                    return this.renderToolBlock(content, metadata, isOpen);
                case "codeblock":
                    return this.renderCodeBlock(content, metadata);
                case "phase_marker":
                    return this.renderPhaseMarkerBlock(content, metadata);
                case "error":
                    return this.renderErrorBlock(content, metadata);
                case "system":
                    return this.renderSystemBlock(content);

                case "image": {
                    const imageDiv = document.createElement("div");
                    imageDiv.className = "content-part image-part";
                    const img = document.createElement("img");
                    img.src = `data:${metadata.mimeType};base64,${metadata.imageData}`;
                    img.className = "message-image";
                    img.loading = "lazy";
                    img.onclick = () => this.openImageModal(img.src);
                    imageDiv.appendChild(img);
                    return imageDiv;
                }

                case "compaction_request":
                    return this.renderCompactionRequestBlock(metadata);

                case "compaction_response":
                    return this.renderCompactionResponseBlock(metadata);

                case "chat":
                default:
                    return this.renderChatBlock(content, identity);
            }
        } finally {
            // Per-block-type rendering cost. This is the single funnel every block goes
            // through (both full history renders and live streaming), so it captures
            // "how much does rendering each block type cost" at a glance.
            const blockRenderMs = P.tend(blockRenderStart);
            P.count('render.blocks', 1);
            P.timing('render:' + (blockData && blockData.type ? blockData.type : 'unknown'), blockRenderMs);
        }
    }

    // "Compaction Request" tool-style dropdown. Body = the prompt SHELL (instruction +
    // template; no transcript — appended at send time). Collapsed by default. The
    // covered/kept detail lives in the turn's debug panel, not here.
    renderCompactionRequestBlock(metadata = {}) {
        const meta = metadata || {};
        const ddId = `compaction_req_${meta.turnId || Math.random().toString(36).slice(2)}`;
        const covered = Array.isArray(meta.coveredTurnIds) ? meta.coveredTurnIds.length : 0;
        const badge = covered ? { text: `${covered} turn${covered === 1 ? "" : "s"}`, title: "Turns folded into this summary request" } : null;
        const dropdown = new StreamingDropdown(ddId, "Compaction Request", "compaction", true, badge);
        // Show the shell verbatim in a <pre> (it's a prompt, not markdown to render).
        const inner = dropdown.element.querySelector(".dropdown-inner");
        if (inner) {
            inner.classList.add("compaction-body");
            const pre = document.createElement("pre");
            pre.className = "compaction-prompt-shell";
            pre.textContent = meta.shell || "(no prompt)";
            inner.appendChild(pre);
        }
        return dropdown.element;
    }

    // "Compaction Response" tool-style dropdown. Body = the summary, then the KEPT TAIL
    // turns after it — mirroring what the model actually receives ([summary] → [tail]).
    // Collapsed by default on reload.
    renderCompactionResponseBlock(metadata = {}) {
        const meta = metadata || {};
        const ddId = `compaction_res_${meta.turnId || Math.random().toString(36).slice(2)}`;
        const dropdown = new StreamingDropdown(ddId, "Compaction Response", "compaction", true, null);
        const inner = dropdown.element.querySelector(".dropdown-inner");
        if (inner) {
            inner.classList.add("compaction-body");
            const sum = document.createElement("div");
            sum.className = "compaction-summary";
            const summary = typeof meta.summary === "string" ? meta.summary : "";
            sum.innerHTML = (typeof formatMessage === "function") ? formatMessage(escapeHtml(summary)) : escapeHtml(summary);
            inner.appendChild(sum);

            // The kept tail — the recent turns the model keeps verbatim after the summary.
            const kept = Array.isArray(meta.keptTurns) ? meta.keptTurns : [];
            if (kept.length) {
                const wrap = document.createElement("div");
                wrap.className = "compaction-kept";
                const h = document.createElement("div");
                h.className = "compaction-kept-heading";
                h.textContent = `Kept context (${kept.length} message${kept.length === 1 ? "" : "s"})`;
                wrap.appendChild(h);
                for (const k of kept) {
                    const row = document.createElement("div");
                    row.className = `compaction-kept-msg role-${(k.role || "user").replace(/[^a-z]/gi, "")}`;
                    const label = document.createElement("span");
                    label.className = "compaction-kept-role";
                    label.textContent = k.role || "user";
                    const body = document.createElement("span");
                    body.className = "compaction-kept-text";
                    body.textContent = k.text;
                    row.appendChild(label);
                    row.appendChild(body);
                    wrap.appendChild(row);
                }
                inner.appendChild(wrap);
            }
        }
        if (!meta.reasoning) return dropdown.element;
        const both = document.createDocumentFragment();
        both.append(this.renderThinkingBlock(meta.reasoning, {}), dropdown.element);
        return both;
    }

    // Render thinking block as dropdown. Same auto-expand/auto-collapse policy as
    // tool blocks (getToolDisplaySettings('thinking')): auto-expand while the model
    // is still thinking; a completed block on reload stays at its saved state.
    renderThinkingBlock(content, metadata, isOpen = false) {
        const dropdownId = `thinking-${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
        // Use title from metadata if available (Gemini), otherwise use default
        const title = metadata.title || "Thinking Process";
        let open = isOpen;
        if (metadata.isComplete === false && getToolDisplaySettings('thinking').autoExpand) open = true;
        const dropdown = new StreamingDropdown(dropdownId, title, "thinking", !open);
        dropdown.setContent(content);
        armThinkingCollapse(dropdown, metadata);
        return dropdown.element;
    }

    // Render tool block as dropdown
    renderToolBlock(content, metadata, isOpen = false) {
        const P = window.Profiler;
        const sub = (name, fn) => {
            const s = P.tstart();
            const el = fn();
            P.timing('tool.' + name, P.tend(s));
            return el;
        };
        const dropdownId = `tool-${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;

        // Extract tool name from metadata or content
        let toolName = metadata?.toolName;
        if (!toolName) {
            const toolMatch = content.match(/^\[(\w+)\]:/m);
            if (toolMatch) {
                toolName = toolMatch[1];
            }
        }

        // shell_run renders as a live terminal console, not a dropdown.
        if (toolName === 'shell_run') {
            return sub('console', () => buildShellConsoleElement(metadata || {}));
        }

        // edit_file renders as a unified diff, not a dropdown.
        if (toolName === 'edit_file') {
            return sub('diff', () => buildEditDiffElement(metadata || {}));
        }

        // read_file / write_file render as a file view (gutter + highlight), not a dropdown.
        if (toolName === 'read_file' || toolName === 'write_file') {
            return sub('fileview', () => buildFileViewElement(metadata || {}, toolName));
        }

        // MCP tools arrive namespaced as mcp__<server>__<tool>. Show the clean
        // tool name in the title and surface an "MCP" badge for transparency.
        const mcpInfo = parseMcpToolName(toolName);
        const title = mcpInfo.toolName || "unknown_tool";
        const badge = mcpInfo.isMcp
            ? { text: "MCP", title: `MCP server: ${mcpInfo.serverName}` }
            : null;

        // Format the content with Arguments and Result sections
        const fmtStart = P.tstart();
        const formattedContent = formatToolContent(content, toolName, metadata?.toolArgs);
        P.timing('tool.format', P.tend(fmtStart));

        // Auto-expand while the tool is executing (per display settings). Only the
        // executing state opens — a done tool on reload stays at its saved state, so
        // history doesn't flash open. Auto-collapse-after-done is armed in liveRenderer.
        let open = isOpen;
        if (metadata?.status === 'executing' && getToolDisplaySettings(toolName).autoExpand) open = true;

        const ddStart = P.tstart();
        const dropdown = new StreamingDropdown(dropdownId, title, "tool", !open, badge);
        // Tag with the tool so CSS can color the left accent bar per tool
        // (read=green, write=orange, edit=yellow, shell=grey). MCP tools get a color
        // seeded from the tool name, fed to CSS via --mcp-bar / --mcp-tint.
        dropdown.element.dataset.tool = mcpInfo.isMcp ? 'mcp' : toolName;
        if (mcpInfo.isMcp) {
            const hue = mcpBarHue(mcpInfo.toolName || toolName || '');
            dropdown.element.style.setProperty('--mcp-bar', `hsl(${hue}, 65%, 62%)`);
            dropdown.element.style.setProperty('--mcp-tint', `hsla(${hue}, 65%, 62%, 0.12)`);
        }
        dropdown.setContent(formattedContent);
        P.timing('tool.dropdown', P.tend(ddStart));
        return dropdown.element;
    }

    // Render live streaming code block
    renderCodeBlock(content, metadata) {
        const div = document.createElement("div");
        div.className = "live-code-block";

        // Add language label if present (and mark the block so the copy button
        // offsets below the tab; without a tab it sits near the top).
        if (metadata.language) {
            div.classList.add("has-lang");
            const langLabel = document.createElement("div");
            langLabel.className = "code-lang";
            langLabel.textContent = metadata.language;
            div.appendChild(langLabel);
        }

        // Create the code element
        const pre = document.createElement("pre");
        const code = document.createElement("code");

        // Add language class and streaming indicator
        let codeClass = "";
        if (metadata.language) {
            codeClass = `language-${metadata.language}`;
        }

        if (metadata.isStreaming) {
            code.className = `streaming-code ${codeClass}`.trim();
            // Highlight live while streaming (SimpleSyntax is per-line + self-escaping).
            const hl = window.SimpleSyntax ? SimpleSyntax.highlight(content, metadata.language) : escapeHtml(content);
            code.innerHTML = hl + '<span class="code-cursor">|</span>';
        } else {
            code.className = codeClass;
            // For final content, use SimpleSyntax highlighting
            code.innerHTML = window.SimpleSyntax
                ? SimpleSyntax.highlight(content, metadata.language)
                : escapeHtml(content);
        }

        pre.appendChild(code);
        div.appendChild(pre);

        // Copy button in a sticky wrap, inserted just before the code body (so with a
        // language tab it sits INSIDE the body, below the tab — not poking above it).
        // It rides along near the top of the scroll area while the block is on screen,
        // clamped to the block's edges (see .code-copy-wrap).
        const copyWrap = document.createElement("div");
        copyWrap.className = "code-copy-wrap";
        const copyBtn = document.createElement("button");
        copyBtn.className = "code-copy-btn";
        copyBtn.textContent = "Copy";
        copyBtn.addEventListener("click", () => {
            this.copyCodeToClipboard(content);
        });
        copyWrap.appendChild(copyBtn);
        div.insertBefore(copyWrap, pre);

        return div;
    }

    // (see initCodeCopyHover below — copy-button visibility is driven from JS)

    // Render error block as dropdown with debug information
    renderErrorBlock(content, metadata, isOpen = false) {
        const dropdownId = `error-${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
        const errorType = metadata?.error_type || "unknown_error";
        const title = `Error: ${errorType.replace("_", " ").toUpperCase()}`;

        // Create error dropdown with red styling
        const dropdown = new StreamingDropdown(dropdownId, title, "error", !isOpen);

        // Format error content with debug information
        let errorContent = `**Error Message:**\n${content}\n\n`;

        if (metadata?.debug_data) {
            errorContent += `**Debug Information:**\n\`\`\`json\n${JSON.stringify(metadata.debug_data, null, 2)}\n\`\`\``;
        }

        dropdown.setContent(errorContent);

        // Error styling lives entirely in CSS (.error-dropdown in turns.css): grey
        // frame + a single 3px red toggle bar, matching the other tool dropdowns.
        // (Previously set here as inline styles, which overrode the CSS and produced
        // a second, full-height red border-left bar.)
        dropdown.element.classList.add("error-dropdown");

        return dropdown.element;
    }

    // Copy code content to clipboard, stripping markdown backticks
    copyCodeToClipboard(content) {
        // Remove leading/trailing backticks and language identifier
        let cleanContent = content;

        // Remove opening backticks and language (e.g., "```python\n")
        cleanContent = cleanContent.replace(/^```[a-zA-Z]*\n?/, "");

        // Remove closing backticks
        cleanContent = cleanContent.replace(/\n?```$/, "");

        // Copy to clipboard
        navigator.clipboard
            .writeText(cleanContent)
            .then(() => {
                // Provide visual feedback
                const copyBtns = document.querySelectorAll(".code-copy-btn");
                copyBtns.forEach((btn) => {
                    if (btn.textContent === "Copy") {
                        const originalText = btn.textContent;
                        btn.textContent = "Copied!";
                        setTimeout(() => {
                            btn.textContent = originalText;
                        }, 1000);
                    }
                });
            })
            .catch((err) => {
                console.error("Failed to copy code:", err);
            });
    }

    // Render system block — black background, grey text, system label
    renderSystemBlock(content) {
        const div = document.createElement("div");
        div.className = "system-block";
        const settings = loadSettings();
        if (!settings.showSystemBlocks) {
            div.style.display = "none";
        }
        div.innerHTML = `<div class="system-label">System</div><div class="system-content">${escapeHtml(content)}</div>`;
        return div;
    }

    // Render regular chat content

    showFileContentModal(metadata) {
        // Create modal
        const modal = document.createElement("div");
        modal.className = "file-content-modal";
        modal.innerHTML = `
            <div class="modal-overlay">
                <div class="modal-content">
                    <div class="modal-header">
                        <h3>${metadata.fileName}</h3>
                        <button class="modal-close">×</button>
                    </div>
                    <div class="modal-body">
                        <pre class="file-content">${escapeHtml(metadata.extractedText || "No content available")}</pre>
                    </div>
                </div>
            </div>
        `;

        // Add to body
        document.body.appendChild(modal);

        // Close handlers
        const closeBtn = modal.querySelector(".modal-close");
        const overlay = modal.querySelector(".modal-overlay");

        const closeModal = () => {
            document.body.removeChild(modal);
        };

        closeBtn.addEventListener("click", closeModal);
        overlay.addEventListener("click", (e) => {
            if (e.target === overlay) closeModal();
        });

        // ESC key to close
        const escHandler = (e) => {
            if (e.key === "Escape") {
                closeModal();
                document.removeEventListener("keydown", escHandler);
            }
        };
        document.addEventListener("keydown", escHandler);
    }

    renderChatBlock(content, identity = null) {
        const div = document.createElement("div");
        div.className = "chat-block";

        // Handle cases where content might be JSON stringified
        let processedContent = content;
        if (typeof content === "string" && content.startsWith("[")) {
            try {
                processedContent = JSON.parse(content);
            } catch (e) {
                processedContent = content;
            }
        }

        // Whitespace normalization. Requests: only strip trailing newlines (existing
        // behavior — leave the user's own blank lines alone). Responses: collapse ALL
        // blank lines so the model's paragraph gaps never render as empty <br>s.
        const stripTrailingNewlines = (str) => typeof str === 'string' ? str.replace(/\n+$/, '') : str;
        const normalize = identity === "response" ? collapseResponseBlankLines : stripTrailingNewlines;

        // Handle multimodal content (array) or simple text content (string)
        if (Array.isArray(processedContent)) {
            processedContent.forEach((part) => {
                switch (part.type) {
                    case "text":
                        if (part.text !== undefined && part.text !== null && part.text !== "") {
                            const textDiv = document.createElement("div");
                            textDiv.className = "content-part text-part";
                            textDiv.innerHTML = formatMessage(escapeHtml(normalize(part.text)));
                            div.appendChild(textDiv);
                        }
                        break;

                    case "image":
                        const imageDiv = document.createElement("div");
                        imageDiv.className = "content-part image-part";

                        const img = document.createElement("img");
                        img.src = `data:${part.mimeType};base64,${part.imageData}`;
                        img.className = "message-image";
                        img.loading = "lazy";
                        img.onclick = () => this.openImageModal(img.src);

                        imageDiv.appendChild(img);
                        div.appendChild(imageDiv);
                        break;

                    case "files":
                        if (part.files && Array.isArray(part.files) && part.files.length > 0) {
                            const filesDiv = document.createElement("div");
                            filesDiv.className = "content-part files-part";

                            part.files.forEach((file) => {
                                const filePreview = document.createElement("div");
                                filePreview.className = "file-attachment";

                                const icon = document.createElement("span");
                                icon.className = "file-icon";
                                icon.textContent = getFileIcon(file.fileName);

                                const info = document.createElement("div");
                                info.className = "file-info";

                                const name = document.createElement("div");
                                name.className = "file-name";
                                name.textContent = file.fileName;
                                name.title = file.fileName;

                                const size = document.createElement("div");
                                size.className = "file-size";
                                size.textContent = `${(file.size / 1024).toFixed(1)}KB`;

                                info.appendChild(name);
                                info.appendChild(size);

                                filePreview.appendChild(icon);
                                filePreview.appendChild(info);

                                // Add click handler to show file content
                                filePreview.style.cursor = "pointer";
                                filePreview.addEventListener("click", () => {
                                    this.showFileContentModal({
                                        fileName: file.fileName,
                                        extractedText: file.extractedText,
                                        size: file.size,
                                        type: file.type
                                    });
                                });

                                filesDiv.appendChild(filePreview);
                            });

                            div.appendChild(filesDiv);
                        }
                        break;

                    default:
                        console.warn("Unknown content part type:", part.type);
                        break;
                }
            });
        } else {
            // Simple text content (backward compatible)
            div.innerHTML = formatMessage(escapeHtml(normalize(String(processedContent || ""))));
        }

        return div;
    }

    // Open image in modal for full view
    openImageModal(imageSrc) {
        // Create modal if it doesn't exist
        let modal = document.getElementById("imageModal");
        if (!modal) {
            modal = document.createElement("div");
            modal.id = "imageModal";
            modal.className = "image-modal hidden";

            const img = document.createElement("img");
            img.id = "modalImage";
            modal.appendChild(img);

            // Close modal on click
            modal.addEventListener("click", () => {
                modal.classList.add("hidden");
            });

            // Close modal on Escape key
            document.addEventListener("keydown", (e) => {
                if (e.key === "Escape" && !modal.classList.contains("hidden")) {
                    modal.classList.add("hidden");
                }
            });

            document.body.appendChild(modal);
        }

        // Set image and show modal
        const modalImg = document.getElementById("modalImage");
        modalImg.src = imageSrc;
        modal.classList.remove("hidden");
    }

    // Simple phase marker rendering - no more complexity!
    renderPhaseMarkerBlock(content, metadata) {
        const settings = loadSettings();

        const div = document.createElement("div");
        div.className = "phase-marker";
        div.innerHTML = `
            <div class="phase-marker-content">
                <span class="phase-text">${escapeHtml(content)}</span>
            </div>
        `;

        return div;
    }

    // Add turn footer with token counts and timing stats
    addTurnFooter(turnDiv, usage, timings) {
        const footer = document.createElement('div');
        footer.className = 'turn-footer';

        const stats = [];

        // When timings are available (llama-server), show the same 3 stats
        // the live footer showed: token count, generation tok/s, prompt tok/s.
        if (timings) {
            if (timings.predicted_n != null) {
                stats.push(`<span class="footer-stat">↓ ${timings.predicted_n.toLocaleString()} tok</span>`);
            }
            if (timings.predicted_per_second != null) {
                stats.push(`<span class="footer-stat">${timings.predicted_per_second.toFixed(1)} tok/s</span>`);
            }
            if (timings.prompt_per_second != null) {
                stats.push(`<span class="footer-stat">prompt ${timings.prompt_per_second.toFixed(1)} tok/s</span>`);
            }
        } else if (usage) {
            // Non-timing providers: show usage-based token counts.
            const promptTok = usage.prompt_tokens ?? usage.input_tokens;
            const completionTok = usage.completion_tokens ?? usage.output_tokens;
            if (promptTok != null) stats.push(`<span class="footer-stat">↑ ${promptTok.toLocaleString()}</span>`);
            if (completionTok != null) stats.push(`<span class="footer-stat">↓ ${completionTok.toLocaleString()} tok</span>`);
        }

        if (stats.length === 0) return;

        footer.innerHTML = stats.join('<span class="footer-sep">·</span>');
        turnDiv.appendChild(footer);
    }

    // Add debug panel to message
    addDebugPanel(turnDiv, messageId, debugData, debugComplete) {
        const settings = loadSettings();
        turnDiv.classList.add("has-debug");

        const debugToggle = document.createElement("button");
        debugToggle.className = "debug-toggle";
        debugToggle.dataset.messageId = messageId;
        debugToggle.innerHTML = "+";
        debugToggle.title = "Show debug info";

        if (!settings.debugPanels) {
            debugToggle.style.display = "none";
        }

        // Add click handler to toggle debug panel
        debugToggle.addEventListener("click", () => {
            const debugPanel = turnDiv.querySelector(".debug-panel-container");
            if (debugPanel) toggleDebugPanel(debugPanel, debugToggle);
        });

        // Place the toggle rightmost in the message-actions bar's right cluster (next
        // to branch nav). Fall back to appending on the turn if the bar isn't present.
        const rightCluster = turnDiv.querySelector(".message-actions .message-actions-right");
        if (rightCluster) {
            rightCluster.appendChild(debugToggle);
        } else {
            turnDiv.appendChild(debugToggle);
        }

        // Add turn ID and message ID to debug data
        if (!debugData) {
            debugData = {};
        }

        // Get the turn element that contains this message
        const turnElement = turnDiv.closest(".turn");
        if (turnElement) {
            debugData.turnId = turnElement.dataset.turnId || "unknown";
        }

        // Add message ID
        debugData.messageId = messageId || "unknown";

        const debugPanel = createDebugPanel(turnDiv, messageId, debugData, debugComplete);
        turnDiv.appendChild(debugPanel);
    }

    // Add message actions bar to turn
    addMessageActions(turnDiv, identity, messageId = null, turnId = null, parentTurnId = null, branchMap = null) {
        const actionsContainer = document.createElement("div");
        actionsContainer.className = "message-actions";
        if (messageId) {
            actionsContainer.dataset.messageId = messageId;
        }

        // Action buttons container
        const actionButtons = document.createElement("div");
        actionButtons.className = "action-buttons";

        // Edit button
        const editBtn = document.createElement("button");
        editBtn.className = "action-btn edit-btn";
        editBtn.title = "Edit turn";
        editBtn.textContent = "Edit";
        editBtn.addEventListener("click", () => this.handleEditTurn(turnId, identity));

        // Edit and retry button (for request turns)
        const editRetryBtn = document.createElement("button");
        editRetryBtn.className = "action-btn edit-retry-btn";
        editRetryBtn.title = "Edit your message and regenerate conversation from this point";
        editRetryBtn.textContent = "Edit & Retry";
        editRetryBtn.addEventListener("click", () => this.handleEditAndRetry(turnId, identity));

        // Retry button (for response turns)
        const retryBtn = document.createElement("button");
        retryBtn.className = "action-btn retry-btn";
        retryBtn.title = "Generate a different response to the same prompt";
        retryBtn.textContent = "Retry";
        retryBtn.addEventListener("click", () => this.handleRetryMessage(turnId, identity));

        // Compaction turns behave like normal request/response turns for actions, with
        // ONE exception: the compaction request has no plain "Edit" (its content — the
        // prompt shell — isn't user-authored chat; only Edit & Retry, which regenerates
        // the summary, makes sense). Everything else (Edit & Retry, Retry, branch nav) is
        // the standard bar.
        const isRequestLike = identity === "request" || identity === "compaction_request";
        const isResponseLike = identity === "response" || identity === "compaction_response";
        const suppressEdit = identity === "compaction_request";

        // Add buttons to container
        if (!suppressEdit) {
            actionButtons.appendChild(editBtn);
        }

        // "Edit & Retry" for request-like turns (rephrase and regenerate)
        if (isRequestLike) {
            actionButtons.appendChild(editRetryBtn);
        }

        // "Retry" for response-like turns (regenerate)
        if (isResponseLike) {
            actionButtons.appendChild(retryBtn);
        }

        // Assemble the actions container - add action buttons first (left side)
        actionsContainer.appendChild(actionButtons);

        // Right-side cluster: branch nav + the debug (+) toggle live together here,
        // pushed to the right by the bar's space-between. The debug toggle is appended
        // into this cluster by addDebugPanel (which runs after this), landing rightmost
        // with branch nav to its left.
        const rightCluster = document.createElement("div");
        rightCluster.className = "message-actions-right";

        // Checkpoint button (project-scoped chats only — ChatCheckpoints.buildButton
        // returns null otherwise). Plain request/response turns only: compaction
        // turns don't correspond to a REQUEST/RESPONSE checkpoint barrier.
        if ((identity === "request" || identity === "response") && turnId && typeof ChatCheckpoints !== "undefined") {
            const checkpointBtn = ChatCheckpoints.buildButton(turnId, identity);
            if (checkpointBtn) {
                rightCluster.appendChild(checkpointBtn);
            }
        }

        // Add branch navigation to request/response turns AND compaction turns (all can
        // be branched — e.g. Retry on the compaction response makes a sibling summary).
        if ((isRequestLike || isResponseLike) && turnId) {
            // Branch navigation container
            const branchNav = document.createElement("div");
            branchNav.className = "branch-nav";
            branchNav.style.display = "none"; // Will be shown when this turn has branches

            // Previous branch button
            const prevBtn = document.createElement("button");
            prevBtn.className = "nav-btn branch-prev";
            prevBtn.innerHTML = "<";
            prevBtn.title = "Previous branch";
            prevBtn.addEventListener("click", () => this.navigateBranch("prev", branchNav));

            // Branch indicator
            const branchIndicator = document.createElement("span");
            branchIndicator.className = "branch-indicator";
            branchIndicator.textContent = "1/1";

            // Next branch button
            const nextBtn = document.createElement("button");
            nextBtn.className = "nav-btn branch-next";
            nextBtn.innerHTML = ">";
            nextBtn.title = "Next branch";
            nextBtn.addEventListener("click", () => this.navigateBranch("next", branchNav));

            branchNav.appendChild(prevBtn);
            branchNav.appendChild(branchIndicator);
            branchNav.appendChild(nextBtn);

           // Check if this turn should show branch navigation
            this.updateBranchNavigation(branchNav, { turnId, parentTurnId, identity }, branchMap).catch((error) => {
                console.error("[BRANCH-NAV] Error loading branch info:", error);
                // Hide navigation on error
                branchNav.style.display = "none";
            });

            // Branch nav goes in the right cluster (debug toggle slots in to its right)
            rightCluster.appendChild(branchNav);
        }

        actionsContainer.appendChild(rightCluster);

        // If the debug toggle was already created (re-render order), pull it into the
        // right cluster so it stays rightmost; otherwise addDebugPanel places it later.
        const existingDebugToggle = turnDiv.querySelector(".debug-toggle");
        if (existingDebugToggle) {
            rightCluster.appendChild(existingDebugToggle);
        }

        turnDiv.appendChild(actionsContainer);
    }

    // Handle turn-level editing - show all messages in the turn
    async handleEditTurn(turnId, identity) {
        if (!turnId) {
            showError("Cannot edit: Turn ID not available");
            return;
        }

        const turnDiv = document.querySelector(`[data-turn-id="${turnId}"]`);
        if (!turnDiv) {
            showError("Cannot edit: Turn element not found");
            return;
        }

        // Check if already in edit mode
        if (turnDiv.classList.contains("editing")) {
            return;
        }

        try {
            // Get all messages for this turn by turn_id
            const response = await getTurnMessages(currentChatId, turnId);

            if (!response || !response.messages) {
                showError("Cannot edit: Invalid response from server");
                console.error("[EDIT] Invalid response:", response);
                return;
            }

            // Filter to the active leaf's messages only
            const turnMessages = response.messages.filter((m) => m.turn_id === turnId);

            if (!Array.isArray(turnMessages) || turnMessages.length === 0) {
                showError("Cannot edit: No messages found for this turn");
                return;
            }

            // Enter turn edit mode
            this.enterTurnEditMode(turnDiv, turnMessages);
        } catch (error) {
            console.error("[EDIT] Error getting turn messages:", error);
            showError(`Error loading turn for editing: ${error.message}`);
        }
    }

    async handleEditAndRetry(turnId, identity) {
        // Edit & Retry on a compaction request = edit the prompt, then re-run compaction.
        if (identity === "compaction_request") return this.handleEditRetryCompaction(turnId);
        // Only allow edit & retry for request turns
        if (identity !== "request") {
            return;
        }

        if (!turnId) {
            return;
        }

        // Unavailable while the chat has an in-flight response — it would start a
        // competing turn (and loadChatHistory would destroy the live-stream DOM).
        if (typeof streamManager !== "undefined" && streamManager.isStreaming(currentChatId)) {
            if (typeof showNotification === "function") {
                showNotification("This action is unavailable during an in-flight response.", "info");
            }
            return;
        }

        // Set a flag that this turn should retry after editing
        const turnDiv = document.querySelector(`[data-turn-id="${turnId}"]`);
        if (turnDiv) {
            turnDiv.dataset.shouldRetryAfterEdit = "true";
            turnDiv.dataset.editRetryTurnId = turnId;
        }

        // Call the regular edit function
        await this.handleEditTurn(turnId, identity);
    }

    async handleRetryMessage(turnId, identity) {
        // Retry on a compaction response = re-run the compaction (regenerate the summary).
        if (identity === "compaction_response") return this.handleRetryCompaction(turnId);
        if (identity !== "response") return;
        if (!turnId) return;

        // Unavailable while the chat has an in-flight response — a retry would
        // start a second stream in the same chat (one activeStreamState slot).
        if (typeof streamManager !== "undefined" && streamManager.isStreaming(currentChatId)) {
            if (typeof showNotification === "function") {
                showNotification("This action is unavailable during an in-flight response.", "info");
            }
            return;
        }

        const turnDiv = document.querySelector(`[data-turn-id="${turnId}"]`);
        if (turnDiv) {
            const retryBtn = turnDiv.querySelector(".retry-btn");
            if (retryBtn) { retryBtn.textContent = "Retrying..."; retryBtn.disabled = true; }
        }

        try {
            const history = await getChatHistory(currentChatId);
            const allMessages = history.messages || [];
            const retriedResponseTurn = allMessages.find((msg) => msg.role === "assistant" && msg.turn_id === turnId);
            if (!retriedResponseTurn?.parent_turn_id) {
                console.error("[RETRY] Could not find retried response turn", { turnId, retriedResponseTurn });
                return;
            }
            const parentTurnId = retriedResponseTurn.parent_turn_id;

            const turnRequest = new TurnRequest({
                messages: [],
                parentTurnId,
                turnId: parentTurnId,
                requestOrigin: "retry",
                truncateContainer: this.container,
                chatId: currentChatId,
            });
            await turnRequest.execute();
        } catch (error) {
            console.error("[RETRY] Error:", error);
        } finally {
            if (turnDiv) {
                const retryBtn = turnDiv.querySelector(".retry-btn");
                if (retryBtn) { retryBtn.textContent = "Retry"; retryBtn.disabled = false; }
            }
        }
    }

    // Resolve the turn a compaction was made FROM (its anchor) given the compaction
    // response turn id: response.parent = the request; request.parent = the anchor.
    async _compactionAnchorFor(responseTurnId) {
        const history = await getChatHistory(currentChatId);
        const msgs = history.messages || [];
        const responseRow = msgs.find((m) => m.turn_id === responseTurnId && m.turn_type === "compaction_response");
        const requestTurnId = responseRow?.parent_turn_id;
        const requestRow = msgs.find((m) => m.turn_id === requestTurnId && m.turn_type === "compaction_request");
        return { anchorTurnId: requestRow?.parent_turn_id || null, requestTurnId };
    }

    // Retry a compaction response = regenerate ONLY the summary under the SAME request,
    // producing a new response sibling — exactly like retrying a normal assistant response
    // makes a new response under the same user turn. The request is untouched, so the
    // branch happens on the response, not the request.
    async handleRetryCompaction(responseTurnId) {
        if (!responseTurnId) return;
        if (typeof streamManager !== "undefined" && streamManager.isStreaming(currentChatId)) {
            if (typeof showNotification === "function") showNotification("This action is unavailable during an in-flight response.", "info");
            return;
        }
        const { requestTurnId } = await this._compactionAnchorFor(responseTurnId);
        if (!requestTurnId) return;
        if (typeof runCompaction === "function") {
            await runCompaction(currentChatId, { retryResponseRequestTurnId: requestTurnId });
        }
    }

    // Edit & Retry a compaction request = edit the prompt shell, then re-run compaction
    // with the edited prompt. The folded transcript isn't editable — it's rebuilt from
    // the covered turns at re-run — so the modal makes that clear.
    async handleEditRetryCompaction(requestTurnId) {
        if (!requestTurnId) return;
        if (typeof streamManager !== "undefined" && streamManager.isStreaming(currentChatId)) {
            if (typeof showNotification === "function") showNotification("This action is unavailable during an in-flight response.", "info");
            return;
        }
        // Flag this request turn so its edit save routes to a compaction re-run.
        const turnDiv = document.querySelector(`[data-turn-id="${requestTurnId}"]`);
        if (turnDiv) turnDiv.dataset.compactionEditRetry = "true";
        await this.handleEditTurn(requestTurnId, "compaction_request");
    }

    // Add visual indicator that message was edited with version navigation
    addEditIndicator(turnDiv, editCount, activeEditVersion = 0, messageId = null) {
        // Remove existing indicator
        const existing = turnDiv.querySelector(".edit-version-indicator");
        if (existing) {
            existing.remove();
        }

        // Don't show anything if no edits
        if (!editCount || editCount === 0) {
            return;
        }

        // Get messageId if not provided
        if (!messageId) {
            const messageElement = turnDiv.querySelector('[data-message-id]');
            messageId = messageElement ? messageElement.dataset.messageId : null;
        }
        
        if (!messageId) {
            console.warn("[EDIT-INDICATOR] Could not find messageId for turn");
            return;
        }

        // Create version indicator container
        const indicator = document.createElement("div");
        indicator.className = "edit-version-indicator";

        // Determine what to display
        let label;
        let showPrev = false;
        let showNext = false;

        if (activeEditVersion === 0) {
            // Viewing original
            label = "Original";
            showPrev = false;
            showNext = editCount > 0;
        } else if (activeEditVersion === editCount) {
            // Viewing latest edit
            label = `Edit ${activeEditVersion}`;
            showPrev = true;
            showNext = false;
        } else {
            // Viewing middle edit
            label = `Edit ${activeEditVersion}`;
            showPrev = true;
            showNext = true;
        }

        // Build indicator HTML
        let html = '';
        
        if (showPrev) {
            html += `<button class="edit-nav-btn edit-nav-prev" data-message-id="${messageId}" data-target-version="${activeEditVersion - 1}" title="Previous version">←</button>`;
        }

        html += `<span class="edit-version-label">${label}</span>`;

        if (showNext) {
            html += `<button class="edit-nav-btn edit-nav-next" data-message-id="${messageId}" data-target-version="${activeEditVersion + 1}" title="Next version">→</button>`;
        }

        indicator.innerHTML = html;

        // Add event listeners to buttons
        indicator.querySelectorAll('.edit-nav-btn').forEach(btn => {
            btn.addEventListener('click', async (e) => {
                e.preventDefault();
                const btnMessageId = btn.dataset.messageId;
                const targetVersion = parseInt(btn.dataset.targetVersion, 10);
                await this.switchMessageVersion(btnMessageId, targetVersion);
            });
        });

        indicator.title = "Edit version navigation";

        // Insert after the turn content
        const turnContent = turnDiv.querySelector(".turn-content");
        if (turnContent) {
            turnContent.appendChild(indicator);
        }
    }

    // Switch message to different edit version
    async switchMessageVersion(messageId, targetVersion) {
        try {
            logger.info(`[VERSION-SWITCH-START] Attempting to switch message ${messageId} to version ${targetVersion}`);
            
            // Find the turn that contains this message
            const messageDiv = document.querySelector(`[data-message-id="${messageId}"]`);
            if (!messageDiv) {
                throw new Error("Message element not found");
            }
            
            const turnDiv = messageDiv.closest('[data-turn-id]');
            if (!turnDiv) {
                throw new Error("Turn element not found");
            }
            
            const turnId = turnDiv.dataset.turnId;
            logger.info(`[VERSION-SWITCH] Found turnId: ${turnId}`);
            
            const response = await fetch(`/api/message/${turnId}/switch-version`, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ targetVersion, isTurnId: true })
            });

            logger.info(`[VERSION-SWITCH] Response status: ${response.status}`);

            if (!response.ok) {
                const errorText = await response.text();
                logger.error(`[VERSION-SWITCH] HTTP ${response.status}: ${errorText}`, true);
                throw new Error(`HTTP ${response.status}: ${errorText}`);
            }

            const result = await response.json();
            logger.info(`[VERSION-SWITCH] Server response: `, result);

            logger.info(`[VERSION-SWITCH] Switched turn ${turnId} to version ${targetVersion}`);
            
            // Reload entire chat to show the new version, then re-attach any in-flight
            // live turn the reload tore down (version switch is allowed mid-stream).
            await loadChatHistory(currentChatId);
            streamManager.reconnectStreaming(currentChatId);
        } catch (error) {
            logger.error(`[VERSION-SWITCH] Error: ${error.message}`, true);
            showError(`Error switching version: ${error.message}`);
        }
    }

    // ===== UTILITY METHODS =====

    // Utility function to safely extract text content from multimodal or string content
    getTextContent(content) {
        if (typeof content === "string") {
            return content;
        }
        if (Array.isArray(content)) {
            // Extract text from multimodal array
            const textPart = content.find((part) => part.type === "text");
            return textPart ? textPart.text : "[Images only]";
        }
        return String(content || "");
    }

    // Create blocks from content (for assistant messages that don't have blocks)
    createBlocksFromContent(content) {
        if (!content) {
            return [{ type: "chat", content: "", metadata: {} }];
        }

        // If content is already a string, create a simple chat block
        if (typeof content === "string") {
            return [{ type: "chat", content: content, metadata: {} }];
        }

        // If content is an array (multimodal), convert to appropriate blocks
        if (Array.isArray(content)) {
            const blocks = [];

            content.forEach((part) => {
                if (part.type === "text" && part.text) {
                    blocks.push({ type: "chat", content: part.text, metadata: {} });
                } else if (part.type === "image") {
                    // Create an image block
                    blocks.push({
                        type: "image",
                        content: `![Image](data:${part.mimeType};base64,${part.imageData})`,
                        metadata: {
                            mimeType: part.mimeType,
                            imageData: part.imageData
                        }
                    });
                }
            });

            // If no blocks were created, add an empty chat block
            if (blocks.length === 0) {
                blocks.push({ type: "chat", content: "", metadata: {} });
            }

            return blocks;
        }

        // Fallback for unexpected content types
        return [{ type: "chat", content: String(content), metadata: {} }];
    }

    // ===== EDIT SYSTEM =====

    // Remove an image from the edit modal
    removeImageFromEdit(messageContainer, imageIndex) {
        if (!messageContainer._originalContent || !Array.isArray(messageContainer._originalContent)) {
            console.warn(
                "[IMAGE-REMOVE] Cannot remove image - content is not multimodal",
                messageContainer._originalContent
            );
            return;
        }

        // Remove the image from the original content array
        let imageCount = 0;
        messageContainer._originalContent = messageContainer._originalContent.filter((part) => {
            if (part.type === "image") {
                if (imageCount === imageIndex) {
                    imageCount++;
                    return false; // Remove this image
                }
                imageCount++;
            }
            return true; // Keep text parts and other images
        });

        // Update the hasImages flag
        const remainingImages = messageContainer._originalContent.filter((part) => part.type === "image");
        messageContainer._hasImages = remainingImages.length > 0;

        // Update the textarea placeholder
        const textarea = messageContainer.querySelector(".message-content-textarea");
        if (textarea) {
            textarea.placeholder =
                remainingImages.length > 0 ? "Edit text content (images shown above)" : "Enter message content";
        }

        // Regenerate the images display
        this.updateImagesDisplay(messageContainer);

        console.log(`[IMAGE-REMOVE] Removed image ${imageIndex}, ${remainingImages.length} images remaining`);
    }

    // Handle file selection in edit modal
    handleEditImageSelect(event, messageContainer) {
        const files = Array.from(event.target.files);
        this.handleEditImageFiles(files, messageContainer, "file");
        // Clear the input so the same file can be selected again
        event.target.value = "";
    }

    // Handle image files in edit modal (similar to main handleImageFiles)
    handleEditImageFiles(files, messageContainer, source = "file") {
        const imageFiles = files.filter((file) => file.type.startsWith("image/"));

        if (imageFiles.length === 0) {
            console.warn("[EDIT-IMAGES] No valid image files selected");
            return;
        }

        if (source === "paste" || source === "clipboard") {
            const textarea = messageContainer.querySelector(".message-content-textarea");
            if (textarea) {
                const originalPlaceholder = textarea.placeholder;
                textarea.placeholder = `✓ Pasted ${imageFiles.length} image${imageFiles.length > 1 ? "s" : ""}`;
                setTimeout(() => {
                    textarea.placeholder = originalPlaceholder;
                }, 2000);
            }
        }

        let processedCount = 0;

        imageFiles.forEach(async (file) => {
            try {
                // Use shared image processing logic
                const processedImage = await processImageFile(file);

                // Convert to edit modal format
                const imageData = {
                    type: "image",
                    imageData: processedImage.data, // Convert 'data' to 'imageData'
                    mimeType: processedImage.mimeType,
                    name: processedImage.name,
                    size: processedImage.size
                };

                if (!Array.isArray(messageContainer._originalContent)) {
                    const currentText = messageContainer.querySelector(".message-content-textarea").value;
                    messageContainer._originalContent = [{ type: "text", text: currentText }];
                    console.warn("[EDIT-IMAGES] Had to convert _originalContent to array format");
                }

                messageContainer._originalContent.push(imageData);
                messageContainer._hasImages = true;

                const textarea = messageContainer.querySelector(".message-content-textarea");
                if (textarea) {
                    textarea.placeholder = "Edit text content (images shown above)";
                }

                processedCount++;
                if (processedCount === imageFiles.length) {
                    this.updateImagesDisplay(messageContainer);
                }

                console.log(
                    `[EDIT-IMAGES] Added image: ${processedImage.name} (${(processedImage.originalSize / 1024).toFixed(1)}KB → ${(processedImage.size / 1024).toFixed(1)}KB)`
                );
            } catch (error) {
                console.error(`[EDIT-IMAGES] Error processing image ${file.name}:`, error);
            }
        });
    }

    // Setup drag & drop for edit modal message container
    setupEditDragAndDrop(messageContainer) {
        // Drag & drop support
        messageContainer.addEventListener("dragover", (e) => {
            e.preventDefault();
            messageContainer.classList.add("drag-over");
        });

        messageContainer.addEventListener("dragleave", (e) => {
            e.preventDefault();
            // Only remove drag-over if we're actually leaving the container
            if (!messageContainer.contains(e.relatedTarget)) {
                messageContainer.classList.remove("drag-over");
            }
        });

        messageContainer.addEventListener("drop", (e) => {
            e.preventDefault();
            messageContainer.classList.remove("drag-over");
            const files = Array.from(e.dataTransfer.files);
            if (files.length > 0) {
                this.handleEditFiles(files, messageContainer, "drop");
            }
        });

        // Clipboard paste support
        const textarea = messageContainer.querySelector(".message-content-textarea");
        if (textarea) {
            textarea.addEventListener("paste", (e) => {
                this.handleEditClipboardPaste(e, messageContainer);
            });
        }
    }

    // Handle clipboard paste in edit modal
    handleEditClipboardPaste(event, messageContainer) {
        const clipboardData = event.clipboardData || window.clipboardData;
        const items = clipboardData.items;

        let hasFiles = false;
        const pastedFiles = [];

        // Check for file items in clipboard
        for (let i = 0; i < items.length; i++) {
            const item = items[i];
            if (item.kind === "file") {
                hasFiles = true;
                const file = item.getAsFile();
                if (file) {
                    pastedFiles.push(file);
                }
            }
        }

        // If we found files, prevent default paste and handle them
        if (hasFiles && pastedFiles.length > 0) {
            event.preventDefault();
            this.handleEditFiles(pastedFiles, messageContainer, "paste");
            console.log(`[EDIT-FILES] Pasted ${pastedFiles.length} file(s) from clipboard`);
        }
    }

    // Handle file selection in edit modal (images + documents)
    handleEditFileSelect(event, messageContainer) {
        const files = Array.from(event.target.files);
        this.handleEditFiles(files, messageContainer, "file");
        // Clear the input so the same file can be selected again
        event.target.value = "";
    }

    // Handle all file types in edit modal
    handleEditFiles(files, messageContainer, source = "file") {
        const imageFiles = files.filter((file) => file.type.startsWith("image/"));
        const documentFiles = files.filter((file) => !file.type.startsWith("image/"));

        // Process images (existing logic)
        if (imageFiles.length > 0) {
            this.handleEditImageFiles(imageFiles, messageContainer, source);
        }

        // Process documents (new logic)
        if (documentFiles.length > 0) {
            this.handleEditDocumentFiles(documentFiles, messageContainer, source);
        }
    }

    // Handle document files in edit modal
    async handleEditDocumentFiles(files, messageContainer, source = "file") {
        if (files.length === 0) {
            console.warn("[EDIT-DOCUMENTS] No document files selected");
            return;
        }

        const textarea = messageContainer.querySelector(".message-content-textarea");
        if (!textarea) {
            console.error("[EDIT-DOCUMENTS] No textarea found in message container");
            return;
        }

        // Show processing feedback
        const originalPlaceholder = textarea.placeholder;
        textarea.placeholder = `Processing ${files.length} document${files.length > 1 ? "s" : ""}...`;

        try {
            // Upload documents to server for processing
            const result = await processDocumentFiles(files);

            // Initialize documents array if it doesn't exist
            if (!messageContainer._editDocuments) {
                messageContainer._editDocuments = [];
            }

            // Add processed documents to the container's document list (like main chat)
            for (const docData of result.results) {
                messageContainer._editDocuments.push(docData);
                console.log(
                    `[EDIT-DOCUMENTS] Added document: ${docData.fileName} (${(docData.size / 1024).toFixed(1)}KB)`
                );
            }

            // Handle errors
            for (const error of result.errors || []) {
                console.error(`[EDIT-DOCUMENTS] Error processing: ${error.fileName} - ${error.error}`);
            }

            // Update the documents display (like images)
            this.updateEditDocumentsDisplay(messageContainer);

            // Show completion feedback
            if (result.failed > 0) {
                textarea.placeholder = `✓ Processed ${result.processed}/${files.length} documents (${result.failed} failed)`;
            } else {
                textarea.placeholder = `✓ Processed ${result.processed} document${result.processed > 1 ? "s" : ""}`;
            }
        } catch (error) {
            console.error("[EDIT-DOCUMENTS] Error uploading documents:", error);
            textarea.placeholder = `Error: ${error.message}`;
        }

        // Reset placeholder after delay
        setTimeout(() => {
            textarea.placeholder = originalPlaceholder;
        }, 3000);
    }

    // Update the documents display in edit modal
    updateEditDocumentsDisplay(messageContainer) {
        let documentsContainer = messageContainer.querySelector(".edit-documents-container");

        const documents = messageContainer._editDocuments || [];

        if (documents.length === 0) {
            // Remove container if no documents
            if (documentsContainer) {
                documentsContainer.remove();
            }
            return;
        }

        // Create container if it doesn't exist
        if (!documentsContainer) {
            documentsContainer = document.createElement("div");
            documentsContainer.className = "edit-documents-container";

            const documentsHeader = document.createElement("div");
            documentsHeader.className = "edit-documents-header";
            documentsHeader.textContent = "Documents:";

            const documentsGrid = document.createElement("div");
            documentsGrid.className = "edit-documents-grid";

            documentsContainer.appendChild(documentsHeader);
            documentsContainer.appendChild(documentsGrid);

            // Insert before textarea (textarea lives inside contentSection, not messageContainer directly)
            const textarea = messageContainer.querySelector(".message-content-textarea");
            textarea.parentNode.insertBefore(documentsContainer, textarea);
        }

        // Update documents grid
        const documentsGrid = documentsContainer.querySelector(".edit-documents-grid");
        documentsGrid.innerHTML = "";

        documents.forEach((docData, index) => {
            const docPreview = document.createElement("div");
            docPreview.className = "edit-document-preview";

            const icon = document.createElement("span");
            icon.className = "doc-icon";
            icon.textContent = getFileIcon(docData.fileName);

            const info = document.createElement("div");
            info.className = "doc-info";

            const name = document.createElement("div");
            name.className = "doc-name";
            name.textContent = docData.fileName;
            name.title = docData.fileName;

            const size = document.createElement("div");
            size.className = "doc-size";
            size.textContent = `${(docData.size / 1024).toFixed(1)}KB`;

            info.appendChild(name);
            info.appendChild(size);

            const removeBtn = document.createElement("button");
            removeBtn.className = "remove-btn";
            removeBtn.innerHTML = "×";
            removeBtn.title = "Remove document";
            removeBtn.onclick = () => this.removeEditDocument(messageContainer, index);

            docPreview.appendChild(icon);
            docPreview.appendChild(info);
            docPreview.appendChild(removeBtn);
            documentsGrid.appendChild(docPreview);
        });
    }

    // Remove a document from edit modal
    removeEditDocument(messageContainer, index) {
        if (!messageContainer._editDocuments) return;

        messageContainer._editDocuments.splice(index, 1);
        this.updateEditDocumentsDisplay(messageContainer);
        console.log(`[EDIT-DOCUMENTS] Removed document at index ${index}`);
    }

    // Update the images display in edit modal
    updateImagesDisplay(messageContainer) {
        let imagesContainer = messageContainer.querySelector(".edit-images-container");

        // Defensive check for _originalContent
        const remainingImages =
            messageContainer._originalContent && Array.isArray(messageContainer._originalContent)
                ? messageContainer._originalContent.filter((part) => part.type === "image")
                : [];

        if (remainingImages.length === 0) {
            // No images left - remove the entire images container if it exists
            if (imagesContainer) {
                imagesContainer.remove();
            }
            return;
        }

        // Create images container if it doesn't exist
        if (!imagesContainer) {
            imagesContainer = document.createElement("div");
            imagesContainer.className = "edit-images-container";

            const imagesHeader = document.createElement("div");
            imagesHeader.className = "edit-images-header";
            imagesContainer.appendChild(imagesHeader);

            const imagesGrid = document.createElement("div");
            imagesGrid.className = "edit-images-grid";
            imagesContainer.appendChild(imagesGrid);

            // Insert before the textarea (images show above text)
            const textarea = messageContainer.querySelector(".message-content-textarea");
            if (textarea) {
                messageContainer.insertBefore(imagesContainer, textarea);
            } else {
                // Fallback: insert at the top
                messageContainer.insertBefore(imagesContainer, messageContainer.firstChild);
            }
        }

        // Update the header and regenerate the grid
        const header = imagesContainer.querySelector(".edit-images-header");
        if (header) {
            header.innerHTML = `<strong>Images (${remainingImages.length}):</strong>`;
        }

        const grid = imagesContainer.querySelector(".edit-images-grid");
        if (grid) {
            grid.innerHTML = ""; // Clear existing previews

            // Regenerate image previews with new indices
            remainingImages.forEach((imageData, idx) => {
                const imagePreview = document.createElement("div");
                imagePreview.className = "edit-image-preview";
                imagePreview.dataset.imageIndex = idx;

                const img = document.createElement("img");
                img.src = `data:${imageData.mimeType};base64,${imageData.imageData}`;
                // Sizing/border/radius come from CSS (.edit-image-preview img and its
                // container in edit-mode.css) — no inline styles needed.

                // Add remove button
                const removeBtn = document.createElement("button");
                removeBtn.className = "edit-image-remove";
                removeBtn.innerHTML = '<span class="x-icon"></span>';
                removeBtn.title = "Remove this image";
                removeBtn.addEventListener("click", (e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    this.removeImageFromEdit(messageContainer, idx);
                });

                imagePreview.appendChild(img);
                imagePreview.appendChild(removeBtn);
                grid.appendChild(imagePreview);
            });
        }
    }

    enterTurnEditMode(turnDiv, messages) {
        turnDiv.classList.add("editing");

        // Store original child elements
        const originalElements = Array.from(turnDiv.children);
        turnDiv._originalElements = originalElements;

        // Create edit container
        const editContainer = document.createElement("div");
        editContainer.className = "message-edit-container";

        // Add header
        const header = document.createElement("div");
        header.className = "edit-header";
        header.innerHTML = `<h3>Edit Turn Messages</h3>`;
        editContainer.appendChild(header);

        // Create edit form for each message
        const editForm = document.createElement("div");
        editForm.className = "edit-form";

        messages.forEach((message, index) => {
            const messageContainer = document.createElement("div");
            messageContainer.className = "editable-message";
            messageContainer.dataset.messageId = message.id;

            // Message header
            const messageHeader = document.createElement("div");
            messageHeader.className = "message-header";
            messageHeader.innerHTML = `<strong>${message.role}</strong> (ID: ${message.id})`;
            messageContainer.appendChild(messageHeader);

            // Handle multimodal content properly - parse JSON strings if needed
            let textContent = "";
            let images = [];
            let files = []; // Extract files from separated structure
            let parsedContent = message.content;
            let reasoningContent = message.reasoning || ""; // Get reasoning if present

            // Check if we have original_content with separated files
            if (message.original_content) {
                parsedContent = message.original_content;
                console.log(`[EDIT] Using original_content for message ${message.id}:`, parsedContent);
            }

            // Parse JSON string if content is a string that looks like JSON
            if (typeof message.content === "string" && message.content.startsWith("[")) {
                try {
                    parsedContent = JSON.parse(message.content);
                } catch (e) {
                    // If parsing fails, treat as regular text
                    parsedContent = message.content;
                }
            }

            if (Array.isArray(parsedContent)) {
                // Multimodal content - extract text, images, and files
                const textPart = parsedContent.find((part) => part.type === "text");
                textContent = textPart ? textPart.text : "";
                images = parsedContent.filter((part) => part.type === "image");

                // Extract files from separated structure
                const filesPart = parsedContent.find((part) => part.type === "files");
                if (filesPart && filesPart.files && Array.isArray(filesPart.files)) {
                    files = filesPart.files;
                    console.log(`[EDIT] Extracted ${files.length} file(s) from message ${message.id}`);
                }
            } else {
                // Regular text content
                textContent = parsedContent || "";
            }

            // Images will be shown via updateImagesDisplay after drag/drop setup

            // Add reasoning textarea if reasoning exists
            if (reasoningContent && reasoningContent.trim()) {
                const reasoningSection = document.createElement("div");
                reasoningSection.className = "edit-content-section";

                const reasoningLabel = document.createElement("label");
                reasoningLabel.className = "edit-content-label";
                reasoningLabel.textContent = "Reasoning:";
                reasoningSection.appendChild(reasoningLabel);

                const reasoningTextarea = document.createElement("textarea");
                reasoningTextarea.className = "message-reasoning-textarea";
                reasoningTextarea.value = reasoningContent;
                reasoningTextarea.rows = Math.max(3, reasoningContent.split("\n").length + 1);
                reasoningTextarea.placeholder = "Edit reasoning content";
                reasoningSection.appendChild(reasoningTextarea);

                messageContainer.appendChild(reasoningSection);
            }

            // Content section
            const contentSection = document.createElement("div");
            contentSection.className = "edit-content-section";

            const contentLabel = document.createElement("label");
            contentLabel.className = "edit-content-label";
            // For tool messages, show the linked tool call ID
            if (message.role === "tool") {
                contentLabel.textContent = `TOOL RESULT: ${message.tool_call_id}`;
            } else {
                contentLabel.textContent = "Content:";
            }
            contentSection.appendChild(contentLabel);

            const textarea = document.createElement("textarea");
            textarea.className = "message-content-textarea";
            textarea.value = textContent;
            textarea.rows = Math.max(3, textContent.split("\n").length + 1);
            // Update placeholder to reflect both images and files
            const attachmentInfo = [];
            if (images.length > 0) attachmentInfo.push(`${images.length} image(s)`);
            if (files.length > 0) attachmentInfo.push(`${files.length} file(s)`);

            textarea.placeholder =
                attachmentInfo.length > 0
                    ? `Edit text content (${attachmentInfo.join(" and ")} shown above)`
                    : "Enter message content";
            contentSection.appendChild(textarea);

            // Add image controls (file input + paperclip button + drag/drop area) at the bottom
            const imageControlsContainer = document.createElement("div");
            imageControlsContainer.className = "edit-image-controls";

            // Hidden file input
            const fileInput = document.createElement("input");
            fileInput.type = "file";
            fileInput.accept = "*";
            fileInput.multiple = true;
            fileInput.style.display = "none";
            fileInput.addEventListener("change", (e) => {
                this.handleEditFileSelect(e, messageContainer);
            });

            // Paperclip button
            const addImageBtn = document.createElement("button");
            addImageBtn.type = "button";
            addImageBtn.className = "btn edit-add-image-btn";
            addImageBtn.innerHTML = "Add Files";
            addImageBtn.title = "Add files & images";
            addImageBtn.addEventListener("click", () => {
                fileInput.click();
            });

            imageControlsContainer.appendChild(fileInput);
            imageControlsContainer.appendChild(addImageBtn);
            contentSection.appendChild(imageControlsContainer);

            messageContainer.appendChild(contentSection);

            // Add tool calls section if message has tool calls (AFTER content)
            if (message.tool_calls && Array.isArray(message.tool_calls) && message.tool_calls.length > 0) {
                // Create a container for all tool calls
                const allToolCallsContainer = document.createElement("div");
                allToolCallsContainer.className = "edit-tool-calls-container";

                for (let i = 0; i < message.tool_calls.length; i++) {
                    const toolCall = message.tool_calls[i];
                    const toolCallSection = document.createElement("div");
                    toolCallSection.className = "edit-content-section edit-tool-call-section";
                    toolCallSection.dataset.toolCallIndex = i;
                    toolCallSection.dataset.toolCallId = toolCall.id || "unknown";

                    // Header with ID and type dropdown
                    const toolCallHeader = document.createElement("div");
                    toolCallHeader.className = "edit-tool-call-header-row";

                    const toolCallIdLabel = document.createElement("label");
                    toolCallIdLabel.className = "edit-content-label";
                    toolCallIdLabel.textContent = `Tool Call: ${toolCall.id || "unknown"}`;
                    toolCallHeader.appendChild(toolCallIdLabel);

                    // Type dropdown
                    const typeDropdownContainer = document.createElement("div");
                    typeDropdownContainer.className = "edit-tool-call-type-dropdown";

                    const typeLabel = document.createElement("span");
                    typeLabel.className = "edit-tool-call-type-label";
                    typeLabel.textContent = "Type:";
                    typeDropdownContainer.appendChild(typeLabel);

                    const typeSelect = document.createElement("select");
                    typeSelect.className = "edit-tool-call-type-select";
                    typeSelect.dataset.toolCallType = "type";
                    const functionOption = document.createElement("option");
                    functionOption.value = "function";
                    functionOption.textContent = "function";
                    functionOption.selected = (toolCall.type === "function");
                    typeSelect.appendChild(functionOption);
                    typeDropdownContainer.appendChild(typeSelect);

                    toolCallHeader.appendChild(typeDropdownContainer);
                    toolCallSection.appendChild(toolCallHeader);

                    // Textarea for function object only
                    const functionObj = {
                        name: toolCall.function?.name || "",
                        arguments: toolCall.function?.arguments || ""
                    };
                    const functionJsonText = JSON.stringify(functionObj, null, 2);

                    const functionLabel = document.createElement("label");
                    functionLabel.className = "edit-content-label";
                    functionLabel.textContent = "Function:";
                    toolCallSection.appendChild(functionLabel);

                    const functionTextarea = document.createElement("textarea");
                    functionTextarea.className = "message-tool-call-function-textarea";
                    functionTextarea.value = functionJsonText;
                    functionTextarea.rows = Math.max(3, functionJsonText.split("\n").length + 1);
                    functionTextarea.placeholder = "Edit function (JSON format)";
                    toolCallSection.appendChild(functionTextarea);

                    allToolCallsContainer.appendChild(toolCallSection);
                }

                messageContainer.appendChild(allToolCallsContainer);
            }

            // Store original content structure for reconstruction
            // Ensure _originalContent is always an array for consistent handling
            if (Array.isArray(parsedContent)) {
                messageContainer._originalContent = parsedContent;
            } else {
                // Convert string content to array format
                messageContainer._originalContent = [{ type: "text", text: parsedContent || "" }];
            }
            messageContainer._hasImages = images.length > 0;
            messageContainer._hasFiles = files.length > 0;

            // Initialize files for edit modal
            if (!messageContainer._editDocuments) {
                messageContainer._editDocuments = [];
            }
            // Add extracted files to edit documents
            messageContainer._editDocuments.push(...files);

            console.log(`[EDIT-INIT] Initialized ${message.role} message:`, {
                originalFormat: typeof message.content,
                parsedFormat: typeof parsedContent,
                finalFormat: Array.isArray(messageContainer._originalContent)
                    ? "array"
                    : typeof messageContainer._originalContent,
                hasImages: messageContainer._hasImages,
                hasFiles: messageContainer._hasFiles,
                imageCount: images.length,
                fileCount: files.length
            });

            // Add drag & drop support to this message container
            this.setupEditDragAndDrop(messageContainer);

            // Display any existing images and files
            this.updateImagesDisplay(messageContainer);
            this.updateEditDocumentsDisplay(messageContainer); // Display extracted files

            editForm.appendChild(messageContainer);
        });

        editContainer.appendChild(editForm);

        // Add buttons
        const buttonContainer = document.createElement("div");
        buttonContainer.className = "edit-buttons";

        const saveBtn = document.createElement("button");
        saveBtn.className = "btn btn-success edit-btn-save";
        saveBtn.textContent = "Save All Messages";
       saveBtn.addEventListener("click", () => {
            this.saveTurnEdits(turnDiv, editContainer);
        });

        const cancelBtn = document.createElement("button");
        cancelBtn.className = "btn btn-danger edit-btn-cancel";
        cancelBtn.textContent = "Cancel";
        cancelBtn.addEventListener("click", () => {
            this.cancelTurnEdit(turnDiv);
        });

        buttonContainer.appendChild(saveBtn);
        buttonContainer.appendChild(cancelBtn);
        editContainer.appendChild(buttonContainer);

        // Clear and add edit interface
        turnDiv.innerHTML = "";
        turnDiv.appendChild(editContainer);
    }

    // Save all edited messages in the turn
    async saveTurnEdits(turnDiv, editContainer) {
        const messageContainers = editContainer.querySelectorAll(".editable-message");
        const saveBtn = editContainer.querySelector(".edit-btn-save");

        // Compaction request Edit & Retry: the edited text IS the new prompt shell.
        // Don't PATCH or run a normal retry — re-run compaction with the edited prompt.
        if (turnDiv.dataset.compactionEditRetry === "true") {
            const textarea = editContainer.querySelector(".message-content-textarea");
            const editedShell = textarea ? textarea.value : "";
            delete turnDiv.dataset.compactionEditRetry;
            // Anchor = the turn this compaction was made from = the request turn's parent.
            const anchorTurnId = turnDiv.dataset.parentTurnId || null;
            this.exitTurnEditMode(turnDiv);
            if (typeof runCompaction === "function") {
                await runCompaction(currentChatId, { anchorTurnId, promptOverride: editedShell });
            }
            return;
        }

        try {
            saveBtn.textContent = "Saving...";
            saveBtn.disabled = true;

            // Check if this is an "Edit & Retry" - if so, do not PATCH the
            // originals; the carry-forward in exitTurnEditMode is the edit.
            const isEditRetry = turnDiv.dataset.shouldRetryAfterEdit === "true";

            if (!isEditRetry) {
                // Collect ALL message edits into a single array and send one
                // PATCH — one user action, one version entry.
                const allEdits = [];

                for (const container of messageContainers) {
                    const messageId = parseInt(container.dataset.messageId, 10);
                    const textarea = container.querySelector(".message-content-textarea");
                    const reasoningTextarea = container.querySelector(".message-reasoning-textarea");
                    const newTextContent = textarea ? textarea.value : "";
                    const newReasoningContent = reasoningTextarea ? reasoningTextarea.value : null;

                    // Parse tool calls from individual sections
                    let newToolCalls = null;
                    const toolCallSections = container.querySelectorAll(".edit-tool-call-section");
                    if (toolCallSections.length > 0) {
                        newToolCalls = [];
                        for (const section of toolCallSections) {
                            const toolCallId = section.dataset.toolCallId;
                            const typeSelect = section.querySelector(".edit-tool-call-type-select");
                            const functionTextarea = section.querySelector(".message-tool-call-function-textarea");

                            const toolCallType = typeSelect?.value || "function";
                            let functionObj;
                            try {
                                functionObj = JSON.parse(functionTextarea.value);
                            } catch (e) {
                                console.error("[EDIT-SAVE] Error parsing tool call function JSON:", e);
                                showError(`Invalid tool call function JSON: ${e.message}`);
                                throw e;
                            }

                            newToolCalls.push({
                                id: toolCallId,
                                type: toolCallType,
                                function: functionObj
                            });
                        }
                    }

                    // Reconstruct content
                    let finalContent;
                    if (Array.isArray(container._originalContent)) {
                        const reconstructedArray = [];
                        if (newTextContent) {
                            reconstructedArray.push({ type: "text", text: newTextContent });
                        }
                        const images = container._originalContent.filter((part) => part.type === "image");
                        reconstructedArray.push(...images);
                        if (container._editDocuments && container._editDocuments.length > 0) {
                            reconstructedArray.push({
                                type: "files",
                                files: container._editDocuments
                            });
                        }
                        const hasMultipleTypes =
                            reconstructedArray.length > 1 ||
                            reconstructedArray.some((part) => part.type !== "text");
                        finalContent = hasMultipleTypes ? reconstructedArray : newTextContent;
                    } else {
                        finalContent = newTextContent;
                    }

                    const edit = { id: messageId, content: finalContent };
                    if (newReasoningContent !== null) {
                        edit.reasoning = newReasoningContent;
                    }
                    if (newToolCalls) {
                        edit.tool_calls = newToolCalls;
                    }
                    allEdits.push(edit);
                }

                // Use the first message's ID — any message in the turn works,
                // the backend only uses it to look up the turn_id.
                if (allEdits.length > 0) {
                    await editMessage(allEdits[0].id, allEdits);
                    // If this turn is a queued steer, keep its cached content in
                    // sync so the continuation's debug view matches (the model's
                    // content comes from the DB regardless).
                    if (typeof streamManager !== "undefined" && typeof streamManager.updateSteerContent === "function") {
                        streamManager.updateSteerContent(turnDiv.dataset.turnId, allEdits[0].content);
                    }
                }
            }

         // Exit edit mode. For edit-retry this carries the messages forward
            // into a new turn_id; for plain edit it just closes the editor.
            // The edit indicator is drawn by renderTurn from the DB's
            // edit_count, so reload/branch switch persist it.
            await this.exitTurnEditMode(turnDiv, isEditRetry);
        } catch (error) {
            console.error("[EDIT] Error saving messages:", error);
            showError(`Error saving messages: ${error.message}`);

            saveBtn.textContent = "Save All Messages";
            saveBtn.disabled = false;
        }
    }

    // Cancel turn editing
    cancelTurnEdit(turnDiv) {
        // Restore original elements
        turnDiv.innerHTML = "";
        if (turnDiv._originalElements) {
            turnDiv._originalElements.forEach((element) => {
                turnDiv.appendChild(element);
            });
            delete turnDiv._originalElements;
        }
        turnDiv.classList.remove("editing");
    }

    // Re-render a single turn in place from its current DB rows, without a full
    // loadChatHistory. Used while a stream is active for the chat — a full reload
    // would destroy the live-stream DOM (§5.6). Returns true on success.
    async rerenderTurnInPlace(turnId) {
        try {
            const oldEl = this.container.querySelector(`.turn[data-turn-id="${turnId}"]`);
            if (!oldEl) return false;
            const history = await getChatHistory(currentChatId);
            const msgs = (history && history.messages) || [];
            const turn = groupMessagesByTurn(msgs).find((t) => t.turnId === turnId);
            if (!turn) return false;
            const newEl = this.renderTurn(turn.renderable(), false);
            if (!newEl) return false;
            // renderTurn appended newEl at the bottom; splice it into the old
            // turn's slot and drop the old node.
            oldEl.replaceWith(newEl);
            return true;
        } catch (e) {
            logger.warn("[EDIT] In-place turn re-render failed:", e);
            return false;
        }
    }

     // Exit turn edit mode and reload the turn with updated content
    async exitTurnEditMode(turnDiv, isEditRetry = false) {
        try {
            // Check if this was an Edit & Retry
            const shouldRetry = isEditRetry === true;
            const retryTurnId = shouldRetry ? (turnDiv.dataset.editRetryTurnId || null) : null;

            turnDiv.classList.remove("editing");

            if (shouldRetry && retryTurnId) {
                // Clear the retry flags
                delete turnDiv.dataset.shouldRetryAfterEdit;
                delete turnDiv.dataset.editRetryTurnId;

                // The edit UI is the source of truth. Collect every container's
                // content + role and carry all of them forward to the new
                // turn_id as sibling rows. No "first" / no role assumption.
                const messageContainers = turnDiv.querySelectorAll(".editable-message");
                const carriedForward = [];
                for (const container of messageContainers) {
                    const textarea = container.querySelector(".message-content-textarea");
                    if (!textarea) continue;
                    const messageId = container.dataset.messageId
                        ? parseInt(container.dataset.messageId, 10)
                        : null;
                    const role =
                        container._role ||
                        container.querySelector(".message-header strong")?.textContent ||
                        "user";
                    const newTextContent = textarea.value;

                    // Reconstruct content with separated structure (like main chat)
                    let content;
                    if (Array.isArray(container._originalContent)) {
                        const reconstructedArray = [];
                        if (newTextContent) {
                            reconstructedArray.push({ type: "text", text: newTextContent });
                        }
                        const images = container._originalContent.filter((part) => part.type === "image");
                        reconstructedArray.push(...images);
                        if (container._editDocuments && container._editDocuments.length > 0) {
                            reconstructedArray.push({
                                type: "files",
                                files: container._editDocuments
                            });
                        }
                        const hasMultipleTypes =
                            reconstructedArray.length > 1 ||
                            reconstructedArray.some((part) => part.type !== "text");
                        content = hasMultipleTypes ? reconstructedArray : newTextContent;
                    } else {
                        content = newTextContent;
                    }
                    carriedForward.push({ messageId, role, content });
                }

                if (carriedForward.length === 0) {
                    console.error("[EDIT-RETRY] No message containers found in UI");
                    return;
                }

                // Get the parent_turn_id from history for the new lineage
                const history = await getChatHistory(currentChatId);
                const requestMsg = (history.messages || []).find(
                    (m) => m.role === "user" && m.turn_id === retryTurnId
                );
                const originalParentTurnId = requestMsg?.parent_turn_id || null;

                const turnRequest = new TurnRequest({
                    messages: carriedForward,
                    parentTurnId: originalParentTurnId,
                    turnId: retryTurnId,
                    requestOrigin: "edit_retry",
                    truncateContainer: this.container,
                    chatId: currentChatId,
                });
                await turnRequest.execute();
            } else {
                // Regular edit. While a stream is active for this chat, a full
                // loadChatHistory would destroy the live-stream DOM (§5.6) — and a
                // queued steer can be edited at any time during that stream — so
                // re-render just this turn in place instead. The render path reads
                // edit_count from the DB and redraws the edit indicator either way.
                const turnId = turnDiv.dataset.turnId;
                const streaming = typeof streamManager !== "undefined" && streamManager.isStreaming(currentChatId);
                if (streaming && turnId && await this.rerenderTurnInPlace(turnId)) {
                    // done in place
                } else {
                    await loadChatHistory(currentChatId);
                }
            }
        } catch (error) {
            console.error("[EDIT] Error in exitTurnEditMode:", error);
            // Surface save failures to the user.
            showError(`Edit & retry failed: ${error.message}`);
        }
    }

    // Handle turn metadata (preview, title generation)
    handleTurnMeta(identity, content) {
        if (identity === "request" || identity === "response") {
            updateChatPreview(currentChatId, content);

            // Auto-generate chat title from first request turn
            if (identity === "request") {
                const chatItem = document.querySelector(`[data-chat-id="${currentChatId}"]`);
                if (chatItem) {
                    const currentTitle = chatItem.querySelector(".chat-item-title").textContent;
                    if (currentTitle === "New Chat") {
                        const textContent = this.getTextContent(content);
                        const newTitle = textContent.substring(0, 30) + (textContent.length > 30 ? "..." : "");
                        updateChatTitle(newTitle);
                    }
                }
            }
        }
    }

    // Extract plain text from blocks for preview/title generation
    extractTextFromBlocks(blocks) {
        if (!blocks) return "";
        return blocks
            .filter((block) => block.type === "chat")
            .map((block) => block.content)
            .join(" ");
    }

    // ===== BRANCH NAVIGATION SYSTEM =====
    // Update branch navigation
    async updateBranchNavigation(branchNavElement, turnData = null, branchMap = null) {
        if (!currentChatId || !turnData?.turnId) {
            branchNavElement.style.display = "none";
            return;
        }

        try {
            const parentTurnId = turnData?.parentTurnId;
            const identity = turnData?.identity;
            const currentTurnId = turnData?.turnId;

            if (parentTurnId === undefined || !identity) {
                branchNavElement.style.display = "none";
                return false;
            }

            let sortedSiblings;

            if (branchMap && currentTurnId) {
                if (branchMap.has(currentTurnId)) {
                    const info = branchMap.get(currentTurnId);
                    sortedSiblings = info.siblings.map((id) => [id, [{ turn_id: id }]]);
                } else {
                    branchNavElement.style.display = "none";
                    return false;
                }
            } else {
                const history = await getChatHistory(currentChatId);
                if (!history?.messages) {
                    branchNavElement.style.display = "none";
                    return false;
                }

                const siblingTurns = new Map();
                for (const msg of history.messages) {
                    if (msg.role === "system") continue;
                    if (msg.parent_turn_id === parentTurnId) {
                        const key = msg.turn_id || "unknown";
                        if (!siblingTurns.has(key)) {
                            siblingTurns.set(key, []);
                        }
                        siblingTurns.get(key).push(msg);
                    }
                }

                sortedSiblings = Array.from(siblingTurns.entries());
            }

            if (sortedSiblings.length <= 1) {
                branchNavElement.style.display = "none";
                return false;
            }

            // Find current sibling index
            let currentIndex = -1;
            for (let i = 0; i < sortedSiblings.length; i++) {
                const [, msgs] = sortedSiblings[i];
                if (msgs[0]?.turn_id === currentTurnId) {
                    currentIndex = i;
                    break;
                }
            }

            if (currentIndex === -1) {
                currentIndex = 0;
            }

            // Update navigation elements
            const prevBtn = branchNavElement.querySelector(".branch-prev");
            const nextBtn = branchNavElement.querySelector(".branch-next");
            const indicator = branchNavElement.querySelector(".branch-indicator");

            prevBtn.disabled = currentIndex <= 0;
            nextBtn.disabled = currentIndex >= sortedSiblings.length - 1;
            indicator.textContent = `${currentIndex + 1}/${sortedSiblings.length}`;

            // Store sibling data for navigation
            branchNavElement._siblings = sortedSiblings;
            branchNavElement._currentIndex = currentIndex;

            // Show navigation. Clearing the inline display lets the .branch-nav class
            // (flex/align/gap/margin-left in message-actions.css) govern the layout.
            branchNavElement.style.display = "";

            return true;
        } catch (error) {
            console.error(`[BRANCH-NAV] Error updating navigation:`, error);
            branchNavElement.style.display = "none";
            return false;
        }
    }

    // Navigate to previous/next sibling turn
    async navigateBranch(direction, branchNavElement = null) {
        let targetBranchNav = branchNavElement;

        // Fallback to finding any branch nav element if none provided
        if (!targetBranchNav) {
            const branchNavElements = document.querySelectorAll(".branch-nav");
            for (const nav of branchNavElements) {
                if (nav._siblings && nav._currentIndex !== undefined) {
                    targetBranchNav = nav;
                    break;
                }
            }
        }

        if (!targetBranchNav || !targetBranchNav._siblings) {
            console.error("[BRANCH-NAV] No sibling data found for navigation");
            return;
        }

        const siblings = targetBranchNav._siblings;
        const currentIndex = targetBranchNav._currentIndex;

        let newIndex;
        if (direction === "prev") {
            newIndex = Math.max(0, currentIndex - 1);
        } else if (direction === "next") {
            newIndex = Math.min(siblings.length - 1, currentIndex + 1);
        } else {
            return;
        }

        if (newIndex === currentIndex) {
            return;
        }

        const targetSibling = siblings[newIndex];
        const targetTurnId = targetSibling[1][0]?.turn_id;

        // Get the parent_turn_id from the turn element
        const turnElement = targetBranchNav.closest(".turn");
        const parentTurnId = turnElement?.dataset?.parentTurnId;

        // Update the nav element state
        targetBranchNav._currentIndex = newIndex;
        const indicator = targetBranchNav.querySelector(".branch-indicator");
        indicator.textContent = `${newIndex + 1}/${siblings.length}`;
        targetBranchNav.querySelector(".branch-prev").disabled = newIndex <= 0;
        targetBranchNav.querySelector(".branch-next").disabled = newIndex >= siblings.length - 1;

        // Update per-chat sibling selection. Key matches the scoped read format.
        const parentKey = parentTurnId || "root";
        selectedSiblings[`${currentChatId}::${parentKey}`] = targetTurnId;

        // Persist the selection to the DB so it survives reloads.
        // Errors throw.
        const scopedMap = Object.fromEntries(
            Object.entries(selectedSiblings).filter(([k]) => k.startsWith(`${currentChatId}::`))
        );
        await saveBranchSelections(currentChatId, scopedMap);

        // Re-render the chat history with the new sibling selected. selectedSiblings
        // was already updated above and just persisted, so skip re-fetching it back.
        await loadChatHistory(currentChatId, { skipBranchSelectionsReload: true });

        // Reconnect any active stream whose request turn is still present
        // after loadChatHistory — loadChatHistory destroyed the live
        // rendering elements, so recreate them only if the stream's lineage
        // matches the branch we just navigated to.
        streamManager.reconnectStreaming(currentChatId);
        streamManager.refreshSendButton();

        // Scroll to the selected turn. The await on loadChatHistory
        // guarantees the DOM is ready.
        const targetTurn = document.querySelector(`[data-turn-id="${targetTurnId}"]`);
        if (targetTurn) {
            targetTurn.scrollIntoView({ behavior: "smooth", block: "center" });
        }
    }
}

// Global renderer instance
let chatRenderer = null;

// Initialize renderer when DOM is ready
function initializeChatRenderer() {
    const turnsContainer = document.getElementById("messages");
    if (turnsContainer) {
        chatRenderer = new ChatRenderer(turnsContainer);
        logger.info("[RENDERER] ChatRenderer initialized");
    }
}

// Ensure renderer is initialized
if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", initializeChatRenderer);
} else {
    initializeChatRenderer();
}

// Create debug panel DOM element using sequential debug system
// Drive code-block copy-button visibility from JS instead of CSS :hover. Chromium
// doesn't re-evaluate :hover while you scroll with a stationary mouse, so the sticky
// copy button would stay lit over a block the cursor has already left and ride the
// scroll until you wiggle the mouse. We track the last pointer position and recompute
// which .live-code-block is actually under it on both mousemove and scroll, toggling
// .code-hover (rAF-throttled). Call once at startup with the scroll container.
let _codeHoverX = -1, _codeHoverY = -1, _codeHoverEl = null, _codeHoverRaf = 0;

function _updateCodeHover() {
    _codeHoverRaf = 0;
    let block = null;
    if (_codeHoverX >= 0) {
        const el = document.elementFromPoint(_codeHoverX, _codeHoverY);
        block = el ? el.closest('.live-code-block') : null;
    }
    if (block === _codeHoverEl) return;
    if (_codeHoverEl) _codeHoverEl.classList.remove('code-hover');
    if (block) block.classList.add('code-hover');
    _codeHoverEl = block;
}

function _queueCodeHover() {
    if (_codeHoverRaf) return;
    _codeHoverRaf = requestAnimationFrame(_updateCodeHover);
}

function initCodeCopyHover(scrollContainer) {
    document.addEventListener('mousemove', (e) => {
        _codeHoverX = e.clientX;
        _codeHoverY = e.clientY;
        _queueCodeHover();
    });
    if (scrollContainer) {
        scrollContainer.addEventListener('scroll', _queueCodeHover, { passive: true });
    }
}

function createDebugPanel(turnDiv, messageId, debugData, debugComplete) {
    const debugPanel = document.createElement("div");
    debugPanel.className = "debug-panel-container";
    debugPanel.dataset.messageId = messageId;
    debugPanel.style.display = "none"; // Initially hidden

    // Add turn ID and message ID to debug data
    if (!debugData) {
        debugData = {};
    }
    debugData.turnId = turnDiv.closest(".turn")?.dataset.turnId || "unknown";
    debugData.messageId = messageId || "unknown";
    debugPanel.dataset.turnId = debugData.turnId;

    debugPanel._debugData = debugData;
    debugPanel._debugComplete = !!debugComplete;

    // The debug dropdowns are static-HTML <details>; the native summary-click toggle
    // snaps (no transition), so intercept it (delegated, since the markup is injected
    // as a string) and animate the clip height instead — mirrors the streaming
    // dropdowns. preventDefault cancels the native open/close so JS owns the state.
    debugPanel.addEventListener('click', (e) => {
        const header = e.target.closest('.debug-dropdown-header');
        if (!header || !debugPanel.contains(header)) return;
        const details = header.closest('.debug-dropdown');
        if (!details) return;
        e.preventDefault();
        toggleDebugDropdown(details);
    });

    return debugPanel;
}

async function toggleDebugPanel(debugPanel, debugToggle) {
    if (debugPanel.style.display !== "none") {
        debugPanel.style.display = "none";
        if (debugToggle) {
            debugToggle.innerHTML = "+";
            debugToggle.classList.remove("active");
        }
        return;
    }
    if (!debugPanel._contentBuilt) {
        if (!debugPanel._debugComplete && !debugPanel._loadStarted && debugPanel.dataset.turnId) {
            debugPanel._loadStarted = true;
            debugPanel.innerHTML = '<div class="debug-panel"><p class="debug-note">Loading debug data…</p></div>';
            try {
                const chatId = (typeof currentChatId !== "undefined") ? currentChatId : null;
                const fetched = chatId ? await getTurnDebug(chatId, debugPanel.dataset.turnId) : null;
                if (fetched && (fetched.debugData || fetched.responseDebugData)) {
                    debugPanel._debugData = { ...(fetched.debugData || {}), responseDebugData: fetched.responseDebugData, turnMessages: fetched.turnMessages };
                } else {
                    debugPanel._debugData = null;
                }
            } catch (e) {
                debugPanel._debugData = null;
            }
        }
        debugPanel.innerHTML = createDebugPanelContent(debugPanel._debugData);
        debugPanel._contentBuilt = true;
    }
    debugPanel.style.display = "block";
    if (debugToggle) {
        debugToggle.innerHTML = "−";
        debugToggle.classList.add("active");
    }
}

// Animate a debug dropdown open/closed by tweening its .debug-dropdown-clip pixel
// height (Web Animations API). The .dd-open class holds the resting state (height
// auto vs 0) and flips the chevron; the native `open` attr is kept in sync for
// semantics (dropped only after a collapse finishes so content stays rendered during
// the slide). Honors prefers-reduced-motion.
function toggleDebugDropdown(details) {
    const clip = details.querySelector('.debug-dropdown-clip');
    if (!clip) return;
    if (details._ddAnim) { details._ddAnim.cancel(); details._ddAnim = null; }
    const opening = !details.classList.contains('dd-open');
    const reduce = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const opts = { duration: 180, easing: 'ease' };

    if (opening) {
        details.open = true;
        const target = clip.scrollHeight;
        details.classList.add('dd-open');
        if (reduce || !clip.animate) return;
        details._ddAnim = clip.animate([{ height: '0px' }, { height: target + 'px' }], opts);
        details._ddAnim.onfinish = details._ddAnim.oncancel = () => { details._ddAnim = null; };
    } else {
        const start = clip.scrollHeight;
        details.classList.remove('dd-open');
        if (reduce || !clip.animate) { details.open = false; return; }
        details._ddAnim = clip.animate([{ height: start + 'px' }, { height: '0px' }], opts);
        details._ddAnim.onfinish = () => { details._ddAnim = null; details.open = false; };
        details._ddAnim.oncancel = () => { details._ddAnim = null; };
    }
}
