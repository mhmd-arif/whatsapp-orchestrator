/**
 * Queue persisten — file JSONL append-only.
 *
 * Setiap baris = 1 record. Perubahan status DITULIS sebagai baris baru
 * (event log), bukan mengubah baris lama → crash-safe, tidak pernah korup.
 * Record terakhir per message id = status terkini. File dipangkas berkala
 * (compaction) supaya tidak tumbuh selamanya.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const PRIORITY_RANK = { high: 0, normal: 1, low: 2 };

export function newMessageId() {
  return 'msg_' + Date.now().toString(36) + '_' + crypto.randomBytes(4).toString('hex');
}

export class Queue {
  constructor(filePath) {
    this.file = path.resolve(filePath);
    this.index = new Map(); // id -> record terakhir
    this.corruptLines = 0;
    this.load();
  }

  load() {
    this.index.clear();
    this.corruptLines = 0;
    if (!fs.existsSync(this.file)) return;
    const lines = fs.readFileSync(this.file, 'utf8').split('\n');
    for (const line of lines) {
      if (!line.trim()) continue;
      try {
        const rec = JSON.parse(line);
        if (rec && rec.id) this.index.set(rec.id, rec);
      } catch {
        this.corruptLines++; // baris korup dilewati (mitigasi risiko korupsi)
      }
    }
  }

  append(rec) {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    fs.appendFileSync(this.file, JSON.stringify(rec) + '\n');
    this.index.set(rec.id, rec);
    return rec;
  }

  enqueue({ app_id, account, group, text, media, priority }) {
    return this.append({
      id: newMessageId(),
      app_id,
      account,
      group,
      text: text ?? null,
      media: media ?? [],
      priority: priority ?? 'normal',
      status: 'pending',
      retries: 0,
      next_attempt_at: null,
      created_at: new Date().toISOString(),
      sent_at: null,
      error: null,
    });
  }

  get(id) {
    return this.index.get(id) ?? null;
  }

  update(id, patch) {
    const base = this.index.get(id);
    if (!base) return null;
    return this.append({ ...base, ...patch });
  }

  /** Pesan siap kirim untuk 1 akun, urut prioritas lalu FIFO. */
  pendingFor(accountId, now = Date.now()) {
    const out = [];
    for (const rec of this.index.values()) {
      if (rec.account !== accountId) continue;
      if (rec.status !== 'pending' && rec.status !== 'retrying') continue;
      if (rec.next_attempt_at && Date.parse(rec.next_attempt_at) > now) continue;
      out.push(rec);
    }
    out.sort(
      (a, b) =>
        (PRIORITY_RANK[a.priority] ?? 1) - (PRIORITY_RANK[b.priority] ?? 1) ||
        String(a.created_at).localeCompare(String(b.created_at))
    );
    return out;
  }

  counts() {
    let pending = 0,
      sent = 0,
      failed = 0;
    for (const rec of this.index.values()) {
      if (rec.status === 'sent') sent++;
      else if (rec.status === 'failed') failed++;
      else pending++; // pending + retrying
    }
    return { pending, sent, failed, total: this.index.size, corrupt_lines: this.corruptLines };
  }

  stats() {
    const today = new Date().toISOString().slice(0, 10);
    const s = {
      today: { sent: 0, failed: 0, queued: 0 },
      total: { sent: 0, failed: 0, queued: 0 },
      by_app: new Map(),
    };
    for (const rec of this.index.values()) {
      if (!s.by_app.has(rec.app_id)) {
        s.by_app.set(rec.app_id, { sent: 0, failed: 0, queued: 0 });
      }
      const bucket = rec.status === 'sent' ? 'sent' : rec.status === 'failed' ? 'failed' : 'queued';
      const day = (rec.sent_at ?? rec.created_at ?? '').slice(0, 10);
      s.total[bucket]++;
      s.by_app.get(rec.app_id)[bucket]++;
      if (day === today) s.today[bucket]++;
    }
    return s;
  }

  /** Pangkas file: pertahankan record terakhir per id; buang sent/failed > N hari. */
  compact(retentionDays = 7) {
    const cutoff = Date.now() - retentionDays * 86400_000;
    const kept = [];
    let removed = 0;
    for (const rec of this.index.values()) {
      const isDone = rec.status === 'sent' || rec.status === 'failed';
      const created = Date.parse(rec.created_at ?? 0);
      if (isDone && created < cutoff) {
        removed++;
        continue;
      }
      kept.push(rec);
    }
    kept.sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)));
    const tmp = `${this.file}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, kept.map((r) => JSON.stringify(r)).join('\n') + (kept.length ? '\n' : ''));
    fs.renameSync(tmp, this.file);
    this.load();
    return { kept: kept.length, removed };
  }
}
