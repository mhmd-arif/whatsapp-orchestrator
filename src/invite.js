/**
 * Util invite link WhatsApp.
 * Link grup: https://chat.whatsapp.com/<KODE>  (kadang dengan ?mode=...)
 * Kode juga boleh dikirim langsung.
 */

/** Ambil kode invite dari URL atau kode mentah. Throw kalau tidak valid. */
export function parseInviteCode(input) {
  if (typeof input !== 'string' || !input.trim()) {
    throw new Error('invite wajib diisi (URL atau kode)');
  }
  const trimmed = input.trim();

  const urlMatch = trimmed.match(
    /^(?:https?:\/\/)?(?:www\.)?chat\.whatsapp\.com\/(?:invite\/)?([A-Za-z0-9_-]+)/i
  );
  let code;
  if (urlMatch) {
    code = urlMatch[1];
  } else if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) {
    throw new Error('bukan link WhatsApp (harus chat.whatsapp.com/<kode>)');
  } else {
    code = trimmed;
  }

  if (!/^[A-Za-z0-9_-]{8,64}$/.test(code)) {
    throw new Error('kode invite tidak valid');
  }
  return code;
}

/**
 * Ambil ID grup (…@g.us) dari objek metadata invite WhatsApp,
 * apa pun bentuknya (string, Wid, atau nested metadata).
 */
export function pickGroupId(info) {
  const candidates = [
    info?.id,
    info?.groupId,
    info?.gid,
    info?.chatId,
    info?.groupMetadata?.id,
    info?.group?.id,
  ];
  for (const c of candidates) {
    if (!c) continue;
    if (typeof c === 'string') {
      if (/@g\.us$/.test(c)) return c;
      if (/^\d+$/.test(c)) return `${c}@g.us`;
      continue;
    }
    if (typeof c._serialized === 'string' && c._serialized) return c._serialized;
    if (typeof c.$1 === 'string' && c.$1) {
      return c.$1.includes('@') ? c.$1 : `${c.$1}@g.us`;
    }
    if (c.user && c.server) return `${c.user}@${c.server}`;
  }
  return null;
}
