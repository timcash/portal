#!/usr/bin/env node
'use strict';

// End-to-end live 2-peer integration test for `portal-screen` (`dev/screen`).
// Verifies self-check, doctor, display & window enumeration, native OCR with
// bounding-box text search, FFmpeg record & QUIC stream dry-run pipelines,
// node capability advertisement over Portal KV (PSN1), and cross-peer remote
// request/result dispatch (PSQ1/PSR1) across two real Portal peers.

const assert = require('node:assert/strict');
const { execFileSync, spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const REPO = path.resolve(__dirname, '../..');
const PORTAL = path.join(REPO, process.platform === 'win32' ? 'portal.exe' : 'portal');
const SCREEN = path.join(REPO, process.platform === 'win32' ? 'portal-screen.exe' : 'portal-screen');

function run(bin, args, cwd, env = process.env) {
  return execFileSync(bin, args, { cwd, env, encoding: 'utf8', timeout: 45000 });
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

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'portal-screen-test-'));
const peerA = path.join(tmp, 'peer-a');
const peerB = path.join(tmp, 'peer-b');
fs.mkdirSync(peerA);
fs.mkdirSync(peerB);

let workerProc = null;
let passed = 0;

try {
  // Act 1: --self-check, doctor, displays, windows, and record/stream dry-run pipelines
  const sc = run(SCREEN, ['--self-check'], peerA).trim();
  assert(sc.startsWith('OK portal-screen '), `unexpected self-check: ${sc}`);

  const doc = run(SCREEN, ['doctor', '--portal', PORTAL], peerA);
  assert(doc.includes('plugin:         screen '), doc);
  assert(doc.includes('ok=true'), doc);

  const disps = run(SCREEN, ['displays', '--portal', PORTAL], peerA);
  assert(disps.includes('displays='), disps);

  const wins = run(SCREEN, ['windows', '--portal', PORTAL], peerA);
  assert(wins.includes('windows='), wins);

  const recDry = run(SCREEN, ['record', '--x', '10', '--y', '20', '--w', '640', '--h', '360', '--duration', '5', '--dry-run'], peerA).trim();
  assert(recDry.includes('ffmpeg') && recDry.includes('yuv420p') && recDry.includes('capture.mp4'), recDry);

  const stDry = run(SCREEN, ['stream', 'start', '--to', 'deadbeef01234567', '--fps', '24', '--dry-run'], peerA).trim();
  assert(stDry.includes('mpegts') && stDry.includes('send') && stDry.includes('deadbeef01234567'), stDry);

  const rxDry = run(SCREEN, ['stream', 'recv', 'deadbeef01234567', '--out', 'live.ts', '--dry-run'], peerA).trim();
  assert(rxDry.includes('recv deadbeef01234567 > live.ts'), rxDry);

  console.log('PASS Act 1: self-check, doctor, displays/windows, and record/QUIC-stream dry-runs verified');
  passed++;

  // Act 2: Deterministic native OCR verification on a generated high-contrast PNG
  const ocrPng = path.join(tmp, 'ocr-sample.png');
  run('ffmpeg', [
    '-y', '-nostdin', '-hide_banner', '-loglevel', 'error',
    '-f', 'lavfi', '-i', 'color=c=white:s=640x200:d=1',
    '-vf', "drawtext=text='PORTAL MESH 2027':fontcolor=black:fontsize=48:x=60:y=76",
    '-frames:v', '1', ocrPng,
  ], tmp);
  assert(fs.existsSync(ocrPng), 'failed to generate OCR test PNG');

  const ocrOut = run(SCREEN, ['ocr', '--image', ocrPng, '--portal', PORTAL], peerA);
  assert(ocrOut.toUpperCase().includes('PORTAL'), `OCR missed PORTAL text:\n${ocrOut}`);

  const findOut = run(SCREEN, ['ocr', '--image', ocrPng, '--find', 'PORTAL', '--portal', PORTAL], peerA);
  assert(findOut.includes('MATCH ') && findOut.includes('center=('), `OCR --find failed:\n${findOut}`);
  console.log(`PASS Act 2: native OCR recognized text & bounding box (${findOut.trim().split('\n')[0]})`);
  passed++;

  // Act 3: Live 2-peer Portal room + worker node advertisement + cross-peer remote dispatch
  run(PORTAL, ['init'], peerA);
  const pkA = run(PORTAL, ['id'], peerA).trim();
  const pkB = run(PORTAL, ['id'], peerB).trim();
  run(PORTAL, ['invite', pkB], peerA);
  run(PORTAL, ['join', pkA], peerB);

  run(PORTAL, ['watch', 'start'], peerA);
  run(PORTAL, ['watch', 'start'], peerB);

  waitFor(() => run(PORTAL, ['status'], peerB).includes('writer=true'), 20000, 'peer-b receives signed grant');

  // Start background screen worker on peer-b
  workerProc = spawn(SCREEN, ['worker', '--host', 'peer-b', '--interval', '1', '--portal', PORTAL], {
    cwd: peerB,
    stdio: 'ignore',
  });

  const nodesOnA = waitFor(() => {
    const out = run(SCREEN, ['nodes', '--portal', PORTAL], peerA);
    return out.includes('peer-b') ? out : null;
  }, 15000, 'peer-a sees peer-b screen worker node advertisement');
  assert(nodesOnA.includes('peer-b'));

  // Remote `displays` over Portal KV (PSQ1 -> PSR1)
  const remoteDisps = run(SCREEN, ['displays', '--node', 'peer-b', '--host', 'peer-a', '--portal', PORTAL], peerA);
  assert(remoteDisps.includes('displays='), remoteDisps);

  // Remote `ocr --image` over Portal KV (PSQ1 -> PSR1)
  const remoteOcr = run(SCREEN, ['ocr', '--image', ocrPng, '--find', 'MESH', '--node', 'peer-b', '--host', 'peer-a', '--portal', PORTAL], peerA);
  assert(remoteOcr.includes('MATCH ') && remoteOcr.includes('center=('), remoteOcr);

  // Remote `stream status` over Portal KV
  const remoteStream = run(SCREEN, ['stream', 'status', '--node', 'peer-b', '--host', 'peer-a', '--portal', PORTAL], peerA);
  assert(remoteStream.includes('inactive'), remoteStream);

  console.log('PASS Act 3: live 2-peer node advertisement + cross-peer remote displays/OCR/stream dispatch verified');
  passed++;

  console.log(`SCREEN-TEST OK (${passed}/3 acts passed)`);
} finally {
  if (workerProc && !workerProc.killed) {
    try { workerProc.kill('SIGTERM'); } catch (_) {}
  }
  for (const dir of [peerA, peerB]) {
    try { run(PORTAL, ['watch', 'stop'], dir); } catch (_) {}
  }
  fs.rmSync(tmp, { recursive: true, force: true });
}
