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
    const envA = { PORTAL_NODE: 'node-a', PORTAL_LOG_DISCOVERY: 'room' };
    const envB = { PORTAL_NODE: 'node-b', PORTAL_LOG_DISCOVERY: 'room' };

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

        const grepOut = await runPortal(peerA, ['logs', 'query', '--grep', 'THERMAL', '-i'], envA);
        assert(grepOut.includes('INFO '), grepOut);
        assert(grepOut.includes('node-b/telemetry'), grepOut);
        assert(grepOut.includes('44C'), grepOut);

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

        // Act 3: Incremental local agent-log ingestion + 500x template-hash burst deduplication + LIX1 skip-index
        const stormFile = path.join(peerB, 'chatgpt-agent.log');
        const stormLines = [];
        for (let i = 0; i < 500; i++) {
            stormLines.push(`2027-01-01 14:39:22.${String(i % 1000).padStart(3, '0')} WARN reconnectAttempt=${5000 + i} delayMs=${19000 + i} host=100.87.0.37 Bearer stormsecret${i}`);
        }
        fs.writeFileSync(stormFile, stormLines.join('\n') + '\n');

        const ing1 = await runPortal(peerB, ['logs', 'ingest', '--file', stormFile, '--app', 'chatgpt', '--run', 'run-storm'], envB);
        assert(ing1.includes('raw=500 dedup=1'), `Expected 500->1 template dedup, got: ${ing1}`);

        // Second ingest with unchanged file must read 0 new bytes via LBM1 bookmark
        const ing2 = await runPortal(peerB, ['logs', 'ingest', '--file', stormFile, '--app', 'chatgpt', '--run', 'run-storm'], envB);
        assert(ing2.includes('raw=0 dedup=0'), `Expected 0 new bytes on repeat ingest, got: ${ing2}`);

        // Add 5 unrelated noise chunks on peerB to verify LIX1 chunk skipping
        for (let k = 0; k < 5; k++) {
            const nf = path.join(peerB, `noise-${k}.log`);
            fs.writeFileSync(nf, `INFO telemetry tick ${k} nominal\n`);
            await runPortal(peerB, ['logs', 'ingest', '--file', nf, '--app', 'telemetry'], envB);
        }
        const cacheStats = await runPortal(peerB, ['logs', 'cache', 'stats'], envB);
        assert(cacheStats.includes('chunks=6') && cacheStats.includes('raw_lines=505') && cacheStats.includes('dedup_recs=6'), cacheStats);
        console.log(`PASS Act 3: incremental bookmark ingest collapsed 500 storm lines -> 1 PLG2 record (${cacheStats.trim()})`);

        // Act 4: Pushdown binary LQ1/LR1 mesh summary & query + read-through local cache on peerA (0 KV growth!)
        const sumOut = await waitUntil('peerA receives binary LR1 pushdown summary from node-b', async () => {
            const out = await runPortal(peerA, ['logs', 'summary', '--host', 'node-b', '--app', 'chatgpt', '--mesh', '--timeout', '3s'], envA);
            return out.includes('SUMMARY host=node-b raw=500 unique=1') && out.includes('chunks_skipped=5') ? out : null;
        }, 15000);
        assert(sumOut.includes('[x500]') && sumOut.includes('[REDACTED]') && !sumOut.includes('stormsecret'), sumOut);

        const meshQ = await runPortal(peerA, ['logs', 'query', '--host', 'node-b', '--app', 'chatgpt', '--grep', 'reconnect', '--dedup', '--mesh', '--timeout', '3s'], envA);
        assert(meshQ.includes('[x500]') && meshQ.includes('cached_remote=1') && meshQ.includes('chunks_skipped=5'), meshQ);

        // Read-through local cache hit on peerA (NO --mesh, 0 network RTT!)
        const localHit = await runPortal(peerA, ['logs', 'query', '--host', 'node-b', '--app', 'chatgpt', '--grep', 'reconnect'], envA);
        assert(localHit.includes('node-b/chatgpt') && localHit.includes('[x500]'), `Expected local read-through cache hit:\n${localHit}`);

        const eventsFinalA = await getEvents(peerA, envA);
        assert.equal(eventsFinalA, eventsBeforeA, `Autobase events must remain unchanged (before=${eventsBeforeA}, after=${eventsFinalA})`);
        console.log('PASS Act 4: pushdown LQ1/LR1 mesh summary & query skipped 5/6 chunks, cached remote PLG2 locally (0 RTT hit, 0 KV growth)');

        // Act 5: Automatic cross-agent host discovery (`portal logs sources` + `portal logs ingest --auto`)
        const fakeHome = path.join(tmp, 'fake-home');
        fs.mkdirSync(path.join(fakeHome, '.claude', 'projects', 'demo'), { recursive: true });
        fs.mkdirSync(path.join(fakeHome, '.grokbot'), { recursive: true });
        fs.writeFileSync(
            path.join(fakeHome, '.claude', 'projects', 'demo', '2027-01-01.jsonl'),
            '{"type":"assistant","name":"Bash","command":"blood test","text":"running tests"}\n' +
            '{"type":"user","text":"Bearer secret-jsonl-999 done"}\n'
        );
        fs.writeFileSync(
            path.join(fakeHome, '.grokbot', 'grokbot.log'),
            'INFO connected after 168 ms out\n'
        );
        const envAuto = { PORTAL_NODE: 'node-b', PORTAL_LOG_HOME: fakeHome, PORTAL_LOG_DISCOVERY: 'all' };
        const srcOut = await runPortal(peerB, ['logs', 'sources'], envAuto);
        assert(srcOut.includes('claude-code\t') && srcOut.includes('grok-bot\t'), srcOut);
        const autoIng = await runPortal(peerB, ['logs', 'ingest', '--auto'], envAuto);
        assert(autoIng.includes('raw=3 dedup=3'), autoIng);
        const ccOut = await runPortal(peerB, ['logs', 'query', '--app', 'claude-code'], envAuto);
        assert(ccOut.includes('tool=Bash') && ccOut.includes('[REDACTED]') && !ccOut.includes('secret-jsonl-999'), ccOut);
        console.log('PASS Act 5: automatic host AI agent log discovery + zero-JSON JSONL compaction + redaction verified');
        console.log('PASS logs-test (all 5 acts)');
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
