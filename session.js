// Menyimpan access token + refresh token GoBiz di MongoDB (lewat kv.js) sehingga semua instance
// server memakai token yang sama dan tidak perlu bolak-balik ke web GoBiz.
//
// Pembaruan token berjalan otomatis lewat tiga jalur:
//  1. Proaktif: sebelum access token kadaluarsa (membaca exp di JWT), dari timer server,
//     endpoint /cron/refresh, dan polling dashboard.
//  2. Reaktif: kalau GoBiz membalas 401, refresh sekali lalu request diulang.
//  3. Dashboard tidak perlu dimuat ulang: ia menyinkronkan token terbaru dari server.
//
// Setiap token baru disimpan ke MongoDB dan dikirim ke owner lewat bot Telegram.
const crypto = require('crypto');
const { HttpError } = require('./errors');
const kv = require('./kv');
const notifier = require('./notifier');
const { TOKEN_REFRESH_MARGIN_SEC } = require('./config');

const KEY = 'gobiz_session';
const LOCK = 'gobiz_refresh';
const LOCK_MS = 15000;           // kunci refresh; kalau pemegangnya macet, kunci habis sendiri dalam waktu ini
const WAIT_STEP_MS = 300;        // jeda saat menunggu refresh dari instance lain
const WAIT_TRIES = 55;           // maksimal ~16 detik menunggu
const FALLBACK_REFRESH_MS = 20 * 60e3; // kalau masa berlaku token tidak terbaca (JWE), refresh tiap 20 menit
const CACHE_MS = 2000;           // jeda minimal antar pembacaan ke MongoDB
const MAX_HASHES = 60;           // jumlah jejak token lama yang diingat (untuk mengenali dashboard yang belum sinkron)
const ALERT_GAP_MS = 6 * 3600e3; // peringatan "sesi habis" ke Telegram paling sering sekali per 6 jam
const MANUAL_GAP_MS = 15000;     // refresh paksa dari dashboard dibatasi
const VERIFY_TTL_MS = 15000;     // hasil cek token ke GoBiz dipakai ulang selama ini
const UNLINKED_ALERT_GAP_MS = 3600e3;

const sha = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const EXPIRED = () => new HttpError(503, 'GOBIZ_SESSION_EXPIRED', 'Sesi GoBiz di server habis, login ulang di dashboard');

// GoBiz membalas { data: { access_token, refresh_token } } atau langsung { access_token, ... }
function pickTokens(body) {
    const src = body?.data?.data || body?.data || body || {};
    return {
        access: src.access_token || src.token || src.accessToken || null,
        refresh: src.refresh_token || src.refreshToken || null
    };
}

// Waktu kadaluarsa (epoch ms) dari JWT, null kalau tidak terbaca
function jwtExp(token) {
    try {
        const part = String(token).split('.')[1];
        const json = JSON.parse(Buffer.from(part.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'));
        return json.exp ? Number(json.exp) * 1000 : null;
    } catch (_) {
        return null;
    }
}

const blank = () => ({
    access_token: null, refresh_token: null, merchant_id: null,
    updated_at: null, expires_at: null, last_refresh_at: null,
    refresh_count: 0, version: 0, seed: null, source: null,
    hashes: [], last_error: null, last_alert_at: 0
});

class Session {
    constructor(sdk) {
        this.sdk = sdk;
        this.refreshing = null;
        this.loadedAt = 0;
        this.verified = { at: 0, version: -1 };
        this.lastUnlinkedAlert = 0;
        this.s = blank();
    }

    // ---------- penyimpanan ----------

    async load(force = false) {
        if (!force && Date.now() - this.loadedAt < CACHE_MS) return;
        let stored = null;
        try {
            stored = await kv.get(KEY);
        } catch (e) {
            // MongoDB sedang tidak terjangkau: pakai salinan di memori kalau ada
            if (this.isLinked()) return;
            throw new HttpError(503, 'DB_UNAVAILABLE', 'Database tidak terjangkau: ' + e.message);
        }

        const envA = process.env.GOBIZ_ACCESS_TOKEN || '';
        const envR = process.env.GOBIZ_REFRESH_TOKEN || '';
        const seed = (envA || envR) ? sha(`${envA}|${envR}`) : null;

        if (stored && (!seed || stored.seed === seed)) {
            this.s = { ...blank(), ...stored };
        } else if (seed) {
            // Env baru/berubah: env yang menang
            this.s = { ...blank(), ...(stored || {}) };
            Object.assign(this.s, {
                access_token: envA || null,
                refresh_token: envR || null,
                merchant_id: process.env.GOBIZ_MERCHANT_ID || this.s.merchant_id || null,
                expires_at: envA ? jwtExp(envA) : null,
                updated_at: new Date().toISOString(),
                seed,
                source: 'env',
                version: (this.s.version || 0) + 1
            });
            this._remember(envA, envR);
            await this.save();
        } else {
            this.s = blank();
        }
        this.loadedAt = Date.now();
    }

    async save() {
        await kv.set(KEY, this.s);
        this.loadedAt = Date.now();
    }

    _remember(access, refresh) {
        const set = new Set(this.s.hashes || []);
        if (access) set.add(sha(access));
        if (refresh) set.add(sha(refresh));
        this.s.hashes = [...set].slice(-MAX_HASHES);
    }

    // ---------- status ----------

    isLinked() { return !!(this.s.access_token || this.s.refresh_token); }

    async linked() { await this.load(); return this.isLinked(); }

    async requireLinked() {
        await this.load();
        if (!this.isLinked()) {
            throw new HttpError(503, 'GOBIZ_NOT_LINKED', 'Akun GoBiz belum ditautkan ke server. Login di dashboard terlebih dahulu');
        }
        return this.s.merchant_id;
    }

    // Apakah token dari browser pernah dikeluarkan/dikenal server ini (termasuk yang sudah diganti)
    matches(access, refresh) {
        const h = new Set(this.s.hashes || []);
        return !!((access && (access === this.s.access_token || h.has(sha(access)))) ||
                  (refresh && (refresh === this.s.refresh_token || h.has(sha(refresh)))));
    }

    // Dipanggil sebelum membuat QRIS lewat API: pastikan access token benar-benar valid.
    // Cek masa berlaku, lalu tanya GoBiz; kalau ditolak (401) langsung refresh otomatis.
    // Mengembalikan merchant_id. Hanya gagal kalau memang tidak ada token sama sekali atau sesi sudah mati.
    async ensureValid() {
        await this.load();
        if (!this.isLinked()) {
            if (Date.now() - this.lastUnlinkedAlert > UNLINKED_ALERT_GAP_MS) {
                this.lastUnlinkedAlert = Date.now();
                await notifier.send('⚠️ <b>API dipakai tapi server belum punya token GoBiz.</b>\nLogin OTP di dashboard sekali saja, atau isi GOBIZ_ACCESS_TOKEN dan GOBIZ_REFRESH_TOKEN.');
            }
            throw new HttpError(503, 'GOBIZ_NOT_LINKED', 'Akun GoBiz belum ditautkan ke server. Login di dashboard terlebih dahulu');
        }
        // Tanpa refresh otomatis: token yang ditolak GoBiz berarti harus login OTP ulang di dashboard
        if (!this.s.access_token) throw await this._expired('access token kosong');

        if (this.verified.version === this.s.version && Date.now() - this.verified.at < VERIFY_TTL_MS && this.s.merchant_id) {
            return this.s.merchant_id;
        }

        let user;
        try {
            user = await this.sdk.getMe(this.s.access_token);
        } catch (e) {
            if (e.response?.status !== 401) {
                // GoBiz sedang bermasalah (bukan token): lanjut kalau merchant sudah diketahui
                if (this.s.merchant_id) return this.s.merchant_id;
                throw new HttpError(502, 'UPSTREAM_ERROR', 'Gagal menghubungi GoBiz');
            }
            throw await this._expired('access token ditolak GoBiz');
        }

        const mid = user?.user?.merchant_id || this.s.merchant_id || null;
        if (mid !== this.s.merchant_id) {
            this.s.merchant_id = mid;
            await this.save();
        }
        this.verified = { at: Date.now(), version: this.s.version };
        return mid;
    }

    // Token ditolak GoBiz: catat, beri tahu owner lewat Telegram (paling sering sekali per 6 jam), lalu minta login ulang
    async _expired(detail) {
        this.s.last_error = { at: new Date().toISOString(), detail };
        const alert = Date.now() - (this.s.last_alert_at || 0) > ALERT_GAP_MS;
        if (alert) this.s.last_alert_at = Date.now();
        try { await this.save(); } catch (_) { /* abaikan */ }
        if (alert) await notifier.expiredNotice(detail);
        return EXPIRED();
    }

    // Tidak mengandung token
    async status() {
        await this.load();
        return {
            linked: this.isLinked(),
            source: this.s.source,
            storage: kv.mode,
            updated_at: this.s.updated_at,
            expires_at: this.s.expires_at,
            last_refresh_at: this.s.last_refresh_at,
            refresh_count: this.s.refresh_count || 0,
            last_error: this.s.last_error,
            telegram: notifier.enabled
        };
    }

    // Berisi token: hanya boleh dikirim ke pemilik token (lihat matches())
    credentials() {
        return {
            access_token: this.s.access_token,
            refresh_token: this.s.refresh_token,
            merchant_id: this.s.merchant_id,
            updated_at: this.s.updated_at,
            expires_at: this.s.expires_at,
            last_refresh_at: this.s.last_refresh_at,
            refresh_count: this.s.refresh_count || 0,
            linked: this.isLinked()
        };
    }

    // ---------- refresh ----------

    // Masa berlaku tidak terbaca: anggap perlu refresh kalau belum pernah atau sudah lewat FALLBACK_REFRESH_MS
    _refreshOverdue() {
        return !this.s.last_refresh_at || Date.now() - Date.parse(this.s.last_refresh_at) > FALLBACK_REFRESH_MS;
    }

    // Perbarui kalau access token sudah hilang atau hampir kadaluarsa
    async ensureFresh({ force = false } = {}) {
        await this.load();
        // Pengecekan/refresh otomatis dimatikan. Hanya permintaan manual (force) yang memperbarui token.
        if (!force) return { refreshed: false, reason: 'auto_disabled' };
        if (!this.isLinked()) return { refreshed: false, reason: 'not_linked' };
        const exp = this.s.expires_at || (this.s.access_token ? jwtExp(this.s.access_token) : null);
        const due = force || !this.s.access_token ||
            (exp ? exp - Date.now() < TOKEN_REFRESH_MARGIN_SEC * 1000 : this._refreshOverdue());
        if (!due) return { refreshed: false, reason: 'still_valid' };
        const v = this.s.version;
        try {
            // stale: token yang tadi dianggap hampir habis; kalau sudah diganti pihak lain, tidak perlu refresh lagi
            await this.refresh(force ? 'manual' : 'auto', force ? null : this.s.access_token);
            return { refreshed: this.s.version !== v };
        } catch (e) {
            return { refreshed: false, error: e.code || e.message };
        }
    }

    // Satu refresh pada satu waktu: dalam satu proses (single-flight) dan antar instance (kunci di MongoDB).
    // stale = access token yang ditolak GoBiz menurut pemanggil. Kalau token sudah diganti (oleh request
    // atau instance lain), tidak perlu refresh lagi.
    refresh(reason = 'auto', stale = null) {
        if (!this.refreshing) {
            this.refreshing = this._refresh(reason, stale).finally(() => { this.refreshing = null; });
        }
        return this.refreshing;
    }

    _alreadyFresh(stale) {
        return !!stale && !!this.s.access_token && this.s.access_token !== stale;
    }

    async _refresh(reason, stale = null) {
        await this.load(true);
        if (!this.s.refresh_token) throw EXPIRED();
        if (this._alreadyFresh(stale)) return;

        if (reason === 'manual' && this.s.last_refresh_at &&
            Date.now() - Date.parse(this.s.last_refresh_at) < MANUAL_GAP_MS) return;

        const versionBefore = this.s.version;
        let got = await kv.acquireLock(LOCK, LOCK_MS);
        // Instance lain sedang refresh: tunggu sampai token diganti atau kunci dilepas, lalu coba ambil kunci sendiri
        for (let i = 0; !got && i < WAIT_TRIES; i++) {
            await sleep(WAIT_STEP_MS);
            await this.load(true);
            if (this.s.version !== versionBefore || this._alreadyFresh(stale)) return;
            got = await kv.acquireLock(LOCK, LOCK_MS);
        }
        if (!got) throw new HttpError(503, 'REFRESH_BUSY', 'Pembaruan token sedang berjalan, coba lagi sebentar');

        // Notifikasi Telegram dikirim SETELAH kunci dilepas, supaya Telegram yang lambat tidak menahan refresh
        const notify = { refreshed: null, dead: null };
        try {
            await this.load(true);
            if (this.s.version !== versionBefore || this._alreadyFresh(stale)) return;
            const oldRefresh = this.s.refresh_token;

            let body;
            try {
                body = await this.sdk.refreshToken(oldRefresh);
            } catch (e) {
                const st = e.response?.status;
                if (st && st >= 400 && st < 500) {
                    notify.dead = await this._markDead(`HTTP ${st}`);
                    throw EXPIRED();
                }
                // Gangguan jaringan/5xx di GoBiz: token belum tentu rusak, jangan dianggap habis
                throw new HttpError(502, 'UPSTREAM_ERROR', 'Gagal menghubungi GoBiz saat memperbarui token');
            }

            const pair = pickTokens(body);
            if (!pair.access) {
                notify.dead = await this._markDead('respon refresh tanpa access token');
                throw EXPIRED();
            }

            Object.assign(this.s, {
                access_token: pair.access,
                refresh_token: pair.refresh || oldRefresh,
                expires_at: jwtExp(pair.access),
                updated_at: new Date().toISOString(),
                last_refresh_at: new Date().toISOString(),
                refresh_count: (this.s.refresh_count || 0) + 1,
                version: (this.s.version || 0) + 1,
                last_error: null
            });
            this._remember(this.s.access_token, this.s.refresh_token);
            await this.save();
            notify.refreshed = {
                access: this.s.access_token,
                refresh: this.s.refresh_token,
                reason,
                expiresAt: this.s.expires_at,
                merchantId: this.s.merchant_id
            };
        } finally {
            await kv.releaseLock(LOCK);
            if (notify.dead) await notifier.sessionDead(notify.dead);
            if (notify.refreshed) await notifier.tokenRefreshed(notify.refreshed);
        }
    }

    // Tandai sesi mati. Mengembalikan detail kalau peringatan Telegram perlu dikirim (dikirim setelah kunci dilepas).
    async _markDead(detail) {
        this.s.last_error = { at: new Date().toISOString(), detail };
        const alert = Date.now() - (this.s.last_alert_at || 0) > ALERT_GAP_MS;
        if (alert) this.s.last_alert_at = Date.now();
        try { await this.save(); } catch (_) { /* abaikan */ }
        return alert ? detail : null;
    }

    async _merchantId() {
        if (this.s.merchant_id) return this.s.merchant_id;
        const user = await this.sdk.getMe(this.s.access_token);
        this.s.merchant_id = user.user?.merchant_id || null;
        await this.save();
        return this.s.merchant_id;
    }

    // ---------- pemakaian ----------

    // Jalankan fn(accessToken, merchantId). Refresh dulu kalau hampir habis; kalau 401, refresh sekali lalu ulangi.
    async run(fn) {
        await this.requireLinked();
        if (!this.s.access_token) throw await this._expired('access token kosong');
        try {
            return await fn(this.s.access_token, await this._merchantId());
        } catch (e) {
            if (e.response?.status === 401) throw await this._expired('access token ditolak GoBiz');
            throw e;
        }
    }

    // Tautkan token ke server. Hanya satu merchant yang boleh tertaut (kecuali ALLOW_MERCHANT_SWITCH=1).
    async link(accessToken, refreshToken, reason = 'login') {
        if (!accessToken && !refreshToken) {
            throw new HttpError(400, 'TOKEN_REQUIRED', 'access_token atau refresh_token wajib diisi');
        }
        await this.load(true);

        let access = accessToken || null;
        let refresh = refreshToken || null;
        let user = null;

        const viaRefresh = async () => {
            if (!refresh) throw new HttpError(401, 'TOKEN_INVALID', 'Token tidak valid atau kadaluarsa');
            let pair;
            try {
                pair = pickTokens(await this.sdk.refreshToken(refresh));
            } catch (e) {
                throw new HttpError(401, 'TOKEN_INVALID', 'Token tidak valid atau kadaluarsa');
            }
            if (!pair.access) throw new HttpError(401, 'TOKEN_INVALID', 'Token tidak valid atau kadaluarsa');
            access = pair.access;
            refresh = pair.refresh || refresh;
            user = await this.sdk.getMe(access);
        };

        if (access) {
            try {
                user = await this.sdk.getMe(access);
            } catch (e) {
                if (e.response?.status !== 401) throw e;
                await viaRefresh();
            }
        } else {
            await viaRefresh();
        }

        const merchantId = user?.user?.merchant_id || null;
        if (!merchantId) throw new HttpError(400, 'MERCHANT_NOT_FOUND', 'Merchant ID tidak ditemukan pada akun ini');

        // Kunci merchant: kalau sudah tertaut dengan merchant lain, tolak
        if (this.isLinked() && process.env.ALLOW_MERCHANT_SWITCH !== '1') {
            const current = this.s.merchant_id;
            if (current && current !== merchantId) {
                throw new HttpError(403, 'MERCHANT_LOCKED', 'Server sudah tertaut ke merchant lain');
            }
        }

        const changed = access !== this.s.access_token;
        Object.assign(this.s, {
            access_token: access,
            refresh_token: refresh,
            merchant_id: merchantId,
            expires_at: jwtExp(access),
            updated_at: new Date().toISOString(),
            source: 'dashboard',
            version: (this.s.version || 0) + 1,
            last_error: null
        });
        this._remember(access, refresh);
        await this.save();

        if (changed) {
            await notifier.tokenRefreshed({
                access, refresh, reason,
                expiresAt: this.s.expires_at,
                merchantId
            });
        }
        return this.status();
    }
}

module.exports = Session;
