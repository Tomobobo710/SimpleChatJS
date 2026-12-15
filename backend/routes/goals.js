// Goal mode routes
const express = require('express');
const goals = require('../services/goalService');
const { log } = require('../utils/logger');

const router = express.Router();

// Run a handler and send its result; problems come back as { error }.
const handle = (fn) => async (req, res) => {
    try {
        const result = await fn(req);
        if (result === null) return res.status(404).json({ error: 'Goal not found.' });
        res.json(result);
    } catch (error) {
        log('[GOAL] Request failed:', error.message);
        res.status(400).json({ error: error.message });
    }
};

router.get('/goal-defaults', handle(() => goals.DEFAULTS));
router.get('/goal-tools', handle(() => goals.availableTools()));
router.get('/projects/:projectId/goal-system-prompt', handle((req) => goals.projectSystemPrompt(req.params.projectId)));
router.get('/projects/:projectId/goals', handle((req) => goals.listGoals(req.params.projectId)));
router.post('/projects/:projectId/goals', handle((req) => goals.createGoal(req.params.projectId, req.body)));
router.get('/goals/:id', handle((req) => goals.getGoal(req.params.id)));
router.get('/goals/:id/laps/:number', handle((req) => goals.lapMessages(req.params.id, Number(req.params.number))));
router.post('/goals/:id/laps/:number/restore', handle((req) => goals.restoreLap(req.params.id, Number(req.params.number), req.body?.when)));
router.patch('/goals/:id', handle((req) => goals.editGoal(req.params.id, req.body)));
router.delete('/goals/:id', handle(async (req) => { await goals.deleteGoal(req.params.id); return { success: true }; }));
router.post('/goals/:id/stop', handle((req) => goals.stop(req.params.id, req.body?.mode)));
router.post('/goals/:id/resume', handle((req) => goals.resume(req.params.id)));
router.post('/goals/:id/messages', handle((req) => goals.queueMessage(req.params.id, req.body?.text, req.body?.now === true)));

// The current lap's response stream from its start, in the same format as POST /api/chat.
router.get('/goals/:id/stream', (req, res) => {
    const response = goals.watch(req.params.id);
    if (!response) return res.status(204).end();
    res.setHeader('Content-Type', 'text/plain');
    res.setHeader('X-Request-Id', response.requestId);
    res.flushHeaders();
    // Saved rounds are read from the lap's messages, so start at the round in progress.
    const unsubscribe = response.subscribe((chunk) => res.write(chunk), () => res.end(), { currentRound: true });
    res.on('close', unsubscribe);
});

module.exports = router;
