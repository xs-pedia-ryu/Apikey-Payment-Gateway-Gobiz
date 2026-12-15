// Koneksi MongoDB (di-cache supaya instance serverless Vercel tidak membuka koneksi baru tiap request).
require('./config');
const { MongoClient } = require('mongodb');

const URI = require('./secrets').MONGODB_URI || process.env.MONGODB_URI || '';
const enabled = !!URI;

function getDb() {
    if (!enabled) return Promise.reject(new Error('MONGODB_URI belum diisi'));
    if (!global.__xsMongo) {
        const client = new MongoClient(URI, { serverSelectionTimeoutMS: 8000, maxPoolSize: 5 });
        global.__xsMongo = client.connect().then(async (c) => {
            const db = c.db(); // nama database diambil dari URI (/xspedia)
            // Index dibuat sekali, kegagalannya tidak boleh menghentikan aplikasi
            Promise.all([
                db.collection('orders').createIndex({ created_at: -1 }),
                db.collection('orders').createIndex({ status: 1, created_at: -1 }),
                db.collection('orders').createIndex({ reff_id: 1 })
            ]).catch((e) => console.warn('[db] gagal membuat index:', e.message));
            return db;
        }).catch((e) => {
            global.__xsMongo = null; // coba konek ulang pada request berikutnya
            throw e;
        });
    }
    return global.__xsMongo;
}

module.exports = { enabled, getDb };
