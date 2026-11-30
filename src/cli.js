/**
 * CLI (wa-gw) — kelola config, trigger QR, lihat status & statistik.
 *
 *   wa-gw serve                    # jalankan API + worker + sesi WhatsApp
 *   wa-gw apps list|add|rm|key|group
 *   wa-gw accounts list
 *   wa-gw qr <account>             # scan ulang QR (linked device)
 *   wa-gw status                   # antrian pending + status akun
 *   wa-gw stats                    # ringkasan terkirim/gagal (hari ini)
 */
import fs from 'node:fs';
import path from 'node:path';
import { program } from 'commander';
import {
  loadConfig,
  saveConfig,
  findApp,
  findAccount,
  generateApiKey,
} from './config.js';
import { Queue } from './queue.js';
import { WAManager } from './whatsapp.js';
import { parseInviteCode } from './invite.js';

const CONFIG_PATH = process.env.WA_GW_CONFIG || 'config.yaml';

function cfg() {
  return loadConfig(CONFIG_PATH);
}

function readStateFile(cfgPath) {
  const stateFile = path.resolve(cfgPath.data.paths?.state ?? 'data/state.json');
  try {
    return JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  } catch {
    return { updated_at: null, accounts: {} };
  }
}

function maskKey(key) {
  if (!key) return '-';
  return key.slice(0, 6) + '…' + key.slice(-4);
}

function localBase(server) {
  const host = !server.host || server.host === '0.0.0.0' || server.host === '::' ? '127.0.0.1' : server.host;
  return `http://${host}:${server.port}`;
}

async function isServerUp(base) {
  try {
    const res = await fetch(`${base}/health`, { signal: AbortSignal.timeout(1200) });
    return res.ok;
  } catch {
    return false;
  }
}

async function waitForAccountReady(wa, accountId, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const state = wa.stateOf(accountId);
    if (state === 'ready') return;
    if (state === 'auth_failure') throw new Error('auth_failure — coba "wa-gw qr <account>"');
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`timeout menunggu akun "${accountId}" ready`);
}

function printResolved(result) {
  console.log(`Nama grup : ${result.name ?? '(tidak diketahui)'}`);
  console.log(`ID grup   : ${result.id ?? '-'}`);
  if (result.joined) console.log('Status    : joined');
}

// ---------------------------------------------------------------------------
// serve
// ---------------------------------------------------------------------------
program
  .command('serve')
  .description('jalankan API server + worker + sesi WhatsApp')
  .option('--no-whatsapp', 'jalankan tanpa sesi WhatsApp (untuk testing API/antrian)')
  .option('--log <level>', 'level log: info|quiet', 'info')
  .action(async (opts) => {
    const cfgPath = cfg();
    const { data } = cfgPath;
    const log = opts.log === 'quiet' ? () => {} : (...a) => console.log(...a);

    const queue = new Queue(data.queue.file);
    const wa = opts.whatsapp === false ? null : new WAManager({
      accounts: data.accounts,
      authDir: data.paths.auth,
      qrDir: data.paths.qr,
      stateFile: data.paths.state,
      browser: data.whatsapp,
      log,
    });

    const getAccountStates = () =>
      data.accounts.map((acc) => ({
        id: acc.id,
        name: acc.name,
        state: wa ? wa.stateOf(acc.id) : (readStateFile(cfgPath).accounts[acc.id]?.state ?? 'offline'),
        connected: wa ? wa.isReady(acc.id) : false,
      }));

    const getGroups = wa ? (accountId) => wa.listGroups(accountId) : null;
    const resolveInvite = wa
      ? (accountId, invite, o) => wa.resolveInvite(accountId, invite, o)
      : null;

    const { buildApp, startServer } = await import('./server.js');
    const { Worker } = await import('./worker.js');
    const app = buildApp({ config: cfgPath, queue, getAccountStates, getGroups, resolveInvite });
    const server = await startServer({ config: cfgPath, app });

    wa?.start();
    const worker = new Worker({ queue, wa, config: cfgPath, log });
    if (wa) worker.start();
    if (!wa) log('[serve] --no-whatsapp: worker nonaktif, antrian hanya ditampung');

    log(`\nWhatsApp Orchestrator aktif`);
    log(`  API    : http://${data.server.host}:${data.server.port}`);
    log(`  Health : http://${data.server.host}:${data.server.port}/health`);
    log(`  Akun   : ${data.accounts.filter((a) => a.enabled !== false).map((a) => a.id).join(', ') || '-'}`);
    log(`  Apps   : ${data.apps.length} terdaftar`);
    log(`  Queue  : ${queue.counts().pending} pending\n`);

    let shutting = false;
    const shutdown = async () => {
      if (shutting) return;
      shutting = true;
      log('\n[serve] shutting down...');
      worker.stop();
      server.close(() => {});
      await wa?.stop();
      process.exit(0);
    };
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
  });

// ---------------------------------------------------------------------------
// init
// ---------------------------------------------------------------------------
program
  .command('init')
  .description('buat config.yaml default kalau belum ada')
  .action(() => {
    const { path: p, data } = cfg();
    console.log(`Config siap: ${p}`);
    console.log(`Akun: ${data.accounts.map((a) => a.id).join(', ')}`);
    console.log('Langkah berikutnya: wa-gw apps add <id>, lalu wa-gw serve → scan QR.');
  });

// ---------------------------------------------------------------------------
// apps
// ---------------------------------------------------------------------------
const apps = program.command('apps').description('kelola aplikasi (API key)');

apps
  .command('list')
  .description('daftar aplikasi terdaftar')
  .action(() => {
    const { data } = cfg();
    if (!data.apps.length) return console.log('(belum ada aplikasi)');
    for (const a of data.apps) {
      const rl = a.rate_limit ? `${a.rate_limit.max_per_minute}/min` : '-';
      console.log(
        `${a.id}\taccount=${a.account}\tgroup=${a.default_group ?? '-'}\tkey=${maskKey(a.api_key)}\trate=${rl}`
      );
    }
  });

apps
  .command('add <id>')
  .description('tambah aplikasi (generate api_key kalau tidak diberikan)')
  .option('--account <id>', 'akun WhatsApp yang dipakai')
  .option('--group <gid>', 'default grup tujuan')
  .option('--key <key>', 'api_key manual (default: generate otomatis)')
  .action((id, opts) => {
    const cfgPath = cfg();
    const { data } = cfgPath;
    if (findApp(data, id)) return console.error(`app "${id}" sudah ada`);
    const account = opts.account ?? data.accounts[0]?.id;
    if (!findAccount(data, account)) {
      return console.error(`account "${account}" tidak ada. Tersedia: ${data.accounts.map((a) => a.id).join(', ')}`);
    }
    const apiKey = opts.key ?? generateApiKey();
    data.apps.push({
      id,
      api_key: apiKey,
      account,
      ...(opts.group ? { default_group: opts.group } : {}),
    });
    saveConfig(cfgPath);
    console.log(`App "${id}" ditambahkan.`);
    console.log(`API key (simpan baik-baik, cuma tampil sekali): ${apiKey}`);
  });

apps
  .command('rm <id>')
  .description('hapus aplikasi')
  .action((id) => {
    const cfgPath = cfg();
    const { data } = cfgPath;
    if (!findApp(data, id)) return console.error(`app "${id}" tidak ada`);
    data.apps = data.apps.filter((a) => a.id !== id);
    saveConfig(cfgPath);
    console.log(`App "${id}" dihapus.`);
  });

apps
  .command('key <id>')
  .description('rotate API key aplikasi')
  .action((id) => {
    const cfgPath = cfg();
    const { data } = cfgPath;
    const app = findApp(data, id);
    if (!app) return console.error(`app "${id}" tidak ada`);
    const apiKey = generateApiKey();
    app.api_key = apiKey;
    saveConfig(cfgPath);
    console.log(`API key baru untuk "${id}": ${apiKey}`);
  });

apps
  .command('group <id> <gid>')
  .description('set default grup aplikasi')
  .action((id, gid) => {
    const cfgPath = cfg();
    const { data } = cfgPath;
    const app = findApp(data, id);
    if (!app) return console.error(`app "${id}" tidak ada`);
    app.default_group = gid;
    saveConfig(cfgPath);
    console.log(`Default grup "${id}" → ${gid}`);
  });

// ---------------------------------------------------------------------------
// accounts
// ---------------------------------------------------------------------------
program
  .command('accounts list')
  .description('daftar akun WhatsApp + status sesi')
  .action(() => {
    const cfgPath = cfg();
    const state = readStateFile(cfgPath).accounts ?? {};
    for (const a of cfgPath.data.accounts) {
      const st = state[a.id]?.state ?? 'offline';
      console.log(`${a.id}\tname="${a.name}"\tstate=${st}\tenabled=${a.enabled !== false}`);
    }
  });

// ---------------------------------------------------------------------------
// groups invite — link invite → group ID
// ---------------------------------------------------------------------------
const groupsCmd = program.command('groups').description('utilitas grup WhatsApp');

groupsCmd
  .command('invite <invite>')
  .description('resolve ID grup dari link invite chat.whatsapp.com (default tanpa ikut grup)')
  .option('--account <id>', 'akun WhatsApp yang dipakai')
  .option('--join', 'ikutserta ke grup lalu kembalikan ID (ada efek samping)', false)
  .option('--timeout <s>', 'batas waktu menunggu sesi ready bila server mati', '120')
  .action(async (invite, opts) => {
    let code;
    try {
      code = parseInviteCode(invite);
    } catch (err) {
      console.error(`Gagal: ${err.message}`);
      process.exitCode = 1;
      return;
    }

    const cfgPath = cfg();
    const { data } = cfgPath;
    const accountId = opts.account ?? data.accounts[0]?.id;
    if (!findAccount(data, accountId)) {
      return console.error(`account "${accountId}" tidak ada. Tersedia: ${data.accounts.map((a) => a.id).join(', ')}`);
    }

    const base = localBase(data.server);

    // 1) Server jalan → pakai sesi WhatsApp yang sudah hidup (tanpa buka browser baru)
    if (await isServerUp(base)) {
      const appCfg = data.apps.find((a) => a.account === accountId);
      if (!appCfg) {
        return console.error(
          `Server berjalan tetapi belum ada app untuk akun "${accountId}".\n` +
            `Daftarkan dulu: wa-gw apps add <id> --account ${accountId}`
        );
      }
      try {
        const res = await fetch(`${base}/v1/groups/resolve`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${appCfg.api_key}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ invite: code, join: opts.join === true }),
          signal: AbortSignal.timeout(30000),
        });
        const payload = await res.json().catch(() => ({}));
        if (!res.ok) {
          console.error(`Gagal: ${payload.error ?? `HTTP ${res.status}`}`);
          process.exitCode = 1;
          return;
        }
        printResolved(payload);
        return;
      } catch (err) {
        console.error(`Gagal menghubungi server: ${err.message}`);
        process.exitCode = 1;
        return;
      }
    }

    // 2) Server mati → buka sesi langsung (QR muncul bila belum login)
    console.log('Server tidak berjalan — memakai sesi WhatsApp langsung...');
    const wa = new WAManager({
      accounts: data.accounts,
      authDir: data.paths.auth,
      qrDir: data.paths.qr,
      stateFile: data.paths.state,
      browser: data.whatsapp,
      onlyIds: [accountId],
    });
    wa.start();
    try {
      await waitForAccountReady(wa, accountId, Number(opts.timeout) * 1000);
      const result = await wa.resolveInvite(accountId, code, { join: opts.join === true });
      printResolved(result);
    } catch (err) {
      if (/profile.*in use|SingletonLock|ProcessSingleton|userDataDir/i.test(err.message)) {
        console.error(
          'Sesi sedang dipakai proses lain. Hentikan `wa-gw serve` dulu, atau gunakan server yang berjalan.'
        );
      } else {
        console.error(`Gagal: ${err.message}`);
      }
      process.exitCode = 1;
    } finally {
      await wa.stop();
    }
  });

// ---------------------------------------------------------------------------
// qr — scan ulang QR (linked device)
// ---------------------------------------------------------------------------
program
  .command('qr <account>')
  .description('logout + tampilkan QR baru untuk scan ulang')
  .option('--no-reset', 'jangan hapus sesi lama (cuma tampilkan QR kalau muncul)')
  .option('--timeout <s>', 'batas waktu menunggu authenticate (detik)', '300')
  .action(async (accountId, opts) => {
    const cfgPath = cfg();
    const { data } = cfgPath;
    if (!findAccount(data, accountId)) {
      return console.error(`account "${accountId}" tidak ada. Tersedia: ${data.accounts.map((a) => a.id).join(', ')}`);
    }
    const wa = new WAManager({
      accounts: data.accounts,
      authDir: data.paths.auth,
      qrDir: data.paths.qr,
      stateFile: data.paths.state,
      browser: data.whatsapp,
      onlyIds: [accountId],
    });
    if (opts.reset) await wa.reset(accountId);
    console.log(`Menunggu QR untuk "${accountId}" (maks ${opts.timeout}s)...`);
    wa.start();

    const deadline = Date.now() + Number(opts.timeout) * 1000;
    let lastState = '';
    while (Date.now() < deadline) {
      const state = wa.stateOf(accountId);
      if (state !== lastState) {
        if (state === 'ready') {
          console.log(`✓ "${accountId}" terautentikasi dan siap. Sesi tersimpan.`);
          await wa.stop();
          return;
        }
        if (state === 'auth_failure') {
          console.error(`✗ auth_failure. Coba lagi.`);
          await wa.stop();
          process.exit(1);
        }
        lastState = state;
      }
      await new Promise((r) => setTimeout(r, 500));
    }
    console.error(`Timeout: belum ter-scan dalam ${opts.timeout}s. QR tetap bisa discan saat "wa-gw serve" berjalan.`);
    await wa.stop();
    process.exit(1);
  });

// ---------------------------------------------------------------------------
// status & stats
// ---------------------------------------------------------------------------
program
  .command('status')
  .description('antrian pending + status akun')
  .action(() => {
    const cfgPath = cfg();
    const queue = new Queue(cfgPath.data.queue.file);
    const counts = queue.counts();
    const state = readStateFile(cfgPath).accounts ?? {};
    console.log('Antrian:');
    console.log(`  pending : ${counts.pending}`);
    console.log(`  sent    : ${counts.sent}`);
    console.log(`  failed  : ${counts.failed}`);
    if (counts.corrupt_lines) console.log(`  (${counts.corrupt_lines} baris korup dilewati)`);
    console.log('Akun:');
    for (const a of cfgPath.data.accounts) {
      console.log(`  ${a.id}: ${state[a.id]?.state ?? 'offline'}${a.enabled === false ? ' (disabled)' : ''}`);
    }
  });

program
  .command('stats')
  .description('ringkasan terkirim/gagal (hari ini + total)')
  .action(() => {
    const cfgPath = cfg();
    const queue = new Queue(cfgPath.data.queue.file);
    const s = queue.stats();
    console.log('Hari ini:');
    console.log(`  sent   : ${s.today.sent}`);
    console.log(`  failed : ${s.today.failed}`);
    console.log(`  queued : ${s.today.queued}`);
    console.log('Total:');
    console.log(`  sent   : ${s.total.sent}`);
    console.log(`  failed : ${s.total.failed}`);
    console.log('Per aplikasi:');
    for (const [appId, st] of s.by_app) {
      console.log(`  ${appId}: sent=${st.sent} failed=${st.failed} queued=${st.queued}`);
    }
  });

program
  .name('wa-gw')
  .description('WhatsApp Orchestrator — gateway terpusat kirim pesan ke WhatsApp')
  .version('0.1.0');

program.parseAsync(process.argv).catch((err) => {
  console.error(`Error: ${err.message}`);
  process.exit(1);
});
