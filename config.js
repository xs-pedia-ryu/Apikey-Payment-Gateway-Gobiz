// Konfigurasi default. Bisa juga diatur lewat environment variable.

// QRIS statis merchant (dipakai sebagai default saat membuat QRIS).
// Ganti dengan QRIS statis Anda, atau set env STATIC_QRIS.
const STATIC_QRIS =
    process.env.STATIC_QRIS ||
    '00020101021126610014COM.GO-JEK.WWW01189360091430973426920210G0973426920303UMI51440014ID.CO.QRIS.WWW0215ID10265700401900303UMI5204581653033605802ID5925XS-PEDIA GATEAWAY, Gaming6009TANGERANG61051512362070703A016304F5C6';

// Masa berlaku order (menit). Setelah lewat, order yang belum dibayar menjadi "expired".
const ORDER_EXPIRE_MINUTES = Number(process.env.ORDER_EXPIRE_MINUTES) || 10;

// Batas request create per IP per menit. Isi 0 untuk mematikan.
const RATE_LIMIT_PER_MIN = process.env.RATE_LIMIT_PER_MIN !== undefined
    ? Number(process.env.RATE_LIMIT_PER_MIN)
    : 30;

// Base URL publik (opsional). Kalau kosong, diambil dari request.
const BASE_URL = (process.env.BASE_URL || '').replace(/\/+$/, '');

module.exports = { STATIC_QRIS, ORDER_EXPIRE_MINUTES, RATE_LIMIT_PER_MIN, BASE_URL };
