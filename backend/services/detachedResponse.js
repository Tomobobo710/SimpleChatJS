// Runs a chat response with no window attached.
// The streaming code only ever talks to an Express `res`, so this hands it a stand-in that
// keeps what was written. A window can subscribe at any point and gets the same bytes a
// normal chat request would have received, from the start.

const { EventEmitter } = require('events');
const { log } = require('../utils/logger');
const { processRequest, cancelInFlightRequest } = require('./chatStreamService');

class DetachedSink extends EventEmitter {
    constructor() {
        super();
        this.setMaxListeners(0); // one 'close' listener is added per tool round
        this.chunks = [];
        this.headers = {};
        this.statusCode = 200;
        this.headersSent = false;
        this.writableEnded = false;
        this.destroyed = false; // there is no client that could go away
    }

    setHeader(name, value) { this.headers[name.toLowerCase()] = String(value); }

    status(code) { this.statusCode = code; return this; }

    json(body) { this.end(JSON.stringify(body)); return this; }

    write(chunk) {
        if (this.writableEnded) return false;
        this.headersSent = true;
        const text = String(chunk);
        this.chunks.push(text);
        this.emit('chunk', text);
        return true;
    }

    end(chunk) {
        if (this.writableEnded) return this;
        if (chunk) this.write(chunk);
        this.headersSent = true;
        this.writableEnded = true;
        this.emit('finish');
        this.emit('close');
        return this;
    }
}

// The turn the response ended in (mid-response compaction moves it) and how it ended.
function readOutcome(chatId, sink) {
    const { db } = require('../config/database');
    let turnId = sink.headers['x-response-turn-id'] || null;
    for (const [, data] of sink.chunks.join('').matchAll(/event: turn_continued\ndata: (.*)\n/g)) {
        turnId = JSON.parse(data).turn_id;
    }
    const row = turnId && db
        .prepare('SELECT error_state FROM messages WHERE chat_id = ? AND turn_id = ? AND error_state IS NOT NULL ORDER BY id DESC LIMIT 1')
        .get(chatId, turnId);
    let errorState = row ? row.error_state : null;
    if (!errorState && sink.statusCode >= 400) errorState = 'processing_error';
    return { turnId, errorState };
}

// `body` is what POST /api/chat takes. The request message must already be saved.
function startDetachedResponse(body) {
    const requestId = body.request_id || 'req_' + Date.now() + '_' + Math.random().toString(36).slice(2, 11);
    const sink = new DetachedSink();
    const done = new Promise((resolve) => {
        sink.once('finish', () => resolve(readOutcome(body.chat_id, sink)));
    });

    const sent = { ...body, request_id: requestId };
    processRequest({ body: sent }, sink).catch((error) => {
        log(`[DETACHED] Response ${requestId} failed: ${error.message}`);
        sink.status(500).end(error.message);
    });

    return {
        requestId,
        done,
        // Read again by every round of the reply, so changes made here reach its next request.
        settings: sent,
        // Replays what has been written, then follows. Returns an unsubscribe function.
        // `currentRound` skips the rounds that have already been saved.
        subscribe(onChunk, onEnd, { currentRound = false } = {}) {
            const saved = currentRound ? sink.chunks.findLastIndex((c) => /^event: (response_debug|turn_continued)\n/.test(c)) : -1;
            sink.chunks.slice(saved + 1).forEach(onChunk);
            if (sink.writableEnded) {
                if (onEnd) onEnd();
                return () => {};
            }
            sink.on('chunk', onChunk);
            if (onEnd) sink.once('finish', onEnd);
            return () => {
                sink.off('chunk', onChunk);
                if (onEnd) sink.off('finish', onEnd);
            };
        },
        // Stopping the provider stream does not end the response; a window does that by
        // closing its connection, so here it is ended explicitly.
        async stop() {
            await cancelInFlightRequest(requestId);
            sink.end();
            return done;
        }
    };
}

module.exports = { startDetachedResponse };
