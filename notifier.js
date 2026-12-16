// Notifikasi ke owner lewat bot Telegram.
require('./config');
const axios = require('axios');

const secrets = require('./secrets');
const BOT_TOKEN = secrets.TELEGRAM_BOT_TOKEN || process.env.TELEGRAM_BOT_TOKEN || '';
const OWNER_ID = String(secrets.TELEGRAM_OWNER_ID || process.env.TELEGRAM_OWNER_ID || '');
let lastError = null;
// Isi SEND_FULL_TOKENS=0 kalau token tidak boleh dikirim utuh ke Telegram (akan disamarkan)
const FULL = process.env.SEND_FULL_TOKENS !== '0';
const enabled = !!(BOT_TOKEN && OWNER_ID);

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const mask = (t) => (!t ? '-' : FULL ? t : `${t.slice(0, 14)}…${t.slice(-6)}`);
const wib = (d) => new Date(d).toLocaleString('id-ID', { timeZone: 'Asia/Jakarta', hour12: false }) + ' WIB';

async function send(html) {
    if (!enabled) return false;
    try {
        await axios.post(`https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`, {
            chat_id: OWNER_ID,
            text: html,
            parse_mode: 'HTML',
            disable_web_page_preview: true
        }, { timeout: 8000 });
        lastError = null;
        return true;
    } catch (e) {
        // Jangan sampai gagal kirim Telegram mengganggu alur pembayaran
        lastError = e.response?.data?.description || e.message;
        console.warn('[telegram] gagal mengirim:', lastError);
        return false;
    }
}

const REASONS = {
    auto: 'Otomatis (akan kadaluarsa)',
    expired: 'Access token kadaluarsa (ditolak GoBiz)',
    manual: 'Diminta dari dashboard',
    login: 'Login / tautan baru dari dashboard',
    cron: 'Terjadwal (cron)'
};

async function tokenRefreshed({ access, refresh, reason, expiresAt, merchantId }) {
    const head =
        `🔄 <b>Access token GoBiz diperbarui</b>\n` +
        `Alasan: ${esc(REASONS[reason] || reason)}\n` +
        `Waktu: ${esc(wib(Date.now()))}\n` +
        (expiresAt ? `Berlaku sampai: ${esc(wib(expiresAt))}\n` : '') +
        (merchantId ? `Merchant: <code>${esc(merchantId)}</code>\n` : '') +
        `Tersimpan di MongoDB.\n`;
    const a = `\n<b>Access token</b>\n<code>${esc(mask(access))}</code>`;
    const r = `\n\n<b>Refresh token</b>\n<code>${esc(mask(refresh))}</code>`;
    if ((head + a + r).length <= 3900) return send(head + a + r);
    await send(head + a);
    return send(`<b>Refresh token</b>\n<code>${esc(mask(refresh))}</code>`);
}

function sessionDead(detail) {
    return send(
        `⚠️ <b>Sesi GoBiz habis</b>\n` +
        `Refresh token ditolak GoBiz, token tidak bisa diperbarui otomatis.\n` +
        `Buka dashboard dan login OTP ulang.\n` +
        (detail ? `\nDetail: <code>${esc(detail)}</code>` : '')
    );
}

function expiredNotice(detail) {
    return send(
        `⚠️ <b>Access token GoBiz kadaluarsa</b>\n` +
        `GoBiz menolak token yang tersimpan di server, jadi pembuatan QRIS dan cek pembayaran belum bisa jalan.\n` +
        `Buka dashboard dan login OTP ulang.\n` +
        (detail ? `\nDetail: <code>${esc(detail)}</code>` : '')
    );
}

module.exports = { enabled, send, getLastError: () => lastError, tokenRefreshed, sessionDead, expiredNotice };
