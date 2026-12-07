/**
 * StreamingMessageProcessor - Processes streaming responses and builds renderable objects.
 * This processor handles structured SSE events from the backend to create reasoning blocks,
 * content blocks, and tool blocks without mixing old and new code paths.
 */

class StreamingMessageProcessor {
    constructor() {
        // Ordered block sequence - maintains insertion order for all block types
        this._blockSequence = [];         // Array of { type, id, ref } tracking arrival order
        
        // Block storage by type
        this._reasoningBlocks = new Map(); // id -> reasoning block
        this._toolBlocks = new Map();      // id -> tool block
        this._activeReasoningBlock = null; // Current reasoning block being written
        
        // Content accumulation
        this._chatContent = '';           // Current chat content accumulation
        
        // Finalization state
        this._finalContent = null;
        this._finalReasoningBlocks = null;
    }

    // ===== BACKWARD COMPAT: Loading from database =====
    // For loading messages from database, we may need to reconstruct from raw content
    addChunk(chunk) {
        this._chatContent += chunk;
        const lastSeq = this._blockSequence[this._blockSequence.length - 1];
        if (lastSeq && lastSeq.type === 'chat') {
            lastSeq.content += chunk;
        } else {
            this._blockSequence.push({ type: 'chat', content: '' + chunk });
        }
    }

    // Load raw reasoning data from database and convert to reasoning blocks
    loadReasoning(reasoningData) {
        if (!reasoningData) return;

        // If it's an array, it's reasoning blocks
        if (Array.isArray(reasoningData)) {
            for (const block of reasoningData) {
                if (block.id && block.content) {
                    const reasoningBlock = {
                        id: block.id,
                        content: block.content,
                        isComplete: block.isComplete !== false,
                        thinkingDoneAt: 0,
                        type: 'thinking'
                    };
                    this._reasoningBlocks.set(block.id, reasoningBlock);
                    this._blockSequence.push({ type: 'thinking', id: block.id, ref: reasoningBlock });
                }
            }
        }
        // If it's a string, treat it as raw reasoning text
        else if (typeof reasoningData === 'string') {
            if (reasoningData.trim()) {
                const reasoningBlock = {
                    id: `reasoning_${Date.now()}`,
                    content: reasoningData,
                    isComplete: true,
                    thinkingDoneAt: 0,
                    type: 'thinking'
                };
                this._reasoningBlocks.set(reasoningBlock.id, reasoningBlock);
                this._blockSequence.push({ type: 'thinking', id: reasoningBlock.id, ref: reasoningBlock });
            }
        }
    }

    // ===== STRUCTURED SSE HANDLERS =====

    // Start a new reasoning block
    startReasoningBlock(blockId) {
        this._activeReasoningBlock = {
            id: blockId,
            content: '',
            isComplete: false,
            type: 'thinking'
        };
        this._reasoningBlocks.set(blockId, this._activeReasoningBlock);
        // Track in sequence
        this._blockSequence.push({ type: 'thinking', id: blockId, ref: this._activeReasoningBlock });
    }

    // Add content to the active reasoning block
    addReasoningDelta(blockId, text) {
        if (this._activeReasoningBlock && this._activeReasoningBlock.id === blockId) {
            this._activeReasoningBlock.content += text;
        }
    }

    // Finish the active reasoning block
    finishReasoningBlock(blockId) {
        if (this._activeReasoningBlock && this._activeReasoningBlock.id === blockId) {
            this._activeReasoningBlock.isComplete = true;
            // Same doneAt stamp pattern as edit/file/shell blocks: live → now, reload → 0.
            this._activeReasoningBlock.thinkingDoneAt = this._live ? Date.now() : 0;
            this._activeReasoningBlock = null;
        }
    }

    // Add system content block (inserted at natural position in sequence)
    addSystemContent(content) {
        if (!content || (typeof content === 'string' && !content.trim())) return;
        this._blockSequence.push({ type: 'system', content: '' + content });
    }

    // Add content delta to chat
    addContentDelta(text) {
        // Finish any active reasoning block before adding content
        if (this._activeReasoningBlock) {
            this._activeReasoningBlock.isComplete = true;
            this._activeReasoningBlock.thinkingDoneAt = this._live ? Date.now() : 0;
            this._activeReasoningBlock = null;
        }
        this._chatContent += text;
        const lastSeq = this._blockSequence[this._blockSequence.length - 1];
        if (lastSeq && lastSeq.type === 'chat') {
            lastSeq.content += text;
        } else {
            this._blockSequence.push({ type: 'chat', content: '' + text });
        }
    }

    // Handle tool events
    handleToolEvent(toolEvent) {
        if (!toolEvent || !toolEvent.data) return;

        const data = toolEvent.data;

        switch (toolEvent.type) {
            case 'tool_call_detected':
                this._onToolCallDetected(data);
                break;
            case 'tool_call_arguments_delta':
                this._onToolCallArgumentsDelta(data);
                break;
            case 'tool_execution_start':
                this._onToolExecutionStart(data);
                break;
            case 'shell_output_chunk':
                this._onShellOutputChunk(data);
                break;
            case 'tool_execution_complete':
                this._onToolExecutionComplete(data);
                break;
            case 'image_content':
                this._onImageContent(data);
                break;
        }
    }

    // Keep the live console's in-memory buffer bounded so a runaway command can't
    // pin a huge string in the DOM. We only ever show the tail anyway.
    static get SHELL_CONSOLE_MAX() { return 500000; }

    _findToolBlock(toolId) {
        return this._toolBlocks.get(toolId);
    }

    _onToolCallDetected(data) {
        const alreadyExists = this._toolBlocks.has(data.id);
        if (!alreadyExists) {
            const toolBlock = new Block({
                type: 'tool',
                content: `[${data.name}]:\nArguments: Loading...\nResult: Executing...`,
                metadata: { toolName: data.name, id: data.id, status: 'executing' }
            });
            this._toolBlocks.set(data.id, toolBlock);
            // Track in sequence
            this._blockSequence.push({ type: 'tool', id: data.id, ref: toolBlock });
        }
    }

    _onToolCallArgumentsDelta(data) {
        const block = this._findToolBlock(data.id);
        if (!block) return;
        block.metadata.arguments = data.arguments;
        if (block.metadata.toolName === 'shell_run') {
            // Stream the command into the console as the model types it (data.arguments
            // is the accumulated partial JSON, so pull a best-effort command out).
            block.metadata.isShellConsole = true;
            const cmd = StreamingMessageProcessor._partialShellCommand(data.arguments);
            if (cmd) block.metadata.command = cmd;
            if (block.metadata.shellStatus !== 'done') block.metadata.shellStatus = 'running';
            block.content = `__shell__|args:${(data.arguments || '').length}`;
        } else if (block.metadata.toolName === 'edit_file') {
            // Render a live diff as the model types the edit: pull a structured (partial)
            // {path, edits} out of the streaming JSON. Bump content (with the arg length)
            // so updateLiveRendering fires the re-render each delta.
            //
            // The raw partial parse is NON-MONOTONIC: as the JSON crosses quote/escape
            // boundaries the edit count and per-line counts momentarily DROP (e.g. 3→2→3),
            // which makes the diff body shrink-then-regrow every few chars and drags the
            // page scroll with it ("glitches out"). Since the source JSON only grows, latch
            // the parse monotonically — never accept fewer edits or shorter strings than we
            // already showed — so the rendered diff only ever grows.
            const parsed = StreamingMessageProcessor._partialEditArgs(data.arguments);
            block.metadata._editParse = StreamingMessageProcessor._mergeEditArgs(block.metadata._editParse, parsed);
            if (block.metadata._editParse) block.metadata.arguments = block.metadata._editParse;
            block.content = `__edit__|args:${(data.arguments || '').length}`;
        } else if (block.metadata.toolName === 'write_file') {
            // Stream the file contents into the file view as the model writes them: pull a
            // best-effort { path, content } out of the partial JSON (content may be the
            // unterminated trailing value). Bump content so updateLiveRendering fires.
            const parsed = StreamingMessageProcessor._partialWriteArgs(data.arguments);
            if (parsed) block.metadata.arguments = parsed;
            block.content = `__write__|args:${(data.arguments || '').length}`;
        } else if (block.metadata.toolName === 'read_file') {
            // read_file args are tiny (path + optional range); just surface the path so the
            // header filename shows while it runs. Content arrives in the result.
            // (block.metadata.arguments was set to the raw partial string above; replace
            // with a parsed object so the build/update functions can read .path safely.)
            const parsed = StreamingMessageProcessor._partialWriteArgs(data.arguments);
            if (parsed && parsed.path) block.metadata.arguments = { path: parsed.path };
            block.content = `__read__|args:${(data.arguments || '').length}`;
        } else {
            block.content = `[${data.name}]:\nArguments: ${data.arguments}\nResult: Executing...`;
        }
    }

    // Extract the command value from a partial/streaming JSON args string, tolerating
    // an unterminated string or a dangling escape mid-stream.
    static _partialShellCommand(argsStr) {
        if (typeof argsStr !== 'string') return '';
        const m = argsStr.match(/"command"\s*:\s*"((?:[^"\\]|\\.)*)/);
        if (!m) return '';
        for (const candidate of [m[1], m[1].replace(/\\+$/, '')]) {
            try { return JSON.parse('"' + candidate + '"'); } catch (e) { /* keep trying */ }
        }
        return m[1];
    }

    // Best-effort extraction of { path, edits:[{old_string,new_string}] } from a
    // partial/streaming JSON args string, so edit_file can render a LIVE diff as the
    // model types it (mirrors _partialShellCommand). The trailing value may be
    // unterminated; earlier values are complete. Tolerates a dangling escape.
    static _partialEditArgs(argsStr) {
        if (typeof argsStr !== 'string' || !argsStr) return null;
        const decode = (body) => {
            for (const c of [body, body.replace(/\\+$/, '')]) {
                try { return JSON.parse('"' + c + '"'); } catch (e) { /* try next */ }
            }
            return body;
        };
        // A JSON string body: non-quote/backslash chars or escape pairs, stopping at
        // the first UNescaped quote (or end of input for the streaming tail).
        const STR = '((?:[^"\\\\]|\\\\.)*)';

        // Only take the path once it's COMPLETE (trailing quote present). A partial
        // path would make the header's filename flicker through path segments as it
        // streams (src → app → foo → foo.js); empty-until-done avoids that.
        let path = '';
        const pm = argsStr.match(new RegExp('"path"\\s*:\\s*"' + STR + '"'));
        if (pm) path = decode(pm[1]);

        // Collect old_string/new_string values in document order: all complete ones,
        // then any unterminated trailing one.
        const pairs = [];
        const complete = new RegExp('"(old_string|new_string)"\\s*:\\s*"' + STR + '"', 'g');
        let m, lastIndex = 0;
        while ((m = complete.exec(argsStr)) !== null) {
            pairs.push({ key: m[1], val: decode(m[2]) });
            lastIndex = complete.lastIndex;
        }
        const tail = argsStr.slice(lastIndex);
        const tm = tail.match(new RegExp('"(old_string|new_string)"\\s*:\\s*"' + STR + '$'));
        if (tm) pairs.push({ key: tm[1], val: decode(tm[2]) });

        // Assemble edits: an old_string opens a new edit; new_string fills the current.
        const edits = [];
        let cur = null;
        for (const p of pairs) {
            if (p.key === 'old_string') {
                if (cur) edits.push(cur);
                cur = { old_string: p.val, new_string: '' };
            } else {
                if (!cur) cur = { old_string: '', new_string: '' };
                cur.new_string = p.val;
            }
        }
        if (cur) edits.push(cur);
        return { path, edits };
    }

    // Monotonic latch for the streaming edit parse. The source JSON only grows, so the
    // true edit count and each old_/new_string only grow until complete; any DROP in the
    // raw parse is a transient boundary misparse. Merge prev+next by keeping, per slot,
    // the longer string and the larger edit list — so the rendered diff never shrinks.
    static _mergeEditArgs(prev, next) {
        if (!prev) return next;
        if (!next) return prev;
        const path = next.path || prev.path || '';
        const pe = prev.edits || [], ne = next.edits || [];
        const len = Math.max(pe.length, ne.length);
        const edits = [];
        for (let i = 0; i < len; i++) {
            const a = pe[i], b = ne[i];
            if (!a) { edits.push(b); continue; }
            if (!b) { edits.push(a); continue; }
            const ao = a.old_string || '', bo = b.old_string || '';
            const an = a.new_string || '', bn = b.new_string || '';
            edits.push({
                old_string: bo.length >= ao.length ? bo : ao,
                new_string: bn.length >= an.length ? bn : an
            });
        }
        return { path, edits };
    }

    // Best-effort { path, content } from a partial/streaming write_file args string, so
    // the file view can render content LIVE as the model writes it (mirrors the others).
    // path is taken only when complete (trailing quote) to avoid header flicker; content
    // is taken complete if closed, else as the unterminated streaming tail.
    static _partialWriteArgs(argsStr) {
        if (typeof argsStr !== 'string' || !argsStr) return null;
        const decode = (body) => {
            for (const c of [body, body.replace(/\\+$/, '')]) {
                try { return JSON.parse('"' + c + '"'); } catch (e) { /* try next */ }
            }
            return body;
        };
        const STR = '((?:[^"\\\\]|\\\\.)*)';
        let path = '';
        const pm = argsStr.match(new RegExp('"path"\\s*:\\s*"' + STR + '"'));
        if (pm) path = decode(pm[1]);
        let content = '';
        const cm = argsStr.match(new RegExp('"content"\\s*:\\s*"' + STR + '"'));
        if (cm) content = decode(cm[1]);
        else {
            const tm = argsStr.match(new RegExp('"content"\\s*:\\s*"' + STR + '$'));
            if (tm) content = decode(tm[1]);
        }
        return { path, content };
    }

    _onToolExecutionStart(data) {
        let block = this._findToolBlock(data.id);
        // Defensive: if no tool_call_detected preceded this (e.g. some adapters),
        // create the block so shell chunks have somewhere to land.
        if (!block) {
            block = new Block({
                type: 'tool',
                content: `[${data.name}]:`,
                metadata: { toolName: data.name, id: data.id, status: 'executing' }
            });
            this._toolBlocks.set(data.id, block);
            this._blockSequence.push({ type: 'tool', id: data.id, ref: block });
        }
        block.metadata.status = 'executing';
        block.metadata.arguments = data.arguments;

        if (data.name === 'shell_run') {
            block.metadata.isShellConsole = true;
            block.metadata.command = data.arguments && data.arguments.command;
            block.metadata.shellStatus = 'running';
            if (block.metadata.shellOutput === undefined) block.metadata.shellOutput = '';
            block.content = `__shell__|status:running|len:${block.metadata.shellOutput.length}`;
        } else {
            block.content = `[${data.name}]:\nArguments: ${JSON.stringify(data.arguments, null, 2)}\nResult: Executing...`;
        }
    }

    _onShellOutputChunk(data) {
        const block = this._findToolBlock(data.id);
        if (!block) return;
        block.metadata.isShellConsole = true;
        let out = (block.metadata.shellOutput || '') + (data.chunk || '');
        const max = StreamingMessageProcessor.SHELL_CONSOLE_MAX;
        if (out.length > max) out = out.slice(out.length - max);
        block.metadata.shellOutput = out;
        block.metadata.shellStatus = 'running';
        // Bump content so the live-render diff fires and the console body updates.
        block.content = `__shell__|status:running|len:${out.length}`;
    }

    // Find the tool block currently tracking a given background job (by
    // metadata.jobId, set in _onToolExecutionComplete's background branch).
    _findToolBlockByJobId(jobId) {
        for (const block of this._toolBlocks.values()) {
            if (block.metadata && block.metadata.jobId === jobId) return block;
        }
        return null;
    }

    // Apply one event from a background job's own SSE stream (/api/jobs/:id/events)
    // to its tracking block. Mirrors _onShellOutputChunk / the done branch of
    // _onToolExecutionComplete so the same shell-console renderer handles both
    // sources identically. jobEvent is one of the registry's raw event shapes:
    // { type: 'chunk', stream, text } | { type: 'job_finished', status, ... }.
    handleJobEvent(jobId, jobEvent) {
        const block = this._findToolBlockByJobId(jobId);
        if (!block || !jobEvent) return;

        if (jobEvent.type === 'chunk') {
            let out = (block.metadata.shellOutput || '') + (jobEvent.text || '');
            const max = StreamingMessageProcessor.SHELL_CONSOLE_MAX;
            if (out.length > max) out = out.slice(out.length - max);
            block.metadata.shellOutput = out;
            block.metadata.shellStatus = 'running';
            block.content = `__shell__|status:running|job:${jobId}|len:${out.length}`;
            return;
        }

        if (jobEvent.type === 'job_finished') {
            const exitCode = (jobEvent.exit_code !== undefined) ? jobEvent.exit_code : null;
            block.metadata.shellExitCode = exitCode;
            block.metadata.shellSuccess = jobEvent.status === 'exited' && (exitCode === 0 || exitCode === null);
            block.metadata.shellResult = { success: block.metadata.shellSuccess, exit_code: exitCode, job_id: jobId, job_status: jobEvent.status };
            block.metadata.shellTruncated = false;
            block.metadata.shellError = jobEvent.status === 'error' ? (jobEvent.error || 'Job errored') : (jobEvent.status === 'killed' ? 'Killed' : null);
            block.metadata.shellStatus = 'done';
            block.metadata.shellDoneAt = this._live ? Date.now() : 0;
            block.metadata.status = jobEvent.status === 'exited' ? 'success' : 'error';
            block.content = `__shell__|status:done|job:${jobId}|exit:${exitCode}|len:${(block.metadata.shellOutput || '').length}`;
        }
    }

    _onToolExecutionComplete(data) {
        const block = this._findToolBlock(data.id);
        if (!block) return;

        // Keep the raw result/error on metadata so getToolMessages() can reconstruct
        // the tool-role message (the debug panel's source for tool results) on the
        // live path, matching what the DB stores for the reload path.
        block.metadata.result = data.status === 'success' ? (data.result ?? null) : null;
        block.metadata.error = data.status === 'success' ? null : (data.error ?? null);

        // edit_file diff uses the same auto-collapse grace period as the shell console;
        // stamp when it finished (live → now, reload → 0 = collapse immediately).
        if (block.metadata.toolName === 'edit_file') {
            block.metadata.editDoneAt = this._live ? Date.now() : 0;
        }
        // read_file / write_file file view share the same auto-collapse grace stamp.
        if (block.metadata.toolName === 'read_file' || block.metadata.toolName === 'write_file') {
            block.metadata.fileDoneAt = this._live ? Date.now() : 0;
        }

        // Shell consoles keep the terminal view instead of an Arguments/Result
        // dropdown. On reload there were no live chunks, so seed the console body
        // from the stored result output here.
        if (block.metadata.isShellConsole || data.name === 'shell_run') {
            block.metadata.isShellConsole = true;
            const result = (data.status === 'success' && data.result) ? data.result : (data.result || {});

            // Background mode (shell_run background:true): the tool call itself
            // already returned (this IS tool_execution_complete), but the actual
            // process keeps running. Don't mark the console done — mark it
            // running and hand back the job_id so the live path (turnRequest.js)
            // can subscribe to that job's own SSE stream for further updates.
            // Reload never hits this: a finished/killed job's LAST state is what
            // got persisted into the tool result, so on reload result.job_id is
            // still present but there is nothing live to subscribe to — the
            // caller only subscribes when this._live is true.
            if (result && result.job_id) {
                block.metadata.jobId = result.job_id;
                block.metadata.shellStatus = 'running';
                block.metadata.command = block.metadata.command || (block.metadata.arguments && block.metadata.arguments.command);
                block.metadata.status = data.status;
                block.content = `__shell__|status:running|job:${result.job_id}|len:${(block.metadata.shellOutput || '').length}`;
                return;
            }

            if (!block.metadata.shellOutput) {
                block.metadata.shellOutput = (result && typeof result.output === 'string') ? result.output : '';
            }
            block.metadata.shellExitCode = (result && result.exit_code !== undefined) ? result.exit_code : null;
            block.metadata.shellSuccess = data.status === 'success' && (!result || result.success !== false);
            block.metadata.shellResult = result || null; // full result object for the raw JSON view
            block.metadata.shellTruncated = !!(result && result.truncated);
            block.metadata.shellError = (result && result.error) || (data.status !== 'success' ? data.error : null);
            block.metadata.shellStatus = 'done';
            // Live finishes linger before auto-collapsing (grace period to read the
            // output); reloads collapse immediately (shellDoneAt = 0 → no delay).
            block.metadata.shellDoneAt = this._live ? Date.now() : 0;
            block.metadata.command = block.metadata.command || (block.metadata.arguments && block.metadata.arguments.command);
            block.metadata.status = data.status;
            block.content = `__shell__|status:done|exit:${block.metadata.shellExitCode}|len:${(block.metadata.shellOutput || '').length}`;
            return;
        }

        {
            let resultContent;
            if (data.status === 'success') {
                const result = data.result;
                if (result && result.content) {
                    resultContent = JSON.stringify({
                        success: result.success,
                        content: result.content,
                        isError: result.isError === false ? false : !!result.isError
                    }, null, 2);
                } else {
                    resultContent = JSON.stringify(result, null, 2);
                }
            } else {
                resultContent = `ERROR: ${data.error}`;
            }
            block.content = `[${data.name}]:\nArguments: ${JSON.stringify(block.metadata.arguments || {}, null, 2)}\nResult: ${resultContent}`;
            block.metadata.status = data.status;
            block.metadata.execution_time_ms = data.execution_time_ms;
        }
    }

    // Finalize the response with data from the done event
    finalize(eventData) {
        // Store final content and reasoning blocks from done event if available
        if (eventData) {
            this._finalContent = eventData.content || this._chatContent;
            this._finalReasoningBlocks = eventData.reasoningBlocks || this._reasoningBlocks;
        }

        // Finish any remaining active reasoning block
        if (this._activeReasoningBlock) {
            this._activeReasoningBlock.isComplete = true;
            this._activeReasoningBlock.thinkingDoneAt = this._live ? Date.now() : 0;
            this._activeReasoningBlock = null;
        }
    }

    // ===== GETTERS FOR RENDERING =====

    // Tool-role messages reconstructed from this turn's tool blocks, shaped like the
    // DB's tool messages ({ role, tool_call_id, tool_name, content }). Lets the live
    // debug panel read tool results from the same single source the reload path uses.
    getToolMessages() {
        const msgs = [];
        for (const item of this._blockSequence) {
            if (item.type !== 'tool') continue;
            const md = (item.ref && item.ref.metadata) || {};
            if (!md.id) continue;
            const content = md.status === 'success'
                ? JSON.stringify(md.result ?? null)
                : JSON.stringify({ error: md.error ?? 'error' });
            msgs.push({ role: 'tool', tool_call_id: md.id, tool_name: md.toolName, content });
        }
        return msgs;
    }

    getBlocks() {
        const blocks = [];

        for (const item of this._blockSequence) {
            if (item.type === 'thinking') {
                blocks.push(item.ref);
            } else if (item.type === 'tool') {
                blocks.push(item.ref);
            } else if (item.type === 'image') {
                blocks.push(item.ref);
            } else if (item.type === 'system' && item.content.trim()) {
                blocks.push(new Block({ type: 'system', content: item.content, metadata: {} }));
            } else if (item.type === 'chat' && item.content.trim()) {
                this._splitIntoBlocks(item.content, blocks);
            }
        }

        return blocks;
    }

    _splitIntoBlocks(content, blocks) {
        const regex = /```(\w*)\r?\n?/g;
        let lastIndex = 0;
        let match;

        while ((match = regex.exec(content)) !== null) {
            const textBefore = content.slice(lastIndex, match.index);
            if (textBefore.trim()) {
                blocks.push(new Block({ type: 'chat', content: textBefore, metadata: {} }));
            }

            const lang = match[1];
            const rest = content.slice(match.index + match[0].length);

            const closeMatch = rest.match(/\n```/) || rest.match(/```/);
            if (closeMatch) {
                const codeContent = rest.slice(0, closeMatch.index);
                blocks.push(new Block({
                    type: 'codeblock', content: codeContent,
                    metadata: { language: lang, isStreaming: false }
                }));
                lastIndex = match.index + match[0].length + closeMatch.index + 4;
                regex.lastIndex = lastIndex;
            } else {
                blocks.push(new Block({
                    type: 'codeblock', content: rest,
                    metadata: { language: lang, isStreaming: true }
                }));
                return;
            }
        }

        const remaining = content.slice(lastIndex);
        if (remaining.trim()) {
            blocks.push(new Block({ type: 'chat', content: remaining, metadata: {} }));
        }
    }

    getRawContent() {
        return this._finalContent !== null ? this._finalContent : this._chatContent;
    }

    getDisplayContent() {
        return this.getRawContent();
    }

    getReasoningBlocks() {
        const blocks = [];
        for (const blockRef of this._reasoningBlocks.values()) {
            blocks.push(blockRef);
        }
        return this._finalReasoningBlocks || blocks;
    }

    getState() {
        return {
            reasoningBlocks: Array.from(this._reasoningBlocks.values()),
            chatContent: this._chatContent,
            toolBlocks: Array.from(this._toolBlocks.values()),
            activeReasoningBlock: this._activeReasoningBlock,
            blockSequence: this._blockSequence
        };
    }

    _onImageContent(data) {
        if (!data || !data.imageData) return;
        const imageBlock = new Block({
            type: 'image',
            content: '',
            metadata: { imageData: data.imageData, mimeType: data.mimeType || 'image/png' }
        });
        this._blockSequence.push({ type: 'image', ref: imageBlock });
    }
}

// Export for use in browser context
if (typeof module !== 'undefined' && module.exports) {
    module.exports = StreamingMessageProcessor;
}
