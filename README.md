# XS-PEDIA PAY – Payment Gateway QRIS (GoBiz)

Halaman:
- `/`      bayar: isi nominal (min Rp 1) → QRIS → cek otomatis tiap 5 detik + cek manual + batal
- `/docs`  dokumentasi API (create, status, history, cancel) + tombol coba langsung
- `/admin` login GoBiz (OTP), lihat access/refresh token, set QRIS statis (password: `ADMIN_PASSWORD`)

API: `/api/create`, `/api/status`, `/api/history`, `/api/cancel` (GET/POST). ID transaksi: `XS-PEDIA-6DIGIT`.

## Env
| Nama | Fungsi |
|---|---|
| `ADMIN_PASSWORD` | password /admin (default `xspedia123`, WAJIB diganti) |
| `UPSTASH_REDIS_REST_URL` + `UPSTASH_REDIS_REST_TOKEN` (atau `KV_REST_API_URL/TOKEN`) | penyimpanan permanen di Vercel |
| `STATIC_QRIS` | QRIS statis (opsional, default sudah terisi) |
| `QRIS_EXPIRE_MINUTES` | masa berlaku QR (default 15) |

## Penting untuk Vercel
Vercel tidak punya disk permanen. Tanpa Redis, token & transaksi disimpan di /tmp dan bisa hilang.
Pasang Upstash Redis (Vercel → Storage) supaya token hasil refresh dan riwayat tetap tersimpan.

## Jalankan lokal
    npm install && npm start   # http://localhost:3015

Access token diperbarui otomatis memakai refresh token (sebelum habis atau saat GoBiz balas 401).
