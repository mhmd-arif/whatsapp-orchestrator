/**
 * Config store — baca/tulis config.yaml (default dibuat otomatis).
 * Config adalah satu-satunya sumber kebenaran untuk daftar akun, aplikasi,
 * routing grup, dan rate limit.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import YAML from 'yaml';

export function defaultConfig() {
  return {
    server: {
      host: '127.0.0.1',
      port: 3001,
      max_body_mb: 10,
    },
    paths: {
      auth: '.wwebjs_auth', // LocalAuth: 1 folder per akun
      qr: 'data/qr',        // QR PNG disimpan di sini
      state: 'data/state.json',
    },
    queue: {
      file: 'data/queue.jsonl',
      retention_days: 7,
      retry_max: 3,
      backoff_ms: [5000, 30000, 120000],
    },
    worker: {
      poll_ms: 500,
      compact_interval_s: 3600,
    },
    whatsapp: {
      headless: true,
      executable_path: null, // null = Chrome for Testing bawaan Puppeteer
      args: [],
    },
    accounts: [
      {
        id: 'wa-main',
        name: 'Nomor Utama',
        enabled: true,
        rate_limit: { max_per_minute: 20, delay_ms: 1500 },
      },
    ],
    apps: [],
  };
}

function deepMerge(base, extra) {
  if (extra === undefined || extra === null) return base;
  if (Array.isArray(base) || Array.isArray(extra)) return extra;
  if (typeof base === 'object' && typeof extra === 'object') {
    const out = { ...base };
    for (const [k, v] of Object.entries(extra)) out[k] = deepMerge(base[k], v);
    return out;
  }
  return extra;
}

const PATH_KEYS = [
  ['queue', 'file'],
  ['paths', 'auth'],
  ['paths', 'qr'],
  ['paths', 'state'],
];

function resolvePaths(cfgPath, data) {
  const base = path.dirname(cfgPath);
  for (const [a, b] of PATH_KEYS) {
    const v = data[a]?.[b];
    if (typeof v === 'string') data[a][b] = path.resolve(base, v);
  }
  return data;
}

/** Normalisasi path absolut kembali ke relatif (biar config.yaml tetap bersih). */
function relativizePaths(cfgPath, data) {
  const base = path.dirname(cfgPath);
  for (const [a, b] of PATH_KEYS) {
    const v = data[a]?.[b];
    if (typeof v === 'string') {
      const abs = path.resolve(v);
      data[a][b] = abs.startsWith(base + path.sep) ? path.relative(base, abs) : abs;
    }
  }
  return data;
}

export function loadConfig(cfgPath) {
  const abs = path.resolve(cfgPath);
  if (!fs.existsSync(abs)) {
    const cfg = defaultConfig();
    saveConfig({ path: abs, data: cfg });
    return { path: abs, data: cfg };
  }
  const raw = fs.readFileSync(abs, 'utf8');
  let parsed;
  try {
    parsed = YAML.parse(raw) ?? {};
  } catch (err) {
    throw new Error(`config.yaml tidak valid (YAML): ${err.message}`);
  }
  const data = deepMerge(defaultConfig(), parsed);
  validateConfig(data);
  resolvePaths(abs, data);
  return { path: abs, data };
}

export function saveConfig({ path: cfgPath, data }) {
  const abs = path.resolve(cfgPath);
  const clone = structuredClone(data);
  relativizePaths(abs, clone);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  const tmp = `${abs}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, YAML.stringify(clone, { lineWidth: 0 }));
  fs.renameSync(tmp, abs);
}

function validateConfig(data) {
  if (!data.server || typeof data.server.port !== 'number') {
    throw new Error('config: server.port harus angka');
  }
  if (!Array.isArray(data.accounts) || data.accounts.length === 0) {
    throw new Error('config: minimal 1 akun WhatsApp');
  }
  const accIds = new Set();
  for (const acc of data.accounts) {
    if (!acc.id) throw new Error('config: setiap account butuh id');
    if (accIds.has(acc.id)) throw new Error(`config: account id duplikat "${acc.id}"`);
    accIds.add(acc.id);
    const rl = acc.rate_limit ?? {};
    if (typeof rl.max_per_minute !== 'number' || rl.max_per_minute < 0) {
      throw new Error(`config: account "${acc.id}" rate_limit.max_per_minute tidak valid`);
    }
  }
  const appIds = new Set();
  for (const app of data.apps) {
    if (!app.id) throw new Error('config: setiap app butuh id');
    if (appIds.has(app.id)) throw new Error(`config: app id duplikat "${app.id}"`);
    appIds.add(app.id);
    if (!app.api_key) throw new Error(`config: app "${app.id}" tidak punya api_key (pakai "wa-gw apps add")`);
    if (!accIds.has(app.account)) {
      throw new Error(`config: app "${app.id}" menunjuk account "${app.account}" yang tidak ada`);
    }
  }
  const wa = data.whatsapp ?? {};
  if (wa.executable_path != null && typeof wa.executable_path !== 'string') {
    throw new Error('config: whatsapp.executable_path harus string atau null');
  }
  if (wa.args != null && !Array.isArray(wa.args)) {
    throw new Error('config: whatsapp.args harus array');
  }
}

export function findApp(cfgData, id) {
  return (cfgData.apps ?? []).find((a) => a.id === id) ?? null;
}

export function findAppByKey(cfgData, key) {
  return (cfgData.apps ?? []).find((a) => a.api_key === key) ?? null;
}

export function findAccount(cfgData, id) {
  return (cfgData.accounts ?? []).find((a) => a.id === id) ?? null;
}

export function generateApiKey() {
  return 'sk-' + crypto.randomBytes(24).toString('hex');
}
