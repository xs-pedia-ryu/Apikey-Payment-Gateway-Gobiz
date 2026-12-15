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
1. **Dashboard:** login OTP, token otomatis ditautkan dan disimpan di MongoDB.
2. **Environment variable:** `GOBIZ_ACCESS_TOKEN` dan `GOBIZ_REFRESH_TOKEN` (hanya dipakai sebagai token awal; setelah itu token terbaru dibaca dari MongoDB. Kalau nilainya diganti, nilai baru yang menang).
3. **API:** `POST /auth/link` dengan `{ "access_token": "...", "refresh_token": "..." }`.

Server hanya mau tertaut ke satu merchant. Set `GOBIZ_MERCHANT_ID` untuk mengunci sejak awal, atau `ALLOW_MERCHANT_SWITCH=1` untuk mengizinkan ganti merchant.

## Token otomatis diperbarui (tanpa muat ulang dashboard)
- Access token dibaca masa berlakunya (`exp` di JWT) dan diperbarui otomatis `TOKEN_REFRESH_MARGIN_SEC` (default 5 menit) sebelum habis. Kalau GoBiz tetap membalas 401, server refresh sekali lalu mengulang request.
- Token terbaru disimpan di MongoDB (koleksi `settings`), jadi semua instance memakai token yang sama dan tidak perlu bolak-balik ke web GoBiz. Refresh antar instance dikunci supaya tidak saling menimpa.
- Dashboard menyinkronkan token dari server tiap 30 detik, jadi panel Token Merchant selalu menampilkan token terbaru tanpa muat ulang.
- Setiap token baru dikirim ke owner lewat bot Telegram. Kalau refresh token ditolak GoBiz (sesi habis), owner juga diberi tahu untuk login ulang.
- Di Vercel tidak ada proses yang berjalan terus. Supaya token tetap diperbarui walau dashboard tertutup, panggil `GET /cron/refresh?key=<CRON_SECRET>` tiap 5 menit dari penjadwal eksternal (cron-job.org, UptimeRobot, atau Vercel Cron di plan Pro). Tanpa itu, token tetap diperbarui otomatis pada request berikutnya yang butuh GoBiz (cek status pembayaran).

## Riwayat transaksi
Semua order tersimpan di MongoDB (koleksi `orders`). Dashboard menampilkan riwayat di bawah QRIS: **Berhasil** (paid), **Gagal** (dibatalkan / kedaluwarsa), dan **Menunggu**, lengkap dengan total uang masuk.

| Method | Path | Fungsi |
|---|---|---|
| GET | `/api/v1/payments?status=paid` | Riwayat; `status` boleh dipisah koma, mis. `cancelled,expired` |
| DELETE | `/api/v1/payments/:id` | Hapus satu riwayat (wajib login dashboard) |
| POST | `/api/v1/payments/clear` | Hapus massal, body `{ "scope": "failed" \| "paid" \| "finished" }` (wajib login dashboard) |

Order yang masih `PENDING` tidak bisa dihapus. Transaksi GoBiz yang sudah dicocokkan tetap diingat di koleksi `used_journals`, jadi menghapus riwayat tidak membuat satu pembayaran bisa dipakai dua kali.

## Environment variable
| Nama | Fungsi |
|---|---|
| `MONGODB_URI` | Koneksi MongoDB. Tanpa ini, data jatuh ke file lokal `data/` (hanya untuk pengembangan) |
| `TELEGRAM_BOT_TOKEN`, `TELEGRAM_OWNER_ID` | Bot dan chat id owner penerima token baru |
| `SEND_FULL_TOKENS` | `0` = token di Telegram disamarkan (default: dikirim utuh) |
| `CRON_SECRET` | Kunci untuk `/cron/refresh` |
| `TOKEN_REFRESH_MARGIN_SEC` | Perbarui token sekian detik sebelum kadaluarsa, default 300 |
| `GOBIZ_ACCESS_TOKEN`, `GOBIZ_REFRESH_TOKEN` | Token awal merchant (opsional) |
| `GOBIZ_MERCHANT_ID` | Kunci merchant (opsional) |
| `STATIC_QRIS` | QRIS statis merchant |
| `ORDER_EXPIRE_MINUTES` | Masa berlaku deposit, default 10 |
| `RATE_LIMIT_PER_MIN` | Batas create per IP per menit, default 30 (0 = mati) |
| `BASE_URL` | Domain publik untuk `qr_image` dan `pay_url` |

Salin `.env.example` menjadi `.env` untuk menjalankan lokal. Di Vercel isi semuanya di Settings > Environment Variables. Jangan commit `.env`.

Di MongoDB Atlas, buka **Network Access** dan izinkan `0.0.0.0/0` supaya Vercel bisa terhubung.

## Endpoint dashboard (v1)
`/api/v1/payments` (create, history, detail, status, cancel, delete) tetap ada. Header `Authorization: Bearer` opsional untuk create/status/cancel, wajib untuk menghapus riwayat.
