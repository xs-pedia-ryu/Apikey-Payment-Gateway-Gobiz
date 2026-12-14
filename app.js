const express = require('express');
const path = require('path');
const QRCode = require('qrcode');
const GoMerchant = require('./GoMerchant');
const store = require('./store');
const { STATIC_QRIS } = require('./config');

const app = express();
const sdk = new GoMerchant();

app.set('json spaces', 2);
app.use(express.json({ limit: '100kb' }));
app.use(express.urlencoded({ extended: true }));
app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));

// Log singkat setiap request API ke console server
app.use((req, res, next) => {
    const start = Date.now();
    res.on('finish', () => {
        if (req.path.startsWith('/api') || req.path.startsWith('/auth')) {
            console.log(`[${new Date().toISOString()}] ${req.method} ${req.originalUrl} -> ${res.statusCode} (${Date.now() - start}ms)`);
        }
    });
    next();
});

// ===================== Helper =====================

class HttpError extends Error {
    constructor(status, code, message) {
        super(message);
        this.status = status;
        this.code = code;
    }
}

const getToken = (req) => {
    const m = (req.headers.authorization || '').match(/^Bearer\s+(.+)$/i);
    return (m ? m[1].trim() : null) || req.body?.token || null;
};

const requireToken = (req) => {
    const token = getToken(req);
    if (!token) throw new HttpError(401, 'TOKEN_REQUIRED', 'Header "Authorization: Bearer <access_token>" wajib diisi');
    return token;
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

// Bentuk respon order yang aman untuk dikirim ke klien
const toPublic = (o) => ({
    order_id: o.order_id,
    amount: o.amount,
    status: o.status,
    qris_string: o.qris_string,
    qr_image_url: `/api/v1/payments/${o.order_id}/qr.png`,
    created_at: o.created_at,
    paid_at: o.paid_at,
    cancelled_at: o.cancelled_at
});

// ===================== Halaman =====================

app.get('/', (req, res) => res.render('index', { defaultStaticQr: STATIC_QRIS }));
app.get('/docs', (req, res) => res.render('docs'));

// ===================== Auth (tetap seperti sebelumnya) =====================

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
        const data = await sdk.refreshToken(refreshToken);
        res.json({ success: true, data });
    } catch (e) {
        res.status(401).json({ success: false, error: e.response?.data || e.message });
    }
});

// ===================== API Gateway v1 =====================

// CREATE: buat order + QRIS dinamis
app.post('/api/v1/payments', async (req, res) => {
    try {
        const token = requireToken(req);
        const amount = parseAmount(req.body.amount);
        const staticQr = validateStaticQr(req.body.static_qr || STATIC_QRIS);

        // getMe sekaligus memvalidasi access token
        const user = await sdk.getMe(token);
        const merchantId = user.user?.merchant_id;

        const qris = await sdk.createDynamicQRIS(String(amount), staticQr);
        const order = store.createOrder({
            amount,
            merchant_id: merchantId,
            qris_string: qris.qr_string
        });

        sendOk(res, toPublic(order), 'Order dibuat, silakan scan QRIS untuk membayar', 201);
    } catch (e) {
        sendErr(res, e);
    }
});

// HISTORY: daftar order lokal (terbaru dulu)
app.get('/api/v1/payments', (req, res) => {
    try {
        const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 50, 1), 200);
        let list = store.listOrders();
        if (req.query.status) {
            const want = String(req.query.status).toUpperCase();
            list = list.filter(o => o.status === want);
        }
        sendOk(res, {
            total: list.length,
            count: Math.min(limit, list.length),
            orders: list.slice(0, limit).map(toPublic)
        }, 'Riwayat order');
    } catch (e) {
        sendErr(res, e);
    }
});

// DETAIL: ambil data order lokal tanpa mengecek ke GoBiz
app.get('/api/v1/payments/:id', (req, res) => {
    const order = store.getOrder(req.params.id);
    if (!order) return sendErr(res, new HttpError(404, 'ORDER_NOT_FOUND', 'Order tidak ditemukan'));
    sendOk(res, toPublic(order), 'Detail order');
});

// QR IMAGE: gambar PNG dari string QRIS order
app.get('/api/v1/payments/:id/qr.png', async (req, res) => {
    try {
        const order = store.getOrder(req.params.id);
        if (!order) return sendErr(res, new HttpError(404, 'ORDER_NOT_FOUND', 'Order tidak ditemukan'));
        const buf = await QRCode.toBuffer(order.qris_string, { type: 'png', margin: 2, width: 360 });
        res.set({ 'Content-Type': 'image/png', 'Cache-Control': 'no-cache' });
        res.send(buf);
    } catch (e) {
        sendErr(res, e);
    }
});

// STATUS: cek ke GoBiz apakah sudah ada pembayaran untuk order ini
app.post('/api/v1/payments/:id/status', async (req, res) => {
    try {
        const order = store.getOrder(req.params.id);
        if (!order) throw new HttpError(404, 'ORDER_NOT_FOUND', 'Order tidak ditemukan');

        // Order yang sudah final tidak perlu dicek ulang
        if (order.status !== 'PENDING') {
            return sendOk(res, toPublic(order), `Status order: ${order.status}`);
        }

        const token = requireToken(req);
        const user = await sdk.getMe(token);
        const journals = await sdk.getJournals(token, user.user?.merchant_id, order.created_at);

        const createdMs = new Date(order.created_at).getTime();
        const hit = (journals.hits || []).find(h => {
            const txMs = new Date(h.time).getTime();
            return h.amount === order.amount * 100
                && txMs >= createdMs
                && !store.isJournalUsed(journalKey(h));
        });

        if (hit) {
            store.markPaid(order.order_id, { journal_ref: journalKey(hit), paid_at: hit.time });
        }

        const fresh = store.getOrder(order.order_id);
        const message = fresh.status === 'PAID' ? 'Pembayaran diterima' : 'Belum ada pembayaran';
        sendOk(res, toPublic(fresh), message);
    } catch (e) {
        sendErr(res, e);
    }
});

// CANCEL: batalkan order yang belum dibayar
app.post('/api/v1/payments/:id/cancel', (req, res) => {
    try {
        const order = store.getOrder(req.params.id);
        if (!order) throw new HttpError(404, 'ORDER_NOT_FOUND', 'Order tidak ditemukan');
        if (order.status === 'PAID') {
            throw new HttpError(409, 'ORDER_ALREADY_PAID', 'Order sudah dibayar dan tidak bisa dibatalkan');
        }
        const updated = store.cancelOrder(order.order_id);
        sendOk(res, toPublic(updated), 'Order dibatalkan');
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
    app.listen(PORT, () => console.log(`XS-PEDIA Gateway berjalan di port ${PORT}`));
}

module.exports = app;
