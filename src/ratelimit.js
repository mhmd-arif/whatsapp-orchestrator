/**
 * Rate limiter sederhana (sliding window) — per akun (global) & per aplikasi.
 * Worker memanggil waitMs() sebelum kirim; kalau > 0, pengiriman ditunda.
 */
export class RateLimiter {
  constructor(limits = {}) {
    let max = limits.max_per_minute;
    if (!Number.isFinite(max) || max === null || max === undefined || max < 1) {
      max = Infinity; // tidak dibatasi
    }
    this.maxPerMinute = max;
    this.delayMs = Math.max(0, Number(limits.delay_ms) || 0);
    this.sends = []; // timestamp kirim terakhir (jendela 60 dtk)
    this.lastAt = 0;
  }

  /** ms yang harus ditunggu sebelum boleh kirim (0 = boleh sekarang). */
  waitMs(now = Date.now()) {
    const cutoff = now - 60_000;
    while (this.sends.length && this.sends[0] <= cutoff) this.sends.shift();
    let wait = 0;
    if (this.sends.length >= this.maxPerMinute) {
      wait = this.sends[0] + 60_000 - now; // tunggu slot jendela kosong
    }
    const gap = this.lastAt + this.delayMs - now;
    if (gap > wait) wait = gap;
    return Math.max(0, wait);
  }

  record(now = Date.now()) {
    this.sends.push(now);
    this.lastAt = now;
  }
}
