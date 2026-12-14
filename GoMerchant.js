const axios = require('axios');
const { v4: uuidv4 } = require('uuid');
const QRCode = require('qrcode');
const crypto = require('crypto');

const DEFAULT_STATIC_QR = "00020101021126610014COM.GO-JEK.WWW01189360091430973426920210G0973426920303UMI51440014ID.CO.QRIS.WWW0215ID10265700401900303UMI5204581653033605802ID5925XS-PEDIA GATEAWAY, Gaming6009TANGERANG61051512362070703A016304F5C6";

class GoMerchant {
    constructor(options = {}) {
        this.baseUrl = 'https://api.gobiz.co.id';
        this.clientId = 'go-biz-web-new';
        this.appId = 'go-biz-web-dashboard';
        this.uniqueId = uuidv4();
        this.defaultStaticQr = options.defaultStaticQr || DEFAULT_STATIC_QR;
        this.orderPrefix = options.orderPrefix || 'XS-PEDIA-';
        // In-memory store untuk order yang dibuat via API / dashboard (beserta status cancel / paid)
        this.orders = new Map();
    }

    generateOrderId() {
        const num = crypto.randomInt(0, 1000000);
        const sixDigits = String(num).padStart(6, '0');
        return `${this.orderPrefix}${sixDigits}`;
    }

    headers(token = null) {
        const h = {
            'Accept': 'application/json, text/plain, */*',
            'Authentication-Type': 'go-id',
            'X-PhoneMake': 'Android 10',
            'X-PhoneModel': 'K',
            'x-DeviceOS': 'Web',
            'X-Platform': 'Web',
            'X-User-Type': 'merchant',
            'x-appId': this.appId,
            'x-uniqueid': this.uniqueId,
            'X-AppVersion': 'platform-v3.101.0-8918927d',
            'Gojek-Country-Code': 'ID',
            'Gojek-Timezone': 'Asia/Jakarta',
            'Content-Type': 'application/json',
            'User-Agent': 'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/146.0.0.0 Mobile Safari/537.36'
        };
        if (token) h['Authorization'] = `Bearer ${token}`;
        return h;
    }

    convertCRC16(str) {
        let crc = 0xFFFF;
        const strlen = str.length;
        for (let c = 0; c < strlen; c++) {
            crc ^= str.charCodeAt(c) << 8;
            for (let i = 0; i < 8; i++) {
                if (crc & 0x8000) {
                    crc = (crc << 1) ^ 0x1021;
                } else {
                    crc = crc << 1;
                }
            }
        }
        let hex = crc & 0xFFFF;
        hex = ("000" + hex.toString(16).toUpperCase()).slice(-4);
        return hex;
    }

    parseAmount(rawAmount) {
        if (typeof rawAmount === 'number') {
            if (!Number.isFinite(rawAmount) || rawAmount < 1) return null;
            // Jika desimal seperti 0.01 atau 1.5, dukung dengan aman:
            // Jika bilangan bulat >= 1, pakai langsung; jika desimal < 1000000, dukung juga
            return Number.isInteger(rawAmount) ? rawAmount : Number(rawAmount);
        }
        if (rawAmount === undefined || rawAmount === null) return null;
        const cleaned = String(rawAmount).trim().replace(/,/g, '.');
        if (!cleaned) return null;
        const parsed = Number(cleaned);
        if (!Number.isFinite(parsed) || parsed < 1) return null;
        return Number.isInteger(parsed) ? parsed : parsed;
    }

    buildDynamicString(amount, staticQr = null) {
        const baseQr = (staticQr && String(staticQr).trim()) ? String(staticQr).trim() : this.defaultStaticQr;
        if (baseQr.length < 8) {
            throw new Error('Static QR string tidak valid');
        }
        const qrisWithoutCrc = baseQr.slice(0, -4);
        const step1 = qrisWithoutCrc.replace("010211", "010212");
        const step2 = step1.split("5802ID");
        if (step2.length < 2) {
            throw new Error('Format QRIS statis tidak mengandung tag 5802ID');
        }
        const amountStr = String(amount);
        if (amountStr.length > 99) {
            throw new Error('Nominal terlalu panjang');
        }
        const tag54 = "54" + ("0" + amountStr.length).slice(-2) + amountStr;
        const payloadBeforeCrc = step2[0] + tag54 + "5802ID" + step2.slice(1).join("5802ID");
        const crc = this.convertCRC16(payloadBeforeCrc);
        return payloadBeforeCrc + crc;
    }

    async createDynamicQRIS(amount, staticQr = null, customOrderId = null) {
        const validAmount = this.parseAmount(amount);
        if (!validAmount) {
            throw new Error('Nominal minimal 1 dan harus berupa angka valid');
        }
        const dynamicString = this.buildDynamicString(validAmount, staticQr);
        const qrCodeBuffer = await QRCode.toBuffer(dynamicString, {
            errorCorrectionLevel: 'M',
            margin: 2,
            width: 360
        });
        const qrDataUrl = await QRCode.toDataURL(dynamicString, {
            errorCorrectionLevel: 'M',
            margin: 2,
            width: 360
        });
        const orderId = customOrderId || this.generateOrderId();
        const createdAt = new Date().toISOString();
        const expiresAt = new Date(Date.now() + 15 * 60 * 1000).toISOString();

        const orderRecord = {
            order_id: orderId,
            amount: validAmount,
            qr_string: dynamicString,
            qr_image_base64: qrDataUrl,
            status: 'PENDING',
            created_at: createdAt,
            expires_at: expiresAt,
            cancelled_at: null,
            paid_at: null,
            transaction: null
        };

        this.orders.set(orderId, orderRecord);

        return {
            order_id: orderId,
            qr_buffer: qrCodeBuffer,
            qr_image_base64: qrDataUrl,
            qr_string: dynamicString,
            amount: validAmount,
            status: 'PENDING',
            created_at: createdAt,
            expires_at: expiresAt
        };
    }

    getOrder(orderId) {
        return this.orders.get(orderId) || null;
    }

    listOrders() {
        return Array.from(this.orders.values()).sort(
            (a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime()
        );
    }

    cancelOrder(orderId, reason = 'Cancelled by merchant/user') {
        const order = this.orders.get(orderId);
        if (!order) {
            return { found: false, error: `Order ${orderId} tidak ditemukan` };
        }
        if (order.status === 'PAID') {
            return { found: true, order, error: `Order ${orderId} sudah berstatus PAID dan tidak dapat dibatalkan` };
        }
        if (order.status === 'CANCELLED') {
            return { found: true, order, alreadyCancelled: true };
        }
        order.status = 'CANCELLED';
        order.cancelled_at = new Date().toISOString();
        this.orders.set(orderId, order);
        return { found: true, order, alreadyCancelled: false, reason };
    }

    async requestOtp(phoneNumber) {
        const payload = {
            client_id: this.clientId,
            phone_number: phoneNumber,
            country_code: '62'
        };
        const response = await axios.post(`${this.baseUrl}/goid/login/request`, payload, {
            headers: this.headers()
        });
        return response.data;
    }

    async verifyOtp(otp, otpToken) {
        const payload = {
            client_id: this.clientId,
            data: {
                otp: otp,
                otp_token: otpToken
            },
            grant_type: 'otp'
        };
        const response = await axios.post(`${this.baseUrl}/goid/token`, payload, {
            headers: this.headers()
        });
        return response.data;
    }

    async refreshToken(refreshToken) {
        const payload = {
            client_id: this.clientId,
            grant_type: 'refresh_token',
            data: {
                refresh_token: refreshToken
            }
        };
        const response = await axios.post(`${this.baseUrl}/goid/token`, payload, {
            headers: this.headers()
        });
        return response.data;
    }

    async getMe(accessToken) {
        const response = await axios.get(`${this.baseUrl}/v1/users/me`, {
            headers: this.headers(accessToken)
        });
        return response.data;
    }

    async getPayouts(accessToken) {
        const response = await axios.get(`${this.baseUrl}/v1/merchants/payouts?page=1&per=50`, {
            headers: this.headers(accessToken)
        });
        return response.data;
    }

    async getJournals(accessToken, merchantId, startTime = null) {
        const dateTo = new Date().toISOString();
        const dateFrom = startTime || new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
        const payload = {
            from: 0,
            size: 50,
            sort: { time: { order: 'desc' } },
            included_categories: { incoming: ['transaction_share', 'action'] },
            query: [{
                clauses: [
                    { field: 'metadata.transaction.status', op: 'in', value: ['settlement', 'capture'] },
                    { field: 'metadata.transaction.transaction_time', op: 'gte', value: dateFrom },
                    { field: 'metadata.transaction.transaction_time', op: 'lte', value: dateTo },
                    { field: 'metadata.transaction.merchant_id', op: 'equal', value: merchantId }
                ],
                op: 'and'
            }]
        };
        const response = await axios.post(`${this.baseUrl}/journals/search`, payload, {
            headers: {
                ...this.headers(accessToken),
                'accept': 'application/vnd.journal.v1+json'
            }
        });
        return response.data;
    }

    async checkQrisStatus({ token, amount, created_at, order_id = null }) {
        const existingOrder = order_id ? this.getOrder(order_id) : null;
        if (existingOrder && existingOrder.status === 'CANCELLED') {
            return {
                order_id: existingOrder.order_id,
                status: 'CANCELLED',
                amount: existingOrder.amount,
                created_at: existingOrder.created_at,
                cancelled_at: existingOrder.cancelled_at,
                data: null
            };
        }
        if (existingOrder && existingOrder.status === 'PAID' && existingOrder.transaction) {
            return {
                order_id: existingOrder.order_id,
                status: 'PAID',
                amount: existingOrder.amount,
                created_at: existingOrder.created_at,
                paid_at: existingOrder.paid_at,
                data: existingOrder.transaction
            };
        }

        const targetAmount = Number(amount ?? existingOrder?.amount);
        const targetCreatedAt = created_at || existingOrder?.created_at;

        if (!token) {
            throw new Error('token (access_token) wajib diisi untuk mengecek status pembayaran ke GoBiz');
        }
        if (!targetAmount || Number.isNaN(targetAmount) || targetAmount < 1) {
            throw new Error('amount wajib diisi dan minimal 1');
        }
        if (!targetCreatedAt) {
            throw new Error('created_at wajib diisi');
        }

        const user = await this.getMe(token);
        const merchantId = user?.user?.merchant_id || user?.merchant_id;
        if (!merchantId) {
            throw new Error('merchant_id tidak ditemukan dari profil akun');
        }

        const logs = await this.getJournals(token, merchantId, targetCreatedAt);
        const amountSearch = Math.round(targetAmount * 100);
        const qrisTime = new Date(targetCreatedAt).getTime();
        const hits = Array.isArray(logs?.hits) ? logs.hits : [];

        const found = hits.find(h => {
            const txTime = new Date(h.time).getTime();
            const hAmount = Number(h.amount);
            return (hAmount === amountSearch || hAmount === targetAmount) && txTime >= qrisTime;
        });

        const status = found ? 'PAID' : 'PENDING';
        if (existingOrder && found) {
            existingOrder.status = 'PAID';
            existingOrder.paid_at = new Date().toISOString();
            existingOrder.transaction = found;
            this.orders.set(existingOrder.order_id, existingOrder);
        }

        return {
            order_id: order_id || existingOrder?.order_id || null,
            status,
            amount: targetAmount,
            created_at: targetCreatedAt,
            data: found || null
        };
    }
}

module.exports = GoMerchant;
module.exports.DEFAULT_STATIC_QR = DEFAULT_STATIC_QR;
