// Does a provider's error text say the request was too large for the context window?
// There is no common code for it. Mirrors isContextOverflowError in src/js/app/main.js.
function isContextOverflow(text) {
    const t = String(text || '').toLowerCase();
    return /context_length_exceeded|exceed_context_size_error|context length|context window|maximum context|context size|too many tokens|prompt is too long|reduce the length|n_ctx/.test(t)
        || (t.includes('exceed') && t.includes('context'));
}

module.exports = { isContextOverflow };
