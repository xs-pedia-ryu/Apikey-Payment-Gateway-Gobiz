# XS-PEDIA Pay: Payment Gateway QRIS (GoBiz)

## Menjalankan
```bash
npm install
npm start          # http://localhost:3015
```

- Dashboard: `/`
- Dokumentasi API: `/docs`

## Pakai API tanpa API key dan tanpa token
Token GoBiz disimpan di server dan diperbarui otomatis. Pengguna API cukup memanggil:

```js
const params = new URLSearchParams({ nominal: '25000' });
const res = await fetch(`https://domain-anda.com/h2h/deposit/create?${params}`);
console.log(await res.json());
```

| Method | Path | Fungsi |
|---|---|---|
| GET | `/h2h/deposit/create?nominal=25000` | Buat deposit + QRIS |
| GET | `/h2h/deposit/status?id=XS-PEDIA-123456` | Cek pembayaran |
| GET | `/h2h/deposit/history?limit=20&status=paid` | Riwayat |
| GET | `/h2h/deposit/cancel?id=XS-PEDIA-123456` | Batalkan |
| GET | `/qr/:id` | Gambar PNG QRIS |
| GET | `/pay/:id` | Halaman bayar |

Status: `pending`, `paid`, `cancelled`, `expired`. Deposit berlaku 10 menit (`ORDER_EXPIRE_MINUTES`).

## Menautkan akun GoBiz ke server
1. **Dashboard:** login OTP, token otomatis ditautkan. Panel "Token Merchant" di bagian atas menampilkan access token dan refresh token yang bisa disalin.
2. **Environment variable (disarankan di Vercel):** `GOBIZ_ACCESS_TOKEN` dan `GOBIZ_REFRESH_TOKEN`.
3. **API:** `POST /auth/link` dengan `{ "access_token": "...", "refresh_token": "..." }`.

Server hanya mau tertaut ke satu merchant. Set `GOBIZ_MERCHANT_ID` untuk mengunci sejak awal, atau `ALLOW_MERCHANT_SWITCH=1` untuk mengizinkan ganti merchant.

## Environment variable
| Nama | Fungsi |
|---|---|
| `GOBIZ_ACCESS_TOKEN`, `GOBIZ_REFRESH_TOKEN` | Token awal merchant |
| `GOBIZ_MERCHANT_ID` | Kunci merchant (opsional) |
| `STATIC_QRIS` | QRIS statis merchant |
| `ORDER_EXPIRE_MINUTES` | Masa berlaku deposit, default 10 |
| `RATE_LIMIT_PER_MIN` | Batas create per IP per menit, default 30 (0 = mati) |
| `BASE_URL` | Domain publik untuk `qr_image` dan `pay_url` |
| `ORDERS_FILE`, `TOKENS_FILE` | Lokasi file penyimpanan |

## Penyimpanan
Order disimpan di `data/orders.json` dan token di `data/tokens.json` (folder `data/` sudah masuk `.gitignore`, jangan di-commit karena berisi token).
Di Vercel file hanya bertahan selama instance hidup (`/tmp`). Untuk produksi, ganti `store.js` dengan database dan isi token lewat environment variable.

## Endpoint dashboard (v1)
`/api/v1/payments` (create, history, detail, status, cancel) tetap ada. Header `Authorization: Bearer` sekarang opsional.
