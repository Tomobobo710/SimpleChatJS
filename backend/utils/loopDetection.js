// Spotting an agent that is going in circles: the same tool calls with the same results, or the
// same text coming out over and over. Used by goals only. Pure functions, no state of their own.

const crypto = require('crypto');

const MAX_PERIOD = 3;       // longest cycle of tool calls looked for (A,B,C,A,B,C ...)
const TEXT_WINDOW = 8000;   // how much of the end of a reply is examined
const MIN_TEXT_PERIOD = 20; // shorter repeats ("-----") are formatting, not a loop

const digest = (value) => crypto.createHash('md5').update(String(value)).digest('hex');

// A tool call, with what came back, as one comparable key.
function callKey(name, args, result) {
    return { name, key: digest(`${name}\n${typeof args === 'string' ? args : JSON.stringify(args)}\n${result}`) };
}

// The last `repeats` times through the same cycle of 1 to MAX_PERIOD calls. Returns a
// description of what repeats, or null.
function findToolLoop(history, repeats) {
    if (!repeats || repeats < 2) return null;
    for (let period = 1; period <= MAX_PERIOD; period++) {
        const needed = period * repeats;
        if (history.length < needed) continue;
        const tail = history.slice(-needed);
        if (tail.every((entry, i) => entry.key === tail[i % period].key)) {
            const names = tail.slice(0, period).map((entry) => entry.name);
            return {
                kind: 'tool',
                count: repeats,
                what: period === 1
                    ? `the ${names[0]} call (same arguments, same result)`
                    : `this cycle of calls: ${names.join(', ')} (same arguments, same results)`,
            };
        }
    }
    return null;
}

// The end of `text` being one block of at least MIN_TEXT_PERIOD characters, repeated
// `repeats` times back to back. Returns a description, or null.
function findTextLoop(text, repeats) {
    if (!repeats || repeats < 2 || text.length < MIN_TEXT_PERIOD * repeats) return null;
    // Longest-border table of the reversed tail: for each suffix of the text, the length of
    // its repeating block is the suffix length minus its longest border.
    const tail = text.slice(-TEXT_WINDOW).split('').reverse().join('');
    const border = new Int32Array(tail.length);
    for (let i = 1; i < tail.length; i++) {
        let k = border[i - 1];
        while (k > 0 && tail[i] !== tail[k]) k = border[k - 1];
        if (tail[i] === tail[k]) k++;
        border[i] = k;
    }
    for (let length = tail.length; length >= MIN_TEXT_PERIOD * repeats; length--) {
        const period = length - border[length - 1];
        if (period >= MIN_TEXT_PERIOD && length >= period * repeats) {
            const block = tail.slice(0, period).split('').reverse().join('').trim().replace(/\s+/g, ' ');
            return { kind: 'text', count: Math.floor(length / period), what: `the same text: "${block.slice(0, 60)}${block.length > 60 ? '...' : ''}"` };
        }
    }
    return null;
}

module.exports = { callKey, findToolLoop, findTextLoop, MAX_PERIOD };
