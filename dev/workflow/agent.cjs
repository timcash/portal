#!/usr/bin/env node
'use strict';

// End-to-end live 2-peer integration test for `portal-agent` (`dev/agent`).
// Verifies self-check, doctor, dry-run argv generation for all 4 providers,
// node advertisement, cross-peer remote task dispatch over Portal Autobase KV,
// worker execution, log replication, ps/inspect, and live message injection.

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const REPO = path.resolve(__dirname, '../..');
const PORTAL = path.join(REPO, process.platform === 'win32' ? 'portal.exe' : 'portal');
const AGENT = path.join(REPO, process.platform === 'win32' ? 'portal-agent.exe' : 'portal-agent');

function run(bin, args, cwd, env = process.env) {
  return execFileSync(bin, args, { cwd, env, encoding: 'utf8', timeout: 30000 });
}

function sleep(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function waitFor(fn, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = fn();
      if (res) return res;
    } catch (_) {}
    sleep(250);
  }
  throw new Error(`Timed out waiting for: ${label}`);
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'portal-agent-test-'));
const peerA = path.join(tmp, 'peer-a');
const peerB = path.join(tmp, 'peer-b');
const stubBin = path.join(tmp, 'stub-bin');
fs.mkdirSync(peerA);
fs.mkdirSync(peerB);
fs.mkdirSync(stubBin);

// Create a deterministic offline `agy` stub for peer-b execution
const stubAgy = path.join(stubBin, 'agy');
fs.writeFileSync(
  stubAgy,
  '#!/bin/sh\necho "STUB_AGY_OK args=$*"\nexit 0\n',
  { mode: 0o755 }
);

const cleanEnv = { ...process.env };
for (const k of ['OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'XAI_API_KEY', 'GROK_API_KEY', 'GEMINI_API_KEY', 'GOOGLE_API_KEY', 'CLAUDE_API_KEY']) {
  delete cleanEnv[k];
}
const stubEnv = { ...cleanEnv, PATH: `${stubBin}:${cleanEnv.PATH || ''}` };

let passed = 0;
try {
  // Act 1: --self-check, doctor, and --dry-run across all 4 providers
  const sc = run(AGENT, ['--self-check'], peerA, cleanEnv).trim();
  assert(sc.startsWith('OK portal-agent '), `unexpected self-check: ${sc}`);

  const doc = JSON.parse(run(AGENT, ['doctor', '--json', '--portal', PORTAL], peerA, cleanEnv));
  assert.equal(doc.ok, true);
  assert.equal(doc.leaked_secret_vars.length, 0);

  const agyDry = JSON.parse(run(AGENT, ['agy', '--prompt', 'hi', '--dry-run'], peerA, cleanEnv));
  assert.deepEqual(agyDry, ['agy', '--dangerously-skip-permissions', '--model', 'gemini-4-neon-high', '--effort', 'high', '--print', 'hi']);

  const claudeDry = JSON.parse(run(AGENT, ['claude', '--prompt', 'fix', '--system-prompt', 'concise', '--dry-run'], peerA, cleanEnv));
  assert.equal(claudeDry[0], 'auth');
  assert.equal(claudeDry[2], 'anthropic');
  assert(claudeDry.includes('--append-system-prompt'));

  const codexDry = JSON.parse(run(AGENT, ['codex', '--prompt', 'check', '--keys', 'openai,grok', '--dry-run'], peerA, cleanEnv));
  assert.equal(codexDry[0], 'auth');
  assert.equal(codexDry[2], 'openai');
  assert.equal(codexDry[4], 'auth');
  assert.equal(codexDry[6], 'grok');
  assert.equal(codexDry[8], 'codex');

  const grokDry = JSON.parse(run(AGENT, ['grok', '--prompt', 'yo', '--keys', 'none', '--dry-run'], peerA, cleanEnv));
  assert.equal(grokDry[0], 'grok');
  assert(grokDry.includes('--single'));
  console.log('PASS Act 1: self-check, doctor, and 4-provider dry-run argv verified');
  passed++;

  // Act 2: Live 2-peer Portal room + node capability advertisement
  run(PORTAL, ['init'], peerA, cleanEnv);
  const pkA = run(PORTAL, ['id'], peerA, cleanEnv).trim();
  const pkB = run(PORTAL, ['id'], peerB, cleanEnv).trim();
  run(PORTAL, ['invite', pkB], peerA, cleanEnv);
  run(PORTAL, ['join', pkA], peerB, cleanEnv);

  run(PORTAL, ['watch', 'start'], peerA, cleanEnv);
  run(PORTAL, ['watch', 'start'], peerB, cleanEnv);

  waitFor(() => {
    const st = run(PORTAL, ['status'], peerB, cleanEnv);
    return st.includes('writer=true');
  }, 20000, 'peer-b receives signed grant');

  run(AGENT, ['worker', '--once', '--host', 'peer-b', '--portal', PORTAL], peerB, stubEnv);

  const nodesOnA = waitFor(() => {
    const arr = JSON.parse(run(AGENT, ['nodes', '--json', '--portal', PORTAL], peerA, cleanEnv));
    return arr.find((n) => n.host === 'peer-b') ? arr : null;
  }, 15000, 'peer-a sees peer-b agent node advertisement');
  assert(nodesOnA.some((n) => n.host === 'peer-b' && n.clis.includes('agy')));
  console.log('PASS Act 2: live 2-peer node capability advertisement replicated via Portal KV');
  passed++;

  // Act 3: Cross-peer remote dispatch, worker execution, inspect, logs, and inject
  const qOut = run(
    AGENT,
    ['agy', '--node', 'peer-b', '--host', 'peer-a', '--prompt', 'verify mesh dispatch', '--keys', 'none', '--portal', PORTAL],
    peerA,
    cleanEnv
  ).trim();
  const m = qOut.match(/QUEUED run_id=(\S+) node=peer-b cli=agy/);
  assert(m, `expected QUEUED line, got: ${qOut}`);
  const runId = m[1];

  waitFor(() => {
    const ls = run(PORTAL, ['ls', 'agent/req/peer-b/'], peerB, cleanEnv);
    return ls.includes(runId);
  }, 15000, 'peer-b receives remote agent request over Portal');

  run(AGENT, ['worker', '--once', '--host', 'peer-b', '--portal', PORTAL], peerB, stubEnv);

  const taskOnA = waitFor(() => {
    const tasks = JSON.parse(run(AGENT, ['ps', '--all', '--json', '--portal', PORTAL], peerA, cleanEnv));
    const found = tasks.find((t) => t.run_id === runId && t.status === 'completed');
    return found || null;
  }, 15000, 'peer-a receives completed task result from peer-b');

  assert.equal(taskOnA.node, 'peer-b');
  assert.equal(taskOnA.exit_code, 0);
  assert(taskOnA.recent_output.some((l) => l.includes('STUB_AGY_OK')));

  const injOut = run(AGENT, ['inject', runId, '--message', 'great job peer-b', '--portal', PORTAL], peerA, cleanEnv).trim();
  assert(injOut.includes(`INJECTED run_id=${runId}`));

  const inspected = JSON.parse(run(AGENT, ['inspect', runId, '--json', '--portal', PORTAL], peerA, cleanEnv));
  assert(inspected.injected.some((x) => x.message === 'great job peer-b'));
  console.log(`PASS Act 3: cross-peer dispatch (${runId}), execution, replication, and inject verified`);
  passed++;

  console.log(`AGENT-TEST OK (${passed}/3 acts passed)`);
} finally {
  for (const dir of [peerA, peerB]) {
    try { run(PORTAL, ['watch', 'stop'], dir, cleanEnv); } catch (_) {}
  }
  fs.rmSync(tmp, { recursive: true, force: true });
}
