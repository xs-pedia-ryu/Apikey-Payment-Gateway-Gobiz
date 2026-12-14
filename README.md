# XS-PEDIA Pay: Payment Gateway QRIS (GoBiz)

## Menjalankan
```bash
npm install
npm start          # http://localhost:3015
```

- Dashboard: `/`
- Dokumentasi API: `/docs`

## Alur pembayaran
1. Login merchant dengan OTP WhatsApp (token disimpan di browser dan otomatis di-refresh saat expired).
2. Scan atau tempel QRIS statis merchant.
3. Isi nominal (minimal Rp 1), klik **Klik untuk QRIS**.
4. Sistem mengecek pembayaran tiap 5 detik. Bisa juga dicek manual lewat **Cek Sekarang**.
5. Order dapat dibatalkan lewat **Batalkan** selama masih `PENDING`.

## Endpoint utama (v1)
| Method | Path | Fungsi |
|---|---|---|
| POST | `/api/v1/payments` | Create order + QRIS |
| GET | `/api/v1/payments` | History order |
| GET | `/api/v1/payments/:id` | Detail order |
| GET | `/api/v1/payments/:id/qr.png` | Gambar QRIS |
| POST | `/api/v1/payments/:id/status` | Cek status pembayaran |
| POST | `/api/v1/payments/:id/cancel` | Batalkan order |

Endpoint yang mengakses GoBiz memakai header `Authorization: Bearer <access_token>`.

## Penyimpanan
QRIS statis default ada di `config.js` (bisa diganti lewat env `STATIC_QRIS`).

Order disimpan di `data/orders.json` (bisa diubah lewat env `ORDERS_FILE`).
Untuk deploy di Vercel, filesystem bersifat sementara. Ganti `store.js` dengan database untuk produksi.
