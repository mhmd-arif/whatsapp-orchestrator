/**
 * API server (Express):
 *   POST /v1/messages          → kirim pesan (Bearer key) → 202 + message_id
 *   GET  /v1/messages/{id}     → status pesan
 *   GET  /v1/groups            → daftar grup yang sudah diikuti
 *   POST /v1/groups/resolve    → link invite → ID grup (opsional join)
 *   GET  /health               → kesehatan + status akun
 */
import express from 'express';
import { findAppByKey } from './config.js';
import { cleanBase64, isBase64 } from './whatsapp.js';

const PRIORITIES = ['low', 'normal', 'high'];

export function buildApp({ config, queue, getAccountStates, getGroups, resolveInvite }) {
  const cfgData = config.data;
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: `${cfgData.server.max_body_mb ?? 10}mb` }));

  const auth = (req, res, next) => {
    const header = req.headers.authorization ?? '';
    const key = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
    const appCfg = key ? findAppByKey(cfgData, key) : null;
    if (!appCfg) return res.status(401).json({ error: 'invalid or missing API key' });
    req.waApp = appCfg;
    next();
  };

  const bad = (res, code, error) => res.status(code).json({ error });

  app.post('/v1/messages', auth, (req, res) => {
    const body = req.body ?? {};

    const group = body.group || req.waApp.default_group;
    if (!group || typeof group !== 'string') {
      return bad(res, 400, 'group wajib diisi (atau set default_group untuk app ini)');
    }

    const text = typeof body.text === 'string' && body.text.trim() ? body.text.trim() : null;

    let media = [];
    if (body.media !== undefined) {
      if (!Array.isArray(body.media)) return bad(res, 400, 'media harus berupa array');
      for (const m of body.media) {
        if (!m || typeof m !== 'object' || !m.mime || typeof m.data !== 'string') {
          return bad(res, 400, 'setiap media butuh { mime, data(base64) }');
        }
        const data = cleanBase64(m.data);
        if (!isBase64(data)) return bad(res, 400, 'media.data bukan base64 yang valid');
        media.push({
          mime: m.mime,
          data,
          caption: typeof m.caption === 'string' ? m.caption : null,
          filename: typeof m.filename === 'string' ? m.filename : null,
        });
      }
    }

    if (!text && media.length === 0) return bad(res, 400, 'minimal salah satu: text atau media');

    const priority = PRIORITIES.includes(body.priority) ? body.priority : 'normal';

    const msg = queue.enqueue({
      app_id: req.waApp.id,
      account: req.waApp.account,
      group,
      text,
      media,
      priority,
    });

    res.status(202).json({ message_id: msg.id, status: 'queued' });
  });

  app.get('/v1/messages/:id', auth, (req, res) => {
    const msg = queue.get(req.params.id);
    if (!msg || msg.app_id !== req.waApp.id) return bad(res, 404, 'message tidak ditemukan');
    res.json({
      id: msg.id,
      status: msg.status === 'sent' ? 'sent' : msg.status === 'failed' ? 'failed' : 'queued',
      error: msg.error,
      retries: msg.retries,
      created_at: msg.created_at,
      sent_at: msg.sent_at,
    });
  });

  app.get('/health', (req, res) => {
    const states = getAccountStates ? getAccountStates() : [];
    res.json({
      ok: true,
      ready: states.some((s) => s.state === 'ready'),
      queue_pending: queue.counts().pending,
      accounts: states,
    });
  });

  app.get('/v1/groups', auth, async (req, res) => {
    if (!getGroups) return bad(res, 501, 'daftar grup tidak tersedia di mode ini');
    try {
      const groups = await getGroups(req.waApp.account);
      res.json({ groups });
    } catch (err) {
      bad(res, 503, String(err?.message ?? err));
    }
  });

  app.post('/v1/groups/resolve', auth, async (req, res) => {
    if (!resolveInvite) return bad(res, 501, 'resolusi invite tidak tersedia di mode ini');
    const { invite, join } = req.body ?? {};
    if (typeof invite !== 'string' || !invite.trim()) {
      return bad(res, 400, 'invite wajib diisi (URL chat.whatsapp.com atau kode)');
    }
    try {
      const result = await resolveInvite(req.waApp.account, invite, { join: join === true });
      res.json(result);
    } catch (err) {
      const message = String(err?.message ?? err);
      const code = /belum ready|not ready/i.test(message) ? 503 : 400;
      bad(res, code, message);
    }
  });

  app.use((req, res) => bad(res, 404, 'not found'));

  // Error handler → selalu balas JSON (bukan HTML bawaan Express)
  app.use((err, req, res, next) => {
    if (err?.type === 'entity.too.large') {
      return res.status(413).json({ error: 'body terlalu besar (lihat server.max_body_mb)' });
    }
    if (err?.type === 'entity.parse.failed' || err instanceof SyntaxError) {
      return res.status(400).json({ error: 'JSON tidak valid' });
    }
    console.error('[server]', err);
    res.status(500).json({ error: 'internal server error' });
  });

  return app;
}

export function startServer({ config, app }) {
  const { host, port } = config.data.server;
  return new Promise((resolve) => {
    const server = app.listen(port, host, () => resolve(server));
  });
}
