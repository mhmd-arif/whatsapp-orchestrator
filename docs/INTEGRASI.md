# Panduan Integrasi — Menghubungkan Aplikasi ke WhatsApp Orchestrator

Dokumen ini untuk **pemilik aplikasi/otomasi** yang mau mengirim pesan WhatsApp lewat orchestrator. Aplikasi tidak butuh WhatsApp Web, QR, atau library WhatsApp — cukup HTTP client biasa.

## 1. Prasyarat

| Cek | Cara |
| --- | --- |
| Orchestrator jalan | `curl http://127.0.0.1:3001/health` → `"ok": true` |
| Akun WhatsApp terhubung | `"ready": true` dan `accounts[].state: "ready"` |
| App terdaftar | `node bin/wa-gw.js apps list` |

Kalau `ready: false`, jalankan `node bin/wa-gw.js serve` lalu scan QR (atau `node bin/wa-gw.js qr wa-main` bila sesi putus).

## 2. Registrasi aplikasi (sekali saja)

Setiap aplikasi punya **API key sendiri** dan 1 akun WhatsApp tujuan:

```bash
node bin/wa-gw.js apps add threat-monitoring \
  --account wa-main \
  --group "120363433382523033@g.us"
```

Output:

```
App "threat-monitoring" ditambahkan.
API key (simpan baik-baik, cuma tampil sekali): sk-e47a...
```

- Key **hanya ditampilkan sekali** — simpan di env/secret manager aplikasi.
- `--group` = default grup; aplikasi boleh mengirim tanpa field `group`.
- Tanpa `--group`, setiap request wajib menyertakan `group`.
- Kalau key bocor: `node bin/wa-gw.js apps key threat-monitoring` (key lama langsung mati).
- Rate limit per app (opsional) di `config.yaml`:

```yaml
apps:
  - id: threat-monitoring
    api_key: "sk-..."
    account: wa-main
    default_group: "120363...@g.us"
    rate_limit: { max_per_minute: 10 }   # opsional
```

## 3. Konfigurasi di aplikasi klien

Cukup 2 variabel:

```bash
WHATSAPP_BRIDGE_URL=http://127.0.0.1:3001
WHATSAPP_API_KEY=sk-e47a...
```

> `WHATSAPP_BRIDGE_URL` sengaja dinamai sama dengan bridge lama project Threads, jadi migrasi cuma ganti isi env.

## 4. Kirim pesan

### Kontrak

```
POST {WHATSAPP_BRIDGE_URL}/v1/messages
Authorization: Bearer {WHATSAPP_API_KEY}
Content-Type: application/json
```

| Field | Wajib | Keterangan |
| --- | --- | --- |
| `text` | salah satu* | Teks pesan |
| `media[]` | salah satu* | `{ mime, data(base64), caption?, filename? }` |
| `group` | tidak | ID grup `...@g.us`; fallback ke `default_group` app |
| `priority` | tidak | `low` \| `normal` \| `high` (default `normal`) |

\* Minimal satu dari `text` atau `media` harus ada.

Respons sukses:

```json
{ "message_id": "msg_mx3i3gd1_94804574", "status": "queued" }
```

**`202` berarti pesan sudah MASUK ANTRIAN, bukan berarti sudah terkirim.** Worker mengirim beberapa ratus ms kemudian.

### curl

```bash
curl -s -X POST "$WHATSAPP_BRIDGE_URL/v1/messages" \
  -H "Authorization: Bearer $WHATSAPP_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"text": "Halo dari otomasi", "priority": "normal"}'
```

### Python (requests)

```python
import base64, os, time
import requests

BASE = os.environ["WHATSAPP_BRIDGE_URL"].rstrip("/")
KEY = os.environ["WHATSAPP_API_KEY"]


def wa_send(text: str | None = None, group: str | None = None,
            image_bytes: bytes | None = None, caption: str | None = None,
            priority: str = "normal") -> str:
    media = []
    if image_bytes is not None:
        media.append({
            "mime": "image/jpeg",
            "data": base64.b64encode(image_bytes).decode(),
            "caption": caption,
        })
    body = {"priority": priority}
    if group:
        body["group"] = group
    if media:
        body["media"] = media
        if text:
            body["text"] = text
    else:
        body["text"] = text

    r = requests.post(f"{BASE}/v1/messages",
                      headers={"Authorization": f"Bearer {KEY}"},
                      json=body, timeout=15)
    if r.status_code == 401:
        raise RuntimeError("API key WhatsApp salah/kadaluarsa")
    if r.status_code >= 400:
        raise RuntimeError(f"orchestrator error {r.status_code}: {r.text}")
    return r.json()["message_id"]


def wa_wait(message_id: str, timeout_s: int = 60) -> dict:
    deadline = time.time() + timeout_s
    while time.time() < deadline:
        r = requests.get(f"{BASE}/v1/messages/{message_id}",
                         headers={"Authorization": f"Bearer {KEY}"}, timeout=10)
        r.raise_for_status()
        data = r.json()
        if data["status"] in ("sent", "failed"):
            return data
        time.sleep(1)
    return {"status": "unknown", "error": "timeout menunggu status"}


if __name__ == "__main__":
    mid = wa_send(text="✅ Tes integrasi orchestrator")
    print("queued:", mid)
    print("hasil:", wa_wait(mid))
```

### Node.js

```js
const BASE = process.env.WHATSAPP_BRIDGE_URL.replace(/\/$/, '');
const KEY = process.env.WHATSAPP_API_KEY;

export async function waSend({ text, group, media, priority = 'normal' }) {
  const res = await fetch(`${BASE}/v1/messages`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${KEY}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ text, group, media, priority }),
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) {
    throw new Error(`orchestrator ${res.status}: ${await res.text()}`);
  }
  return res.json(); // { message_id, status: "queued" }
}
```

## 5. Media (gambar/berkas)

Kirim sebagai **base64** di JSON (bukan multipart):

```json
{
  "media": [
    { "mime": "image/jpeg", "data": "<base64>", "caption": "Laporan harian" }
  ]
}
```

- Data boleh base64 polos atau dengan prefix `data:image/jpeg;base64,...`.
- Batas ukuran body: `server.max_body_mb` (default **10 MB**, base64 ~33% lebih besar dari file asli).
- Bisa kirim beberapa media dalam satu request (`media` = array); item pertama dipasangkan dengan `caption`/`text`.
- `mime` yang didukung WhatsApp: `image/jpeg`, `image/png`, `image/webp`, `video/mp4`, `audio/mpeg`, `application/pdf`.

## 6. Routing grup & cara dapat group ID

Format group ID WhatsApp adalah `<angka>@g.us` (bukan nomor telepon).

- **Paling simpel**: set `default_group` saat registrasi → aplikasi tidak perlu tahu ID sama sekali.
- **Kirim ke grup berbeda per pesan**: isi field `group`.
- **Mau lihat daftar grup beserta ID-nya?** Selama sesi WhatsApp aktif:

```bash
curl -s "$WHATSAPP_BRIDGE_URL/v1/groups" \
  -H "Authorization: Bearer $WHATSAPP_API_KEY"
```

```json
{ "groups": [ { "id": "120363433382523033@g.us", "name": "Threat Monitoring" } ] }
```

Endpoint ini memakai sesi yang sama dengan worker (tidak perlu scan ulang). Kalau server masih versi lama, restart `wa-gw serve` sekali untuk mengaktifkannya.

- **Punya link invite tapi belum tahu ID-nya?** Resolve dulu:

```bash
curl -s -X POST "$WHATSAPP_BRIDGE_URL/v1/groups/resolve" \
  -H "Authorization: Bearer $WHATSAPP_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"invite": "https://chat.whatsapp.com/XXXXXXXX"}'
```

```json
{ "id": "120363...@g.us", "name": "Threat Monitoring", "joined": false }
```

Defaultnya hanya membaca info invite (tidak ikut grup). Kirim `"join": true` bila ingin ikut grup dulu lalu mendapatkan ID — ada efek samping: akun menjadi anggota grup.

## 7. Status pesan

```bash
curl -s "$WHATSAPP_BRIDGE_URL/v1/messages/msg_xxx" \
  -H "Authorization: Bearer $WHATSAPP_API_KEY"
```

```json
{
  "id": "msg_xxx",
  "status": "queued",          // queued | sent | failed
  "error": null,
  "retries": 0,
  "created_at": "2026-12-01T08:00:00.000Z",
  "sent_at": null
}
```

- Setiap app **hanya bisa melihat status pesannya sendiri** (pesan app lain → `404`).
- `failed` disertai `error` penyebabnya; `retries` menunjukkan berapa kali dicoba ulang.
- Retry otomatis: error transient WhatsApp (detached frame, target closed, 429, timeout) dicoba ulang dengan backoff 5s → 30s → 120s, maks 3x.

## 8. Semantik antrian, prioritas & rate limit

- `POST` **selalu** cepat: pesan ditulis ke disk (`data/queue.jsonl`) lalu di-`202`. Restart server tidak menghilangkan pesan.
- **Rate limit tidak membuat POST gagal** — worker yang menahan pengiriman sesuai `max_per_minute`/`delay_ms`. Jadi aplikasi boleh burst, antrian yang menyerap.
- `priority`: `high` didahulukan, lalu `normal`, `low`. Dalam prioritas sama → FIFO.
- Urutan kirim antar aplikasi mengikuti prioritas + waktu masuk; satu app tidak bisa memblokir app lain (limit dipisah per app).
- Tidak ada idempotency key: kalau `POST` timeout **sebelum** dapat balasan, retry bisa menyebabkan dobel kirim. Untuk kasus itu, lebih aman cek `GET /health` lalu kirim ulang sekali, atau terima risiko duplikat.

## 9. Kode error

| Kode | Arti | Tindakan klien |
| --- | --- | --- |
| `202` | Diterima & masuk antrian | Simpan `message_id` |
| `400` | Validasi gagal (group kosong, media invalid, JSON rusak) | Perbaiki payload, **jangan** retry |
| `401` | API key salah/hilang | Cek env `WHATSAPP_API_KEY`, **jangan** retry |
| `404` | Message ID tidak ada / milik app lain | Cek ID, **jangan** retry |
| `413` | Body > `max_body_mb` | Kecilkan media, **jangan** retry |
| `501` | Endpoint tidak tersedia (mis. `/v1/groups` saat tanpa sesi WA) | Cek konfigurasi server |
| `503` | Akun WA belum siap (mis. `/v1/groups`) | Cek `/health`, tunggu `ready: true` |
| `5xx` | Error internal | Retry dengan backoff |

**Aturan penting:** retry hanya untuk `5xx`/koneksi putus. `4xx` = payload/kredensial salah, retry tidak akan pernah berhasil.

## 10. Keamanan

- Default bind `127.0.0.1` — hanya bisa diakses dari mesin itu.
- Orchestrator **tidak punya TLS**. Jangan expose ke internet publik.
- Untuk akses dari mesin lain di jaringan privat: ubah `server.host` di `config.yaml` (mis. `0.0.0.0` atau IP LAN), lalu batasi lewat firewall/VPN.
- API key = kredensial penuh untuk mengirim atas nama app tersebut. Simpan di env/secret manager, jangan di kode/git.
- Rotasi berkala: `node bin/wa-gw.js apps key <id>`.

## 11. Troubleshooting

| Gejala | Penyebab umum | Solusi |
| --- | --- | --- |
| `401` | Key salah / ada spasi | Cek header persis `Authorization: Bearer sk-...` |
| `400 group wajib diisi` | App tanpa `default_group` & request tanpa `group` | Set `wa-gw apps group <id> <gid>` atau kirim `group` |
| `202` tapi status tetap `queued` lama | Akun belum `ready` / sedang throttle | Cek `/health`; lihat `wa-gw status` |
| Status `failed` | Grup tidak valid / akun keluar / media rusak | Baca field `error`; cek ID grup via `/v1/groups` |
| `connection refused` | Server tidak jalan / host-port beda | `wa-gw serve`, cek `server.host/port` |
| `413` | Gambar terlalu besar | Kompres / naikkan `server.max_body_mb` |
| Pesan dobel | Retry setelah timeout | Hindari retry buta pada `POST` |
| `ready: false` | Sesi WA putus | `wa-gw qr wa-main`, scan ulang |

## 12. Checklist produksi

- [ ] API key per app (jangan share 1 key ke beberapa app)
- [ ] `default_group` di-set untuk app yang selalu kirim ke grup yang sama
- [ ] `rate_limit` per app diisi sesuai kebutuhan (mis. 10/menit)
- [ ] Klien punya timeout (`10–15s`) dan tidak retry `4xx`
- [ ] `message_id` dicatat di log app untuk audit
- [ ] Monitor `GET /health` dari app/uptime checker
- [ ] Backup `config.yaml` (berisi API key) di tempat aman
- [ ] Rotasi key saat ada karyawan/integrasi keluar
