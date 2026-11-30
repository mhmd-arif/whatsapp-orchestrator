#!/usr/bin/env node
/**
 * Smoke test end-to-end (tanpa sesi WhatsApp nyata):
 * server --no-whatsapp → POST teks/media → 202 → queue.jsonl → status endpoint
 * → isolasi antar app → auth → kompaksi antrian.
 *
 * Pakai config + data sementara di /tmp supaya tidak menyentuh config asli.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const PORT = 3100 + Math.floor(Math.random() * 500);
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-gw-smoke-'));
const cfgFile = path.join(tmp, 'config.yaml');

fs.writeFileSync(
  cfgFile,
  `server:
  host: 127.0.0.1
  port: ${PORT}
  max_body_mb: 10
paths:
  auth: ${path.join(tmp, 'auth')}
  qr: ${path.join(tmp, 'qr')}
  state: ${path.join(tmp, 'state.json')}
queue:
  file: ${path.join(tmp, 'queue.jsonl')}
  retention_days: 7
  retry_max: 3
  backoff_ms: [10, 20, 40]
worker:
  poll_ms: 50
  compact_interval_s: 3600
accounts:
  - id: wa-main
    name: Smoke
    enabled: true
    rate_limit: { max_per_minute: 1000, delay_ms: 0 }
apps:
  - id: app-a
    api_key: sk-test-a
    account: wa-main
    default_group: 123@g.us
  - id: app-b
    api_key: sk-test-b
    account: wa-main
`
);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(url, tries = 40) {
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fetch(url);
      if (r.ok) return r;
    } catch {
      /* server belum naik */
    }
    await sleep(250);
  }
  throw new Error('server tidak siap: ' + url);
}

let passed = 0;
let failed = 0;
const check = (name, cond, extra = '') => {
  if (cond) {
    passed++;
    console.log(`  ✓ ${name}`);
  } else {
    failed++;
    console.log(`  ✗ ${name} ${extra}`);
  }
};

const base = `http://127.0.0.1:${PORT}`;
const jsonHeaders = { 'Content-Type': 'application/json' };
const auth = (k) => ({ ...jsonHeaders, Authorization: `Bearer ${k}` });

console.log('Smoke test WhatsApp Orchestrator (API + queue, tanpa sesi WA):\n');

const proc = spawn('node', ['bin/wa-gw.js', 'serve', '--no-whatsapp', '--log', 'quiet'], {
  cwd: process.cwd(),
  env: { ...process.env, WA_GW_CONFIG: cfgFile },
  stdio: 'ignore',
});

try {
  await waitFor(`${base}/health`);

  const health = await (await fetch(`${base}/health`)).json();
  check('GET /health → ok:true, ready:false', health.ok === true && health.ready === false);

  let r = await fetch(`${base}/v1/messages`, {
    method: 'POST',
    headers: auth('sk-test-a'),
    body: JSON.stringify({ text: 'halo', priority: 'high' }),
  });
  const m1 = (await r.json()).message_id;
  check('POST teks → 202 + message_id', r.status === 202 && /^msg_/.test(m1), `got ${r.status}`);

  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
  r = await fetch(`${base}/v1/messages`, {
    method: 'POST',
    headers: auth('sk-test-a'),
    body: JSON.stringify({ media: [{ mime: 'image/png', data: png, caption: 'gambar' }] }),
  });
  check('POST media base64 → 202', r.status === 202, `got ${r.status}`);

  r = await fetch(`${base}/v1/messages`, {
    method: 'POST',
    headers: auth('sk-test-b'),
    body: JSON.stringify({ text: 'dari b', group: '999@g.us' }),
  });
  const m2 = (await r.json()).message_id;
  check('POST app-b (group eksplisit) → 202', r.status === 202);

  r = await fetch(`${base}/v1/messages`, {
    method: 'POST',
    headers: auth('sk-salah'),
    body: JSON.stringify({ text: 'x' }),
  });
  check('API key salah → 401', r.status === 401, `got ${r.status}`);

  r = await fetch(`${base}/v1/messages`, {
    method: 'POST',
    headers: auth('sk-test-a'),
    body: JSON.stringify({}),
  });
  check('body kosong → 400', r.status === 400, `got ${r.status}`);

  r = await fetch(`${base}/v1/messages`, {
    method: 'POST',
    headers: auth('sk-test-a'),
    body: JSON.stringify({ text: 'bad media', media: [{ mime: 'image/png', data: '!!bukan-base64!!' }] }),
  });
  check('base64 invalid → 400', r.status === 400, `got ${r.status}`);

  r = await fetch(`${base}/v1/messages`, {
    method: 'POST',
    headers: auth('sk-test-a'),
    body: '{bukan json',
  });
  const badJson = await r.json().catch(() => ({}));
  check('JSON invalid → 400 + error JSON', r.status === 400 && !!badJson.error, `got ${r.status}`);

  r = await fetch(`${base}/v1/groups`, { headers: auth('sk-test-a') });
  check('GET /v1/groups tanpa sesi WA → 501', r.status === 501, `got ${r.status}`);

  r = await fetch(`${base}/v1/groups/resolve`, {
    method: 'POST',
    headers: auth('sk-test-a'),
    body: JSON.stringify({ invite: 'https://chat.whatsapp.com/AbCdEf123456' }),
  });
  check('POST /v1/groups/resolve tanpa sesi WA → 501', r.status === 501, `got ${r.status}`);

  r = await fetch(`${base}/v1/messages/${m1}`, { headers: auth('sk-test-a') });
  const s1 = await r.json();
  check('GET status → queued', r.status === 200 && s1.status === 'queued', `got ${r.status}`);

  r = await fetch(`${base}/v1/messages/${m2}`, { headers: auth('sk-test-a') });
  check('isolasi antar app → 404', r.status === 404, `got ${r.status}`);

  r = await fetch(`${base}/v1/messages/msg_tidakada`, { headers: auth('sk-test-a') });
  check('id tidak dikenal → 404', r.status === 404);

  const lines = fs.readFileSync(path.join(tmp, 'queue.jsonl'), 'utf8').trim().split('\n');
  check('3 record di queue.jsonl (persisten)', lines.length === 3, `got ${lines.length}`);
} catch (err) {
  failed++;
  console.log(`  ✗ ${err.message}`);
} finally {
  proc.kill('SIGTERM');
  await sleep(400);
}

// Setelah server mati: tes kompaksi + append-only update
try {
  const { Queue } = await import('../src/queue.js');
  const qFile = path.join(tmp, 'queue.jsonl');
  const q = new Queue(qFile);
  const rec = q.pendingFor('wa-main')[0];
  check('pendingFor mengurutkan prioritas (high dulu)', rec?.priority === 'high', `got ${rec?.priority}`);
  q.update(rec.id, { status: 'sent', sent_at: new Date().toISOString() });
  const after = new Queue(qFile).get(rec.id);
  check('update status via append (last-wins)', after?.status === 'sent');
  const { kept, removed } = q.compact(7);
  check('compact berjalan', typeof kept === 'number' && kept >= 2, `kept=${kept} removed=${removed}`);

  const { parseInviteCode, pickGroupId } = await import('../src/invite.js');
  check('parse URL invite', parseInviteCode('https://chat.whatsapp.com/AbCdEf123456') === 'AbCdEf123456');
  check('parse URL + query', parseInviteCode('https://chat.whatsapp.com/AbCdEf123456?mode=ac_c') === 'AbCdEf123456');
  check('parse kode mentah', parseInviteCode('  AbCdEf123456  ') === 'AbCdEf123456');
  let rejected = false;
  try {
    parseInviteCode('https://example.com/abc');
  } catch {
    rejected = true;
  }
  check('tolak URL non-WhatsApp', rejected);
  check('pickGroupId dari Wid._serialized', pickGroupId({ id: { _serialized: '1203@g.us' } }) === '1203@g.us');
  check('pickGroupId dari string', pickGroupId({ id: '1203@g.us' }) === '1203@g.us');
} catch (err) {
  failed++;
  console.log(`  ✗ ${err.message}`);
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log(`\nHasil: ${passed} lulus, ${failed} gagal`);
process.exitCode = failed ? 1 : 0;
