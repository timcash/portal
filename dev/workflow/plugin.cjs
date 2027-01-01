'use strict';
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { encodePluginIndex, decodeSlotState } = require('./stdio_codec.cjs');

const ROOT = path.resolve(__dirname, '..', '..');
const PORTAL = path.join(ROOT, process.platform === 'win32' ? 'portal.exe' : 'portal');
const MEDIA = path.join(ROOT, process.platform === 'win32' ? 'portal-media.exe' : 'portal-media');

function hostPlatform() {
    const p = process.platform === 'darwin' ? 'macos' : process.platform === 'win32' ? 'windows' : 'linux';
    const a = process.arch === 'arm64' ? 'arm64' : 'x64';
    return `${p}-${a}`;
}

function sha256File(filePath) {
    return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function runPortal(cwd, args, expectFail = false, extraEnv = null) {
    return new Promise((resolve, reject) => {
        const env = extraEnv ? { ...process.env, ...extraEnv } : process.env;
        execFile(PORTAL, args, { cwd, encoding: 'utf8', env }, (err, stdout, stderr) => {
            if (err) {
                if (expectFail) return resolve(`${stdout || ''}${stderr || ''}`);
                return reject(new Error(`portal ${args.join(' ')} failed (${err.code}):\nstdout: ${stdout}\nstderr: ${stderr}`));
            }
            if (expectFail) return reject(new Error(`Expected failure for: portal ${args.join(' ')}, got: ${stdout}`));
            resolve(stdout);
        });
    });
}

async function waitUntil(desc, fn, timeoutMs = 15000, stepMs = 150) {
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

function makeWorkerScript(version, crashAfterMs = 0) {
    // Portable POSIX shell worker that supports --self-check and heartbeats its
    // version & PID into the marker file passed as $1.
    if (crashAfterMs > 0) {
        return `#!/bin/sh
if [ "\${1:-}" = "--self-check" ]; then
    echo "OK worker ${version} self-check"
    exit 0
fi
MARKER="\${1:-/dev/null}"
echo "${version}:$$:crashing" > "$MARKER"
sleep 0.2
exit 42
`;
    }
    return `#!/bin/sh
if [ "\${1:-}" = "--self-check" ]; then
    echo "OK worker ${version} self-check"
    exit 0
fi
if [ "\${1:-}" = "--print-portal-bin" ]; then
    echo "PORTAL_BIN=\${PORTAL_BIN:-}"
    exit 0
fi
MARKER="\${1:-/dev/null}"
trap 'exit 0' TERM INT
while true; do
    echo "${version}:$$:\${PORTAL_BIN:-}" > "$MARKER"
    sleep 0.2
done
`;
}

async function main() {
    assert(fs.existsSync(PORTAL), `Missing ${PORTAL}`);
    assert(fs.existsSync(MEDIA), `Missing ${MEDIA} (run ./portal-dev media-build first)`);
    const plat = hostPlatform();
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'portal-plugin-test-'));
    const regDir = path.join(tmp, 'registry');
    const signerDir = path.join(tmp, 'signer');
    const nodeDir = path.join(tmp, 'node');
    fs.mkdirSync(regDir, { recursive: true });
    fs.mkdirSync(signerDir, { recursive: true });
    fs.mkdirSync(nodeDir, { recursive: true });

    let server;
    try {
        // Prepare registry assets: real portal-media + worker v1.0.0, v1.1.0, v1.2.0-broken
        const mediaDst = path.join(regDir, path.basename(MEDIA));
        fs.copyFileSync(MEDIA, mediaDst);
        const mediaHash = sha256File(mediaDst);

        const w1 = path.join(regDir, 'worker-1.0.0');
        const w2 = path.join(regDir, 'worker-1.1.0');
        const w3 = path.join(regDir, 'worker-1.2.0-broken');
        fs.writeFileSync(w1, makeWorkerScript('1.0.0', 0), { mode: 0o755 });
        fs.writeFileSync(w2, makeWorkerScript('1.1.0', 0), { mode: 0o755 });
        fs.writeFileSync(w3, makeWorkerScript('1.2.0-broken', 200), { mode: 0o755 });

        const indexPath = path.join(regDir, 'plugins-index.bin');
        async function publishIndex(workerVer, workerFile, overrideMediaHash = mediaHash, overrideMediaVer = '1.0.0', sign = true) {
            const idx = {
                version: 1,
                published_at: new Date().toISOString(),
                plugins: [
                    {
                        name: 'video',
                        version: overrideMediaVer,
                        description: 'End-to-end QUIC live video streaming',
                        targets: [{
                            platform: plat,
                            url: path.basename(mediaDst),
                            sha256: overrideMediaHash,
                            exe: path.basename(MEDIA),
                        }],
                    },
                    {
                        name: 'worker',
                        version: workerVer,
                        description: 'Supervised test worker plugin',
                        targets: [{
                            platform: plat,
                            url: path.basename(workerFile),
                            sha256: sha256File(workerFile),
                            exe: 'worker',
                        }],
                    },
                ],
            };
            fs.writeFileSync(indexPath, encodePluginIndex(idx));
            if (sign) {
                const signed = await runPortal(signerDir, ['plugin', 'sign', indexPath]);
                const m = signed.match(/key=([0-9a-f]{64})/);
                assert(m, `Expected signing key in output: ${signed}`);
                return m[1];
            }
            return '';
        }

        const signingKey = await publishIndex('1.0.0', w1);

        // Serve registry over loopback HTTP
        server = http.createServer((req, res) => {
            const rel = (req.url || '/').replace(/^\/+/, '');
            const full = path.join(regDir, path.basename(rel));
            if (!fs.existsSync(full)) {
                res.statusCode = 404;
                res.end('not found');
                return;
            }
            res.statusCode = 200;
            fs.createReadStream(full).pipe(res);
        });
        await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
        const { port } = server.address();
        const indexUrl = `http://127.0.0.1:${port}/plugins-index.bin`;

        // Act 1: Init room + KV-only signed plugin config (zero plugins.json!) + install real QUIC video plugin
        await runPortal(nodeDir, ['init']);
        const initOut = await runPortal(nodeDir, ['plugin', 'init', indexUrl, '--signing-key', signingKey, '--interval', '2']);
        assert(initOut.includes('configured source=kv index='), initOut);
        assert(!fs.existsSync(path.join(nodeDir, '.portal', 'plugins.json')), 'Must NEVER create .portal/plugins.json');

        const idxOut = await runPortal(nodeDir, ['plugin', 'index']);
        assert(idxOut.includes(`video version=1.0.0 target=${plat}`), idxOut);
        assert(idxOut.includes(`worker version=1.0.0 target=${plat}`), idxOut);

        const vidInstall = await runPortal(nodeDir, ['plugin', 'install', 'video']);
        assert(vidInstall.includes('installed name=video version=1.0.0 slot=a'), vidInstall);

        const vidCheck = await runPortal(nodeDir, ['plugin', 'run', 'video', '--self-check']);
        assert(vidCheck.includes('OK portal-media port='), vidCheck);
        console.log('PASS Act 1: signed index + real QUIC video plugin installed & --self-check verified');

        // Act 2: Enable worker + live supervision under `portal watch start` + promotion
        const marker = path.join(tmp, 'worker.marker');
        const enOut = await runPortal(nodeDir, ['plugin', 'enable', 'worker', marker]);
        assert(enOut.includes('enabled name=worker'), enOut);

        await runPortal(nodeDir, ['watch', 'start']);
        const seenV1 = await waitUntil('worker 1.0.0 running with PORTAL_BIN injected', () => {
            if (!fs.existsSync(marker)) return null;
            const s = fs.readFileSync(marker, 'utf8').trim();
            return s.startsWith('1.0.0:') ? s : null;
        });
        const partsV1 = seenV1.split(':');
        const pidV1 = Number(partsV1[1]);
        const injectedBin = partsV1.slice(2).join(':');
        assert(pidV1 > 0);
        assert.equal(fs.realpathSync(injectedBin), fs.realpathSync(PORTAL), `Expected PORTAL_BIN=${PORTAL} in supervised child, got: ${injectedBin}`);

        // Also verify `portal plugin run` injects PORTAL_BIN even with minimal PATH and unset PORTAL_BIN
        const strippedEnv = { PATH: '/usr/bin:/bin', PORTAL_BIN: '' };
        const runBinOut = await runPortal(nodeDir, ['plugin', 'run', 'worker', '--print-portal-bin'], false, strippedEnv);
        const runBinVal = runBinOut.trim().replace(/^PORTAL_BIN=/, '');
        assert.equal(fs.realpathSync(runBinVal), fs.realpathSync(PORTAL), `Expected PORTAL_BIN=${PORTAL} in plugin run, got: ${runBinOut}`);

        await waitUntil('worker 1.0.0 promoted (pending=false)', async () => {
            const st = await runPortal(nodeDir, ['plugin', 'status']);
            return st.includes('plugin=worker enabled=true autoupdate=true slot=a version=1.0.0 pending=false');
        }, 12000);
        console.log(`PASS Act 2: live supervision running (pid=${pidV1}) and promoted slot a`);

        // Act 3: Publish v1.1.0 -> automatic A/B update (a -> b) while watch is running
        await publishIndex('1.1.0', w2);
        const seenV2 = await waitUntil('worker auto-updated to 1.1.0', () => {
            const s = fs.readFileSync(marker, 'utf8').trim();
            return s.startsWith('1.1.0:') ? s : null;
        }, 12000);
        const pidV2 = Number(seenV2.split(':')[1]);
        assert.notEqual(pidV2, pidV1, 'Expected new child PID after A/B swap');

        await waitUntil('worker 1.1.0 promoted on slot b', async () => {
            const st = await runPortal(nodeDir, ['plugin', 'status']);
            return st.includes('plugin=worker enabled=true autoupdate=true slot=b version=1.1.0 pending=false prev=a:1.0.0');
        }, 12000);
        console.log(`PASS Act 3: automatic A/B update a->b (1.0.0 -> 1.1.0, pid=${pidV2}) and promoted`);

        // Act 4: Publish broken v1.2.0-broken -> auto-update to slot a -> early crash -> automatic rollback to slot b (1.1.0)
        await publishIndex('1.2.0-broken', w3);
        await waitUntil('worker rolled back automatically to 1.1.0 on slot b with failed_sha256 recorded', () => {
            const stPath = path.join(nodeDir, '.portal', 'plugins', 'worker', 'state.bin');
            if (!fs.existsSync(stPath)) return false;
            const st = decodeSlotState(fs.readFileSync(stPath));
            return st.active === 'b' && st.active_version === '1.1.0' && st.pending === false && st.failed_sha256 === sha256File(w3);
        }, 15000);

        const seenBack = await waitUntil('worker 1.1.0 alive again after rollback', () => {
            const s = fs.readFileSync(marker, 'utf8').trim();
            return s.startsWith('1.1.0:') ? s : null;
        }, 8000);
        const pidBack = Number(seenBack.split(':')[1]);
        // Wait past one more auto-update interval (2.5s) to prove failed_sha256 prevents oscillation
        await new Promise((r) => setTimeout(r, 2500));
        const afterWait = fs.readFileSync(marker, 'utf8').trim();
        assert(afterWait.startsWith(`1.1.0:${pidBack}:`), `Expected stable 1.1.0 PID after rollback, got ${afterWait}`);
        console.log(`PASS Act 4: broken v1.2.0-broken auto-rolled back to slot b (1.1.0, pid=${pidBack}) without crash-loop`);

        // Act 5: Security gates — tampered signature & bad SHA-256 rejected without touching active slot
        fs.appendFileSync(indexPath, ' '); // Tamper without re-signing
        const sigErr = await runPortal(nodeDir, ['plugin', 'index'], true);
        assert(sigErr.includes('signature verification failed'), `Expected signature error, got: ${sigErr}`);

        const badHash = '0'.repeat(64);
        await publishIndex('1.1.0', w2, badHash, '2.0.0', true);
        const hashErr = await runPortal(nodeDir, ['plugin', 'update', 'video'], true);
        assert(hashErr.includes('SHA-256 mismatch'), `Expected SHA-256 error, got: ${hashErr}`);
        const vidState = decodeSlotState(fs.readFileSync(path.join(nodeDir, '.portal', 'plugins', 'video', 'state.bin')));
        assert.equal(vidState.active, 'a');
        assert.equal(vidState.active_version, '1.0.0');
        console.log('PASS Act 5: tampered index signature and SHA-256 mismatch rejected; active slot untouched');

        // Act 6: Disable plugin + stop watch cleanly
        await runPortal(nodeDir, ['plugin', 'disable', 'worker']);
        await waitUntil('worker process stopped after disable', () => {
            try {
                process.kill(pidBack, 0);
                return false;
            } catch {
                return true;
            }
        }, 8000);
        await runPortal(nodeDir, ['watch', 'stop']);
        console.log('PASS Act 6: plugin disabled cleanly and watch worker stopped');

        // Act 7: Zero-config-file Room-Default KV -> automatic new-host bootstrap + live A/B swap!
        // Peer A configures `plugins/index` + `plugins/defaults/worker` purely in Portal KV.
        // Peer B joins with zero local config, loads the room default automatically, installs v1.0.0
        // into slot a, promotes a, then auto-swaps a->b when signed v1.1.0 is published!
        const peerA = path.join(tmp, 'mesh-a');
        const peerB = path.join(tmp, 'mesh-b');
        const markerB = path.join(tmp, 'mesh-b-worker.txt');
        fs.mkdirSync(peerA, { recursive: true });
        fs.mkdirSync(peerB, { recursive: true });

        await publishIndex('1.0.0', w1);
        await runPortal(peerA, ['init']);
        const pkA = (await runPortal(peerA, ['id'])).trim();
        const pkB = (await runPortal(peerB, ['id'])).trim();
        await runPortal(peerA, ['invite', pkB]);
        await runPortal(peerB, ['join', pkA]);

        // Write room plugin index + default plugin set purely to Portal Autobase KV on peerA
        await runPortal(peerA, ['plugin', 'init', indexUrl, '--signing-key', signingKey, '--interval', '2']);
        const defOut = await runPortal(peerA, ['plugin', 'default', 'add', 'worker', markerB]);
        assert(defOut.includes('default-added name=worker'), defOut);
        const listDef = await runPortal(peerA, ['plugin', 'defaults']);
        assert(listDef.includes('default=worker enabled=true'), listDef);
        assert(!fs.existsSync(path.join(peerA, '.portal', 'plugins.json')), 'Peer A must have zero plugins.json');
        assert(!fs.existsSync(path.join(peerB, '.portal', 'plugins.json')), 'Peer B must have zero plugins.json');

        await runPortal(peerA, ['watch', 'start']);
        await runPortal(peerB, ['watch', 'start']);

        try {
            const seenB1 = await waitUntil('Peer B auto-installed & launched room default v1.0.0 from KV', () => {
                if (!fs.existsSync(markerB)) return null;
                const s = fs.readFileSync(markerB, 'utf8').trim();
                return s.startsWith('1.0.0:') ? s : null;
            }, 25000);
            const pidB1 = Number(seenB1.split(':')[1]);

            await waitUntil('Peer B promoted v1.0.0 on slot a (source=kv)', async () => {
                const st = await runPortal(peerB, ['plugin', 'status']);
                return st.includes('source=kv') &&
                    st.includes('plugin=worker enabled=true autoupdate=true slot=a version=1.0.0 pending=false prev=none');
            }, 12000);
            assert(!fs.existsSync(path.join(peerB, '.portal', 'plugins.json')), 'Still zero plugins.json on Peer B');

            // Now publish signed v1.1.0 -> Peer B automatically A/B swaps a -> b purely from KV!
            await publishIndex('1.1.0', w2);
            const seenB2 = await waitUntil('Peer B auto A/B swapped to v1.1.0', () => {
                const s = fs.readFileSync(markerB, 'utf8').trim();
                return s.startsWith('1.1.0:') ? s : null;
            }, 15000);
            const pidB2 = Number(seenB2.split(':')[1]);
            assert.notEqual(pidB2, pidB1, 'Expected new worker PID after KV A/B swap');

            await waitUntil('Peer B promoted v1.1.0 on slot b with prev=a:1.0.0', async () => {
                const st = await runPortal(peerB, ['plugin', 'status']);
                return st.includes('source=kv') &&
                    st.includes('plugin=worker enabled=true autoupdate=true slot=b version=1.1.0 pending=false prev=a:1.0.0');
            }, 12000);
            console.log(`PASS Act 7: KV-only room-default bootstrap & live A/B swap on Peer B (a:1.0.0 pid=${pidB1} -> b:1.1.0 pid=${pidB2})`);
        } finally {
            try { await runPortal(peerA, ['watch', 'stop'], true); } catch {}
            try { await runPortal(peerB, ['watch', 'stop'], true); } catch {}
        }

        // Act 8: Per-host desired plugin state (`plugins/desired/@host/name`) + live built-in mesh audit logs!
        // Peer A (PORTAL_NODE=host-alpha) sets desired state ONLY for `--host host-beta` via `portal plugin enable`.
        // host-beta downloads, runs, and promotes worker while host-alpha ignores it;
        // host-alpha observes host-beta's signed lifecycle logs via `portal logs query --app plugin --host host-beta`.
        const hostA = path.join(tmp, 'host-alpha');
        const hostB = path.join(tmp, 'host-beta');
        const markerBeta = path.join(tmp, 'host-beta-worker.txt');
        fs.mkdirSync(hostA, { recursive: true });
        fs.mkdirSync(hostB, { recursive: true });
        const envA = { PORTAL_NODE: 'host-alpha' };
        const envB = { PORTAL_NODE: 'host-beta' };

        await publishIndex('1.1.0', w2);
        await runPortal(hostA, ['init'], false, envA);
        const pkHA = (await runPortal(hostA, ['id'], false, envA)).trim();
        const pkHB = (await runPortal(hostB, ['id'], false, envB)).trim();
        await runPortal(hostA, ['invite', pkHB], false, envA);
        await runPortal(hostB, ['join', pkHA], false, envB);

        await runPortal(hostA, ['plugin', 'init', indexUrl, '--signing-key', signingKey, '--interval', '2'], false, envA);
        const enHostOut = await runPortal(hostA, ['plugin', 'enable', 'worker', '--host', 'host-beta', markerBeta], false, envA);
        assert(enHostOut.includes('enabled name=worker target=host-beta'), enHostOut);

        await runPortal(hostA, ['watch', 'start'], false, envA);
        await runPortal(hostB, ['watch', 'start'], false, envB);
        try {
            await waitUntil('host-beta ran worker 1.1.0 from @host-beta desired KV', () => {
                if (!fs.existsSync(markerBeta)) return null;
                const s = fs.readFileSync(markerBeta, 'utf8').trim();
                return s.startsWith('1.1.0:') ? s : null;
            }, 25000);

            await waitUntil('host-beta promoted worker 1.1.0 while host-alpha ignored it', async () => {
                const stB = await runPortal(hostB, ['plugin', 'status'], false, envB);
                const stA = await runPortal(hostA, ['plugin', 'status'], false, envA);
                return stB.includes('host=host-beta') &&
                    stB.includes('plugin=worker enabled=true autoupdate=true slot=a version=1.1.0 pending=false') &&
                    stA.includes('host=host-alpha') &&
                    !stA.includes('plugin=worker');
            }, 15000);
            assert(!fs.existsSync(path.join(hostA, '.portal', 'plugins', 'worker')), 'host-alpha must NOT install host-beta plugin');

            const remoteLogs = await waitUntil('host-alpha received host-beta signed plugin audit logs via rolling feed', async () => {
                const out = await runPortal(hostA, ['logs', 'query', '--host', 'host-beta', '--app', 'plugin'], false, envA);
                return out.includes('installed name=worker') && out.includes('promoted worker') ? out : null;
            }, 20000);
            assert(remoteLogs.includes('host-beta/plugin'), remoteLogs);
            console.log('PASS Act 8: per-host desired state (@host-beta) isolated + live mesh plugin logs replicated to host-alpha');
            console.log('PASS plugin-test (all 8 acts)');
        } finally {
            try { await runPortal(hostA, ['watch', 'stop'], true, envA); } catch {}
            try { await runPortal(hostB, ['watch', 'stop'], true, envB); } catch {}
        }
    } finally {
        try { await runPortal(nodeDir, ['watch', 'stop'], true); } catch {}
        if (server) server.close();
        fs.rmSync(tmp, { recursive: true, force: true });
    }
}

main().catch((err) => {
    console.error(err);
    process.exit(1);
});
