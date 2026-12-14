const { killTree, OWN_GROUP } = require('../utils/processTree');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { log } = require('../utils/logger');
const { getUserdataPath } = require('../utils/pathUtils');
const shellService = require('./shellService');

const CONFIG_FILE = 'simple_tools_config.json';

// Output size cap, user-configurable (in KB) via output_limit_kb in the config.
// read_file refuses over the cap; shell_run keeps the last (cap - 1KB) chars and
// prepends a notice (1KB headroom leaves room for the notice line). 1KB = 1000
// chars here, matching the historical 99_000 = 99KB. Min 2KB so shell stays >=1KB.
const DEFAULT_OUTPUT_LIMIT_KB = 99;
const MIN_OUTPUT_LIMIT_KB = 2;
const KB = 1000;
const SHELL_TRUNCATE_NOTICE = 'NOTICE: Output was too long and was truncated to the most recent lines (this is not an error) — earlier content was omitted.\n';

// Resolve the configured limit in KB, clamped to the minimum; falls back to the
// default for missing/invalid values. read cap = limitKb * KB; shell cap is 1KB
// less to leave room for the truncation notice.
function getLimitKb(config) {
    const v = Number(config && config.output_limit_kb);
    if (!Number.isFinite(v)) return DEFAULT_OUTPUT_LIMIT_KB;
    return Math.max(MIN_OUTPUT_LIMIT_KB, Math.floor(v));
}

function getConfigPath() {
    return getUserdataPath(CONFIG_FILE);
}

const DEFAULT_CONFIG = {
    read_file: true,
    write_file: true,
    edit_file: true,
    shell_run: true,
    view_image: true,
    output_limit_kb: DEFAULT_OUTPUT_LIMIT_KB
};

function loadConfig() {
    try {
        const configPath = getConfigPath();
        if (fs.existsSync(configPath)) {
            const data = fs.readFileSync(configPath, 'utf8');
            return { ...DEFAULT_CONFIG, ...JSON.parse(data) };
        }
    } catch (error) {
        log('[SIMPLETOOLS] Config load error:', error.message);
    }
    const config = { ...DEFAULT_CONFIG };
    saveConfig(config);
    return config;
}

function saveConfig(config) {
    try {
        const configPath = getConfigPath();
        const dir = path.dirname(configPath);
        if (!fs.existsSync(dir)) {
            fs.mkdirSync(dir, { recursive: true });
        }
        fs.writeFileSync(configPath, JSON.stringify(config, null, 2), 'utf8');
        log('[SIMPLETOOLS] Config saved');
        return { success: true };
    } catch (error) {
        log('[SIMPLETOOLS] Config save error:', error.message);
        return { error: error.message };
    }
}

function isToolEnabled(toolName, config) {
    const key = toolName.replace(/-/g, '_');
    return config[key] === true;
}

function indent(text, prefix) {
    return prefix + text.replace(/\n/g, '\n' + prefix);
}

// Normalize mixed line endings (CRLF, CR) to LF for matching.
// Inverses: detect CRLF dominance, and re-apply CRLF on write.
function normalizeLineEndings(text) {
    return text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}
function hasCrlf(text) {
    return /\r\n/.test(text);
}
function toCrlf(text) {
    return text.replace(/\n/g, '\r\n');
}

// When old_string is not found, find the longest prefix that does exist in the
// (normalized) file content and report exactly where the model's text diverges.
// Returns null if even 10 characters don't match anywhere.
function diagnoseEditFailure(working, oldString) {
    const maxLookup = Math.min(oldString.length, 300);
    const minLookup = Math.min(10, maxLookup);
    for (let len = maxLookup; len >= minLookup; len--) {
        const prefix = oldString.substring(0, len);
        const idx = working.indexOf(prefix);
        if (idx !== -1) {
            const oldNext = oldString.substring(len, Math.min(len + 80, oldString.length));
            const fileNext = working.substring(idx + len, idx + len + 80);
            if (oldNext !== fileNext) {
                return { matchLen: len, oldNext, fileNext };
            }
        }
    }
    return null;
}

// Description templates. Placeholders are filled at request time from the OS
// (os_name, example_path) and the detected shell (shell_name, shell_syntax).
// File tools use Node fs and don't touch the shell, so they only mention the OS
// and a native example path. Only shell_run names the shell and its syntax.
const READ_FILE_TPL = "Read the contents of a file at the given path. You'll use this the most to read content.\nYou are on {os_name}.\nFile path example: {example_path}\nOptional: start_line and end_line to read a specific line range. If you provide either, you must provide both — providing only one is an error. Use \"EOF\" as end_line to read from start_line to the end of the file.\nOutput is capped at {read_cap_kb}KB; if a file exceeds that, read a portion with start_line/end_line.\nRequired: path.";
const WRITE_FILE_TPL = 'Create or overwrite a file at the given path with the specified content.\nYou are on {os_name}.\nFile path example: {example_path}\nRequired: path, content.\nEmit the path argument before the content argument so the UI can syntax-highlight the file while it is being written.';
const EDIT_FILE_TPL = 'This is the primary tool for modifying files — prefer it over shell commands (sed, awk, Set-Content, etc.) for any edit.\nApplies one or more find/replace edits to a file. Provide an "edits" array; each edit has old_string (the text to find) and new_string (the replacement).\nEdits apply in order, each operating on the result of the previous one. Either all edits apply or none do — if any old_string is not found, nothing is written and the error describes where the match failed.\nCRLF and LF line endings are treated as equivalent — you can use \\n in old_string even on Windows files.\nYou are on {os_name}.\nFile path example: {example_path}\nRequired: path, edits.\nEmit the path argument before the edits argument so the UI can show the file being edited while the diff streams.';
const SHELL_RUN_TPL = 'Run a {shell_name} command and return its output. This tool should be used for non-file operations, use read_file, write_file, and edit_file for those operations. Use for: executing commands, scripts, build tools, git operations.\nYou are on {os_name} using {shell_name}.\n{shell_syntax}\nKeep output focused to avoid unnecessary context usage. When a command may be verbose, use its filtering, limiting, or summary options where practical (for example, targeted tests, focused searches, summary output, or limited logs), but do not filter away errors or information needed to verify the result.\nConsecutive exactly repeated lines or multi-line blocks may be losslessly compacted between markers that state the copy and line counts. Output is capped at {shell_cap_kb}KB; if exceeded, the top is truncated and only the last lines are returned.\nCommands are killed after {shell_timeout_sec}s by default; pass timeout_sec to override for a single call. Required: command.\nFor a command that should keep running beyond this one call (a dev server, a build watch, a long test suite), pass background:true instead of a long timeout_sec — it returns immediately with a job_id and keeps running; use job_list/job_output/job_kill to check on it or stop it later.';

// OS display names keyed by process.platform.
const OS_NAMES = {
    win32: 'Windows',
    linux: 'Linux',
    darwin: 'macOS'
};

// Build an OS-appropriate example file path from the real home directory of the
// machine running this. File tools use Node fs, which speaks the native OS path
// format regardless of which shell is selected, so the example must come from
// the OS, not the shell. On Windows we use forward slashes (e.g. C:/Users/...),
// which work in both Node fs and Git Bash, avoiding the POSIX-path trap.
function getOsValues() {
    const osName = OS_NAMES[process.platform] || 'Linux';
    let home = os.homedir() || (process.platform === 'win32' ? 'C:\\Users\\user' : '/home/user');
    if (process.platform === 'win32') {
        home = home.replace(/\\/g, '/');
    }
    const examplePath = `${home}/file.txt`;
    return { osName, examplePath };
}

// Shell-derived template values. Keyed by the binary basename returned from
// shellService.getPreferredShell(). These decide the shell display name and the
// command syntax used only by shell_run.
const SHELL_TEMPLATES = {
    bash: { shellName: 'bash', shellSyntax: 'Use && to chain commands. Use double quotes for paths with spaces.' },
    sh: { shellName: 'sh', shellSyntax: 'Use && to chain commands. Use double quotes for paths with spaces.' },
    zsh: { shellName: 'zsh', shellSyntax: 'Use && to chain commands. Use double quotes for paths with spaces.' },
    ksh: { shellName: 'ksh', shellSyntax: 'Use && to chain commands. Use double quotes for paths with spaces.' },
    dash: { shellName: 'dash', shellSyntax: 'Use && to chain commands. Use double quotes for paths with spaces.' },
    pwsh: { shellName: 'PowerShell 7+', shellSyntax: 'Use && to chain commands. Use & "path with spaces\\script.ps1" for executables with spaces.' },
    powershell: { shellName: 'PowerShell 5.1', shellSyntax: 'Use ; to chain commands. Use & "path with spaces\\script.ps1" for executables with spaces.' },
    cmd: { shellName: 'cmd.exe', shellSyntax: 'Use && to chain commands. Use double quotes for paths with spaces. Use %VAR% for environment variables.' }
};

// Resolve shell template values for a shell binary name, falling back to cmd on
// Windows / sh on Unix when the name is unknown.
function getShellValues(shellName) {
    if (SHELL_TEMPLATES[shellName]) return SHELL_TEMPLATES[shellName];
    return process.platform === 'win32' ? SHELL_TEMPLATES.cmd : SHELL_TEMPLATES.sh;
}

function fillTemplate(tpl, shellName, limitKb, timeoutSec) {
    const os = getOsValues();
    const shell = getShellValues(shellName);
    return tpl
        .replaceAll('{os_name}', os.osName)
        .replaceAll('{example_path}', os.examplePath)
        .replaceAll('{shell_name}', shell.shellName)
        .replaceAll('{shell_syntax}', shell.shellSyntax)
        .replaceAll('{read_cap_kb}', String(limitKb))
        .replaceAll('{shell_cap_kb}', String(limitKb - 1))
        .replaceAll('{shell_timeout_sec}', String(timeoutSec));
}

function getToolDefinitions(shellInfo, config, defaultTimeoutSec = 360) {
    const shellName = shellInfo && shellInfo.name ? shellInfo.name : 'cmd';
    const limitKb = getLimitKb(config);
    return [
        {
            name: 'read_file',
            description: fillTemplate(READ_FILE_TPL, shellName, limitKb),
            input_schema: {
                type: 'object',
                properties: {
                    path: { type: 'string', description: 'File path to read (absolute or relative)' },
                    start_line: { type: 'integer', description: 'Optional 1-based first line to read. Required to read files larger than the size cap. If provided, end_line must also be provided.' },
                    end_line: { type: ['integer', 'string'], description: '1-based last line to read (inclusive), or "EOF" to read to the end of the file. Must be provided together with start_line.' }
                },
                required: ['path'],
                additionalProperties: false
            }
        },
        {
            name: 'write_file',
            description: fillTemplate(WRITE_FILE_TPL, shellName, limitKb),
            input_schema: {
                type: 'object',
                properties: {
                    path: { type: 'string', description: 'File path to write (absolute or relative)' },
                    content: { type: 'string', description: 'Content to write to the file' }
                },
                required: ['path', 'content'],
                additionalProperties: false
            }
        },
        {
            name: 'edit_file',
            description: fillTemplate(EDIT_FILE_TPL, shellName, limitKb),
            input_schema: {
                type: 'object',
                properties: {
                    path: { type: 'string', description: 'File path to edit (absolute or relative)' },
                    edits: {
                        type: 'array',
                        description: 'Edits to apply in order. Each replaces the first occurrence of old_string (in the file as modified by preceding edits) with new_string.',
                        items: {
                            type: 'object',
                            properties: {
                                old_string: { type: 'string', description: 'Exact text to find, including whitespace and newlines' },
                                new_string: { type: 'string', description: 'Replacement text' }
                            },
                            required: ['old_string', 'new_string'],
                            additionalProperties: false
                        }
                    }
                },
                required: ['path', 'edits'],
                additionalProperties: false
            }
        },
        {
            name: 'shell_run',
            description: fillTemplate(SHELL_RUN_TPL, shellName, limitKb, defaultTimeoutSec),
            input_schema: {
                type: 'object',
                properties: {
                    command: { type: 'string', description: 'Shell command to execute' },
                    timeout_sec: { type: 'integer', description: `Optional. Override the default ${defaultTimeoutSec}s timeout for this command.` },
                    background: { type: 'boolean', description: 'Optional. Run the command in the background: returns immediately with a job_id instead of blocking for completion. No timeout applies in this mode. Use job_list/job_output/job_kill to manage it afterward.' }
                },
                required: ['command'],
                additionalProperties: false
            }
        },
        {
            name: 'view_image',
            description: fillTemplate('View an image file on disk. Reads the file and returns it as a visible image in the conversation — both you (the model) and the user will see it rendered inline. Supports PNG, JPEG, GIF, WebP, BMP. Use this to inspect screenshots, captured frames, UI mockups, or any image file.\nYou are on {os_name}.\nFile path example: {example_path}\nRequired: path.', shellName, limitKb),
            input_schema: {
                type: 'object',
                properties: {
                    path: { type: 'string', description: 'Path to the image file (absolute or relative)' }
                },
                required: ['path'],
                additionalProperties: false
            }
        }
    ];
}

async function executeSimpleTool(toolName, args, opts = {}) {
    const config = loadConfig();
    if (!isToolEnabled(toolName, config)) {
        throw new Error(`SimpleTool '${toolName}' is disabled. Enable it in Settings > Tools.`);
    }

    const limitKb = getLimitKb(config);
    const readCap = limitKb * KB;
    const shellCap = (limitKb - 1) * KB;

    switch (toolName) {
        case 'read_file':
            return doReadFile(args, readCap, opts.cwd);
        case 'write_file':
            return doWriteFile(args, opts.cwd);
        case 'edit_file':
            return doEdit(args, opts.cwd);
        case 'shell_run':
            return doShellRun(args, opts, shellCap);
        case 'view_image':
            return doViewImage(args, opts.cwd);
        default:
            throw new Error(`Unknown SimpleTool: ${toolName}`);
    }
}

async function doReadFile(args, readCap = DEFAULT_OUTPUT_LIMIT_KB * KB, cwd) {
    const filePath = args?.path;
    if (!filePath) {
        throw new Error('Missing required field: path');
    }
    const resolvedPath = (cwd && !path.isAbsolute(filePath))
        ? path.resolve(cwd, filePath)
        : filePath;

    const rawStartLine = args?.start_line;
    const rawEndLine = args?.end_line;

    // Coerce numeric strings to integers — models sometimes send line numbers
    // as strings (e.g. "80" instead of 80). "EOF" is preserved as a string.
    const coerceLine = (v) => {
        if (typeof v === 'string') {
            const upper = v.toUpperCase();
            if (upper === 'EOF') return 'EOF';
            const num = Number(v);
            if (Number.isInteger(num)) return num;
        }
        return v;
    };

    const startLine = coerceLine(rawStartLine);
    const endLine = coerceLine(rawEndLine);
    const hasStart = startLine !== undefined && startLine !== null;
    const hasEnd = endLine !== undefined && endLine !== null;

    // start_line and end_line must be used together: both or neither.
    // Silently defaulting end_line to start_line (reading one line) was
    // confusing — the model expects a chunk, not a single line.
    if (hasStart !== hasEnd) {
        const provided = hasStart ? 'start_line' : 'end_line';
        const missing = hasStart ? 'end_line' : 'start_line';
        throw new Error(
            `start_line and end_line must be provided together. You provided only ${provided} but not ${missing}. ` +
            `Either provide both (use "EOF" as end_line to read to the end of the file) ` +
            `or provide neither to read the whole file.`
        );
    }

    const hasRange = hasStart && hasEnd;

    let content;
    try {
        content = fs.readFileSync(resolvedPath, 'utf8');
    } catch (error) {
        if (error.code === 'ENOENT') {
            throw new Error(`Cannot read '${resolvedPath}': file not found (${error.message})`);
        }
        if (error.code === 'EACCES') {
            throw new Error(`Cannot read '${resolvedPath}': permission denied (${error.message})`);
        }
        if (error.code === 'EISDIR') {
            throw new Error(`Cannot read '${resolvedPath}': is a directory`);
        }
        throw new Error(`Cannot read '${resolvedPath}': I/O error (${error.message})`);
    }

    const totalLines = content.split('\n').length;

    // No range + too big: refuse instead of truncating, so the model is told the
    // file is large and pages it explicitly rather than silently losing content.
    if (!hasRange && content.length > readCap) {
        return {
            success: false,
            error: 'File too large',
            message: `File '${resolvedPath}' is ${content.length} characters (${totalLines} lines), which exceeds the ${readCap}-character limit. Read a portion with start_line/end_line (use "EOF" as end_line to read to the end of the file).`,
            total_size: content.length,
            line_count: totalLines
        };
    }

    // Resolve the slice to return.
    let outText = content;
    let firstLine = 1;
    if (hasRange) {
        if (!Number.isInteger(startLine) || startLine < 1) {
            throw new Error(`start_line must be a positive integer (1-based). Got: ${JSON.stringify(startLine)}`);
        }

        const lines = content.split('\n');
        const startIdx = startLine - 1;

        let endIdx;
        if (typeof endLine === 'string') {
            if (endLine.toUpperCase() === 'EOF') {
                endIdx = lines.length;
            } else {
                throw new Error(`end_line must be a positive integer (1-based) or "EOF". Got: ${JSON.stringify(endLine)}`);
            }
        } else {
            if (!Number.isInteger(endLine) || endLine < 1) {
                throw new Error(`end_line must be a positive integer (1-based) or "EOF". Got: ${JSON.stringify(endLine)}`);
            }
            if (endLine < startLine) {
                throw new Error(`end_line (${endLine}) must be greater than or equal to start_line (${startLine}).`);
            }
            endIdx = endLine;
        }

        const slice = lines.slice(startIdx, endIdx);
        outText = slice.join('\n');
        firstLine = startIdx + 1;
    }

    // Even a requested range can exceed the cap; refuse and ask for a smaller one.
    if (outText.length > readCap) {
        return {
            success: false,
            error: 'Selected range too large',
            message: `The requested range is ${outText.length} characters, which exceeds the ${readCap}-character limit. Request a smaller start_line/end_line range.`,
            total_size: content.length,
            line_count: totalLines
        };
    }

    const result = {
        success: true,
        content: outText,
        size: outText.length
    };
    if (hasRange) {
        result.start_line = firstLine;
        result.end_line = firstLine + outText.split('\n').length - 1;
        result.total_lines = totalLines;
    }
    return result;
}

async function doWriteFile(args, cwd) {
    const filePath = args?.path;
    if (!filePath) {
        throw new Error('Missing required field: path');
    }
    const resolvedPath = (cwd && !path.isAbsolute(filePath))
        ? path.resolve(cwd, filePath)
        : filePath;

    const content = args?.content;
    if (content === undefined || content === null) {
        throw new Error('Missing required field: content');
    }

    const contentStr = String(content);

    try {
        const dir = path.dirname(resolvedPath);
        if (dir && !fs.existsSync(dir)) {
            fs.mkdirSync(dir, { recursive: true });
        }
        fs.writeFileSync(resolvedPath, contentStr, 'utf8');
        return {
            success: true,
            path: resolvedPath,
            bytes_written: Buffer.byteLength(contentStr, 'utf8')
        };
    } catch (error) {
        throw new Error(`Failed to write file '${resolvedPath}': ${error.message}`);
    }
}

async function doEdit(args, cwd) {
    const filePath = args?.path;
    if (!filePath) {
        throw new Error('Missing required field: path');
    }
    const resolvedPath = (cwd && !path.isAbsolute(filePath))
        ? path.resolve(cwd, filePath)
        : filePath;

    const edits = args?.edits;
    if (!Array.isArray(edits) || edits.length === 0) {
        throw new Error('Missing required field: edits (must be a non-empty array of {old_string, new_string})');
    }

    let content;
    try {
        content = fs.readFileSync(resolvedPath, 'utf8');
    } catch (error) {
        const kind = error.code === 'ENOENT' ? 'file not found'
            : error.code === 'EACCES' ? 'permission denied'
            : error.code === 'EISDIR' ? 'is a directory'
            : 'I/O error';
        throw new Error(`Cannot read '${resolvedPath}': ${kind} (${error.message})`);
    }

    // Normalize the file content to LF for matching. Detect the original style so
    // the written result preserves the file's convention (CRLF vs LF).
    const useCrlf = hasCrlf(content);
    let working = normalizeLineEndings(content);

    // 1-based file line where each edit's old_string matched, in the content as it
    // existed when that edit applied (edit 2 sees edit 1's result). Lets the UI show
    // real file line numbers in the diff, not snippet-relative ones.
    const editLines = [];
    for (let i = 0; i < edits.length; i++) {
        const edit = edits[i] || {};
        const rawOld = edit.old_string;
        const rawNew = edit.new_string;
        const pos = `${i + 1} of ${edits.length}`;

        if (rawOld === undefined || rawOld === null) {
            throw new Error(`Edit ${pos}: old_string is required but was not provided. The file was not modified.`);
        }
        if (rawNew === undefined || rawNew === null) {
            throw new Error(`Edit ${pos}: new_string is required but was not provided. The file was not modified.`);
        }

        // Normalize line endings in both old and new strings so CRLF/LF mismatches
        // between the model and the file do not cause spurious failures.
        const oldString = normalizeLineEndings(String(rawOld));
        const newString = normalizeLineEndings(String(rawNew));

        const matchIndex = working.indexOf(oldString);
        if (matchIndex === -1) {
            const previewLines = rawOld.split('\n');
            const previewTrunc = previewLines.length > 6
                ? previewLines.slice(0, 3).join('\n') + `\n  … (${previewLines.length} lines total)`
                : rawOld;
            const against = i === 0 ? 'the original file' : `the file after edits 1–${i}`;

            const diagnosis = diagnoseEditFailure(working, oldString);
            let madlib = 'Read the file with read_file to see what is actually there. Line endings (CRLF/LF) are handled automatically.\n';
            if (diagnosis) {
                madlib =
                    `The first ${diagnosis.matchLen} characters matched the file. After that:\n` +
                    `  Your edit has:  ${JSON.stringify(diagnosis.oldNext)}\n` +
                    `  The file has:   ${JSON.stringify(diagnosis.fileNext)}`;
            } else {
                madlib = 'None of your old_string was found in the file. Are you editing the correct file?';
            }

            throw new Error(
                `Edit ${pos} failed: old_string not found in ${against}.\n\n` +
                `  Your text:\n${indent(previewTrunc, '    │ ')}\n\n` +
                `  ${madlib}\n` +
                `The file was not modified.`
            );
        }

        // Line number = how many newlines precede the match, + 1.
        editLines.push(working.slice(0, matchIndex).split('\n').length);
        working = working.slice(0, matchIndex) + newString + working.slice(matchIndex + oldString.length);
    }

    // Preserve the original file's line ending style.
    if (useCrlf) {
        working = toCrlf(working);
    }

    try {
        fs.writeFileSync(resolvedPath, working, 'utf8');
        return {
            success: true,
            path: resolvedPath,
            edits_applied: edits.length,
            edit_lines: editLines
        };
    } catch (error) {
        throw new Error(`Failed to write file '${resolvedPath}': ${error.message}`);
    }
}

// Bound candidate width so pathological output cannot turn block detection into
// unbounded quadratic work. This still covers long stack traces and log cycles.
const MAX_REPEATED_BLOCK_LINES = 100;
const MAX_REPEATED_BLOCK_COMPARISONS = 5_000_000;
const MAX_COMPACTION_LINES = 200_000;

function blocksEqual(lines, first, second, size, budget) {
    for (let offset = 0; offset < size; offset++) {
        if (budget.remaining-- <= 0) return null;
        if (lines[first + offset] !== lines[second + offset]) return false;
    }
    return true;
}

// Losslessly compact adjacent, exactly equal line sequences in the model-facing
// result. At each position, consider every block width up to the safety bound and
// choose the match with the greatest character savings. Explicit markers retain
// the copy count and block width; streamed chunks keep the command's raw output.
function compactRepeatedBlocks(text) {
    const unchanged = { output: text, protectedRanges: [] };
    if (!text) return unchanged;

    let lineCount = 1;
    for (let newline = text.indexOf('\n'); newline !== -1; newline = text.indexOf('\n', newline + 1)) {
        if (++lineCount > MAX_COMPACTION_LINES) return unchanged;
    }

    const endsWithNewline = text.endsWith('\n');
    const lines = text.split('\n');
    if (endsWithNewline) lines.pop();
    // A CR in this position belongs to a CRLF delimiter, not the line's content.
    // Treat CRLF and LF as equivalent while retaining the original text for output.
    // An unterminated final CR remains content (for example, a progress update).
    const lineIds = [];
    const idsByContent = new Map();
    for (let i = 0; i < lines.length; i++) {
        const terminatedByLf = endsWithNewline || i < lines.length - 1;
        const content = terminatedByLf && lines[i].endsWith('\r') ? lines[i].slice(0, -1) : lines[i];
        if (!idsByContent.has(content)) idsByContent.set(content, idsByContent.size);
        lineIds.push(idsByContent.get(content));
    }
    const lineLengthPrefix = [0];
    for (const line of lines) {
        lineLengthPrefix.push(lineLengthPrefix[lineLengthPrefix.length - 1] + line.length);
    }

    const budget = { remaining: MAX_REPEATED_BLOCK_COMPARISONS };
    const entries = [];
    for (let i = 0; i < lines.length;) {
        let best = null;
        const maxBlockSize = Math.min(MAX_REPEATED_BLOCK_LINES, Math.floor((lines.length - i) / 2));

        for (let blockSize = 1; blockSize <= maxBlockSize; blockSize++) {
            const firstRepeatMatches = blocksEqual(lineIds, i, i + blockSize, blockSize, budget);
            if (firstRepeatMatches === null) return unchanged;
            if (!firstRepeatMatches) continue;

            let copies = 2;
            while (i + ((copies + 1) * blockSize) <= lines.length) {
                const nextRepeatMatches = blocksEqual(
                    lineIds,
                    i,
                    i + (copies * blockSize),
                    blockSize,
                    budget
                );
                if (nextRepeatMatches === null) return unchanged;
                if (!nextRepeatMatches) break;
                copies++;
            }

            const consumedLines = copies * blockSize;
            const sourceLength = lineLengthPrefix[i + consumedLines] - lineLengthPrefix[i] + consumedLines - 1;
            const blockLength = lineLengthPrefix[i + blockSize] - lineLengthPrefix[i] + blockSize - 1;
            const header = `<<< repeated block: ${copies} copies, ${blockSize} ${blockSize === 1 ? 'line' : 'lines'} each >>>`;
            const replacementLength = header.length + 1 + blockLength + 1 + '<<< end repeated block >>>'.length;
            const savings = sourceLength - replacementLength;
            if (savings > 0 && (!best || savings > best.savings || (savings === best.savings && blockSize < best.blockSize))) {
                best = { blockSize, copies, savings, header };
            }
        }

        if (best) {
            entries.push({
                text: [
                    best.header,
                    ...lines.slice(i, i + best.blockSize),
                    '<<< end repeated block >>>'
                ].join('\n'),
                protected: true
            });
            i += best.blockSize * best.copies;
        } else {
            entries.push({ text: lines[i], protected: false });
            i++;
        }
    }

    let output = '';
    const protectedRanges = [];
    for (let i = 0; i < entries.length; i++) {
        if (i > 0) output += '\n';
        const start = output.length;
        output += entries[i].text;
        if (entries[i].protected) protectedRanges.push({ start, end: output.length });
    }
    if (endsWithNewline) output += '\n';
    return { output, protectedRanges };
}

// Shell output keeps the TAIL, not the head — for build logs, test runs, and
// stack traces the important content (errors, summaries, final result) is at the
// end. When truncated, trim to the next line boundary and prepend a notice so the
// model knows content above was dropped. Generated repeat blocks are atomic: if
// the cutoff intersects one, omit the whole block instead of orphaning its markers.
function truncateShellOutput(text, cap, protectedRanges = []) {
    if (text.length <= cap) {
        return { output: text, truncated: false };
    }
    let cutoff = text.length - cap;
    const nl = text.indexOf('\n', cutoff);
    if (nl !== -1) {
        cutoff = nl + 1;
    }
    const intersectedRange = protectedRanges.find(range => cutoff > range.start && cutoff < range.end);
    if (intersectedRange) {
        cutoff = intersectedRange.end;
        if (text[cutoff] === '\n') cutoff++;
    }
    return { output: SHELL_TRUNCATE_NOTICE + text.slice(cutoff), truncated: true };
}

function prepareShellOutput(rawText, totalLength, cap) {
    const compacted = compactRepeatedBlocks(rawText);
    let result = truncateShellOutput(compacted.output, cap, compacted.protectedRanges);
    const captureTruncated = (totalLength ?? rawText.length) > rawText.length;
    if (captureTruncated && !result.truncated) {
        result = { output: SHELL_TRUNCATE_NOTICE + result.output, truncated: true };
    }
    return result;
}

// Upper bound on bytes held in memory per stream. We only ever return the tail,
// so a rolling slice keeps memory bounded even for runaway output while preserving
// the most recent content. A separate counter tracks the true total length.
const SHELL_MAX_CAPTURE = 10 * 1024 * 1024;

// Run the command via async spawn (NOT spawnSync) so the Node event loop stays
// free while the command runs — streaming, steering, and other requests keep
// working. Resolves to a spawnSync-shaped result { stdout, stderr, status, error }.
// onChunk(streamName, text) is invoked for each stdout/stderr chunk as it arrives,
// which is what feeds the live console in the UI (the resolved result, separately,
// is the capped text the model sees — one source, two sinks).
function runShellAsync(shell, argv, options, onChunk, timeoutMs, signal) {
    return new Promise((resolve) => {
        let child;
        try {
            child = spawn(shell, argv, { ...options, ...OWN_GROUP });
        } catch (error) {
            resolve({ stdout: '', stdout_total: 0, stderr: '', stderr_total: 0, status: null, error });
            return;
        }

        let stdout = '';
        let stdoutTotal = 0;
        let stderr = '';
        let stderrTotal = 0;
        let spawnError = null;
        let timedOut = false;

        const append = (chunk, isOut) => {
            if (typeof onChunk === 'function') {
                try { onChunk(isOut ? 'stdout' : 'stderr', chunk); } catch (_) {}
            }
            if (isOut) {
                stdoutTotal += chunk.length;
                stdout += chunk;
                if (stdout.length > SHELL_MAX_CAPTURE) {
                    stdout = stdout.slice(stdout.length - SHELL_MAX_CAPTURE);
                }
            } else {
                stderrTotal += chunk.length;
                stderr += chunk;
                if (stderr.length > SHELL_MAX_CAPTURE) {
                    stderr = stderr.slice(stderr.length - SHELL_MAX_CAPTURE);
                }
            }
        };

        if (child.stdout) {
            child.stdout.setEncoding('utf8');
            child.stdout.on('data', (d) => append(d, true));
        }
        if (child.stderr) {
            child.stderr.setEncoding('utf8');
            child.stderr.on('data', (d) => append(d, false));
        }
        child.on('error', (err) => { spawnError = err; });

        let timer = null;
        if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
            timer = setTimeout(() => {
                timedOut = true;
                killTree(child);
            }, timeoutMs);
        }

        // Stop: kill the whole tree and stop waiting on its output pipes.
        const onStop = () => {
            killTree(child);
            child.stdout?.destroy();
            child.stderr?.destroy();
        };
        if (signal?.aborted) onStop();
        else signal?.addEventListener('abort', onStop, { once: true });

        child.on('close', (code) => {
            if (timer) clearTimeout(timer);
            signal?.removeEventListener('abort', onStop);
            resolve({ stdout, stdout_total: stdoutTotal, stderr, stderr_total: stderrTotal, status: code, error: spawnError, timedOut });
        });
    });
}

async function doShellRun(args, opts = {}, shellCap = (DEFAULT_OUTPUT_LIMIT_KB - 1) * KB) {
    const command = args?.command;
    if (!command) {
        throw new Error('Missing required field: command');
    }

    const shellInfo = opts.shellInfo || shellService.getPreferredShell('auto');
    const shellArgs = shellService.getShellArgs(shellInfo, command);
    // cwd is resolved per-chat by the caller (project dir / defaultCwd / home).
    // Never fall back to process.cwd() — it reflects how the app was launched,
    // not a meaningful working directory.
    const os = require('os');
    const cwd = opts.cwd || os.homedir();

    const defaultTimeoutSec = Number.isFinite(opts.defaultTimeoutSec) ? opts.defaultTimeoutSec : 360;
    const requestedTimeoutSec = Number(args?.timeout_sec);
    const timeoutSec = Number.isFinite(requestedTimeoutSec) && requestedTimeoutSec > 0 ? requestedTimeoutSec : defaultTimeoutSec;

    try {
        // spawn passes args as an array — no shell interpolation, no double-quoting
        // of the command by an outer shell. Async so it doesn't block the event loop.
        const result = await runShellAsync(shellArgs.shell, shellArgs.args, {
            windowsHide: true,
            cwd
        }, opts.onChunk, timeoutSec * 1000, opts.signal);

        const exitCode = result.status ?? 0;
        const failed = (result.status !== 0 || result.error) && !result.timedOut;
        const rawStdout = result.stdout || '';
        const preparedOutput = prepareShellOutput(rawStdout, result.stdout_total, shellCap);
        const rawStderr = result.stderr || '';
        const preparedError = (failed || result.timedOut) && rawStderr
            ? prepareShellOutput(rawStderr, result.stderr_total, shellCap)
            : { output: rawStderr, truncated: false };
        const timeoutError = `Command timed out after ${timeoutSec}s`
            + (preparedError.output ? `\n${preparedError.output}` : '');

        const base = {
            success: !failed && !result.timedOut,
            output: preparedOutput.output,
            exit_code: exitCode,
            error: result.timedOut ? timeoutError
                : failed ? (preparedError.output || (result.error ? result.error.message : 'Command failed'))
                : null
        };
        if (result.timedOut) base.timed_out = true;
        if (opts.signal?.aborted) {
            base.success = false;
            base.error = 'Stopped by user. The command was killed.';
        }
        if (preparedOutput.truncated) {
            base.truncated = true;
            base.total_output_size = result.stdout_total ?? rawStdout.length;
        }
        if (preparedError.truncated) {
            base.error_truncated = true;
            base.total_error_size = result.stderr_total ?? rawStderr.length;
        }
        return base;
    } catch (error) {
        return {
            success: false,
            output: '',
            exit_code: 1,
            error: error.message
        };
    }
}

// --- view_image ---

// Map file extensions to MIME types for common image formats.
const IMAGE_MIME_MAP = {
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.gif': 'image/gif',
    '.webp': 'image/webp',
    '.bmp': 'image/bmp',
    '.svg': 'image/svg+xml',
    '.ico': 'image/x-icon',
    '.tiff': 'image/tiff',
    '.tif': 'image/tiff'
};

// Max image size in bytes (10MB). Larger images are rejected to avoid blowing
// up context / memory.
const VIEW_IMAGE_MAX_BYTES = 10 * 1024 * 1024;

async function doViewImage(args, cwd) {
    const filePath = args?.path;
    if (!filePath) {
        throw new Error('Missing required field: path');
    }
    const resolvedPath = (cwd && !path.isAbsolute(filePath))
        ? path.resolve(cwd, filePath)
        : filePath;

    // Check file exists and is readable
    let stats;
    try {
        stats = fs.statSync(resolvedPath);
    } catch (error) {
        if (error.code === 'ENOENT') {
            throw new Error(`Cannot view image '${resolvedPath}': file not found`);
        }
        if (error.code === 'EACCES') {
            throw new Error(`Cannot view image '${resolvedPath}': permission denied`);
        }
        throw new Error(`Cannot view image '${resolvedPath}': ${error.message}`);
    }

    if (stats.isDirectory()) {
        throw new Error(`Cannot view image '${resolvedPath}': is a directory`);
    }

    if (stats.size > VIEW_IMAGE_MAX_BYTES) {
        throw new Error(`Image too large: ${(stats.size / 1024 / 1024).toFixed(1)}MB (max ${VIEW_IMAGE_MAX_BYTES / 1024 / 1024}MB)`);
    }

    // Determine MIME type from extension
    const ext = path.extname(resolvedPath).toLowerCase();
    const mimeType = IMAGE_MIME_MAP[ext] || 'image/png';

    // Read the file as binary and convert to base64
    let buffer;
    try {
        buffer = fs.readFileSync(resolvedPath);
    } catch (error) {
        throw new Error(`Failed to read image '${resolvedPath}': ${error.message}`);
    }

    const base64 = buffer.toString('base64');

    // Return metadata for the tool result (what the model sees as text).
    // The actual image is pushed as a synthetic user message by chatStreamService.
    return {
        success: true,
        path: resolvedPath,
        mime_type: mimeType,
        size_bytes: stats.size,
        _image_base64: base64,   // consumed by chatStreamService, stripped before model sees it
        _image_mime: mimeType    // same
    };
}

module.exports = {
    loadConfig,
    saveConfig,
    isToolEnabled,
    getToolDefinitions,
    executeSimpleTool
};
