const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { ORDER_EXPIRE_MINUTES } = require('./config');

// Di Vercel filesystem read-only kecuali /tmp, dan /tmp hanya bertahan selama instance hidup.
// Untuk produksi, ganti bagian persist() dengan database (Postgres, MySQL, Redis, dll).
const DIR = process.env.VERCEL ? os.tmpdir() : path.join(__dirname, 'data');
const FILE = process.env.ORDERS_FILE || path.join(DIR, 'orders.json');

const orders = new Map();        // order_id -> order
const usedJournals = new Set();  // kunci journal yang sudah dipakai order lain
let warned = false;

(function load() {
    try {
        const raw = JSON.parse(fs.readFileSync(FILE, 'utf8'));
        (raw.orders || []).forEach(o => orders.set(o.order_id, o));
        (raw.usedJournals || []).forEach(k => usedJournals.add(k));
    } catch (_) {
        // file belum ada: mulai dari kosong
    }
})();

function persist() {
    try {
        fs.mkdirSync(path.dirname(FILE), { recursive: true });
        fs.writeFileSync(FILE, JSON.stringify({
            orders: [...orders.values()],
            usedJournals: [...usedJournals]
        }, null, 2));
    } catch (e) {
        if (!warned) {
            console.warn('[store] penyimpanan file tidak tersedia, order hanya di memori:', e.message);
            warned = true;
        }
    }
}

// Format: XS-PEDIA-XXXXXX (6 digit acak), dijamin unik
function newOrderId() {
    let id;
    do {
        id = `XS-PEDIA-${crypto.randomInt(100000, 1000000)}`;
    } while (orders.has(id));
    return id;
}

// Format: H2H2-<epoch ms>-<5 karakter A-Z0-9>
const ALPHA = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
function newReffId() {
    let s = '';
    for (let i = 0; i < 5; i++) s += ALPHA[crypto.randomInt(ALPHA.length)];
    return `H2H2-${Date.now()}-${s}`;
}

function createOrder({ amount, merchant_id, qris_string }) {
    const now = Date.now();
    const order = {
        order_id: newOrderId(),
        reff_id: newReffId(),
        amount,
        merchant_id: merchant_id || null,
        qris_string,
        status: 'PENDING',              // PENDING | PAID | CANCELLED | EXPIRED
        created_at: new Date(now).toISOString(),
        expires_at: new Date(now + ORDER_EXPIRE_MINUTES * 60000).toISOString(),
        paid_at: null,
        cancelled_at: null,
        expired_at: null,
        journal_ref: null
    };
    orders.set(order.order_id, order);
    persist();
    return order;
}

// Cari berdasarkan order_id (XS-PEDIA-xxxxxx) atau reff_id (H2H2-...)
function getOrder(idOrRef) {
    if (!idOrRef) return null;
    const key = String(idOrRef).trim();
    if (orders.has(key)) return orders.get(key);
    for (const o of orders.values()) if (o.reff_id === key) return o;
    return null;
}

const listOrders = () =>
    [...orders.values()].sort((a, b) => b.created_at.localeCompare(a.created_at));

const isJournalUsed = (key) => usedJournals.has(key);

// Order masih PENDING di penyimpanan tetapi sudah lewat masa berlaku
const isExpired = (o) =>
    !!o && o.status === 'PENDING' && !!o.expires_at && Date.now() >= Date.parse(o.expires_at);

function markPaid(id, { journal_ref, paid_at }) {
    const o = orders.get(id);
    if (!o || o.status !== 'PENDING') return o || null;
    if (usedJournals.has(journal_ref)) return o;
    usedJournals.add(journal_ref);
    Object.assign(o, {
        status: 'PAID',
        journal_ref,
        paid_at: paid_at || new Date().toISOString()
    });
    persist();
    return o;
}

function cancelOrder(id) {
    const o = orders.get(id);
    if (!o || o.status !== 'PENDING') return o || null;
    Object.assign(o, { status: 'CANCELLED', cancelled_at: new Date().toISOString() });
    persist();
    return o;
}

function markExpired(id) {
    const o = orders.get(id);
    if (!o || o.status !== 'PENDING') return o || null;
    Object.assign(o, { status: 'EXPIRED', expired_at: new Date().toISOString() });
    persist();
    return o;
}

module.exports = {
    createOrder,
    getOrder,
    listOrders,
    isJournalUsed,
    isExpired,
    markPaid,
    cancelOrder,
    markExpired
};
