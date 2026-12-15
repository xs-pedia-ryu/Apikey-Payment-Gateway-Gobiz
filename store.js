// Penyimpanan order/riwayat transaksi.
// MongoDB (koleksi "orders" dan "used_journals") kalau MONGODB_URI diisi, kalau tidak jatuh ke file lokal.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const db = require('./db');
const { ORDER_EXPIRE_MINUTES } = require('./config');

const ALPHA = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
const FAILED = ['CANCELLED', 'EXPIRED'];
const SCOPES = {
    failed: FAILED,
    paid: ['PAID'],
    finished: ['PAID', 'CANCELLED', 'EXPIRED']
};

// Format: XS-PEDIA-XXXXXX (6 digit acak)
const newOrderId = () => `XS-PEDIA-${crypto.randomInt(100000, 1000000)}`;

// Format: H2H2-<epoch ms>-<5 karakter A-Z0-9>
function newReffId() {
    let s = '';
    for (let i = 0; i < 5; i++) s += ALPHA[crypto.randomInt(ALPHA.length)];
    return `H2H2-${Date.now()}-${s}`;
}

function buildOrder({ amount, merchant_id, qris_string, source }) {
    const now = Date.now();
    return {
        order_id: newOrderId(),
        reff_id: newReffId(),
        amount,
        merchant_id: merchant_id || null,
        qris_string,
        source: source || 'dashboard',  // api | dashboard
        status: 'PENDING',              // PENDING | PAID | CANCELLED | EXPIRED
        created_at: new Date(now).toISOString(),
        expires_at: new Date(now + ORDER_EXPIRE_MINUTES * 60000).toISOString(),
        paid_at: null,
        cancelled_at: null,
        expired_at: null,
        journal_ref: null
    };
}

const clean = (d) => { if (!d) return null; const { _id, ...o } = d; return o; };

// Order masih PENDING di penyimpanan tetapi sudah lewat masa berlaku
const isExpired = (o) =>
    !!o && o.status === 'PENDING' && !!o.expires_at && Date.now() >= Date.parse(o.expires_at);

const emptyStats = () => ({ total: 0, paid: 0, cancelled: 0, expired: 0, failed: 0, pending: 0, paid_amount: 0 });

function foldStats(rows) { // rows: [{status, count, amount}]
    const st = emptyStats();
    for (const r of rows) {
        st.total += r.count;
        if (r.status === 'PAID') { st.paid = r.count; st.paid_amount = r.amount; }
        else if (r.status === 'CANCELLED') st.cancelled = r.count;
        else if (r.status === 'EXPIRED') st.expired = r.count;
        else if (r.status === 'PENDING') st.pending = r.count;
    }
    st.failed = st.cancelled + st.expired;
    return st;
}

/* ===================== Backend MongoDB ===================== */

const mongo = {
    orders: async () => (await db.getDb()).collection('orders'),
    used: async () => (await db.getDb()).collection('used_journals'),

    async create(data) {
        const col = await this.orders();
        for (let i = 0; i < 8; i++) {
            const order = buildOrder(data);
            try {
                await col.insertOne({ _id: order.order_id, ...order });
                return order;
            } catch (e) {
                if (e.code !== 11000) throw e; // bentrok order_id: acak ulang
            }
        }
        throw new Error('Gagal membuat order_id unik');
    },

    async get(key) {
        if (!key) return null;
        const k = String(key).trim();
        return clean(await (await this.orders()).findOne({ $or: [{ _id: k }, { reff_id: k }] }));
    },

    async list({ statuses, limit = 50 } = {}) {
        const filter = statuses && statuses.length ? { status: { $in: statuses } } : {};
        const rows = await (await this.orders()).find(filter).sort({ created_at: -1 }).limit(limit).toArray();
        return rows.map(clean);
    },

    async listExpiredPending() {
        const rows = await (await this.orders())
            .find({ status: 'PENDING', expires_at: { $lte: new Date().toISOString() } }).toArray();
        return rows.map(clean);
    },

    async filterUsed(keys) {
        if (!keys.length) return new Set();
        const rows = await (await this.used()).find({ _id: { $in: keys } }).project({ _id: 1 }).toArray();
        return new Set(rows.map(r => r._id));
    },

    async transition(id, set) {
        const r = await (await this.orders()).findOneAndUpdate(
            { _id: id, status: 'PENDING' }, { $set: set }, { returnDocument: 'after' }
        );
        const doc = r && r.value !== undefined ? r.value : r; // kompatibel driver v5/v6
        return doc ? clean(doc) : this.get(id);
    },

    async markPaid(id, { journal_ref, paid_at }) {
        const used = await this.used();
        try {
            await used.insertOne({ _id: journal_ref, order_id: id, at: new Date().toISOString() });
        } catch (e) {
            if (e.code === 11000) return this.get(id); // journal sudah dipakai order lain
            throw e;
        }
        const cur = await this.get(id);
        if (!cur || cur.status !== 'PENDING') {
            await used.deleteOne({ _id: journal_ref });
            return cur;
        }
        return this.transition(id, { status: 'PAID', journal_ref, paid_at: paid_at || new Date().toISOString() });
    },

    cancel: (id) => mongo.transition(id, { status: 'CANCELLED', cancelled_at: new Date().toISOString() }),
    expire: (id) => mongo.transition(id, { status: 'EXPIRED', expired_at: new Date().toISOString() }),

    async remove(id) {
        const r = await (await this.orders()).deleteOne({ _id: id, status: { $ne: 'PENDING' } });
        return r.deletedCount;
    },

    async removeMany(statuses) {
        const r = await (await this.orders()).deleteMany({ status: { $in: statuses } });
        return r.deletedCount;
    },

    async stats() {
        const rows = await (await this.orders()).aggregate([
            { $group: { _id: '$status', count: { $sum: 1 }, amount: { $sum: '$amount' } } }
        ]).toArray();
        return foldStats(rows.map(r => ({ status: r._id, count: r.count, amount: r.amount })));
    }
};

/* ===================== Backend file (pengembangan lokal) ===================== */

const DIR = process.env.VERCEL ? os.tmpdir() : path.join(__dirname, 'data');
const FILE = process.env.ORDERS_FILE || path.join(DIR, 'orders.json');
const orders = new Map();
const usedJournals = new Set();
let warned = false;

(function load() {
    if (db.enabled) return;
    try {
        const raw = JSON.parse(fs.readFileSync(FILE, 'utf8'));
        (raw.orders || []).forEach(o => orders.set(o.order_id, o));
        (raw.usedJournals || []).forEach(k => usedJournals.add(k));
    } catch (_) { /* mulai dari kosong */ }
})();

function persist() {
    try {
        fs.mkdirSync(path.dirname(FILE), { recursive: true });
        fs.writeFileSync(FILE, JSON.stringify({ orders: [...orders.values()], usedJournals: [...usedJournals] }, null, 2));
    } catch (e) {
        if (!warned) { console.warn('[store] penyimpanan file tidak tersedia, order hanya di memori:', e.message); warned = true; }
    }
}

const file = {
    async create(data) {
        let order;
        do { order = buildOrder(data); } while (orders.has(order.order_id));
        orders.set(order.order_id, order);
        persist();
        return order;
    },
    async get(key) {
        if (!key) return null;
        const k = String(key).trim();
        if (orders.has(k)) return orders.get(k);
        for (const o of orders.values()) if (o.reff_id === k) return o;
        return null;
    },
    async list({ statuses, limit = 50 } = {}) {
        let all = [...orders.values()].sort((a, b) => b.created_at.localeCompare(a.created_at));
        if (statuses && statuses.length) all = all.filter(o => statuses.includes(o.status));
        return all.slice(0, limit);
    },
    async listExpiredPending() { return [...orders.values()].filter(isExpired); },
    async filterUsed(keys) { return new Set(keys.filter(k => usedJournals.has(k))); },
    async markPaid(id, { journal_ref, paid_at }) {
        const o = orders.get(id);
        if (!o || o.status !== 'PENDING') return o || null;
        if (usedJournals.has(journal_ref)) return o;
        usedJournals.add(journal_ref);
        Object.assign(o, { status: 'PAID', journal_ref, paid_at: paid_at || new Date().toISOString() });
        persist();
        return o;
    },
    async cancel(id) {
        const o = orders.get(id);
        if (!o || o.status !== 'PENDING') return o || null;
        Object.assign(o, { status: 'CANCELLED', cancelled_at: new Date().toISOString() });
        persist();
        return o;
    },
    async expire(id) {
        const o = orders.get(id);
        if (!o || o.status !== 'PENDING') return o || null;
        Object.assign(o, { status: 'EXPIRED', expired_at: new Date().toISOString() });
        persist();
        return o;
    },
    async remove(id) {
        const o = orders.get(id);
        if (!o || o.status === 'PENDING') return 0;
        orders.delete(id);
        persist();
        return 1;
    },
    async removeMany(statuses) {
        let n = 0;
        for (const [id, o] of orders) if (statuses.includes(o.status)) { orders.delete(id); n++; }
        if (n) persist();
        return n;
    },
    async stats() {
        const by = {};
        for (const o of orders.values()) {
            by[o.status] = by[o.status] || { status: o.status, count: 0, amount: 0 };
            by[o.status].count++;
            by[o.status].amount += o.amount;
        }
        return foldStats(Object.values(by));
    }
};

const be = db.enabled ? mongo : file;

module.exports = {
    mode: db.enabled ? 'mongodb' : 'file',
    SCOPES,
    isExpired,
    createOrder: (d) => be.create(d),
    getOrder: (k) => be.get(k),
    listOrders: (opts) => be.list(opts),
    listExpiredPending: () => be.listExpiredPending(),
    filterUsed: (keys) => be.filterUsed(keys),
    markPaid: (id, d) => be.markPaid(id, d),
    cancelOrder: (id) => be.cancel(id),
    markExpired: (id) => be.expire(id),
    deleteOrder: (id) => be.remove(id),
    deleteMany: (scope) => be.removeMany(SCOPES[scope]),
    stats: () => be.stats()
};
