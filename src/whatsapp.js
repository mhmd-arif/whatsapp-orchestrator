/**
 * Manajer sesi WhatsApp (whatsapp-web.js + LocalAuth).
 * 1 akun = 1 client = 1 linked device. Desain multi-akun: tinggal tambah akun di config.
 *
 * - QR ditampilkan di terminal + disimpan sebagai PNG (untuk server headless).
 * - Status akun ditulis ke state file (data/state.json) supaya CLI bisa
 *   membaca status tanpa harus menjalankan browser.
 */
import fs from 'node:fs';
import path from 'node:path';
import qrcodeTerminal from 'qrcode-terminal';
import QRCode from 'qrcode';
import waPkg from 'whatsapp-web.js';
import { parseInviteCode, pickGroupId } from './invite.js';

const { Client, LocalAuth, MessageMedia } = waPkg;

const MEDIA_EXT = {
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'video/mp4': 'mp4',
  'audio/mpeg': 'mp3',
  'application/pdf': 'pdf',
  'text/plain': 'txt',
};

const BASE64_RE = /^[A-Za-z0-9+/=\s]+$/;

export function isBase64(s) {
  return s.length > 0 && BASE64_RE.test(s);
}

/** Bersihkan data base64 (hapus prefix "data:mime;base64," kalau ada). */
export function cleanBase64(s) {
  return s.replace(/^data:[^;]*;base64,/, '').replace(/\s+/g, '');
}

export function filenameForMedia(m) {
  if (m.filename) return m.filename;
  const ext = MEDIA_EXT[m.mime] ?? 'bin';
  return `media.${ext}`;
}

export class WAManager {
  constructor({ accounts, authDir, qrDir, stateFile, browser = {}, log = console.log, onlyIds = null }) {
    this.accounts = new Map(); // id -> { cfg, client, state, since }
    this.authDir = path.resolve(authDir);
    this.qrDir = path.resolve(qrDir);
    this.stateFile = path.resolve(stateFile);
    this.log = log;
    this.onlyIds = onlyIds; // kalau set, hanya akun ini yang dijalankan (untuk CLI qr)
    this.browser = browser;
    this.browserArgs = [
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-dev-shm-usage',
      ...(Array.isArray(browser.args) ? browser.args : []),
    ];
    for (const cfg of accounts) {
      this.accounts.set(cfg.id, { cfg, client: null, state: 'offline', since: Date.now() });
    }
  }

  start() {
    this.log(`[wa] browser: ${this.browser.executable_path || 'Chrome for Testing (bawaan Puppeteer)'}, headless=${this.browser.headless !== false}`);
    for (const [id, entry] of this.accounts) {
      const enabled = entry.cfg.enabled !== false;
      const selected = this.onlyIds ? this.onlyIds.includes(id) : true;
      if (enabled && selected) this._init(id);
    }
    this._writeState();
  }

  async _init(accId) {
    const entry = this.accounts.get(accId);
    if (!entry || entry.client) return entry?.client ?? null;

    const client = new Client({
      authStrategy: new LocalAuth({ clientId: accId, dataPath: this.authDir }),
      puppeteer: {
        headless: this.browser.headless !== false,
        args: this.browserArgs,
        ...(this.browser.executable_path ? { executablePath: this.browser.executable_path } : {}),
      },
    });

    client.on('qr', async (qr) => {
      this._setState(accId, 'qr');
      qrcodeTerminal.generate(qr, { small: true }, (code) => this.log(code));
      const pngPath = await this._saveQr(accId, qr);
      this.log(`[${accId}] Scan QR di atas atau buka ${pngPath}`);
    });
    client.on('authenticated', () => {
      this._setState(accId, 'authenticated');
      const png = this._qrPath(accId);
      if (fs.existsSync(png)) fs.unlinkSync(png);
    });
    client.on('ready', () => {
      this._setState(accId, 'ready');
      this.log(`[${accId}] WhatsApp siap (linked device aktif).`);
    });
    client.on('disconnected', (reason) => {
      this._setState(accId, 'disconnected');
      this.log(`[${accId}] disconnected: ${reason}`);
    });
    client.on('auth_failure', (msg) => {
      this._setState(accId, 'auth_failure');
      this.log(`[${accId}] auth_failure: ${msg}`);
    });
    client.on('change_state', (state) => this.log(`[${accId}] state: ${state}`));

    entry.client = client;
    try {
      await client.initialize();
    } catch (err) {
      this._setState(accId, 'error');
      this.log(`[${accId}] error saat initialize: ${err.message}`);
    }
    return client;
  }

  _qrPath(accId) {
    return path.join(this.qrDir, `${accId}.png`);
  }

  async _saveQr(accId, qr) {
    try {
      fs.mkdirSync(this.qrDir, { recursive: true });
      await QRCode.toFile(this._qrPath(accId), qr, { width: 480, margin: 1 });
      return this._qrPath(accId);
    } catch {
      return null;
    }
  }

  _setState(accId, state) {
    const entry = this.accounts.get(accId);
    if (!entry) return;
    entry.state = state;
    entry.since = Date.now();
    this._writeState();
  }

  _writeState() {
    try {
      fs.mkdirSync(path.dirname(this.stateFile), { recursive: true });
      const accounts = {};
      for (const [id, entry] of this.accounts) {
        accounts[id] = {
          state: entry.state,
          since: new Date(entry.since).toISOString(),
          connected: entry.state === 'ready',
        };
      }
      const payload = { updated_at: new Date().toISOString(), accounts };
      const tmp = `${this.stateFile}.tmp-${process.pid}`;
      fs.writeFileSync(tmp, JSON.stringify(payload, null, 2));
      fs.renameSync(tmp, this.stateFile);
    } catch {
      /* state file bersifat informatif; jangan ganggu operasi utama */
    }
  }

  isReady(accId) {
    return this.accounts.get(accId)?.state === 'ready';
  }

  stateOf(accId) {
    return this.accounts.get(accId)?.state ?? 'offline';
  }

  /** Logout + hapus sesi lokal (dipakai CLI "wa-gw qr" untuk scan ulang). */
  async reset(accId) {
    const entry = this.accounts.get(accId);
    if (!entry) throw new Error(`account "${accId}" tidak ada`);
    if (entry.client) {
      try {
        await entry.client.logout();
      } catch {
        /* client mungkin belum terinisialisasi */
      }
      try {
        await entry.client.destroy();
      } catch {
        /* abaikan */
      }
      entry.client = null;
    }
    fs.rmSync(path.join(this.authDir, accId), { recursive: true, force: true });
    this._setState(accId, 'offline');
    this.log(`[${accId}] sesi lama dihapus. Silakan scan ulang QR.`);
  }

  /** Kirim teks + media (base64) ke grup lewat akun tertentu. */
  async send(accId, { group, text, media = [] }) {
    const entry = this.accounts.get(accId);
    if (!entry?.client || entry.state !== 'ready') {
      throw new Error(`account "${accId}" belum ready (state: ${entry?.state ?? 'unknown'})`);
    }
    const mediaObjs = media.map((m) => {
      const data = cleanBase64(m.data);
      if (!isBase64(data)) throw new Error('media data bukan base64 yang valid');
      return new MessageMedia(m.mime, data, filenameForMedia(m));
    });
    // Caption media pertama: pakai media[0].caption, fallback ke text.
    const firstCaption =
      (media.length && media[0].caption) || (text && text.length ? text : undefined);
    if (mediaObjs.length) {
      const [first, ...rest] = mediaObjs;
      await entry.client.sendMessage(group, first, firstCaption ? { caption: firstCaption } : undefined);
      for (const m of rest) {
        await entry.client.sendMessage(group, m);
      }
    } else if (text && text.length) {
      await entry.client.sendMessage(group, text);
    } else {
      throw new Error('tidak ada teks maupun media untuk dikirim');
    }
  }

  /** Daftar grup WhatsApp untuk akun yang ready (dipakai GET /v1/groups). */
  async listGroups(accId) {
    const entry = this.accounts.get(accId);
    if (!entry?.client || entry.state !== 'ready') {
      throw new Error(`account "${accId}" belum ready (state: ${entry?.state ?? 'unknown'})`);
    }
    const chats = await entry.client.getChats();
    return chats
      .filter((c) => c.isGroup)
      .map((c) => ({ id: c.id?._serialized ?? c.id?.user ?? null, name: c.name ?? null }))
      .sort((a, b) => String(a.name).localeCompare(String(b.name)));
  }

  /**
   * Resolve link invite → ID grup (…@g.us).
   * join=false (default): hanya baca info invite (tanpa ikut grup).
   * join=true: ikut grup dulu (acceptInvite) lalu kembalikan ID.
   */
  async resolveInvite(accId, inviteInput, { join = false } = {}) {
    const code = parseInviteCode(inviteInput);
    const entry = this.accounts.get(accId);
    if (!entry?.client || entry.state !== 'ready') {
      throw new Error(`account "${accId}" belum ready (state: ${entry?.state ?? 'unknown'})`);
    }

    let info = null;
    let infoError = null;
    try {
      info = await entry.client.getInviteInfo(code);
    } catch (err) {
      infoError = err;
    }
    const name = info?.subject ?? info?.groupMetadata?.subject ?? info?.group?.subject ?? null;

    if (join) {
      try {
        const groupId = await entry.client.acceptInvite(code);
        return { id: groupId, name, joined: true };
      } catch (err) {
        // Sudah jadi anggota: acceptInvite bisa gagal, tapi ID bisa diambil dari info.
        const id = pickGroupId(info);
        if (id) return { id, name, joined: true, already_member: true };
        throw new Error(`gagal join: ${err.message}`);
      }
    }

    const id = pickGroupId(info);
    if (!id) {
      if (infoError) throw new Error(`invite tidak valid: ${infoError.message}`);
      throw new Error('ID grup tidak ada di info invite; coba dengan join:true / --join');
    }
    return { id, name, joined: false };
  }

  async stop() {
    const ops = [];
    for (const entry of this.accounts.values()) {
      if (entry.client) ops.push(entry.client.destroy().catch(() => {}));
    }
    await Promise.allSettled(ops);
  }
}
