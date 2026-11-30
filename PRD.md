# PRD — WhatsApp Orchestrator (WA Gateway)

## 1. Ringkasan
Membangun **satu gateway terpusat** untuk mengirim pesan (teks + gambar) ke berbagai grup WhatsApp dari banyak aplikasi/otomasi. Gateway inilah satu-satunya yang terhubung ke WhatsApp Web; aplikasi hanya mengirim lewat HTTP API.

## 2. Latar Belakang & Masalah
- WhatsApp Web (whatsapp-web.js / linked device) membatasi **4 linked device per nomor**.
- Banyak otomasi butuh kirim output ke WhatsApp (mis. project scraping Threads, alert sistem lain, laporan berkala).
- Kalau tiap otomasi login WhatsApp sendiri: slot cepat habis, sesi tersebar (sulit dikelola), dan risiko banned makin tinggi.
- Solusi: **1 orchestrator** yang memegang sesi WhatsApp, aplikasi cukup `POST`.

## 3. Tujuan & Kriteria Sukses
- Satu proses yang memegang **1 nomor** WhatsApp (desain siap ditambah nomor lain nanti).
- Aplikasi (10–30) bisa kirim teks + gambar (base64) ke grup tujuan via HTTP.
- Pesan **antri persisten (file)** → tidak hilang saat restart/gagal sementara.
- Dikelola via **file config + CLI** (tanpa dashboard).
- Satu aplikasi tidak bisa mengganggu aplikasi lain (isolasi API key & rate limit per aplikasi).

## 4. Keputusan Teknis
| Aspek | Keputusan |
| --- | --- |
| Bahasa gateway | Node.js (whatsapp-web.js + Express) |
| Sesi WhatsApp | `LocalAuth` per akun (1 sesi = 1 linked device) |
| Jumlah akun | Mulai 1, arsitektur multi-akun |
| Skala aplikasi | 10–30 aplikasi |
| Antrian | Persisten ringan (file JSONL append-only) |
| Config & admin | File YAML + CLI |
| Input media | Base64 di JSON body |
| Autentikasi | API key per aplikasi (`Authorization: Bearer <key>`) |
| Transport | HTTP (bind localhost/private network) |

## 5. Arsitektur
```
[App A: threads-monitor] ──┐
[App B: alert lain]       ──┼── POST /v1/messages (Bearer key) ──▶ Orchestrator
[App C: ...]              ──┘                                      │
                                                                    ├─ Auth & routing (config)
                                                                    ├─ Queue (file JSONL)
                                                                    ├─ Worker (kirim + retry + throttle)
                                                                    └─ WhatsApp (whatsapp-web.js, 1+ akun)
```

Komponen:
1. **API server** (Express): terima pesan, validasi API key, masukkan ke antrian, balas `202 Accepted` + `message_id`.
2. **Queue** (file JSONL): buffer pesan pending.
3. **Worker**: drain antrian → kirim via `client.sendMessage` → tandai sukses/gagal.
4. **Config store** (YAML): daftar akun, aplikasi, routing, rate limit.
5. **CLI**: kelola config, trigger QR, lihat status.

## 6. API Contract
### Kirim pesan
```
POST /v1/messages
Authorization: Bearer <app_api_key>

{
  "group": "120363...@g.us",       // opsional; fallback ke default app
  "text": "isi pesan",             // opsional
  "media": [                       // opsional (gambar)
    { "mime": "image/jpeg", "data": "<base64>", "caption": "..." }
  ],
  "priority": "normal"             // opsional: "low" | "normal" | "high"
}

→ 202 Accepted  { "message_id": "msg_xxx" }
```
### Status & kesehatan
```
GET /v1/messages/{id}   → { status: queued|sent|failed, error, sent_at }
GET /health             → { ok, ready, queue_pending, accounts: [...] }
```

## 7. Data Model & Config
### Config (`config.yaml`)
```yaml
server:
  host: 127.0.0.1
  port: 3001

accounts:
  - id: wa-main
    name: "Nomor Utama"
    rate_limit: { max_per_minute: 20, delay_ms: 1500 }

apps:
  - id: threads-monitor
    api_key: "sk-xxxx"
    account: wa-main
    default_group: "120363433382523033@g.us"
    rate_limit: { max_per_minute: 10 }
```

### Queue (`data/queue.jsonl`, 1 baris = 1 pesan)
```json
{"id":"msg_1","app_id":"threads-monitor","account":"wa-main","group":"120363...@g.us","text":"...","media":[],"status":"pending","retries":0,"created_at":"...","sent_at":null,"error":null}
```

## 8. Antrian & Retry
- Pesan ditulis ke `queue.jsonl` (append) **sebelum** dikirim → aman saat restart.
- Worker baca status `pending`, kirim, ubah ke `sent` (atau `failed` + `error`).
- Retry dengan backoff eksponensial (mis. 5s → 30s → 120s), maksimal 3x, lalu `failed`.
- Handle error transient: `detached Frame`, `Execution context was destroyed`, rate limit (429/ban), `Target closed`.
- File lama dipangkas berkala (pertahankan N hari).

## 9. Rate Limit & Throttle
- Batas **per akun** (global) dan **per aplikasi** (dari config).
- Worker menahan pengiriman agar tidak melewati `max_per_minute` + `delay_ms`.
- Tujuan: hindari banned akun WhatsApp.

## 10. CLI (`wa-gw`)
```
wa-gw serve                     # jalankan API + worker
wa-gw apps list                 # daftar aplikasi
wa-gw apps add <id>             # tambah aplikasi (generate api_key)
wa-gw apps rm <id>              # hapus aplikasi
wa-gw apps key <id>             # rotate API key
wa-gw apps group <id> <gid>     # set default grup
wa-gw accounts list             # daftar akun + status sesi
wa-gw qr <account>              # scan ulang QR (linked device)
wa-gw status                    # antrian pending + status akun
wa-gw stats                     # ringkasan terkirim/gagal (hari ini)
```

## 11. Integrasi Project Threads
- Project Threads (`wa_notify.py`) sekarang `POST` ke bridge lokal. Nanti tinggal arahkan ke orchestrator:
  - `WHATSAPP_BRIDGE_URL` → `http://<orchestrator>/v1/messages`
  - tambah `WHATSAPP_API_KEY` (di `.env`)
  - payload `{group, text, media:[{mime, data(base64), caption}]}`.
- Project Threads **tidak perlu** login WhatsApp lagi (`bridge.js` lokal dihapus).

## 12. Risiko & Mitigasi
| Risiko | Mitigasi |
| --- | --- |
| Banned akun WhatsApp | Rate limit ketat + throttle + delay; 1 akun dipakai hati-hati. |
| Sesi kadaluarsa / disconnect | CLI `wa-gw qr`; health check + notifikasi ke admin. |
| `detached Frame` / halaman reload | Retry + recovery + log. |
| Antrian file korup | Append-only + validasi per baris; backup berkala. |
| Satu akun jadi titik gagal | Multi-akun (desain), prioritas pesan, retry. |

## 13. Milestone
1. **M0 — Skeleton**: repo, config YAML, `wa-gw serve` + health, LocalAuth login + QR.
2. **M1 — Kirim dasar**: `POST /v1/messages` (teks + gambar base64) → antrian → worker → kirim.
3. **M2 — Antrian persisten + retry**: file JSONL, backoff, status endpoint.
4. **M3 — Multi-app & rate limit**: config apps, API key, routing grup, throttle per akun/app.
5. **M4 — CLI lengkap + integrasi Threads**: `apps`/`qr`/`status`/`stats`, migrasi Threads ke orchestrator.

## 14. Out of Scope (iterasi berikut)
- Dashboard web/UI.
- Database penuh (Postgres/Redis) — nanti kalau skala >30 atau butuh HA.
- Multi-node / horizontal scaling.
- Otentikasi webhook masuk (inbound message).
