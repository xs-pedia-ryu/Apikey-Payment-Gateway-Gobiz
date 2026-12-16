// Penyimpanan key-value kecil + kunci terdistribusi.
// MongoDB kalau MONGODB_URI diisi, kalau tidak jatuh ke file lokal (hanya untuk pengembangan).
const fs = require('fs');
const os = require('os');
const path = require('path');
const db = require('./db');

const DIR = process.env.VERCEL ? os.tmpdir() : path.join(__dirname, 'data');
const FILE = process.env.KV_FILE || path.join(DIR, 'kv.json');
const mode = db.enabled ? 'mongodb' : 'file';

const readFile = () => { try { return JSON.parse(fs.readFileSync(FILE, 'utf8')); } catch (_) { return {}; } };
const writeFile = (obj) => {
    try {
        fs.mkdirSync(path.dirname(FILE), { recursive: true });
        fs.writeFileSync(FILE, JSON.stringify(obj, null, 2));
    } catch (e) {
        console.warn('[kv] gagal menulis file:', e.message);
    }
};

const col = async () => (await db.getDb()).collection('settings');
const fileLocks = new Map();

async function get(key) {
    if (mode === 'mongodb') {
        const d = await (await col()).findOne({ _id: key });
        if (!d) return null;
        const { _id, ...rest } = d;
        return rest;
    }
    return readFile()[key] || null;
}

async function set(key, value) {
    if (mode === 'mongodb') {
        await (await col()).replaceOne({ _id: key }, { ...value }, { upsert: true });
        return;
    }
    const all = readFile();
    all[key] = value;
    writeFile(all);
}

// Kunci dengan masa berlaku. true = berhasil dapat kunci, false = sedang dipegang pihak lain.
async function acquireLock(name, ttlMs) {
    const now = Date.now();
    if (mode === 'mongodb') {
        try {
            await (await col()).updateOne(
                { _id: `lock:${name}`, until: { $lt: now } },
                { $set: { until: now + ttlMs } },
                { upsert: true }
            );
            return true;
        } catch (e) {
            if (e.code === 11000) return false; // dokumen kunci ada dan belum habis
            throw e;
        }
    }
    if ((fileLocks.get(name) || 0) > now) return false;
    fileLocks.set(name, now + ttlMs);
    return true;
}

async function releaseLock(name) {
    try {
        if (mode === 'mongodb') {
            await (await col()).updateOne({ _id: `lock:${name}` }, { $set: { until: 0 } });
        } else {
            fileLocks.delete(name);
        }
    } catch (_) { /* kunci akan habis sendiri */ }
}

// Diagnosis: kapan kunci berakhir (until, epoch ms). null kalau tidak ada.
async function peekLock(name) {
    try {
        if (mode === 'mongodb') {
            const d = await (await col()).findOne({ _id: `lock:${name}` });
            return d ? { until: d.until, now: Date.now(), held: d.until > Date.now() } : null;
        }
        const until = fileLocks.get(name) || 0;
        return { until, now: Date.now(), held: until > Date.now() };
    } catch (e) {
        return { error: e.message };
    }
}

module.exports = { mode, get, set, acquireLock, releaseLock, peekLock };
