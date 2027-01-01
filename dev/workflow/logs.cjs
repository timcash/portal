'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile, spawn } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..', '..');
const PORTAL = path.join(ROOT, process.platform === 'win32' ? 'portal.exe' : 'portal');

function runPortal(cwd, args, extraEnv = null) {
    return new Promise((resolve, reject) => {
        const env = extraEnv ? { ...process.env, ...extraEnv } : process.env;
        execFile(PORTAL, args, { cwd, encoding: 'utf8', env }, (err, stdout, stderr) => {
            if (err) {
                return reject(new Error(`portal ${args.join(' ')} failed (${err.code}):\nstdout: ${stdout}\nstderr: ${stderr}`));
            }
            resolve(stdout);
        });
    });
}

async function waitUntil(desc, fn, timeoutMs = 20000, stepMs = 150) {
    const end = Date.now() + timeoutMs;
    let last = '';
    while (Date.now() < end) {
        try {
            const val = await fn();
            if (val) return val;
        } catch (err) {
            last = err.message;
        }
        await new Promise((r) => setTimeout(r, stepMs));
    }
    throw new Error(`Timed out waiting for: ${desc}${last ? ` (${last})` : ''}`);
}

async function main() {
    assert(fs.existsSync(PORTAL), `Missing ${PORTAL}`);
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'portal-logs-test-'));
    const peerA = path.join(tmp, 'peer-a');
    const peerB = path.join(tmp, 'peer-b');
    fs.mkdirSync(peerA, { recursive: true });
    fs.mkdirSync(peerB, { recursive: true });
    const envA = { PORTAL_NODE: 'node-a' };
    const envB = { PORTAL_NODE: 'node-b' };

    try {
        await runPortal(peerA, ['init'], envA);
        const pkA = (await runPortal(peerA, ['id'], envA)).trim();
        const pkB = (await runPortal(peerB, ['id'], envB)).trim();
        await runPortal(peerA, ['invite', pkB], envA);
        await runPortal(peerB, ['join', pkA], envB);

        await runPortal(peerA, ['watch', 'start'], envA);
        await runPortal(peerB, ['watch', 'start'], envB);

        await waitUntil('peers synced room before log test', async () => {
            const st = await runPortal(peerB, ['status'], envB);
            return st.includes('writer=true');
        });

        const getEvents = async (dir, env) => (await runPortal(dir, ['status'], env)).match(/(?:EVENTS\s+|events=)(\d+)/)[1];
        const eventsBeforeA = await getEvents(peerA, envA);
        const eventsBeforeB = await getEvents(peerB, envB);

        // Act 1: Secret redaction at emission + cross-peer rolling feed replication
        const emit1 = await runPortal(peerB, [
            'logs', 'emit', 'video', 'warn',
            'handshake failed with Bearer supersecrettoken123 and sk-live-9999999 and token=abc123xyz'
        ], envB);
        assert(emit1.includes('LOGGED node-b/video'), emit1);
        await runPortal(peerB, ['logs', 'emit', 'telemetry', 'info', 'gpu thermal nominal 44C'], envB);
        await runPortal(peerA, ['logs', 'emit', 'portal', 'error', 'Peer timeout on relay hop'], envA);

        const queried = await waitUntil('peerA sees redacted node-b/video warn log', async () => {
            const out = await runPortal(peerA, ['logs', 'query', '--host', 'node-b', '--app', 'video', '--level', 'warn'], envA);
            return out.includes('node-b/video') && out.includes('[REDACTED]') ? out : null;
        });
        assert(!queried.includes('supersecrettoken123'), `Secret leaked: ${queried}`);
        assert(!queried.includes('sk-live-9999999'), `API key leaked: ${queried}`);
        assert(!queried.includes('abc123xyz'), `Token leaked: ${queried}`);

        const grepOut = await runPortal(peerA, ['logs', 'query', '--grep', 'THERMAL', '-i', '--json'], envA);
        const rec = JSON.parse(grepOut.trim());
        assert.equal(rec.host, 'node-b');
        assert.equal(rec.app, 'telemetry');
        assert.equal(rec.level, 'info');
        assert(rec.msg.includes('44C'));

        // Verify zero Autobase room event growth from emitting logs
        const eventsAfterA = await getEvents(peerA, envA);
        const eventsAfterB = await getEvents(peerB, envB);
        assert.equal(eventsAfterA, eventsBeforeA, `room events must not grow when emitting rolling logs (before=${eventsBeforeA}, after=${eventsAfterA})`);
        assert.equal(eventsAfterB, eventsBeforeB, `room events must not grow on remote peer (before=${eventsBeforeB}, after=${eventsAfterB})`);
        console.log(`PASS Act 1: built-in mesh logs redacted, replicated, filtered, and caused 0 Autobase event growth (events=${eventsAfterA})`);

        // Act 2: Live `portal logs tail --timeout` streams new remote events as they arrive
        let tailOut = '';
        const tailProc = spawn(PORTAL, ['logs', 'tail', '--host', 'node-b', '--app', 'video', '--timeout', '8s'], {
            cwd: peerA,
            env: { ...process.env, ...envA },
        });
        tailProc.stdout.on('data', (chunk) => { tailOut += chunk.toString('utf8'); });
        let tailErr = '';
        tailProc.stderr.on('data', (chunk) => { tailErr += chunk.toString('utf8'); });

        await new Promise((r) => setTimeout(r, 600));
        await runPortal(peerB, ['logs', 'emit', 'video', 'info', 'LIVE_TAIL_MARKER_42 stream started 60fps'], envB);

        const exitCode = await new Promise((resolve) => tailProc.on('close', resolve));
        assert.equal(exitCode, 0, `tail failed: ${tailErr}`);
        assert(tailOut.includes('LIVE_TAIL_MARKER_42'), `Expected live marker in tail output:\n${tailOut}`);
        console.log('PASS Act 2: live `portal logs tail` streamed remote event in real time');
        console.log('PASS logs-test (all 2 acts)');
    } finally {
        try { await runPortal(peerA, ['watch', 'stop'], envA); } catch {}
        try { await runPortal(peerB, ['watch', 'stop'], envB); } catch {}
        fs.rmSync(tmp, { recursive: true, force: true });
    }
}

main().catch((err) => {
    console.error(err);
    process.exit(1);
});
