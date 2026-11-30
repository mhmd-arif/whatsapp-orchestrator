/**
 * Worker — drain antrian → kirim via WhatsApp → tandai sukses/gagal.
 * - Retry dengan backoff eksponensial (5s → 30s → 120s), maks. 3x, lalu failed.
 * - Throttle: rate limit per akun (global) + per aplikasi.
 * - Compaction antrian berkala (pertahankan N hari).
 */
import { RateLimiter } from './ratelimit.js';
import { findApp } from './config.js';

// Error transient WhatsApp Web yang umum (PRD §8)
const TRANSIENT_PATTERNS = [
  /detached frame/i,
  /execution context was destroyed/i,
  /target closed/i,
  /rate limit/i,
  /429/,
  /timed? ?out/i,
  /navigation/i,
  /waiting for authenticat/i,
  /session (expired|closed)/i,
  /net::err/i,
];

export function isTransientError(message) {
  return TRANSIENT_PATTERNS.some((re) => re.test(message));
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class Worker {
  constructor({ queue, wa, config, log = console.log }) {
    this.queue = queue;
    this.wa = wa;
    this.cfgData = config.data;
    this.log = log;
    this.backoff = config.data.queue.backoff_ms ?? [5000, 30000, 120000];
    this.retryMax = config.data.queue.retry_max ?? 3;
    this.pollMs = config.data.worker.poll_ms ?? 500;
    this.running = false;
    this.limiters = { account: new Map(), app: new Map() };
  }

  _limiter(kind, id, limits) {
    if (!this.limiters[kind].has(id)) {
      this.limiters[kind].set(id, new RateLimiter(limits));
    }
    return this.limiters[kind].get(id);
  }

  async start() {
    if (this.running) return;
    this.running = true;
    this.compactTimer = setInterval(() => this._compact(), (this.cfgData.worker.compact_interval_s ?? 3600) * 1000);
    this._loop(); // async, tidak di-await supaya start() langsung return
  }

  stop() {
    this.running = false;
    if (this.compactTimer) clearInterval(this.compactTimer);
  }

  async _loop() {
    while (this.running) {
      try {
        await this._tick();
      } catch (err) {
        this.log(`[worker] error: ${err.message}`);
      }
      await sleep(this.pollMs);
    }
  }

  async _tick() {
    const now = Date.now();
    for (const [accId, entry] of this.wa.accounts) {
      if (!this.running) return;
      if (!this.wa.isReady(accId)) continue;
      const candidates = this.queue.pendingFor(accId, now);
      for (const msg of candidates) {
        const appCfg = findApp(this.cfgData, msg.app_id);
        const accLim = this._limiter('account', accId, entry.cfg.rate_limit ?? {});
        const appLim = appCfg?.rate_limit ? this._limiter('app', msg.app_id, appCfg.rate_limit) : null;
        const wait = Math.max(accLim.waitMs(now), appLim ? appLim.waitMs(now) : 0);
        if (wait > 0) break; // akun ini sedang di-throttle → coba akun lain
        await this._sendOne(accId, msg, accLim, appLim);
        break; // 1 pesan per akun per tick → pacing tetap terjaga
      }
    }
  }

  async _sendOne(accId, msg, accLim, appLim) {
    try {
      await this.wa.send(accId, msg);
      this.queue.update(msg.id, { status: 'sent', sent_at: new Date().toISOString(), error: null, next_attempt_at: null });
      accLim.record();
      appLim?.record();
      this.log(`[worker] sent ${msg.id} → ${msg.group} (app: ${msg.app_id})`);
    } catch (err) {
      const message = String(err?.message ?? err);
      const retries = (msg.retries ?? 0) + 1;
      if (retries <= this.retryMax && isTransientError(message)) {
        const backoff = this.backoff[retries - 1] ?? this.backoff[this.backoff.length - 1];
        this.queue.update(msg.id, {
          status: 'retrying',
          retries,
          error: message,
          next_attempt_at: new Date(Date.now() + backoff).toISOString(),
        });
        this.log(`[worker] retry ${retries}/${this.retryMax} untuk ${msg.id}: ${message}`);
      } else {
        this.queue.update(msg.id, {
          status: 'failed',
          retries,
          error: message,
          next_attempt_at: null,
        });
        this.log(`[worker] FAILED ${msg.id}: ${message}`);
      }
    }
  }

  _compact() {
    try {
      const { kept, removed } = this.queue.compact(this.cfgData.queue.retention_days ?? 7);
      this.log(`[worker] compact queue: ${kept} dipertahankan, ${removed} dibuang`);
    } catch (err) {
      this.log(`[worker] compact gagal: ${err.message}`);
    }
  }
}
