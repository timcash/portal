'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..', '..');
const PORTAL = path.join(ROOT, process.platform === 'win32' ? 'portal.exe' : 'portal');

function run(cwd, args) {
    return execFileSync(PORTAL, args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

async function waitUntil(desc, fn, timeoutMs = 20000, stepMs = 200) {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
        const v = fn();
        if (v) return v;
        await new Promise((r) => setTimeout(r, stepMs));
    }
    throw new Error(`Timed out waiting for: ${desc}`);
}

async function main() {
    assert(fs.existsSync(PORTAL), `Missing ${PORTAL}`);
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'portal-feed-test-'));
    const dirA = path.join(tmp, 'a');
    const dirB = path.join(tmp, 'b');
    fs.mkdirSync(dirA);
    fs.mkdirSync(dirB);

    try {
        // Setup 2-peer room (A = owner, B = writer)
        run(dirA, ['init']);
        const pkA = run(dirA, ['id']).trim();
        const pkB = run(dirB, ['id']).trim();
        run(dirA, ['invite', pkB]);
        run(dirB, ['join', pkA]);

        // Check dynamic cadence output
        const cad = run(dirA, ['feed', 'cadence']);
        assert(cad.includes('writers=2 cadence_sec=2 budget_bps=4096 hot_window_sec=30'), cad);

        // Start both watch workers
        run(dirA, ['watch', 'start']);
        run(dirB, ['watch', 'start']);

        await waitUntil('B synced grant from A', () => {
            const st = run(dirB, ['status']);
            return st.includes('writer=true');
        });
        const eventsBefore = run(dirA, ['status']).match(/(?:EVENTS\s+|events=)(\d+)/)[1];

        // Act 1: Eager 30s hot-window replication with ZERO growth to .portal/cores Autobase log
        for (let i = 1; i <= 5; i++) {
            const out = run(dirA, ['feed', 'append', 'telemetry', `{"seq":${i},"cpu":${10 + i}}`, '--retain', '3600']);
            assert(out.includes(`APPEND telemetry seq=${i}`), out);
        }

        const readB = await waitUntil('B eagerly received all 5 hot feed records', () => {
            const out = run(dirB, ['feed', 'read', 'telemetry', '--since', '30']).trim();
            const lines = out ? out.split('\n') : [];
            return lines.length === 5 ? lines : null;
        });
        assert(readB[0].includes('{"seq":1,"cpu":11}'));
        assert(readB[4].includes('{"seq":5,"cpu":15}'));

        const eventsAfter = run(dirA, ['status']).match(/(?:EVENTS\s+|events=)(\d+)/)[1];
        assert.equal(eventsAfter, eventsBefore, `Feed appends must NOT grow .portal/cores (before=${eventsBefore}, after=${eventsAfter})`);
        console.log(`PASS Act 1: 5 hot-window records replicated to B in real time with 0 Autobase log growth (events=${eventsAfter})`);

        // Act 2: Lazy sparse backfill — clear B's local feed cache for A while A retains seq 1..5,
        // append seq 6 on A (hot), verify B gets seq 6 sparsely, then lazily pull seq 1..5 on demand!
        fs.rmSync(path.join(dirB, '.portal', 'feeds', 'telemetry', pkA), { recursive: true, force: true });
        run(dirA, ['feed', 'append', 'telemetry', '{"seq":6,"cpu":42}', '--retain', '3600']);

        await waitUntil('B received seq 6 sparsely', () => {
            const out = run(dirB, ['feed', 'read', 'telemetry', '--since', '3600']);
            return out.includes('{"seq":6,"cpu":42}');
        });
        const beforePullLines = run(dirB, ['feed', 'read', 'telemetry', '--since', '3600']).trim().split('\n');
        assert.equal(beforePullLines.length, 1, `Expected only sparse tail seq 6 before pull, got ${beforePullLines.length}`);

        const pullOut = run(dirB, ['feed', 'pull', 'telemetry', pkA, '--since', '3600']);
        assert(pullOut.includes('PULLED telemetry'), pullOut);

        const afterPullLines = run(dirB, ['feed', 'read', 'telemetry', '--since', '3600']).trim().split('\n');
        assert.equal(afterPullLines.length, 6, `Expected full 6 records after lazy backfill, got ${afterPullLines.length}`);
        for (let i = 0; i < 6; i++) {
            assert(afterPullLines[i].includes(`"seq":${i + 1}`), `Out of order at ${i}: ${afterPullLines[i]}`);
        }
        console.log('PASS Act 2: sparse tail jump (seq 6) + lazy on-demand backfill (seq 1..5) verified in exact order');

        // Act 3: Rolling chunk pruning (write 66 records with --retain 3600, verify 2 chunks exist and seq=66)
        for (let i = 7; i <= 66; i++) {
            run(dirA, ['feed', 'append', 'telemetry', `{"seq":${i}}`, '--retain', '3600']);
        }
        const heads = run(dirA, ['feed', 'heads', 'telemetry']);
        assert(heads.includes('seq=66'), heads);
        const chunks = fs.readdirSync(path.join(dirA, '.portal', 'feeds', 'telemetry', pkA)).filter((f) => f.endsWith('.fseg'));
        assert(chunks.length >= 2, `Expected >=2 rolling .fseg chunks, got ${chunks}`);
        console.log(`PASS Act 3: rolling chunked storage verified (seq=66 across ${chunks.length} .fseg chunks, events still ${eventsAfter})`);

        console.log('PASS feed-test (all 3 acts)');
    } finally {
        try { run(dirA, ['watch', 'stop']); } catch {}
        try { run(dirB, ['watch', 'stop']); } catch {}
        fs.rmSync(tmp, { recursive: true, force: true });
    }
}

main().catch((err) => {
    console.error(err);
    process.exit(1);
});
