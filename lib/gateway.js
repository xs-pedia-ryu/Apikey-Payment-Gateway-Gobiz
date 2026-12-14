const crypto = require('crypto');
const QRCode = require('qrcode');
const GoMerchant = require('../GoMerchant');
const store = require('./store');

const sdk = new GoMerchant();

// QRIS statis default (bisa diganti lewat /admin atau env STATIC_QRIS)
const DEFAULT_STATIC_QRIS =
  '00020101021126610014COM.GO-JEK.WWW01189360091430973426920210G0973426920303UMI51440014ID.CO.QRIS.WWW0215ID10265700401900303UMI5204581653033605802ID5925XS-PEDIA GATEAWAY, Gaming6009TANGERANG61051512362070703A016304F5C6';

const EXPIRE_MS = (parseInt(process.env.QRIS_EXPIRE_MINUTES, 10) || 15) * 60 * 1000;
const MAX_AMOUNT = 100000000;

class GwError extends Error {
  constructor(status, message, extra) { super(message); this.status = status; this.extra = extra; }
}

const nowIso = () => new Date().toISOString();

function parsePair(payload) {
  const s = payload?.data?.data || payload?.data || payload || {};
  return {
    accessToken: s.access_token || s.token || s.accessToken,
    refreshToken: s.refresh_token || s.refreshToken
  };
}
function jwtExp(token) {
  try { return JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString()).exp * 1000; }
  catch { return 0; }
}
const upstreamMsg = e => e.response?.data?.errors?.[0]?.message || e.response?.data?.message || e.message;

// ---------- device id harus konsisten supaya refresh token tetap valid ----------
async function ensureDevice() {
  const cfg = await store.getConfig();
  if (cfg.unique_id) sdk.uniqueId = cfg.unique_id;
  else { await store.setConfig({ unique_id: sdk.uniqueId }); cfg.unique_id = sdk.uniqueId; }
  return cfg;
}

// ---------- token otomatis ----------
let refreshing = null;
function refreshNow() {
  if (refreshing) return refreshing;
  refreshing = (async () => {
    const cfg = await ensureDevice();
    if (!cfg.refresh_token) throw new GwError(503, 'Gateway belum login. Login GoBiz dulu di /admin');
    try {
      const res = await sdk.refreshToken(cfg.refresh_token);
      const p = parsePair(res);
      if (!p.accessToken) throw new Error('Response refresh tidak berisi access_token');
      await store.setConfig({
        access_token: p.accessToken,
        refresh_token: p.refreshToken || cfg.refresh_token,
        refreshed_at: nowIso(),
        last_error: null
      });
      return p.accessToken;
    } catch (e) {
      const msg = upstreamMsg(e);
      await store.setConfig({ last_error: `${nowIso()} refresh gagal: ${msg}` });
      throw new GwError(503, 'Refresh token gagal, login ulang di /admin: ' + msg);
    }
  })().finally(() => { refreshing = null; });
  return refreshing;
}

async function getToken(force = false) {
  const cfg = await ensureDevice();
  if (!cfg.access_token && !cfg.refresh_token) throw new GwError(503, 'Gateway belum login. Login GoBiz dulu di /admin');
  const exp = jwtExp(cfg.access_token || '');
  if (force || !cfg.access_token || (exp && exp - Date.now() < 2 * 60 * 1000)) return refreshNow();
  return cfg.access_token;
}

async function withAuth(fn) {
  let token = await getToken();
  try { return await fn(token); }
  catch (e) {
    if (e.response?.status === 401) { token = await getToken(true); return fn(token); }
    throw e;
  }
}

async function merchantId(token) {
  const cfg = await store.getConfig();
  if (cfg.merchant_id) return cfg.merchant_id;
  const me = await sdk.getMe(token);
  const id = me.user?.merchant_id;
  if (id) await store.setConfig({ merchant_id: id, merchant_name: me.user?.name || me.user?.merchant_name || null });
  return id;
}

// ---------- transaksi ----------
function view(t) {
  let status = t.status;
  if (status === 'PENDING' && Date.now() > new Date(t.expires_at).getTime()) status = 'EXPIRED';
  return {
    id: t.id, amount: t.amount, note: t.note || null, status,
    qr_string: t.qr_string, created_at: t.created_at, expires_at: t.expires_at,
    paid_at: t.paid_at || null, canceled_at: t.canceled_at || null
  };
}

async function newId() {
  for (let i = 0; i < 20; i++) {
    const id = 'XS-PEDIA-' + String(crypto.randomInt(0, 1000000)).padStart(6, '0');
    if (!(await store.getTrx(id))) return id;
  }
  throw new GwError(500, 'Gagal membuat ID unik, coba lagi');
}

function parseAmount(v) {
  const n = Number(v);
  if (v === undefined || v === null || v === '' || !Number.isInteger(n) || n < 1)
    throw new GwError(400, 'amount wajib bilangan bulat minimal 1');
  if (n > MAX_AMOUNT) throw new GwError(400, `amount maksimal ${MAX_AMOUNT}`);
  return n;
}

async function createTrx({ amount, note }) {
  const n = parseAmount(amount);
  const cfg = await ensureDevice();
  if (!cfg.refresh_token && !cfg.access_token) throw new GwError(503, 'Gateway belum login. Login GoBiz dulu di /admin');
  const staticQr = cfg.static_qris || process.env.STATIC_QRIS || DEFAULT_STATIC_QRIS;
  const dyn = await sdk.createDynamicQRIS(n, staticQr);
  const t = {
    id: await newId(), amount: n, note: note ? String(note).slice(0, 100) : null,
    status: 'PENDING', qr_string: dyn.qr_string,
    created_at: nowIso(), expires_at: new Date(Date.now() + EXPIRE_MS).toISOString()
  };
  await store.setTrx(t);
  return t;
}

async function qrImage(t) {
  return QRCode.toDataURL(t.qr_string, { margin: 2, width: 480 });
}
async function qrPng(t) {
  return QRCode.toBuffer(t.qr_string, { margin: 2, width: 480 });
}

async function getTrxOrFail(id) {
  if (!id) throw new GwError(400, 'id wajib diisi');
  const t = await store.getTrx(String(id).trim().toUpperCase());
  if (!t) throw new GwError(404, 'Transaksi tidak ditemukan');
  return t;
}

async function checkStatus(id) {
  const t = await getTrxOrFail(id);
  if (t.status !== 'PENDING') return t;
  if (Date.now() > new Date(t.expires_at).getTime()) {
    t.status = 'EXPIRED'; await store.setTrx(t); return t;
  }

  let logs;
  try {
    logs = await withAuth(async token => {
      const mid = await merchantId(token);
      return sdk.getJournals(token, mid, t.created_at);
    });
  } catch (e) {
    if (e instanceof GwError) throw e;
    throw new GwError(502, 'Gagal cek mutasi GoBiz: ' + upstreamMsg(e));
  }

  const all = await store.listTrx();
  const claimed = new Set(all.filter(x => x.journal_id).map(x => x.journal_id));
  const jid = h => h.id || h.metadata?.transaction?.order_id || `${h.time}|${h.amount}`;
  const hits = (logs.hits || [])
    .filter(h => h.amount === t.amount * 100 && !claimed.has(jid(h)))
    .sort((a, b) => new Date(a.time) - new Date(b.time));
  const pend = all
    .filter(x => x.status === 'PENDING' && x.amount === t.amount && Date.now() <= new Date(x.expires_at).getTime())
    .sort((a, b) => new Date(a.created_at) - new Date(b.created_at));

  // pembayaran dibagi ke transaksi pending dengan nominal sama, yang paling lama dulu
  const used = new Set();
  for (const p of pend) {
    const hit = hits.find(h => !used.has(jid(h)) && new Date(h.time).getTime() >= new Date(p.created_at).getTime() - 5000);
    if (!hit) continue;
    used.add(jid(hit));
    if (p.id === t.id) {
      t.status = 'PAID'; t.paid_at = new Date(hit.time).toISOString(); t.journal_id = jid(hit);
      await store.setTrx(t);
      break;
    }
  }
  return t;
}

async function cancelTrx(id) {
  const t = await getTrxOrFail(id);
  if (t.status === 'PAID') throw new GwError(409, 'Transaksi sudah dibayar, tidak bisa dibatalkan');
  if (t.status === 'CANCELED') return t;
  if (view(t).status === 'EXPIRED') throw new GwError(409, 'Transaksi sudah kedaluwarsa');
  t.status = 'CANCELED'; t.canceled_at = nowIso();
  await store.setTrx(t);
  return t;
}

async function history({ limit, status, id }) {
  const lim = Math.min(Math.max(parseInt(limit, 10) || 20, 1), 100);
  let list = (await store.listTrx()).map(view);
  if (id) list = list.filter(x => x.id === String(id).trim().toUpperCase());
  if (status) list = list.filter(x => x.status === String(status).toUpperCase());
  list.sort((a, b) => new Date(b.created_at) - new Date(a.created_at));
  return list.slice(0, lim);
}

// ---------- admin ----------
function mask(t) { return t ? t.slice(0, 14) + '…' + t.slice(-6) : null; }

async function adminState() {
  const cfg = await store.getConfig();
  const exp = jwtExp(cfg.access_token || '');
  return {
    logged_in: !!(cfg.access_token || cfg.refresh_token),
    access_token: cfg.access_token || null,
    refresh_token: cfg.refresh_token || null,
    access_masked: mask(cfg.access_token), refresh_masked: mask(cfg.refresh_token),
    access_expires_at: exp ? new Date(exp).toISOString() : null,
    access_valid: exp ? exp > Date.now() : false,
    refreshed_at: cfg.refreshed_at || null,
    last_error: cfg.last_error || null,
    merchant_id: cfg.merchant_id || null, merchant_name: cfg.merchant_name || null,
    static_qris: cfg.static_qris || process.env.STATIC_QRIS || DEFAULT_STATIC_QRIS,
    storage: store.mode,
    expire_minutes: EXPIRE_MS / 60000
  };
}

async function otpRequest(phone) {
  const d = String(phone || '').replace(/\D/g, '').replace(/^0/, '').replace(/^62/, '');
  if (d.length < 8) throw new GwError(400, 'Nomor HP tidak valid');
  await ensureDevice();
  try {
    const r = await sdk.requestOtp('+62' + d);
    const otp_token = r?.data?.otp_token;
    if (!otp_token) throw new GwError(400, 'OTP gagal dikirim', r);
    return { otp_token, phone: '+62' + d };
  } catch (e) {
    if (e instanceof GwError) throw e;
    throw new GwError(400, 'Gagal kirim OTP: ' + upstreamMsg(e));
  }
}

async function otpVerify(otp, otp_token) {
  if (!otp || !otp_token) throw new GwError(400, 'otp dan otp_token wajib diisi');
  await ensureDevice();
  try {
    const r = await sdk.verifyOtp(otp, otp_token);
    const p = parsePair(r);
    if (!p.accessToken) throw new GwError(400, 'OTP salah / token tidak diterima', r);
    await store.setConfig({
      access_token: p.accessToken, refresh_token: p.refreshToken || null,
      refreshed_at: nowIso(), last_error: null, merchant_id: null
    });
    return adminState();
  } catch (e) {
    if (e instanceof GwError) throw e;
    throw new GwError(400, 'Verifikasi OTP gagal: ' + upstreamMsg(e));
  }
}

async function validate() {
  try {
    const me = await withAuth(t => sdk.getMe(t));
    if (me.user?.merchant_id) await store.setConfig({ merchant_id: me.user.merchant_id });
    return me.user;
  } catch (e) {
    if (e instanceof GwError) throw e;
    throw new GwError(401, 'Token tidak valid: ' + upstreamMsg(e));
  }
}

async function logout() {
  await store.resetConfig(['access_token', 'refresh_token', 'merchant_id', 'merchant_name', 'refreshed_at']);
}

async function setStaticQris(s) {
  s = String(s || '').trim();
  if (!s.startsWith('000201') || s.length < 40) throw new GwError(400, 'String QRIS tidak valid');
  const crcOk = sdk.convertCRC16(s.slice(0, -4)) === s.slice(-4).toUpperCase();
  await store.setConfig({ static_qris: s });
  return { crc_valid: crcOk };
}

module.exports = {
  GwError, createTrx, checkStatus, cancelTrx, history, view, qrImage, qrPng, getTrxOrFail,
  adminState, otpRequest, otpVerify, refreshNow, validate, logout, setStaticQris,
  DEFAULT_STATIC_QRIS
};
