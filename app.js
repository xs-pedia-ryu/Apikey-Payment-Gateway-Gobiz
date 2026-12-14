const express = require('express');
const path = require('path');
const gw = require('./lib/gateway');

const app = express();
app.set('json spaces', 2);
app.set('trust proxy', true);
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));

const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'xspedia123';

// CORS untuk API publik
app.use((req, res, next) => {
  res.set({
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type, x-admin-key',
    'Access-Control-Allow-Methods': 'GET,POST,OPTIONS'
  });
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

const wrap = fn => async (req, res) => {
  try { await fn(req, res); }
  catch (e) {
    const status = e.status || 500;
    res.status(status).json({ success: false, message: e.message || 'Server error', ...(e.extra ? { detail: e.extra } : {}) });
  }
};
const input = req => ({ ...req.query, ...(req.body || {}) });
const baseUrl = req => `${req.protocol}://${req.get('host')}`;

// ---------- halaman ----------
app.get('/', (req, res) => res.render('index'));
app.get('/docs', (req, res) => res.render('docs'));
app.get('/admin', (req, res) => res.render('admin'));

// ---------- API publik ----------
app.all('/api/create', wrap(async (req, res) => {
  const t = await gw.createTrx(input(req));
  res.json({
    success: true, message: 'QRIS berhasil dibuat',
    data: { ...gw.view(t), qr_image: await gw.qrImage(t), qr_url: `${baseUrl(req)}/api/qr/${t.id}.png` }
  });
}));

app.all('/api/status', wrap(async (req, res) => {
  const t = await gw.checkStatus(input(req).id);
  const v = gw.view(t);
  res.json({
    success: true,
    message: v.status === 'PAID' ? 'Pembayaran diterima' : v.status === 'PENDING' ? 'Menunggu pembayaran' : `Transaksi ${v.status}`,
    data: v
  });
}));

app.all('/api/history', wrap(async (req, res) => {
  const data = await gw.history(input(req));
  res.json({ success: true, message: 'OK', total: data.length, data });
}));

app.all('/api/cancel', wrap(async (req, res) => {
  const t = await gw.cancelTrx(input(req).id);
  res.json({ success: true, message: 'Transaksi dibatalkan', data: gw.view(t) });
}));

app.get('/api/qr/:id', wrap(async (req, res) => {
  const t = await gw.getTrxOrFail(req.params.id.replace(/\.png$/i, ''));
  res.set({ 'Content-Type': 'image/png', 'Cache-Control': 'no-cache' });
  res.send(await gw.qrPng(t));
}));

// ---------- admin ----------
const auth = (req, res, next) => {
  const key = req.get('x-admin-key') || (req.get('authorization') || '').replace(/^Bearer /i, '');
  if (key !== ADMIN_PASSWORD) return res.status(401).json({ success: false, message: 'Password admin salah' });
  next();
};
app.get('/admin/state', auth, wrap(async (req, res) => res.json({ success: true, data: await gw.adminState() })));
app.post('/admin/otp', auth, wrap(async (req, res) => res.json({ success: true, data: await gw.otpRequest(req.body.phone) })));
app.post('/admin/verify', auth, wrap(async (req, res) => res.json({ success: true, data: await gw.otpVerify(req.body.otp, req.body.otp_token) })));
app.post('/admin/refresh', auth, wrap(async (req, res) => { await gw.refreshNow(); res.json({ success: true, data: await gw.adminState() }); }));
app.post('/admin/validate', auth, wrap(async (req, res) => res.json({ success: true, data: await gw.validate() })));
app.post('/admin/logout', auth, wrap(async (req, res) => { await gw.logout(); res.json({ success: true }); }));
app.post('/admin/qris', auth, wrap(async (req, res) => res.json({ success: true, data: await gw.setStaticQris(req.body.static_qris) })));
// dipanggil Vercel Cron (header Authorization: Bearer <CRON_SECRET>) atau manual dengan password admin
app.get('/cron/refresh', wrap(async (req, res) => {
  const key = (req.get('authorization') || '').replace(/^Bearer /i, '') || req.get('x-admin-key');
  if (key !== ADMIN_PASSWORD && (!process.env.CRON_SECRET || key !== process.env.CRON_SECRET))
    return res.status(401).json({ success: false, message: 'Unauthorized' });
  await gw.refreshNow();
  res.json({ success: true, message: 'Token diperbarui' });
}));

app.use((req, res) => {
  if (req.path.startsWith('/api/')) return res.status(404).json({ success: false, message: 'Endpoint tidak ditemukan' });
  res.status(404).send('404');
});

const PORT = process.env.PORT || 3015;
if (require.main === module) app.listen(PORT, () => console.log(`XS-PEDIA Pay listening on port ${PORT}`));
module.exports = app;
