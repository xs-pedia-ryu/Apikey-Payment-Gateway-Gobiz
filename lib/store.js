// Penyimpanan: Upstash/Vercel KV (kalau env ada) -> kalau tidak, file JSON.
const fs = require('fs');
const path = require('path');
const axios = require('axios');

const R_URL = process.env.UPSTASH_REDIS_REST_URL || process.env.KV_REST_API_URL;
const R_TOK = process.env.UPSTASH_REDIS_REST_TOKEN || process.env.KV_REST_API_TOKEN;
const remote = !!(R_URL && R_TOK);

const FILE = process.env.DB_FILE ||
  (process.env.VERCEL ? '/tmp/xspedia-db.json' : path.join(__dirname, '..', 'data', 'db.json'));

let mem = null;
function load() {
  if (mem) return mem;
  try { mem = JSON.parse(fs.readFileSync(FILE, 'utf8')); } catch { mem = { config: {}, trx: {} }; }
  mem.config = mem.config || {}; mem.trx = mem.trx || {};
  return mem;
}
function save() {
  try {
    fs.mkdirSync(path.dirname(FILE), { recursive: true });
    fs.writeFileSync(FILE, JSON.stringify(mem));
  } catch (e) { console.error('store save error:', e.message); }
}
async function cmd(args) {
  const r = await axios.post(R_URL, args, { headers: { Authorization: `Bearer ${R_TOK}` }, timeout: 8000 });
  return r.data.result;
}

module.exports = {
  mode: remote ? 'redis' : (process.env.VERCEL ? 'tmp-ephemeral' : 'file'),

  async getConfig() {
    if (remote) { const v = await cmd(['GET', 'xs:config']); return v ? JSON.parse(v) : {}; }
    return { ...load().config };
  },
  async setConfig(patch) {
    const cur = await this.getConfig();
    const next = { ...cur, ...patch };
    if (remote) await cmd(['SET', 'xs:config', JSON.stringify(next)]);
    else { load().config = next; save(); }
    return next;
  },
  async resetConfig(keys) {
    const cur = await this.getConfig();
    keys.forEach(k => delete cur[k]);
    if (remote) await cmd(['SET', 'xs:config', JSON.stringify(cur)]);
    else { load().config = cur; save(); }
  },

  async getTrx(id) {
    if (remote) { const v = await cmd(['HGET', 'xs:trx', id]); return v ? JSON.parse(v) : null; }
    return load().trx[id] || null;
  },
  async setTrx(t) {
    if (remote) await cmd(['HSET', 'xs:trx', t.id, JSON.stringify(t)]);
    else { load().trx[t.id] = t; save(); }
    return t;
  },
  async listTrx() {
    if (remote) {
      const flat = (await cmd(['HGETALL', 'xs:trx'])) || [];
      const out = [];
      for (let i = 1; i < flat.length; i += 2) { try { out.push(JSON.parse(flat[i])); } catch {} }
      return out;
    }
    return Object.values(load().trx);
  }
};
