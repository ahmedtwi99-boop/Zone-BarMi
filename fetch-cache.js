'use strict';
// ============ تمرير بسيط: المصدر → السيرفر (طلب واحد) → كل المشاهدين ============
// كل ملف (قائمة أو مقطع) يُجلب من المصدر مرة وحدة، ويوصل لكل من يطلبه.
//   - اللي يطلبون نفس الملف وهو يتحمّل: يستلمونه أول بأول مع الجالب (ما أحد ينتظر اكتمال التحميل).
//   - اللي يطلبونه بعدها بثواني: ياخذونه من الذاكرة (الذاكرة قصيرة: 30 ثانية للمقطع، نص ثانية للقائمة).
//   - قائمة الجودات (master) ثابتة فتبقى 60 ثانية.
//   - النوع يُعرف من محتوى الرد (مو من اسم الرابط)، فالأسماء المموّهة (master.css / .js / .jpg) عادي.
//   - الرد اللي يتعدى 16MB (مثل بث .ts متواصل) يمر لمن بدأ عليه بدون تأخير ولا ينحفظ.
//   - الأخطاء وصفحات html/json ما تنحفظ ولا تُشارك.
//
// متغيرات البيئة (كلها اختيارية):
//   RELAY_CACHE=0               يعطّل الكل (يرجع التمرير القديم: كل مشاهد طلب خاص)
//   RELAY_SEGMENT_TTL_MS=30000  عمر المقطع بالذاكرة
//   RELAY_MANIFEST_TTL_MS=500   عمر قائمة المقاطع (تتغير مع كل مقطع)
//   RELAY_MASTER_TTL_MS=60000   عمر قائمة الجودات (ثابتة)
//   RELAY_JOIN_WAIT_MS=5000     لو الجالب تأخر قبل ما يبدأ الرد، المنتظر يجلب لنفسه
//   RELAY_CACHE_MB=128          حد ذاكرة الملفات
//   RELAY_DEC_CACHE_MB=64       حد ذاكرة المقاطع المفكوكة (روابط /mh)
//   RELAY_SLOW_MS=3000          أي جلب أبطأ من هذا يُسجَّل في السجل
//   RELAY_CACHE_LOCAL=1         (اختبار فقط) يطبّق على localhost
const ENABLED = process.env.RELAY_CACHE !== '0';
const SEGMENT_TTL = +process.env.RELAY_SEGMENT_TTL_MS || 30000;
const PLAYLIST_TTL = +process.env.RELAY_MANIFEST_TTL_MS || 500;
const MASTER_TTL = +process.env.RELAY_MASTER_TTL_MS || 60000;
const JOIN_WAIT = +process.env.RELAY_JOIN_WAIT_MS || 5000;
const SLOW_MS = +process.env.RELAY_SLOW_MS || 3000;
const MB = 1048576;
const MAX_BYTES = (+process.env.RELAY_CACHE_MB || 128) * MB;
const MAX_DEC_BYTES = (+process.env.RELAY_DEC_CACHE_MB || 64) * MB;
const MAX_ITEM = 16 * MB;
const LOCAL_OK = process.env.RELAY_CACHE_LOCAL === '1';

const stats = { fromSource: 0, shared: 0, fromMemory: 0, uncached: 0, slow: 0, failed: 0, savedBytes: 0 };
const sleepTimer = (ms) => { let t; const p = new Promise((r) => { t = setTimeout(() => r('timeout'), ms); }); return { p, clear: () => clearTimeout(t) }; };
const pathOf = (u) => { try { const x = new URL(u); return x.host + x.pathname; } catch (_e) { return String(u).split('?')[0]; } };   // بدون التوكن/الكويري في السجل

// ---------- مشاركة الرد أول بأول مع تجميعه للذاكرة ----------
class Tee {
  constructor(cap, onAbort) { this.cap = cap; this.chunks = []; this.total = 0; this.overflow = false; this.done = false; this.err = null; this.subs = new Set(); this.onAbort = onAbort; }
  push(c) {
    if (!this.overflow) { this.chunks.push(c); this.total += c.length; if (this.total > this.cap) { this.overflow = true; this.chunks = []; } }
    for (const s of this.subs) { try { s.enqueue(c); } catch (_e) { this.subs.delete(s); } }
    if (this.overflow && !this.subs.size) this.onAbort();
  }
  end() { this.done = true; for (const s of this.subs) { try { s.close(); } catch (_e) { /* */ } } this.subs.clear(); }
  fail(e) { this.err = e; for (const s of this.subs) { try { s.error(e); } catch (_e) { /* */ } } this.subs.clear(); }
  // مشترك جديد: يستلم اللي وصل لحد الحين ثم الباقي أول بأول. null لو الملف كبير وفات وقت بدايته.
  subscribe() {
    if (this.overflow || this.err) return null;
    const self = this; let ctrl;
    return new ReadableStream({
      start(c) { ctrl = c; for (const ch of self.chunks) c.enqueue(ch); if (self.done) c.close(); else self.subs.add(c); },
      cancel() { self.subs.delete(ctrl); if (self.overflow && !self.subs.size) self.onAbort(); },
    });
  }
}
function mkResp(meta, body) {
  const r = new Response(body, { status: meta.status, headers: meta.headers });
  try { Object.defineProperty(r, 'url', { value: meta.url }); } catch (_e) { /* */ }
  return r;
}

// كم يبقى الملف بالذاكرة: قائمة جودات ثابتة / قائمة مقاطع / مقطع
function ttlFor(buf) {
  const t = buf.subarray(0, 65536).toString('latin1');
  if (/^\s*#EXTM3U/.test(t)) return /#EXT-X-STREAM-INF/.test(t) && !/#EXTINF/.test(t) ? MASTER_TTL : PLAYLIST_TTL;
  if (/<MPD[\s>]/.test(t.slice(0, 4096))) return /<MPD\b[^>]*\btype\s*=\s*["']static["']/.test(t) ? MASTER_TTL : PLAYLIST_TTL;
  return SEGMENT_TTL;
}
const looksLikeErrorPage = (buf) => { const h = buf.subarray(0, 512).toString('latin1'); return /^\s*[<{]/.test(h) && !/<MPD[\s>]/.test(h); };

// ---------- الذاكرة ----------
const store = new Map(); let storeBytes = 0;     // key → { ready, tee, meta, buf, size, exp, mh }
const drop = (key, e) => { if (store.get(key) === e) { store.delete(key); if (e.buf) storeBytes -= e.size; } };
const trim = () => { for (const [k, e] of store) { if (storeBytes <= MAX_BYTES) break; if (e.buf) drop(k, e); } };
const sweeper = setInterval(() => {
  const n = Date.now();
  for (const [k, e] of store) if (e.buf && e.exp < n) drop(k, e);
  for (const [k, e] of memos) if (e.done && e.exp < n) memoDrop(k, e);
}, 5000);
if (sweeper.unref) sweeper.unref();

function headerOf(h, name) {
  if (!h) return '';
  if (typeof h.get === 'function') return h.get(name) || '';
  for (const k of Object.keys(h)) if (k.toLowerCase() === name) return String(h[k] || '');
  return '';
}
function fromMemory(e) {
  const r = new Response(e.buf, { status: e.meta.status, headers: e.mh });
  try { Object.defineProperty(r, 'url', { value: e.meta.url }); } catch (_e) { /* */ }
  return r;
}

function wrap(upFetch) {
  if (!ENABLED || upFetch.__relayCached) return upFetch;
  async function cachedFetch(input, init = {}) {
    const url = typeof input === 'string' ? input : String(input && input.url ? input.url : input);
    let u; try { u = new URL(url); } catch (_e) { return upFetch(input, init); }
    const method = String(init.method || 'GET').toUpperCase();
    const local = u.hostname === 'localhost' || u.hostname === '127.0.0.1';
    if (method !== 'GET' || init.body || !/^https?:$/.test(u.protocol) || (local && !LOCAL_OK)) return upFetch(input, init);

    const key = (init.hop ? 'h|' : '') + headerOf(init.headers, 'range') + '|' + url;
    const e = store.get(key);
    if (e) {
      if (e.buf) {                                              // عندنا نسخة جاهزة
        if (e.exp > Date.now()) { stats.fromMemory++; stats.savedBytes += e.size; return fromMemory(e); }
        drop(key, e);
      } else {                                                  // غيري يجلبه الحين: أشترك معه
        const tm = sleepTimer(JOIN_WAIT);
        let d; try { d = await Promise.race([e.ready, tm.p]); } finally { tm.clear(); }
        if (d && d !== 'timeout') { const s = d.tee.subscribe(); if (s) { stats.shared++; return mkResp(d.meta, s); } }
        return upFetch(input, init);                            // الجالب تأخر أو الملف ما ينشارك: أجلب بنفسي
      }
    }

    // أنا الجالب
    let setReady; const mine = { ready: new Promise((r) => { setReady = r; }), buf: null, size: 0 };
    store.set(key, mine);
    const giveUp = (r) => { setReady(null); drop(key, mine); return r; };
    stats.fromSource++;
    const t0 = Date.now(); let res;
    try { res = await upFetch(input, init); }
    catch (err) { stats.failed++; console.log(`[relay] ❌ فشل جلب ${pathOf(url)}: ${(err && err.cause && err.cause.code) || (err && err.message) || err}`); giveUp(); throw err; }
    const took = Date.now() - t0;
    if (took > SLOW_MS) { stats.slow++; console.log(`[relay] 🐢 المصدر بطيء ${(took / 1000).toFixed(1)}ث (وصل الرد) ${pathOf(url)}`); }

    const ct = res.headers.get('content-type') || '';
    const len = +res.headers.get('content-length') || 0;
    if (res.status !== 200 && res.status !== 206) { stats.failed++; console.log(`[relay] ⚠️ المصدر رجّع ${res.status} ${pathOf(url)}`); stats.uncached++; return giveUp(res); }
    if (!res.body || len > MAX_ITEM || /text\/html|json/i.test(ct)) { stats.uncached++; return giveUp(res); }

    const h = new Headers(res.headers);
    if (h.get('content-encoding')) { h.delete('content-encoding'); h.delete('content-length'); }   // الجسم وصل مفكوك الضغط
    const meta = { status: res.status, headers: h, url: res.url || url };
    const reader = res.body.getReader();
    const tee = new Tee(MAX_ITEM, () => { try { reader.cancel(); } catch (_e) { /* */ } });
    const out = tee.subscribe();
    mine.tee = tee;
    setReady({ tee, meta });
    (async () => {                                              // نكمل التحميل بالخلفية ونحفظه
      try {
        for (;;) { const r = await reader.read(); if (r.done) break; tee.push(r.value); }
        tee.end();
        if (tee.overflow) return drop(key, mine);
        const buf = Buffer.concat(tee.chunks, tee.total); tee.chunks = [];
        if (!buf.length || looksLikeErrorPage(buf)) return drop(key, mine);
        const mh = new Headers();
        for (const k of ['content-type', 'content-range', 'accept-ranges']) { const x = h.get(k); if (x) mh.set(k, x); }
        mh.set('content-length', String(buf.length));
        mine.buf = buf; mine.size = buf.length; mine.meta = meta; mine.mh = mh; mine.tee = null; mine.exp = Date.now() + ttlFor(buf);
        storeBytes += mine.size; trim();
      } catch (err) { tee.fail(err); drop(key, mine); }
    })();
    return mkResp(meta, out);
  }
  cachedFetch.__relayCached = true;
  return cachedFetch;
}

// ---------- نفس الفكرة لأي شغل ثقيل (فك تشفير المقاطع في /mh): يُنفَّذ مرة وحدة ويوزَّع نتيجته ----------
const memos = new Map(); let memoBytes = 0;
const memoDrop = (k, e) => { if (memos.get(k) === e) { memos.delete(k); if (e.done) memoBytes -= e.size; } };
async function memo(ns, key, ttl, fn, opts = {}) {
  const k = ns + '|' + key; const e = memos.get(k);
  if (e) {
    if (e.done) { if (e.exp > Date.now()) { stats.fromMemory++; stats.savedBytes += e.size; return e.v; } memoDrop(k, e); }
    else {
      stats.shared++;
      const tm = sleepTimer(JOIN_WAIT);
      try { const r = await Promise.race([e.p, tm.p]); if (r !== 'timeout') return r; } finally { tm.clear(); }
      return fn();                                              // الأول تأخر: أشتغل لوحدي بدل ما أعلق معه
    }
  }
  const me = { done: false, v: null, size: 0, exp: 0, p: null };
  memos.set(k, me);
  me.p = (async () => {
    try {
      const v = await fn(); const size = opts.size ? opts.size(v) : 0;
      if (size <= MAX_ITEM) { me.v = v; me.size = size; me.exp = Date.now() + ttl; me.done = true; memoBytes += size; for (const [kk, ee] of memos) { if (memoBytes <= MAX_DEC_BYTES) break; if (ee.done && ee !== me) memoDrop(kk, ee); } }
      else memoDrop(k, me);
      return v;
    } catch (err) { memoDrop(k, me); throw err; }
  })();
  return me.p;
}

function install() {
  if (!ENABLED) return false;
  const base = globalThis.__upFetch || globalThis.fetch.bind(globalThis);
  globalThis.__upFetch = wrap(base);
  globalThis.__relayMemo = memo;
  globalThis.__relayCacheStats = getStats;
  return true;
}

function getStats() {
  const mb = (n) => +(n / MB).toFixed(1);
  const total = stats.fromSource + stats.shared + stats.fromMemory;
  return {
    enabled: ENABLED, ttlMs: { segment: SEGMENT_TTL, playlist: PLAYLIST_TTL, master: MASTER_TTL },
    requestsToSource: stats.fromSource, sharedWhileDownloading: stats.shared, servedFromMemory: stats.fromMemory,
    savedRatio: total ? +(1 - stats.fromSource / total).toFixed(3) : null,
    notShared: stats.uncached, slowSourceResponses: stats.slow, sourceErrors: stats.failed,
    trafficSavedFromSourceMB: mb(stats.savedBytes),
    memoryMB: { files: mb(storeBytes), decrypted: mb(memoBytes) },
  };
}

if (ENABLED) {
  const logger = setInterval(() => {
    const s = getStats(); if (!s.requestsToSource && !s.servedFromMemory && !s.sharedWhileDownloading) return;
    console.log(`[relay-cache] للمصدر ${s.requestsToSource} | مشترك ${s.sharedWhileDownloading} | من الذاكرة ${s.servedFromMemory} | توفير ${Math.round((s.savedRatio || 0) * 100)}% | بطيء ${s.slowSourceResponses} | أخطاء ${s.sourceErrors} | ${s.trafficSavedFromSourceMB}MB وفّرناها`);
  }, 60000);
  if (logger.unref) logger.unref();
}

module.exports = { wrap, install, memo, getStats };
