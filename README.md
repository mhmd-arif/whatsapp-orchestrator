# WhatsApp Orchestrator (WA Gateway)

Satu gateway terpusat untuk mengirim pesan (teks + gambar) ke grup WhatsApp dari banyak aplikasi/otomasi. Gateway ini **satu-satunya** yang login ke WhatsApp Web; aplikasi lain cukup `POST` HTTP — tidak pakai sesi WhatsApp sendiri (hemat slot linked device, sesi terkelola di satu tempat).

## Cara kerja

```
[App A: threads-monitor] ──┐
[App B: alert lain]       ──┼── POST /v1/messages (Bearer key) ──▶ Orchestrator
[App C: ...]              ──┘                                      │
                                                                    ├─ Auth & routing (config.yaml)
                                                                    ├─ Queue (data/queue.jsonl, append-only)
                                                                    ├─ Worker (kirim + retry + throttle)
                                                                    └─ WhatsApp (whatsapp-web.js, 1+ akun)
```

- **API server** (Express) → validasi API key → tulis ke antrian → balas `202 + message_id`.
- **Queue** → file JSONL append-only; setiap perubahan status ditulis sebagai baris baru (crash-safe). Aman saat restart.
- **Worker** → drain antrian, kirim via `client.sendMessage`, retry backoff (5s→30s→120s, maks 3x), throttle per akun & per aplikasi.
- **Config** → `config.yaml`: akun, aplikasi, routing grup, rate limit.
- **CLI** → `wa-gw`: kelola apps, trigger QR, status, stats.

## Quickstart

```bash
npm install

# 0. config.yaml dibuat otomatis saat pertama dijalankan; atau salin template:
cp config.example.yaml config.yaml

# (opsional) dapatkan group ID dari link invite
node bin/wa-gw.js groups invite "https://chat.whatsapp.com/XXXXXXXX"

# 1. daftarkan aplikasi (generate API key)
node bin/wa-gw.js apps add threads-monitor --account wa-main --group "120363...@g.us"

# 2. jalankan gateway — scan QR dengan HP (WhatsApp → Perangkat Tertaut)
node bin/wa-gw.js serve

# 3. kirim pesan dari aplikasi mana pun
curl -X POST http://127.0.0.1:3001/v1/messages \
  -H "Authorization: Bearer <api_key>" \
  -H "Content-Type: application/json" \
  -d '{"text": "halo grup!"}'
```

Saat pertama kali `serve`, QR muncul di terminal dan tersimpan di `data/qr/<account>.png` (untuk server headless). Setelah ter-scan, sesi tersimpan di `.wwebjs_auth/` — tidak perlu scan lagi selama sesi valid.

## API

> Panduan langkah-demi-langkah untuk aplikasi klien: **[docs/INTEGRASI.md](docs/INTEGRASI.md)**.

### Kirim pesan
```
POST /v1/messages
Authorization: Bearer <app_api_key>

{
  "group": "120363...@g.us",       // opsional; fallback ke default_group app
  "text": "isi pesan",             // opsional
  "media": [                       // opsional (gambar/berkas)
    { "mime": "image/jpeg", "data": "<base64>", "caption": "..." }
  ],
  "priority": "normal"             // opsional: low | normal | high
}

→ 202 { "message_id": "msg_xxx", "status": "queued" }
```
- `media[].data` bisa base64 polos atau dengan prefix `data:image/png;base64,...`.
- Minimal salah satu dari `text` / `media` wajib ada.
- `400` validasi gagal, `401` API key salah, `413` body > `max_body_mb` (default 10 MB).

### Status pesan
```
GET /v1/messages/{id}   (Bearer key, hanya bisa melihat pesan milik app sendiri)
→ { "id", "status": "queued|sent|failed", "error", "retries", "created_at", "sent_at" }
```

### Health
```
GET /health
→ { "ok": true, "ready": true|false, "queue_pending": 0, "accounts": [{ "id", "name", "state" }] }
```
`ready: true` = minimal 1 akun terhubung dan siap kirim.

### Daftar grup (untuk cari group ID)
```
GET /v1/groups   (Bearer key)
→ { "groups": [{ "id": "120363...@g.us", "name": "Nama Grup" }] }
```
Memakai sesi WhatsApp yang sedang aktif; `503` kalau akun belum ready.

### Resolve invite link → group ID
```
POST /v1/groups/resolve   (Bearer key)

{ "invite": "https://chat.whatsapp.com/XXXXXXXX", "join": false }
→ { "id": "120363...@g.us", "name": "Nama Grup", "joined": false }
```
- `join: false` (default) hanya membaca info invite — **tidak** ikut grup.
- `join: true` = ikut grup dulu (efek samping: akun jadi anggota) lalu kembalikan ID; berguna bila info invite tidak memuat ID.
- Input boleh URL lengkap (`chat.whatsapp.com/<kode>`, dengan/tanpa `https://` dan `?mode=...`) atau kode mentah.
- `400` invite tidak valid, `503` akun belum ready.

Dari CLI (kalau `serve` jalan, memakai sesi yang sudah hidup tanpa membuka browser baru):

```bash
node bin/wa-gw.js groups invite "https://chat.whatsapp.com/XXXXXXXX"
# Nama grup : Threat Monitoring
# ID grup   : 120363...@g.us
```

Kalau `serve` sedang mati, command ini membuka sesi langsung (QR bila perlu). Pakai `--join` untuk ikut grup.

## CLI (`node bin/wa-gw.js`)

```
wa-gw serve                    # API + worker + sesi WhatsApp (opsi: --no-whatsapp untuk testing)
wa-gw init                     # buat config.yaml default
wa-gw apps list                # daftar aplikasi
wa-gw apps add <id>            # tambah aplikasi (generate api_key)
wa-gw apps rm <id>             # hapus aplikasi
wa-gw apps key <id>            # rotate API key
wa-gw apps group <id> <gid>    # set default grup
wa-gw accounts list            # daftar akun + status sesi
wa-gw groups invite <link>     # resolve link invite → group ID (--join untuk ikut grup)
wa-gw qr <account>             # logout + scan ulang QR (--no-reset untuk tidak hapus sesi)
wa-gw status                   # antrian pending + status akun
wa-gw stats                    # ringkasan terkirim/gagal (hari ini + per app)
```

Lokasi config bisa diubah via env `WA_GW_CONFIG=/path/config.yaml`.

## Config (`config.yaml`)

> `config.yaml` berisi API key asli → **tidak di-commit** (lihat `.gitignore`). Template yang di-commit: `config.example.yaml`.

```yaml
server:
  host: 127.0.0.1          # bind localhost/private network
  port: 3001
  max_body_mb: 10

queue:
  file: data/queue.jsonl
  retention_days: 7        # sent/failed > 7 hari dipangkas
  retry_max: 3
  backoff_ms: [5000, 30000, 120000]

worker:
  poll_ms: 500
  compact_interval_s: 3600

whatsapp:
  headless: true
  executable_path: null    # null = Chrome for Testing bawaan Puppeteer
  args: []

accounts:                  # 1 akun = 1 linked device; siap multi-akun
  - id: wa-main
    name: "Nomor Utama"
    enabled: true
    rate_limit: { max_per_minute: 20, delay_ms: 1500 }

apps:                      # kelola via CLI; api_key jangan di-share
  - id: threads-monitor
    api_key: "sk-xxxx"
    account: wa-main
    default_group: "120363...@g.us"
    rate_limit: { max_per_minute: 10 }   # opsional, batas per app
```

## Integrasi aplikasi lain

Aplikasi cukup simpan 2 env dan kirim `POST` (contoh Python — pola sama untuk bahasa apa pun):

```python
import os, json, base64, requests

def wa_send(group: str, text: str | None = None, image_bytes: bytes | None = None):
    media = []
    if image_bytes is not None:
        media = [{"mime": "image/jpeg", "data": base64.b64encode(image_bytes).decode(), "caption": text}]
    r = requests.post(
        os.environ["WHATSAPP_BRIDGE_URL"] + "/v1/messages",
        headers={"Authorization": f"Bearer {os.environ['WHATSAPP_API_KEY']}"},
        json={"group": group, "text": text if not media else None, "media": media},
        timeout=15,
    )
    r.raise_for_status()
    return r.json()["message_id"]
```

Contoh env aplikasi (mis. project Threads):
```
WHATSAPP_BRIDGE_URL=http://127.0.0.1:3001
WHATSAPP_API_KEY=sk-xxxx
```
Aplikasi **tidak perlu login WhatsApp lagi** — bridge lokal lama bisa dihapus.

## Operasional

- **Antrian persisten**: pesan tertulis ke disk sebelum dikirim; restart tidak menghilangkan pesan. Status di-update via append (last-wins per id), file dikompaksi berkala.
- **Retry**: error transient WhatsApp Web (`detached Frame`, `Execution context was destroyed`, `Target closed`, rate limit/429, timeout) di-retry dengan backoff; error lain langsung `failed`.
- **Throttle**: worker menahan pengiriman agar tidak melewati `max_per_minute` + `delay_ms` per akun (dan per app bila di-set) — proteksi dari banned.
- **Sesi putus**: state akun bisa dilihat di `wa-gw status` / `GET /health`; scan ulang dengan `wa-gw qr <account>`.
- **Isolasi**: setiap app hanya bisa melihat status pesan miliknya sendiri (API key berbeda per app).

## Testing

```bash
npm run smoke   # API + queue end-to-end tanpa sesi WhatsApp nyata (pakai dir sementara)
```

## Windows

Berjalan di Windows 10/11 dengan Node.js LTS (>=18), tanpa perubahan kode:

```powershell
npm install
node bin\wa-gw.js apps add threat-monitoring --group "120363...@g.us"
node bin\wa-gw.js serve      # scan QR → PNG di data\qr\wa-main.png
```

- `npm install` pertama mengunduh **Chrome for Testing** untuk Windows (~150 MB) ke `%USERPROFILE%\.cache\puppeteer` — tidak perlu install Chrome terpisah.
- QR paling nyaman discan lewat **Windows Terminal**; di `cmd.exe` tampilan blok bisa berantakan (PNG di `data\qr\` tetap valid).
- Autostart: Task Scheduler → Program `node`, Arguments `C:\path\whatsapp-orchestrator\bin\wa-gw.js serve`, Start in: folder project. Alternatif: NSSM/WinSW.
- `Ctrl+C` menghentikan proses dengan rapi (SIGINT didukung).
- Bind `127.0.0.1` tidak memicu prompt firewall.

### Chrome sistem vs Chrome for Testing

Secara default orchestrator memakai **Chrome for Testing** bawaan Puppeteer — **bukan** Chrome yang terinstall di komputer. Untuk memakai Chrome sistem:

```yaml
whatsapp:
  executable_path: "C:/Program Files/Google/Chrome/Application/chrome.exe"
```

Path umum di Windows: `C:/Program Files (x86)/Google/Chrome/Application/chrome.exe`. Di macOS: `/Applications/Google Chrome.app/Contents/MacOS/Google Chrome`.

Saat `serve` berjalan, baris pertama log menunjukkan browser yang dipakai:

```
[wa] browser: Chrome for Testing (bawaan Puppeteer), headless=true
```

## Struktur

```
bin/wa-gw.js         entry CLI
src/config.js        config store (YAML load/save/validate)
src/queue.js         antrian JSONL append-only + kompaksi + stats
src/ratelimit.js     sliding window per akun/app
src/invite.js        parse link invite chat.whatsapp.com → group ID
src/whatsapp.js      manajer sesi whatsapp-web.js (multi-akun, QR, state)
src/worker.js        drain antrian, retry backoff, throttle
src/server.js        Express API (/v1/messages, /v1/groups, /health)
src/cli.js           perintah CLI
data/                queue.jsonl, state.json, qr/ (tidak di-commit)
.wwebjs_auth/        sesi WhatsApp per akun (tidak di-commit)
```

## Batasan & risiko

- whatsapp-web.js bukan API resmi WhatsApp — selalu ada risiko banned; pakai rate limit ketat dan 1 nomor dengan hati-hati.
- Belum mendukung inbound message (webhook masuk) & dashboard — out of scope iterasi ini.
- Skala >30 aplikasi atau butuh HA → pertimbangkan DB penuh (Postgres/Redis), di luar scope saat ini.
