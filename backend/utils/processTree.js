// Kill a child process together with everything it started. child.kill() alone ends only the
// shell, leaving the command it was running alive.
const { spawn } = require('child_process');

function killTree(child) {
    if (!child?.pid || child.exitCode !== null) return;
    if (process.platform === 'win32') {
        spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true })
            .on('error', () => child.kill());
        return;
    }
    // The child must have been spawned with detached: true, so it leads its own group.
    try { process.kill(-child.pid, 'SIGKILL'); } catch (_) { child.kill(); }
}

// Spawn option that makes killTree() work outside Windows.
const OWN_GROUP = { detached: process.platform !== 'win32' };

module.exports = { killTree, OWN_GROUP };
