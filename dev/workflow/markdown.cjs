'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile, spawn } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..', '..');
const PORTAL = path.join(ROOT, process.platform === 'win32' ? 'portal.exe' : 'portal');
const MD = path.join(ROOT, process.platform === 'win32' ? 'portal-markdown.exe' : 'portal-markdown');

function run(bin, cwd, args, extraEnv = null) {
    return new Promise((resolve, reject) => {
        const env = extraEnv ? { ...process.env, ...extraEnv } : process.env;
        execFile(bin, args, { cwd, encoding: 'utf8', env }, (err, stdout, stderr) => {
            if (err) {
                return reject(new Error(`${path.basename(bin)} ${args.join(' ')} failed (${err.code}):\nstdout: ${stdout}\nstderr: ${stderr}`));
            }
            resolve(stdout);
        });
    });
}

async function waitUntil(desc, fn, timeoutMs = 25000, stepMs = 200) {
    const end = Date.now() + timeoutMs;
    let last = '';
    while (Date.now() < end) {
        try {
            const v = await fn();
            if (v) return v;
        } catch (err) {
            last = err.message;
        }
        await new Promise((r) => setTimeout(r, stepMs));
    }
    throw new Error(`Timed out waiting for: ${desc}${last ? ` (${last})` : ''}`);
}

async function main() {
    assert(fs.existsSync(PORTAL), `Missing ${PORTAL}`);
    assert(fs.existsSync(MD), `Missing ${MD}`);
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'portal-markdown-test-'));
    const peers = ['alice', 'bob', 'carol'].map((name) => {
        const dir = path.join(tmp, name);
        fs.mkdirSync(dir, { recursive: true });
        return { name, dir, env: { PORTAL_NODE: name, PORTAL_BIN: PORTAL } };
    });

    const syncProcs = [];
    try {
        // Act 1: Self-check proves Fugue forward+backward non-interleaving
        const sc = await run(MD, tmp, ['--self-check']);
        assert(sc.includes('OK portal-markdown fugue_crdt=arXiv:2305.00583'), sc);
        console.log(`PASS Act 1: ${sc.trim()}`);

        // Setup 3-peer live Portal room (alice = owner, bob + carol = writers)
        await run(PORTAL, peers[0].dir, ['init'], peers[0].env);
        const pks = [];
        for (const p of peers) {
            pks.push((await run(PORTAL, p.dir, ['id'], p.env)).trim());
        }
        await run(PORTAL, peers[0].dir, ['invite', pks[1]], peers[0].env);
        await run(PORTAL, peers[0].dir, ['invite', pks[2]], peers[0].env);
        await run(PORTAL, peers[1].dir, ['join', pks[0]], peers[1].env);
        await run(PORTAL, peers[2].dir, ['join', pks[0]], peers[2].env);

        for (const p of peers) {
            await run(PORTAL, p.dir, ['watch', 'start'], p.env);
        }
        for (const p of peers.slice(1)) {
            await waitUntil(`${p.name} authorized as writer`, async () => {
                const st = await run(PORTAL, p.dir, ['status'], p.env);
                return st.includes('writer=true');
            });
        }

        // Act 2: Seed shared Markdown doc on alice, replicate to bob & carol,
        // then perform CONCURRENT OFFLINE edits at the exact same position + disjoint sections!
        const baseMd = '# Mesh Plan\n\n## Goals\n- TBD\n\n## Log\n';
        await run(MD, peers[0].dir, ['create', 'plan', '--text', baseMd], peers[0].env);

        for (const p of peers.slice(1)) {
            await waitUntil(`${p.name} received initial doc`, async () => {
                const txt = await run(MD, p.dir, ['cat', 'plan'], p.env);
                return txt === baseMd;
            });
        }

        // Stop watch on bob & carol to simulate true offline async collaboration!
        await run(PORTAL, peers[1].dir, ['watch', 'stop'], peers[1].env);
        await run(PORTAL, peers[2].dir, ['watch', 'stop'], peers[2].env);

        const eofPos = baseMd.length;
        // All 3 peers edit concurrently while bob & carol are offline:
        // - alice inserts at EOF ("- [alice] online\n")
        // - bob edits "- TBD" -> "- Fugue CRDT live" AND inserts at EOF ("- [bob] offline edit\n")
        // - carol edits "# Mesh Plan" -> "# Mesh Plan (v1)" AND inserts at EOF ("- [carol] offline edit\n")
        await run(MD, peers[0].dir, ['insert', 'plan', '--at', String(eofPos), '- [alice] online\n'], peers[0].env);
        await run(MD, peers[1].dir, ['edit', 'plan', '--replace', '- TBD', '--with', '- Fugue CRDT live'], peers[1].env);
        await run(MD, peers[1].dir, ['append', 'plan', '- [bob] offline edit'], peers[1].env);
        await run(MD, peers[2].dir, ['edit', 'plan', '--replace', '# Mesh Plan', '--with', '# Mesh Plan (v1)'], peers[2].env);
        await run(MD, peers[2].dir, ['append', 'plan', '- [carol] offline edit'], peers[2].env);

        // Reconnect bob & carol -> all 3 MUST converge to the EXACT same non-interleaved Markdown!
        await run(PORTAL, peers[1].dir, ['watch', 'start'], peers[1].env);
        await run(PORTAL, peers[2].dir, ['watch', 'start'], peers[2].env);

        const converged = await waitUntil('all 3 peers converged identically after offline edits', async () => {
            const docs = await Promise.all(peers.map((p) => run(MD, p.dir, ['cat', 'plan'], p.env)));
            if (docs[0] === docs[1] && docs[1] === docs[2] &&
                docs[0].includes('# Mesh Plan (v1)') &&
                docs[0].includes('- Fugue CRDT live') &&
                docs[0].includes('- [alice] online\n') &&
                docs[0].includes('- [bob] offline edit\n') &&
                docs[0].includes('- [carol] offline edit\n')) {
                return docs[0];
            }
            return null;
        }, 30000);
        assert(!converged.includes('- TBD'), `Stale deleted text remained:\n${converged}`);
        const statuses = await Promise.all(peers.map((p) => run(MD, p.dir, ['status', 'plan'], p.env)));
        const hashes = statuses.map((s) => s.match(/hash=([0-9a-f]{16})/)[1]);
        assert.equal(hashes[0], hashes[1]);
        assert.equal(hashes[1], hashes[2]);
        console.log(`PASS Act 2: 3-peer async offline Markdown edits converged with zero interleaving (hash=${hashes[0]})`);

        // Act 3: Live bidirectional `.md` file editing (`portal-markdown sync`) on alice & bob
        const fileA = path.join(peers[0].dir, 'plan.md');
        const fileB = path.join(peers[1].dir, 'plan.md');
        for (const [p, f] of [[peers[0], fileA], [peers[1], fileB]]) {
            const sp = spawn(MD, ['sync', 'plan', f, '--interval', '250'], {
                cwd: p.dir,
                env: { ...process.env, ...p.env },
                stdio: ['ignore', 'pipe', 'pipe'],
            });
            syncProcs.push(sp);
        }

        await waitUntil('both plan.md files materialized on disk', () => (
            fs.existsSync(fileA) && fs.existsSync(fileB) &&
            fs.readFileSync(fileA, 'utf8') === converged &&
            fs.readFileSync(fileB, 'utf8') === converged
        ));

        // Edit fileA and fileB on disk simultaneously (like two editors saving at once!)
        fs.writeFileSync(fileA, converged + '- [alice-file] live save\n');
        fs.writeFileSync(fileB, converged.replace('# Mesh Plan (v1)', '# Mesh Plan (LIVE)') + '- [bob-file] live save\n');

        await waitUntil('fileA and fileB converged with both live disk saves intact', () => {
            const ta = fs.readFileSync(fileA, 'utf8');
            const tb = fs.readFileSync(fileB, 'utf8');
            return ta === tb &&
                ta.includes('# Mesh Plan (LIVE)') &&
                ta.includes('- [alice-file] live save\n') &&
                ta.includes('- [bob-file] live save\n');
        }, 25000);
        console.log('PASS Act 3: live bidirectional `portal-markdown sync` merged simultaneous disk saves with zero interleaving');
        console.log('MARKDOWN-TEST OK (3/3 acts passed)');
    } finally {
        for (const sp of syncProcs) {
            try { sp.kill('SIGTERM'); } catch {}
        }
        for (const p of peers) {
            try { await run(PORTAL, p.dir, ['watch', 'stop'], p.env); } catch {}
        }
        fs.rmSync(tmp, { recursive: true, force: true });
    }
}

main().catch((err) => {
    console.error(err);
    process.exit(1);
});
