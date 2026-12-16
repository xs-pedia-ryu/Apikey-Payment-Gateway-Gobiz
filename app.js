require('./config');
const express = require('express');
const path = require('path');
const QRCode = require('qrcode');
const GoMerchant = require('./GoMerchant');
const Session = require('./session');
const store = require('./store');
const kv = require('./kv');
const { HttpError } = require('./errors');
const { STATIC_QRIS, RATE_LIMIT_PER_MIN, BASE_URL, ORDER_EXPIRE_MINUTES } = require('./config');

const app = express();
const sdk = new GoMerchant();
const session = new Session(sdk);

app.set('trust proxy', true);
app.set('json spaces', 2);
app.use(express.json({ limit: '100kb' }));
app.use(express.urlencoded({ extended: true }));
app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));

// Log singkat setiap request API ke console server
app.use((req, res, next) => {
    const start = Date.now();
    res.on('finish', () => {
        if (/^\/(api|auth|h2h|qr)/.test(req.path)) {
            console.log(`[${new Date().toISOString()}] ${req.method} ${req.originalUrl} -> ${res.statusCode} (${Date.now() - start}ms)`);
        }
    });
    next();
});

// CORS untuk endpoint publik H2H dan gambar QR.
// Header X-APIKEY diizinkan supaya klien lama yang masih mengirimnya tidak gagal (nilainya diabaikan).
app.use(['/h2h', '/qr'], (req, res, next) => {
    res.set({
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-APIKEY'
    });
    if (req.method === 'OPTIONS') return res.sendStatus(204);
    next();
});

// ===================== Helper =====================

const getToken = (req) => {
    const m = (req.headers.authorization || '').match(/^Bearer\s+(.+)$/i);
    return (m ? m[1].trim() : null) || req.body?.token || null;
};

const sendOk = (res, data, message = 'OK', status = 200) =>
    res.status(status).json({ success: true, message, data });

const sendErr = (res, e) => {
    if (e instanceof HttpError) {
        return res.status(e.status).json({ success: false, code: e.code, message: e.message });
    }
    const upstream = e.response?.status;
    if (upstream === 401) {
        return res.status(401).json({
            success: false,
            code: 'TOKEN_EXPIRED',
            message: 'Access token kadaluarsa, lakukan refresh token lalu ulangi request',
            upstream: e.response?.data
        });
    }
    if (upstream || e.code === 'ECONNREFUSED' || e.code === 'ENOTFOUND' || e.code === 'ETIMEDOUT') {
        return res.status(502).json({
            success: false,
            code: 'UPSTREAM_ERROR',
            message: 'Gagal menghubungi GoBiz',
            upstream: e.response?.data || e.message
        });
    }
    return res.status(500).json({ success: false, code: 'INTERNAL_ERROR', message: e.message });
};

// Nominal: bilangan bulat, minimal 1 rupiah, tanpa batas atas
const parseAmount = (value) => {
    const s = String(value ?? '').trim();
    if (!/^\d+$/.test(s)) {
        throw new HttpError(400, 'INVALID_AMOUNT', 'Nominal harus bilangan bulat tanpa desimal, minimal 1');
    }
    const n = Number(s);
    if (n < 1 || !Number.isSafeInteger(n)) {
        throw new HttpError(400, 'INVALID_AMOUNT', 'Nominal minimal Rp 1');
    }
    return n;
};

const validateStaticQr = (value) => {
    const s = String(value ?? '').trim();
    if (!s || !s.startsWith('000201') || !s.includes('5802ID')) {
        throw new HttpError(400, 'INVALID_STATIC_QR', 'String QRIS statis tidak valid (harus diawali 000201 dan memuat 5802ID)');
    }
    return s;
};

// Kunci unik untuk satu transaksi journal, dipakai agar satu transaksi hanya membayar satu order
const journalKey = (h) => h.id || h.transaction_id || h.reference_id || `${h.time}|${h.amount}`;

const baseUrl = (req) =>
    BASE_URL || `${req.protocol}://${req.get('x-forwarded-host') || req.get('host')}`;

// Batas request per IP (in-memory, per instance)
const hits = new Map();
const limiter = (req, res, next) => {
    if (!RATE_LIMIT_PER_MIN) return next();
    const now = Date.now();
    const arr = (hits.get(req.ip) || []).filter(t => now - t < 60000);
    if (arr.length >= RATE_LIMIT_PER_MIN) {
        res.set('Retry-After', '60');
        return res.status(429).json({ success: false, code: 'RATE_LIMITED', message: 'Terlalu banyak request, coba lagi sebentar' });
    }
    arr.push(now);
    hits.set(req.ip, arr);
    if (hits.size > 5000) {
        for (const [k, v] of hits) if (!v.some(t => now - t < 60000)) hits.delete(k);
    }
    next();
};

// Kalau klien (dashboard) mengirim token tetapi instance server ini belum tertaut
// (mis. instance Vercel baru), tautkan otomatis di latar belakang.
const healLink = async (req) => {
    try {
        const access = getToken(req);
        if (!access || await session.linked()) return;
        await session.link(access, req.get('x-refresh-token') || null, 'login');
    } catch (_) { /* abaikan */ }
};

// Jalankan fn(accessToken, merchantId). Kalau server sudah tertaut, SELALU pakai token server
// (selalu segar dan otomatis diperbarui); token dari klien hanya dipakai kalau server belum tertaut.
async function gobiz(explicitToken, fn) {
    if (await session.linked()) return session.run(fn);
    if (explicitToken) {
        const user = await sdk.getMe(explicitToken);
        return fn(explicitToken, user.user?.merchant_id);
    }
    return session.run(fn);
}

// Hanya pemilik dashboard (pemegang token yang dikenal server) yang boleh menghapus riwayat
const requireOwner = async (req, res, next) => {
    try {
        await session.load();
        const ok = session.isLinked() && session.matches(getToken(req), req.get('x-refresh-token'));
        if (!ok) throw new HttpError(401, 'UNAUTHORIZED', 'Hanya pemilik dashboard (sudah login) yang boleh melakukan ini');
        next();
    } catch (e) {
        sendErr(res, e);
    }
};

// ?status=paid,cancelled (huruf besar/kecil bebas) -> ['PAID','CANCELLED']; kosong -> semua
const parseStatuses = (v) => {
    const list = String(v || '').split(',').map(x => x.trim().toUpperCase())
        .filter(x => ['PENDING', 'PAID', 'CANCELLED', 'EXPIRED'].includes(x));
    return list.length ? list : null;
};

const totalFor = (stats, statuses) => statuses
    ? statuses.reduce((n, st) => n + (stats[st.toLowerCase()] || 0), 0)
    : stats.total;

// ===================== Rekonsiliasi pembayaran =====================

const lastChecked = new Map(); // order_id -> epoch ms, supaya GoBiz tidak dibanjiri

// Cocokkan order PENDING dengan transaksi masuk di GoBiz, lalu tandai PAID / EXPIRED.
// Satu panggilan ke GoBiz untuk semua order yang diberikan.
async function reconcile(list, explicitToken = null) {
    const pending = list.filter(o => o.status === 'PENDING');
    if (!pending.length) return;
    pending.sort((a, b) => a.created_at.localeCompare(b.created_at));

    const earliest = pending[0].created_at;
    const journals = await gobiz(explicitToken, (token, merchantId) => sdk.getJournals(token, merchantId, earliest));
    const hitsAsc = [...(journals.hits || [])].reverse(); // paling lama dulu
    const used = await store.filterUsed(hitsAsc.map(journalKey));

    for (const o of pending) {
        const createdMs = Date.parse(o.created_at);
        const endMs = o.expires_at ? Date.parse(o.expires_at) : Infinity;
        const hit = hitsAsc.find(h => {
            const t = Date.parse(h.time);
            return h.amount === o.amount * 100 && t >= createdMs && t <= endMs && !used.has(journalKey(h));
        });
        if (hit) {
            await store.markPaid(o.order_id, { journal_ref: journalKey(hit), paid_at: hit.time });
            used.add(journalKey(hit));
        } else if (store.isExpired(o)) {
            await store.markExpired(o.order_id);
        }
    }
}

// Cek satu order (dengan jeda minimal antar pengecekan ke GoBiz)
async function checkOrder(order, explicitToken = null) {
    if (order.status !== 'PENDING') return order;
    const last = lastChecked.get(order.order_id) || 0;
    if (Date.now() - last >= 2500) {
        lastChecked.set(order.order_id, Date.now());
        await reconcile([order], explicitToken);
    }
    return store.getOrder(order.order_id);
}

// Order PENDING yang sudah lewat masa berlaku diputuskan dulu (dibayar atau expired)
let lastSweep = 0;
async function sweepExpired() {
    if (Date.now() - lastSweep < 2500) return;
    const due = await store.listExpiredPending();
    if (!due.length) return;
    lastSweep = Date.now();
    try {
        await reconcile(due);
    } catch (_) {
        // GoBiz tidak tersedia: biarkan PENDING, akan dicoba lagi pada request berikutnya
    }
}

// Batalkan order. Dicek dulu ke GoBiz (jika bisa) supaya order yang sudah dibayar tidak ikut dibatalkan.
async function cancelFlow(order, explicitToken = null) {
    let current = order;
    try {
        current = await checkOrder(order, explicitToken);
    } catch (_) {
        current = await store.getOrder(order.order_id);
    }
    if (current.status === 'PAID') {
        throw new HttpError(409, 'ORDER_ALREADY_PAID', 'Order sudah dibayar dan tidak bisa dibatalkan');
    }
    if (current.status === 'PENDING') {
        return await store.cancelOrder(current.order_id);
    }
    return current; // CANCELLED / EXPIRED: kembalikan apa adanya
}

// ===================== Bentuk respon =====================

// Respon /api/v1 (dashboard)
const toPublic = (o) => ({
    order_id: o.order_id,
    reff_id: o.reff_id || null,
    amount: o.amount,
    status: o.status,
    qris_string: o.qris_string,
    source: o.source || 'dashboard',
    qr_image_url: `/api/v1/payments/${o.order_id}/qr.png`,
    created_at: o.created_at,
    expires_at: o.expires_at || null,
    paid_at: o.paid_at,
    cancelled_at: o.cancelled_at
});

// Respon /h2h: status huruf kecil (pending | paid | cancelled | expired)
const toH2H = (o, req) => {
    const st = o.status.toLowerCase();
    const base = baseUrl(req);
    return {
        id: o.order_id,
        trx_id: o.order_id,
        reff_id: o.reff_id || null,
        provider: 'gobiz',
        source: o.source || 'dashboard',
        provider_id: o.journal_ref || null,
        nominal: o.amount,
        provider_status: st,
        status: st,
        qr_image: `${base}/qr/${o.order_id}`,
        qr_string: o.qris_string,
        qris_string: o.qris_string,
        pay_url: `${base}/pay/${o.order_id}`,
        expires_at: o.expires_at || null,
        created_at: o.created_at,
        paid_at: o.paid_at,
        cancelled_at: o.cancelled_at
    };
};

const both = (paths, ...handlers) => {
    app.get(paths, ...handlers);
    app.post(paths, ...handlers);
};

// ===================== Halaman =====================

app.get('/', (req, res) => res.render('index', { defaultStaticQr: STATIC_QRIS }));
app.get('/docs', (req, res) => res.render('docs', { baseUrl: baseUrl(req), expireMinutes: ORDER_EXPIRE_MINUTES }));

app.get('/pay/:id', async (req, res) => {
    try {
        const order = await store.getOrder(req.params.id);
        if (!order) return res.status(404).send('Order tidak ditemukan');
        res.render('pay', { id: order.order_id });
    } catch (e) {
        res.status(500).send('Terjadi kesalahan: ' + e.message);
    }
});

// ===================== Auth (login OTP) =====================

app.post('/auth/otp', async (req, res) => {
    try {
        const data = await sdk.requestOtp(req.body.phone);
        res.json({ success: true, data, phone: req.body.phone });
    } catch (e) {
        res.status(400).json({ success: false, error: e.response?.data || e.message });
    }
});

app.post('/auth/verify', async (req, res) => {
    try {
        const data = await sdk.verifyOtp(req.body.otp, req.body.otp_token);
        res.json({ success: true, data });
    } catch (e) {
        res.status(400).json({ success: false, error: e.response?.data || e.message });
    }
});

app.post('/auth/refresh/token', async (req, res) => {
    try {
        const refreshToken = req.body.refresh_token;
        if (!refreshToken) {
            return res.status(400).json({ success: false, error: 'refresh_token wajib diisi' });
        }
        // Kalau ini refresh token milik server, perbarui lewat session supaya token baru
        // tersimpan di MongoDB (refresh token lama bisa langsung hangus di sisi GoBiz).
        await session.load();
        if (session.isLinked() && refreshToken === session.s.refresh_token) {
            await session.refresh('manual');
            const c = session.credentials();
            return res.json({ success: true, data: { access_token: c.access_token, refresh_token: c.refresh_token } });
        }
        const data = await sdk.refreshToken(refreshToken);
        res.json({ success: true, data });
    } catch (e) {
        if (e instanceof HttpError) return sendErr(res, e);
        res.status(401).json({ success: false, error: e.response?.data || e.message });
    }
});

// Status tautan token di server (tidak membocorkan token)
app.get('/auth/server-status', async (req, res) => {
    try {
        sendOk(res, await session.status(), 'Status tautan server');
    } catch (e) {
        sendErr(res, e);
    }
});

// Tautkan token dari dashboard ke server agar API publik tidak perlu token
app.post('/auth/link', limiter, async (req, res) => {
    try {
        const status = await session.link(req.body.access_token, req.body.refresh_token, 'login');
        sendOk(res, status, 'Token ditautkan ke server');
    } catch (e) {
        sendErr(res, e);
    }
});

// Sinkronisasi token dashboard dengan server. Dashboard memanggil ini berkala, jadi saat server
// memperbarui token (otomatis), dashboard langsung mendapat token baru tanpa dimuat ulang.
// Token hanya dikirim kalau token dari browser dikenal server (pernah dikeluarkan server ini).
app.post('/auth/sync', limiter, async (req, res) => {
    try {
        const { access_token, refresh_token, force } = req.body || {};
        await session.load();
        if (!session.isLinked()) throw new HttpError(404, 'NOT_LINKED', 'Server belum tertaut ke akun GoBiz');
        if (!session.matches(access_token, refresh_token)) {
            throw new HttpError(401, 'UNKNOWN_TOKEN', 'Token di browser tidak dikenali server');
        }
        // force: browser melaporkan access token-nya ditolak. Kalau itu token yang dipegang server, perbarui sekarang.
        if (force && access_token && access_token === session.s.access_token) {
            await session.refresh('manual');
        } else {
            await session.ensureFresh();
        }
        sendOk(res, session.credentials(), 'Token tersinkron');
    } catch (e) {
        sendErr(res, e);
    }
});

// Tes notifikasi Telegram: GET /cron/test?key=<CRON_SECRET>. Menampilkan alasan kalau gagal.
app.get('/cron/test', async (req, res) => {
    try {
        const secret = require('./secrets').CRON_SECRET || process.env.CRON_SECRET;
        if (!secret || req.query.key !== secret) throw new HttpError(401, 'UNAUTHORIZED', 'Key salah');
        const st = await session.status();
        const ok = await require('./notifier').send('✅ <b>Tes notifikasi XS-PEDIA Pay</b>\nBot Telegram terhubung ke owner.');
        res.json({
            success: ok,
            message: ok ? 'Pesan terkirim ke owner' : 'Telegram gagal: ' + (require('./notifier').getLastError() || 'bot/owner belum diisi'),
            data: { database: store.mode, ...st, lock: await kv.peekLock('gobiz_refresh') }
        });
    } catch (e) {
        sendErr(res, e);
    }
});

// Dipanggil penjadwal eksternal (Vercel Cron Pro, cron-job.org, UptimeRobot) supaya token tetap
// diperbarui meski tidak ada yang membuka dashboard. Wajib CRON_SECRET.
// Vercel Cron mengirim Authorization: Bearer <CRON_SECRET>; pinger lain bisa memakai ?key=<CRON_SECRET>.
app.get('/cron/refresh', async (req, res) => {
    try {
        const secret = require('./secrets').CRON_SECRET || process.env.CRON_SECRET;
        const given = (req.get('authorization') || '').replace(/^Bearer\s+/i, '') || req.query.key;
        if (!secret || given !== secret) throw new HttpError(401, 'UNAUTHORIZED', 'CRON_SECRET salah atau belum diatur');
        const result = await session.ensureFresh({ force: req.query.force === '1' });
        await sweepExpired();
        sendOk(res, { ...result, ...(await session.status()) }, 'Cek token selesai');
    } catch (e) {
        sendErr(res, e);
    }
});

// ===================== API H2H (tanpa API key & tanpa token) =====================

// CREATE: GET /h2h/deposit/create?nominal=25000
both('/h2h/deposit/create', limiter, async (req, res) => {
    try {
        const src = { ...req.query, ...(req.body || {}) };
        const amount = parseAmount(src.nominal ?? src.amount);
        // Cek token dulu; kalau kadaluarsa/ditolak GoBiz, diperbarui otomatis sebelum QRIS dibuat
        const merchantId = await session.ensureValid();
        const qris = await sdk.createDynamicQRIS(String(amount), validateStaticQr(STATIC_QRIS));
        const order = await store.createOrder({ amount, merchant_id: merchantId, qris_string: qris.qr_string, source: 'api' });
        res.json({ success: true, data: toH2H(order, req) });
    } catch (e) {
        sendErr(res, e);
    }
});

// STATUS: GET /h2h/deposit/status?id=XS-PEDIA-123456  (atau /h2h/deposit/status/XS-PEDIA-123456)
both(['/h2h/deposit/status', '/h2h/deposit/status/:id'], async (req, res) => {
    try {
        const id = req.params.id || req.query.id || req.query.trx_id || req.query.reff_id || req.body?.id;
        if (!id) throw new HttpError(400, 'ID_REQUIRED', 'Parameter id wajib diisi');
        const order = await store.getOrder(id);
        if (!order) throw new HttpError(404, 'ORDER_NOT_FOUND', 'Order tidak ditemukan');
        const fresh = await checkOrder(order);
        res.json({ success: true, data: toH2H(fresh, req) });
    } catch (e) {
        sendErr(res, e);
    }
});

// HISTORY: GET /h2h/deposit/history?limit=20&status=paid
both('/h2h/deposit/history', async (req, res) => {
    try {
        await sweepExpired();
        const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 50, 1), 200);
        const statuses = parseStatuses(req.query.status);
        const [list, stats] = await Promise.all([store.listOrders({ statuses, limit }), store.stats()]);
        res.json({
            success: true,
            data: {
                total: totalFor(stats, statuses),
                count: list.length,
                summary: stats,
                orders: list.map(o => toH2H(o, req))
            }
        });
    } catch (e) {
        sendErr(res, e);
    }
});

// CANCEL: GET /h2h/deposit/cancel?id=XS-PEDIA-123456
both(['/h2h/deposit/cancel', '/h2h/deposit/cancel/:id'], async (req, res) => {
    try {
        const id = req.params.id || req.query.id || req.query.trx_id || req.query.reff_id || req.body?.id;
        if (!id) throw new HttpError(400, 'ID_REQUIRED', 'Parameter id wajib diisi');
        const order = await store.getOrder(id);
        if (!order) throw new HttpError(404, 'ORDER_NOT_FOUND', 'Order tidak ditemukan');
        const result = await cancelFlow(order);
        res.json({ success: true, data: toH2H(result, req) });
    } catch (e) {
        sendErr(res, e);
    }
});

// Gambar QR (PNG)
async function sendQr(req, res) {
    try {
        const id = String(req.params.id || '').replace(/\.png$/i, '');
        const order = await store.getOrder(id);
        if (!order) return sendErr(res, new HttpError(404, 'ORDER_NOT_FOUND', 'Order tidak ditemukan'));
        const buf = await QRCode.toBuffer(order.qris_string, { type: 'png', margin: 2, width: 360 });
        res.set({ 'Content-Type': 'image/png', 'Cache-Control': 'no-cache' });
        res.send(buf);
    } catch (e) {
        sendErr(res, e);
    }
}
app.get('/qr/:id', sendQr);
app.get('/api/v1/payments/:id/qr.png', sendQr);

// ===================== API Gateway v1 (dashboard) =====================
// Token di header Authorization bersifat opsional. Tanpa token, server memakai token yang tertaut.

// CREATE: buat order + QRIS dinamis
app.post('/api/v1/payments', limiter, async (req, res) => {
    try {
        await healLink(req);
        const amount = parseAmount(req.body.amount);
        const staticQr = validateStaticQr(req.body.static_qr || STATIC_QRIS);

        const explicit = getToken(req);
        let merchantId;
        if (await session.linked() || !explicit) {
            try {
                merchantId = await session.ensureValid();
            } catch (e) {
                // Server menolak tokennya, tapi token di browser masih berlaku: tautkan ulang dengan token browser
                if (e.code !== 'GOBIZ_SESSION_EXPIRED' || !explicit) throw e;
                await session.link(explicit, req.get('x-refresh-token') || null, 'login');
                merchantId = await session.ensureValid();
            }
        } else {
            // Server belum tertaut: pakai token klien (getMe sekaligus memvalidasi access token)
            const user = await sdk.getMe(explicit);
            merchantId = user.user?.merchant_id;
        }

        const qris = await sdk.createDynamicQRIS(String(amount), staticQr);
        const order = await store.createOrder({ amount, merchant_id: merchantId, qris_string: qris.qr_string, source: 'dashboard' });

        sendOk(res, toPublic(order), 'Order dibuat, silakan scan QRIS untuk membayar', 201);
    } catch (e) {
        sendErr(res, e);
    }
});

// HISTORY: daftar order lokal (terbaru dulu)
app.get('/api/v1/payments', async (req, res) => {
    try {
        await sweepExpired();
        const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 50, 1), 200);
        const statuses = parseStatuses(req.query.status);
        const [list, stats] = await Promise.all([store.listOrders({ statuses, limit }), store.stats()]);
        sendOk(res, {
            total: totalFor(stats, statuses),
            count: list.length,
            summary: stats,
            orders: list.map(toPublic)
        }, 'Riwayat order');
    } catch (e) {
        sendErr(res, e);
    }
});

// DETAIL: ambil data order lokal tanpa mengecek ke GoBiz
app.get('/api/v1/payments/:id', async (req, res) => {
    try {
        const order = await store.getOrder(req.params.id);
        if (!order) throw new HttpError(404, 'ORDER_NOT_FOUND', 'Order tidak ditemukan');
        sendOk(res, toPublic(order), 'Detail order');
    } catch (e) {
        sendErr(res, e);
    }
});

// HAPUS RIWAYAT (butuh login dashboard). Order yang masih PENDING tidak ikut terhapus.
// Body: { "scope": "failed" | "paid" | "finished" }  (default: finished = berhasil + gagal)
// Catatan: transaksi GoBiz yang sudah pernah dicocokkan tetap diingat, jadi menghapus riwayat
// tidak membuat pembayaran yang sama bisa dipakai dua kali.
app.post('/api/v1/payments/clear', requireOwner, async (req, res) => {
    try {
        const scope = String(req.body?.scope || 'finished').toLowerCase();
        if (!store.SCOPES[scope]) {
            throw new HttpError(400, 'INVALID_SCOPE', 'scope harus failed, paid, atau finished');
        }
        const deleted = await store.deleteMany(scope);
        sendOk(res, { deleted, scope, summary: await store.stats() }, `${deleted} riwayat dihapus`);
    } catch (e) {
        sendErr(res, e);
    }
});

// HAPUS SATU riwayat (butuh login dashboard)
app.delete('/api/v1/payments/:id', requireOwner, async (req, res) => {
    try {
        const order = await store.getOrder(req.params.id);
        if (!order) throw new HttpError(404, 'ORDER_NOT_FOUND', 'Order tidak ditemukan');
        if (order.status === 'PENDING') {
            throw new HttpError(409, 'ORDER_PENDING', 'Order masih menunggu pembayaran, batalkan dulu sebelum dihapus');
        }
        await store.deleteOrder(order.order_id);
        sendOk(res, { deleted: 1, order_id: order.order_id, summary: await store.stats() }, 'Riwayat dihapus');
    } catch (e) {
        sendErr(res, e);
    }
});

// STATUS: cek ke GoBiz apakah sudah ada pembayaran untuk order ini
app.post('/api/v1/payments/:id/status', async (req, res) => {
    try {
        await healLink(req);
        const order = await store.getOrder(req.params.id);
        if (!order) throw new HttpError(404, 'ORDER_NOT_FOUND', 'Order tidak ditemukan');
        const fresh = await checkOrder(order, getToken(req));
        const message = fresh.status === 'PAID' ? 'Pembayaran diterima'
            : fresh.status === 'PENDING' ? 'Belum ada pembayaran'
            : `Status order: ${fresh.status}`;
        sendOk(res, toPublic(fresh), message);
    } catch (e) {
        sendErr(res, e);
    }
});

// CANCEL: batalkan order yang belum dibayar
app.post('/api/v1/payments/:id/cancel', async (req, res) => {
    try {
        const order = await store.getOrder(req.params.id);
        if (!order) throw new HttpError(404, 'ORDER_NOT_FOUND', 'Order tidak ditemukan');
        const result = await cancelFlow(order, getToken(req));
        sendOk(res, toPublic(result), result.status === 'CANCELLED' ? 'Order dibatalkan' : `Status order: ${result.status}`);
    } catch (e) {
        sendErr(res, e);
    }
});

// ===================== Endpoint lama (tetap dipertahankan) =====================

app.get('/api/qris/create', async (req, res) => {
    try {
        const { amount, static_qr } = req.query;
        if (!amount || !static_qr) {
            return res.status(400).json({ success: false, error: 'Parameter amount dan static_qr wajib diisi' });
        }
        const data = await sdk.createDynamicQRIS(amount, static_qr);
        const qrBuffer = Buffer.isBuffer(data.qr_buffer) ? data.qr_buffer : Buffer.from(data.qr_buffer.data);
        res.set({
            'Content-Type': 'image/png',
            'Content-Disposition': `inline; filename="QRIS-${Date.now()}.png"`,
            'Cache-Control': 'no-cache'
        });
        res.send(qrBuffer);
    } catch (e) {
        res.status(400).json({ success: false, error: e.response?.data || e.message });
    }
});

app.post('/api/qris/status', async (req, res) => {
    try {
        const user = await sdk.getMe(req.body.token);
        const logs = await sdk.getJournals(req.body.token, user.user.merchant_id, req.body.created_at);
        const amountSearch = parseInt(req.body.amount, 10) * 100;
        const found = logs.hits.find(h => {
            const txTime = new Date(h.time).getTime();
            const qrisTime = new Date(req.body.created_at).getTime();
            return h.amount === amountSearch && txTime >= qrisTime;
        });
        res.json({ success: true, status: found ? 'PAID' : 'PENDING', data: found || null });
    } catch (e) {
        res.status(e.response?.status === 401 ? 401 : 400).json({ success: false, error: e.response?.data || e.message });
    }
});

app.post('/api/payouts', async (req, res) => {
    try {
        const data = await sdk.getPayouts(req.body.token);
        res.json({ success: true, data });
    } catch (e) {
        res.status(400).json({ success: false, error: e.response?.data || e.message });
    }
});

app.post('/api/history', async (req, res) => {
    try {
        const user = await sdk.getMe(req.body.token);
        const defaultStartTime = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();
        const startTime = req.body.startTime || defaultStartTime;
        const data = await sdk.getJournals(req.body.token, user.user.merchant_id, startTime);
        res.json({ success: true, data });
    } catch (e) {
        res.status(400).json({ success: false, error: e.response?.data || e.message });
    }
});

app.post('/api/me', async (req, res) => {
    try {
        const data = await sdk.getMe(req.body.token);
        res.json({ success: true, data });
    } catch (e) {
        res.status(400).json({ success: false, error: e.response?.data || e.message });
    }
});

app.post('/api/validate', async (req, res) => {
    try {
        const data = await sdk.getMe(req.body.token);
        res.json({ success: true, user: data.user, access_token: req.body.token });
    } catch (e) {
        res.status(401).json({ success: false, error: e.response?.data || e.message });
    }
});

// ===================== Start =====================

const PORT = process.env.PORT || 3015;
if (!process.env.VERCEL) {
    app.listen(PORT, () => {
        console.log(`XS-PEDIA Gateway berjalan di port ${PORT} (database: ${store.mode})`);
    });
    // Server yang hidup terus: hanya merapikan order yang kedaluwarsa (token tidak dicek otomatis)
    const tick = () => {
        sweepExpired().catch(() => {});
    };
    setTimeout(tick, 3000);
    setInterval(tick, 60 * 1000).unref();
}

module.exports = app;
