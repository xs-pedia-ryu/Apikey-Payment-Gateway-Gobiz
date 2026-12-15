// Menyimpan access token + refresh token GoBiz di server, supaya pengguna API
// tidak perlu mengirim token apa pun. Token diperbarui otomatis saat kadaluarsa.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { HttpError } = require('./errors');

const DIR = process.env.VERCEL ? os.tmpdir() : path.join(__dirname, 'data');
const FILE = process.env.TOKENS_FILE || path.join(DIR, 'tokens.json');
const sha1 = (s) => crypto.createHash('sha1').update(s).digest('hex');

// GoBiz membalas { data: { access_token, refresh_token } } atau langsung { access_token, ... }
function pickTokens(body) {
    const src = body?.data?.data || body?.data || body || {};
    return {
        access: src.access_token || src.token || src.accessToken || null,
        refresh: src.refresh_token || src.refreshToken || null
    };
}

class Session {
    constructor(sdk) {
        this.sdk = sdk;
        this.refreshing = null;
        this.warned = false;
        this.s = { access_token: null, refresh_token: null, merchant_id: null, updated_at: null, seed: null, source: null };
        this._load();
    }

    _load() {
        let file = null;
        try { file = JSON.parse(fs.readFileSync(FILE, 'utf8')); } catch (_) { /* belum ada */ }

        const envA = process.env.GOBIZ_ACCESS_TOKEN || '';
        const envR = process.env.GOBIZ_REFRESH_TOKEN || '';
        const seed = (envA || envR) ? sha1(`${envA}|${envR}`) : null;

        // File dipakai selama env tidak berubah. Kalau env diganti, env yang menang.
        if (file && (!seed || file.seed === seed)) {
            Object.assign(this.s, file);
        } else if (seed) {
            Object.assign(this.s, {
                access_token: envA || null,
                refresh_token: envR || null,
                merchant_id: process.env.GOBIZ_MERCHANT_ID || null,
                updated_at: new Date().toISOString(),
                seed,
                source: 'env'
            });
        }
    }

    _save() {
        try {
            fs.mkdirSync(path.dirname(FILE), { recursive: true });
            fs.writeFileSync(FILE, JSON.stringify(this.s, null, 2));
        } catch (e) {
            if (!this.warned) {
                console.warn('[session] token tidak bisa disimpan ke file, hanya di memori:', e.message);
                this.warned = true;
            }
        }
    }

    isLinked() {
        return !!(this.s.access_token || this.s.refresh_token);
    }

    // Tidak pernah mengembalikan token
    status() {
        return {
            linked: this.isLinked(),
            source: this.s.source,
            updated_at: this.s.updated_at
        };
    }

    // Dipakai saat membuat order: cukup memastikan akun sudah tertaut
    requireLinked() {
        if (!this.isLinked()) {
            throw new HttpError(503, 'GOBIZ_NOT_LINKED', 'Akun GoBiz belum ditautkan ke server. Login di dashboard terlebih dahulu');
        }
        return this.s.merchant_id;
    }

    async refresh() {
        if (!this.refreshing) {
            this.refreshing = (async () => {
                if (!this.s.refresh_token) {
                    throw new HttpError(503, 'GOBIZ_SESSION_EXPIRED', 'Sesi GoBiz di server habis, login ulang di dashboard');
                }
                let pair;
                try {
                    pair = pickTokens(await this.sdk.refreshToken(this.s.refresh_token));
                } catch (e) {
                    throw new HttpError(503, 'GOBIZ_SESSION_EXPIRED', 'Sesi GoBiz di server habis, login ulang di dashboard');
                }
                if (!pair.access) {
                    throw new HttpError(503, 'GOBIZ_SESSION_EXPIRED', 'Sesi GoBiz di server habis, login ulang di dashboard');
                }
                this.s.access_token = pair.access;
                this.s.refresh_token = pair.refresh || this.s.refresh_token;
                this.s.updated_at = new Date().toISOString();
                this._save();
            })().finally(() => { this.refreshing = null; });
        }
        return this.refreshing;
    }

    async _merchantId() {
        if (this.s.merchant_id) return this.s.merchant_id;
        const user = await this.sdk.getMe(this.s.access_token);
        this.s.merchant_id = user.user?.merchant_id || null;
        this._save();
        return this.s.merchant_id;
    }

    // Jalankan fn(accessToken, merchantId). Kalau 401, refresh sekali lalu ulangi.
    async run(fn) {
        this.requireLinked();
        if (!this.s.access_token) await this.refresh();

        const attempt = async () => fn(this.s.access_token, await this._merchantId());
        try {
            return await attempt();
        } catch (e) {
            if (e.response?.status !== 401) throw e;
        }
        await this.refresh();
        try {
            return await attempt();
        } catch (e) {
            if (e.response?.status === 401) {
                throw new HttpError(503, 'GOBIZ_SESSION_EXPIRED', 'Sesi GoBiz di server habis, login ulang di dashboard');
            }
            throw e;
        }
    }

    // Tautkan token ke server. Hanya satu merchant yang boleh tertaut (kecuali ALLOW_MERCHANT_SWITCH=1).
    async link(accessToken, refreshToken) {
        if (!accessToken && !refreshToken) {
            throw new HttpError(400, 'TOKEN_REQUIRED', 'access_token atau refresh_token wajib diisi');
        }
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
            let current = this.s.merchant_id;
            if (!current) {
                try { current = await this.run(async (_t, mid) => mid); } catch (_) { current = null; }
            }
            if (current && current !== merchantId) {
                throw new HttpError(403, 'MERCHANT_LOCKED', 'Server sudah tertaut ke merchant lain');
            }
        }

        Object.assign(this.s, {
            access_token: access,
            refresh_token: refresh,
            merchant_id: merchantId,
            updated_at: new Date().toISOString(),
            source: 'dashboard'
        });
        this._save();
        return this.status();
    }
}

module.exports = Session;
