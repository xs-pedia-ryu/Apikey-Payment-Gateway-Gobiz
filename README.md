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

## Membuat QRIS lewat API: token dicek dulu
Setiap `GET /h2h/deposit/create` (dan create dari dashboard) memeriksa token sebelum QRIS dibuat: masa berlaku dicek, lalu GoBiz ditanya. Kalau ditolak, token diperbarui otomatis dan QRIS tetap dibuat. Pesan "Akun GoBiz belum ditautkan" hanya muncul kalau server memang belum pernah menerima token sama sekali (belum ada login dashboard dan env `GOBIZ_*` kosong); owner juga mendapat peringatan Telegram untuk kasus itu.

## Riwayat transaksi
Semua order tersimpan di MongoDB (koleksi `orders`). Dashboard menampilkan riwayat di bawah QRIS: **Berhasil** (paid), **Gagal** (dibatalkan / kedaluwarsa), dan **Menunggu**, lengkap dengan total uang masuk.

| Method | Path | Fungsi |
|---|---|---|
| GET | `/api/v1/payments?status=paid` | Riwayat; `status` boleh dipisah koma, mis. `cancelled,expired` |
| DELETE | `/api/v1/payments/:id` | Hapus satu riwayat (wajib login dashboard) |
| POST | `/api/v1/payments/clear` | Hapus massal, body `{ "scope": "failed" \| "paid" \| "finished" }` (wajib login dashboard) |

Order dari API dan dashboard sama-sama masuk riwayat (ditandai badge **API** / **Dashboard**, field `source`). Order `PENDING` bisa diketuk untuk menampilkan QRIS-nya lagi dan otomatis `EXPIRED` setelah `ORDER_EXPIRE_MINUTES` (default 10 menit). Order yang masih `PENDING` tidak bisa dihapus. Transaksi GoBiz yang sudah dicocokkan tetap diingat di koleksi `used_journals`, jadi menghapus riwayat tidak membuat satu pembayaran bisa dipakai dua kali.

## Kredensial (tanpa environment variable)
MongoDB, bot Telegram, owner id, dan `CRON_SECRET` ditulis langsung di **`secrets.js`**. Jangan upload ke GitHub publik. Pengaturan lain (opsional, env): `STATIC_QRIS`, `ORDER_EXPIRE_MINUTES` (default 10), `RATE_LIMIT_PER_MIN`, `BASE_URL`, `TOKEN_REFRESH_MARGIN_SEC` (default 300), `SEND_FULL_TOKENS=0` (samarkan token di Telegram).

Di MongoDB Atlas, buka **Network Access** dan izinkan `0.0.0.0/0` supaya Vercel bisa terhubung.

Tes setelah deploy: buka `https://domain-anda/cron/test?key=<CRON_SECRET>`. Hasilnya menampilkan apakah Telegram terkirim (beserta alasan kalau gagal), mode database (`mongodb`), dan apakah server sudah tertaut. Owner harus menekan **Start** di bot Telegram sekali, kalau tidak Telegram menolak kiriman.

## Endpoint dashboard (v1)
`/api/v1/payments` (create, history, detail, status, cancel, delete) tetap ada. Header `Authorization: Bearer` opsional untuk create/status/cancel, wajib untuk menghapus riwayat.
