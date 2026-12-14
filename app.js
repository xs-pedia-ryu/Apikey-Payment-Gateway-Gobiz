const express = require('express');
const path = require('path');
const fs = require('fs');
const GoMerchant = require('./GoMerchant');

const DEFAULT_QRIS_STRING = "00020101021126610014COM.GO-JEK.WWW01189360091430973426920210G0973426920303UMI51440014ID.CO.QRIS.WWW0215ID10265700401900303UMI5204581653033605802ID5925XS-PEDIA GATEAWAY, Gaming6009TANGERANG61051512362070703A016304F5C6";

let qrisConfig = {
    brand: "XS-PEDIA GATEAWAY",
    default_static_qr: DEFAULT_QRIS_STRING,
    order_id_prefix: "XS-PEDIA-",
    order_id_random_digits: 6,
    auto_poll_interval_ms: 5000,
    min_amount: 1
};

try {
    const cfgPath = path.join(__dirname, 'config', 'qris.json');
    if (fs.existsSync(cfgPath)) {
        const parsed = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
        qrisConfig = { ...qrisConfig, ...parsed };
    }
} catch (_) {}

const app = express();
const sdk = new GoMerchant({
    defaultStaticQr: qrisConfig.default_static_qr || DEFAULT_QRIS_STRING,
    orderPrefix: qrisConfig.order_id_prefix || 'XS-PEDIA-'
});

app.set('json spaces', 2);
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));

function isTokenExpiredError(err) {
    const status = err?.response?.status || err?.statusCode || 0;
    const raw = JSON.stringify(err?.response?.data || err?.message || err || '').toLowerCase();
    return (
        status === 401 ||
        raw.includes('expired token') ||
        raw.includes('invalid/expired') ||
        raw.includes('invalid token') ||
        raw.includes('unauthorized')
    );
}

function extractTokenPair(payload) {
    const src = payload?.data?.data || payload?.data || payload || {};
    return {
        access_token: src.access_token || src.token || src.accessToken || null,
        refresh_token: src.refresh_token || src.refreshToken || null
    };
}

/**
 * Menjalankan request GoBiz dengan token; jika access_token expired & refresh_token tersedia,
 * otomatis melakukan refresh token dan mengulang request sekali.
 */
async function runWithAutoRefresh(currentToken, currentRefreshToken, fn) {
    try {
        const data = await fn(currentToken);
        return {
            data,
            refreshed: false,
            tokens: {
                access_token: currentToken,
                refresh_token: currentRefreshToken || null
            }
        };
    } catch (err) {
        if (currentRefreshToken && isTokenExpiredError(err)) {
            const refreshedRes = await sdk.refreshToken(currentRefreshToken);
            const pair = extractTokenPair(refreshedRes);
            if (pair.access_token) {
                const nextRefresh = pair.refresh_token || currentRefreshToken;
                const data = await fn(pair.access_token);
                return {
                    data,
                    refreshed: true,
                    tokens: {
                        access_token: pair.access_token,
                        refresh_token: nextRefresh
                    }
                };
            }
        }
        throw err;
    }
}

app.get('/', (req, res) => {
    res.render('index', {
        defaultStaticQr: qrisConfig.default_static_qr || DEFAULT_QRIS_STRING,
        brandName: qrisConfig.brand || 'XS-PEDIA GATEAWAY',
        orderPrefix: qrisConfig.order_id_prefix || 'XS-PEDIA-',
        pollIntervalMs: qrisConfig.auto_poll_interval_ms || 5000
    });
});

app.get('/docs', (req, res) => {
    res.render('docs', {
        defaultStaticQr: qrisConfig.default_static_qr || DEFAULT_QRIS_STRING,
        brandName: qrisConfig.brand || 'XS-PEDIA GATEAWAY',
        orderPrefix: qrisConfig.order_id_prefix || 'XS-PEDIA-'
    });
});

app.get('/api/config/qris', (req, res) => {
    res.json({
        success: true,
        config: {
            brand: qrisConfig.brand,
            default_static_qr: qrisConfig.default_static_qr || DEFAULT_QRIS_STRING,
            order_id_format: `${qrisConfig.order_id_prefix || 'XS-PEDIA-'}XXXXXX`,
            auto_poll_interval_ms: qrisConfig.auto_poll_interval_ms || 5000,
            min_amount: qrisConfig.min_amount || 1
        }
    });
});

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
        const pair = extractTokenPair(data);
        res.json({
            success: true,
            data,
            access_token: pair.access_token,
            refresh_token: pair.refresh_token
        });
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
        const pair = extractTokenPair(data);
        res.json({
            success: true,
            data,
            access_token: pair.access_token,
            refresh_token: pair.refresh_token || refreshToken
        });
    } catch (e) {
        res.status(401).json({ success: false, error: e.response?.data || e.message });
    }
});

app.post('/api/validate', async (req, res) => {
    try {
        const result = await runWithAutoRefresh(req.body.token, req.body.refresh_token, (tok) => sdk.getMe(tok));
        res.json({
            success: true,
            user: result.data.user,
            access_token: result.tokens.access_token,
            refresh_token: result.tokens.refresh_token,
            refreshed: result.refreshed
        });
    } catch (e) {
        res.status(401).json({ success: false, error: e.response?.data || e.message });
    }
});

// Mendukung GET maupun POST /api/qris/create
async function handleCreateQris(req, res) {
    try {
        const isPost = req.method === 'POST';
        const src = isPost ? req.body : req.query;
        const amount = src.amount;
        const staticQr = src.static_qr || qrisConfig.default_static_qr || DEFAULT_QRIS_STRING;
        const format = String(src.format || '').toLowerCase();

        if (amount === undefined || amount === null || String(amount).trim() === '') {
            return res.status(400).json({
                success: false,
                error: 'Parameter amount wajib diisi (minimal 1)'
            });
        }

        const created = await sdk.createDynamicQRIS(amount, staticQr, src.order_id || null);

        // Jika GET tanpa format=json dan bukan request JSON -> kirim PNG seperti kompatibilitas awal
        if (!isPost && format !== 'json' && !(req.headers.accept && req.headers.accept.includes('application/json') && req.query.json === '1')) {
            const qrBuffer = Buffer.isBuffer(created.qr_buffer)
                ? created.qr_buffer
                : Buffer.from(created.qr_buffer.data);
            const filename = `${created.order_id}.png`;
            res.set({
                'Content-Type': 'image/png',
                'Content-Disposition': `inline; filename="${filename}"`,
                'X-Order-Id': created.order_id,
                'Cache-Control': 'no-cache'
            });
            return res.send(qrBuffer);
        }

        return res.json({
            success: true,
            order_id: created.order_id,
            amount: created.amount,
            status: created.status,
            qr_string: created.qr_string,
            qr_image_base64: created.qr_image_base64,
            qr_image_url: `/api/qris/create?amount=${encodeURIComponent(created.amount)}&static_qr=${encodeURIComponent(staticQr)}`,
            created_at: created.created_at,
            expires_at: created.expires_at
        });
    } catch (e) {
        return res.status(400).json({
            success: false,
            error: e.response?.data || e.message
        });
    }
}

app.get('/api/qris/create', handleCreateQris);
app.post('/api/qris/create', handleCreateQris);

// Mendukung POST dan GET /api/qris/status
async function handleCheckQrisStatus(req, res) {
    try {
        const src = req.method === 'POST' ? req.body : req.query;
        const orderId = src.order_id || null;
        const existing = orderId ? sdk.getOrder(orderId) : null;

        if (existing && existing.status === 'CANCELLED') {
            return res.json({
                success: true,
                order_id: existing.order_id,
                status: 'CANCELLED',
                amount: existing.amount,
                created_at: existing.created_at,
                cancelled_at: existing.cancelled_at,
                data: null
            });
        }

        const token = src.token || src.access_token;
        const refreshToken = src.refresh_token;
        const amount = src.amount ?? existing?.amount;
        const createdAt = src.created_at || existing?.created_at;

        if (!token) {
            if (existing) {
                return res.json({
                    success: true,
                    order_id: existing.order_id,
                    status: existing.status,
                    amount: existing.amount,
                    created_at: existing.created_at,
                    data: existing.transaction || null,
                    note: 'Sertakan token untuk pengecekan langsung ke jurnal GoBiz'
                });
            }
            return res.status(400).json({
                success: false,
                error: 'Parameter token wajib diisi'
            });
        }

        const result = await runWithAutoRefresh(token, refreshToken, (activeToken) =>
            sdk.checkQrisStatus({
                token: activeToken,
                amount,
                created_at: createdAt,
                order_id: orderId
            })
        );

        return res.json({
            success: true,
            ...result.data,
            refreshed: result.refreshed,
            tokens: result.refreshed ? result.tokens : undefined
        });
    } catch (e) {
        const statusCode = isTokenExpiredError(e) ? 401 : 400;
        return res.status(statusCode).json({
            success: false,
            error: e.response?.data || e.message
        });
    }
}

app.post('/api/qris/status', handleCheckQrisStatus);
app.get('/api/qris/status', handleCheckQrisStatus);

// Cancel QRIS order
async function handleCancelQris(req, res) {
    try {
        const src = req.method === 'POST' ? req.body : req.query;
        const orderId = src.order_id;
        if (!orderId) {
            return res.status(400).json({
                success: false,
                error: 'Parameter order_id wajib diisi (format XS-PEDIA-XXXXXX)'
            });
        }

        const cancelRes = sdk.cancelOrder(orderId, src.reason || 'Cancelled via API/Dashboard');
        if (!cancelRes.found) {
            return res.status(404).json({
                success: false,
                error: cancelRes.error
            });
        }
        if (cancelRes.error && !cancelRes.alreadyCancelled) {
            return res.status(400).json({
                success: false,
                error: cancelRes.error,
                order: cancelRes.order
            });
        }

        return res.json({
            success: true,
            order_id: cancelRes.order.order_id,
            status: cancelRes.order.status,
            cancelled_at: cancelRes.order.cancelled_at,
            already_cancelled: cancelRes.alreadyCancelled,
            data: cancelRes.order
        });
    } catch (e) {
        return res.status(400).json({
            success: false,
            error: e.response?.data || e.message
        });
    }
}

app.post('/api/qris/cancel', handleCancelQris);
app.get('/api/qris/cancel', handleCancelQris);

// History QRIS orders yang dibuat di gateway + opsional sync jurnal GoBiz
app.post('/api/qris/history', async (req, res) => {
    try {
        const localOrders = sdk.listOrders();
        let gobizTransactions = null;

        if (req.body?.token) {
            try {
                const startTime = req.body.startTime || new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();
                const gh = await runWithAutoRefresh(req.body.token, req.body.refresh_token, async (tok) => {
                    const user = await sdk.getMe(tok);
                    return sdk.getJournals(tok, user.user.merchant_id, startTime);
                });
                gobizTransactions = gh.data;
            } catch (_) {}
        }

        return res.json({
            success: true,
            total: localOrders.length,
            orders: localOrders,
            gobiz_journals: gobizTransactions
        });
    } catch (e) {
        return res.status(400).json({
            success: false,
            error: e.response?.data || e.message
        });
    }
});

app.get('/api/qris/history', (req, res) => {
    const localOrders = sdk.listOrders();
    res.json({
        success: true,
        total: localOrders.length,
        orders: localOrders
    });
});

app.post('/api/payouts', async (req, res) => {
    try {
        const result = await runWithAutoRefresh(req.body.token, req.body.refresh_token, (tok) =>
            sdk.getPayouts(tok)
        );
        res.json({
            success: true,
            data: result.data,
            refreshed: result.refreshed,
            tokens: result.refreshed ? result.tokens : undefined
        });
    } catch (e) {
        res.status(400).json({ success: false, error: e.response?.data || e.message });
    }
});

app.post('/api/history', async (req, res) => {
    try {
        const defaultStartTime = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();
        const startTime = req.body.startTime || defaultStartTime;
        const result = await runWithAutoRefresh(req.body.token, req.body.refresh_token, async (tok) => {
            const user = await sdk.getMe(tok);
            return sdk.getJournals(tok, user.user.merchant_id, startTime);
        });
        res.json({
            success: true,
            data: result.data,
            refreshed: result.refreshed,
            tokens: result.refreshed ? result.tokens : undefined
        });
    } catch (e) {
        res.status(400).json({ success: false, error: e.response?.data || e.message });
    }
});

app.post('/api/me', async (req, res) => {
    try {
        const result = await runWithAutoRefresh(req.body.token, req.body.refresh_token, (tok) => sdk.getMe(tok));
        res.json({
            success: true,
            data: result.data,
            refreshed: result.refreshed,
            tokens: result.refreshed ? result.tokens : undefined
        });
    } catch (e) {
        res.status(400).json({ success: false, error: e.response?.data || e.message });
    }
});

const PORT = process.env.PORT || 3015;
app.listen(PORT, () => console.log(`XS-PEDIA Payment Gateway listening on port ${PORT}`));
