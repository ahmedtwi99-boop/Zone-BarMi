'use strict';
// ==================== كاش التمرير: المصدر → السيرفر (طلب واحد) → كل المشاهدين ====================
// المشكلة: كل مشاهد كان يسبب طلب خاص للمصدر (قائمة + مقاطع) = ترافيك ومعالج وتكلفة تتضاعف بعدد المشاهدين.
// الحل (تمرير مو إعادة بث، بدون تأخير): أول طلب يروح للمصدر، والباقي اللي يطلبون نفس الشي بنفس اللحظة
// ينتظرون نفس الطلب (دمج)، واللي بعدهم ياخذون من الذاكرة. ما فيه ffmpeg ولا تخزين على القرص.
//
//   - قائمة الجودات (master) والـ MPD الثابت (VOD): ثابتة، تنكاش طويل (افتراضي 60 ثانية) — تُجلب مرة وحدة للكل.
//   - قوائم المقاطع (media playlist) والـ MPD الحي: تتغير مع كل مقطع جديد، فـ TTL قصير (افتراضي 1 ثانية) — المشاهد ياخذ آخر نسخة بعمر ثانية بالكثير، فما فيه تأخير يُحس.
//     ولو المصدر وقع/رجّع 5xx والكاش فيه نسخة عمرها أقل من 30 ثانية، نخدمها (البث ما ينقطع بسبب رمشة من المصدر).
//   - المقاطع (ts / m4s / mp4 / aac ...): TTL طويل (افتراضي 60 ثانية)، تُجلب مرة وحدة وتنوزع للكل.
//   - ذاكرة محدودة (LRU): لو انتفخت يطرد الأقدم. الحد الأعلى للملف الواحد 16MB، وأي رد بدون حجم معروف
//     ويتعدى الحد يمر مباشرة بدون كاش (عشان بث .ts متواصل ما يعلق).
//
// متغيرات البيئة (كلها اختيارية):
//   RELAY_CACHE=0                 يعطّل الكاش كله
//   RELAY_MASTER_TTL_MS=60000     عمر قائمة الجودات (master) بالكاش
//   RELAY_MANIFEST_TTL_MS=1000    عمر قائمة المقاطع (اللي تتغير) بالكاش
//   RELAY_SEGMENT_TTL_MS=60000    عمر المقطع بالكاش
//   RELAY_STALE_MS=30000          أقصى عمر نسخة قائمة قديمة نخدمها لو المصدر وقع
//   RELAY_CACHE_MB=128            ذاكرة المقاطع والقوائم الخام
//   RELAY_DEC_CACHE_MB=64         ذاكرة المقاطع بعد فك التشفير (روابط /mh)
//   RELAY_CACHE_ITEM_MB=16        أكبر ملف يدخل الكاش
//   RELAY_CACHE_LOCAL=1           (للاختبار فقط) يكاشي localhost أيضًا
const ENABLED = process.env.RELAY_CACHE !== '0';
const MAN_TTL = +process.env.RELAY_MANIFEST_TTL_MS || 1000;
const SEG_TTL = +process.env.RELAY_SEGMENT_TTL_MS || 60000;
const MASTER_TTL = +process.env.RELAY_MASTER_TTL_MS || 60000;   // قائمة الجودات (master) ثابتة طول البث
const STALE = +process.env.RELAY_STALE_MS || 30000;
const MB = 1048576;
const MAX_ITEM = (+process.env.RELAY_CACHE_ITEM_MB || 16) * MB;
const MAX_MANIFEST = 4 * MB;
const LOCAL_OK = process.env.RELAY_CACHE_LOCAL === '1';

const stats = { hit: 0, joined: 0, miss: 0, stale: 0, bypass: 0, memoHit: 0, memoJoined: 0, memoMiss: 0, bytesSaved: 0 };

// ---------- LRU بحد أقصى بالبايت ----------
class Lru {
  constructor(maxBytes) { this.max = maxBytes; this.bytes = 0; this.map = new Map(); }
  get(k) { const e = this.map.get(k); if (!e) return undefined; this.map.delete(k); this.map.set(k, e); return e; }
  set(k, e) {
    const old = this.map.get(k); if (old) this.bytes -= old.size;
    this.map.delete(k); this.map.set(k, e); this.bytes += e.size;
    while (this.bytes > this.max && this.map.size > 1) {
      const first = this.map.keys().next().value; const f = this.map.get(first);
      this.bytes -= f.size; this.map.delete(first);
    }
  }
  sweep(now) { for (const [k, e] of this.map) if (e.drop < now) { this.bytes -= e.size; this.map.delete(k); } }
}
const rawLru = new Lru((+process.env.RELAY_CACHE_MB || 128) * MB);    // رد المصدر الخام
const decLru = new Lru((+process.env.RELAY_DEC_CACHE_MB || 64) * MB); // مقاطع مفكوكة
const plLru = new Lru(8 * MB);                                         // قوائم /mh الجاهزة
const LRUS = { raw: rawLru, dec: decLru, pl: plLru };
const inflight = new Map();

const sweeper = setInterval(() => { const n = Date.now(); for (const l of Object.values(LRUS)) l.sweep(n); }, 10000);
if (sweeper.unref) sweeper.unref();

// ---------- memo عام (يستخدمه mpd2hls لقوائم /mh والمقاطع المفكوكة) ----------
// ns: 'dec' | 'pl'.  fn تُشغَّل مرة وحدة لكل مفتاح، والباقي ينتظر نتيجتها أو ياخذ من الذاكرة.
// opts.size(v) حجم النتيجة، opts.ok(v) يحدد هل تنحفظ (الأخطاء ما تنحفظ).
async function memo(ns, key, ttl, fn, opts = {}) {
  const lru = LRUS[ns] || decLru;
  const k = ns + '|' + key;
  const e = lru.get(k);
  if (e && e.exp > Date.now()) { stats.memoHit++; if (opts.size) stats.bytesSaved += e.size; return e.v; }
  const p0 = inflight.get(k);
  if (p0) { stats.memoJoined++; return p0; }
  stats.memoMiss++;
  const p = (async () => {
    try {
      const v = await fn();
      const size = opts.size ? opts.size(v) : 0;
      if ((!opts.ok || opts.ok(v)) && size <= MAX_ITEM) { const t = Date.now(); lru.set(k, { v, size, exp: t + ttl, drop: t + ttl }); }
      return v;
    } finally { inflight.delete(k); }
  })();
  inflight.set(k, p);
  return p;
}

// ---------- كاش الجلب من المصدر (يلف __upFetch) ----------
const MANIFEST_RE = /\.(mpd|m3u8?)$/i;
const SEGMENT_RE = /\.(ts|m4s|mp4|m4v|m4a|aac|ac3|ec3|mp3|webm|cmf[vatm]|fmp4|m2ts)$/i;

function headerOf(h, name) {
  if (!h) return '';
  if (typeof h.get === 'function') return h.get(name) || '';
  for (const k of Object.keys(h)) if (k.toLowerCase() === name) return String(h[k] || '');
  return '';
}

function toResponse(v) {
  const r = new Response(v.buf, { status: v.status, headers: v.headers });
  try { Object.defineProperty(r, 'url', { value: v.url }); } catch (_e) { /* */ }
  return r;
}

// يقرأ الجسم لين سقف معيّن. لو تعدّى السقف يرجّع Response يكمل البث (بدون ما يضيع أي بايت).
async function readCapped(res, cap) {
  if (!res.body) return { buf: Buffer.alloc(0) };
  const reader = res.body.getReader();
  const chunks = []; let total = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) return { buf: Buffer.concat(chunks, total) };
    chunks.push(value); total += value.length;
    if (total > cap) {
      let i = 0;
      const rest = new ReadableStream({
        async pull(c) {
          if (i < chunks.length) return c.enqueue(chunks[i++]);
          const r = await reader.read();
          if (r.done) c.close(); else c.enqueue(r.value);
        },
        cancel() { try { reader.cancel(); } catch (_e) { /* */ } },
      });
      return { passthrough: new Response(rest, { status: res.status, headers: res.headers }) };
    }
  }
}

// يحدد نوع الرد من محتواه (مو من امتداد الرابط): بعض المصادر تموّه القائمة والمقاطع بامتدادات مثل .css و.jpg
function sniff(buf) {
  const head = buf.subarray(0, 2048).toString('latin1');
  if (/^\s*#EXTM3U/.test(head) || /<MPD[\s>]/.test(head)) return 'm';
  if (buf.length >= 189 && buf[0] === 0x47 && buf[188] === 0x47) return 's';                       // MPEG-TS
  if (buf.length >= 12 && /^(ftyp|styp|moof|moov|sidx)$/.test(buf.subarray(4, 8).toString('latin1'))) return 's';   // fMP4 / CMAF
  if (buf.length >= 2 && buf[0] === 0xff && (buf[1] & 0xf0) === 0xf0) return 's';                  // AAC ADTS / MP3
  return null;
}
// قائمة الجودات (فيها STREAM-INF وما فيها EXTINF) أو MPD ثابت = ما تتغير → TTL طويل. غير كذا (قائمة مقاطع حية) → TTL قصير
function manifestTtl(buf) {
  const t = buf.subarray(0, 65536).toString('latin1');
  if (/^\s*#EXTM3U/.test(t)) return /#EXT-X-STREAM-INF/.test(t) && !/#EXTINF/.test(t) ? MASTER_TTL : MAN_TTL;
  const tag = (t.match(/<MPD\b[^>]*>/) || [''])[0];
  return /\btype\s*=\s*["']static["']/.test(tag) ? MASTER_TTL : MAN_TTL;
}
const negative = new Map();   // رابط ما ينكاش (صفحة/JSON/مفتاح...) → نتجاوزه بدون دمج لين تنتهي المدة
const NEG_TTL = 10000;

function wrap(upFetch) {
  if (!ENABLED || upFetch.__relayCached) return upFetch;
  async function cachedFetch(input, init = {}) {
    const url = typeof input === 'string' ? input : String(input && input.url ? input.url : input);
    let u; try { u = new URL(url); } catch (_e) { return upFetch(input, init); }
    const method = String(init.method || 'GET').toUpperCase();
    const local = u.hostname === 'localhost' || u.hostname === '127.0.0.1';
    if (method !== 'GET' || init.body || !/^https?:$/.test(u.protocol) || (local && !LOCAL_OK)) return upFetch(input, init);
    // الامتداد مجرد تلميح؛ القرار النهائي من المحتوى بعد وصول الرد
    const hint = MANIFEST_RE.test(u.pathname) ? 'm' : SEGMENT_RE.test(u.pathname) ? 's' : null;

    const key = 'f|' + (init.hop ? 'h|' : '') + headerOf(init.headers, 'range') + '|' + url;
    const now = Date.now();
    const e = rawLru.get(key);
    if (e && e.exp > now) { stats.hit++; stats.bytesSaved += e.size; return toResponse(e.v); }
    const neg = negative.get(key);
    if (neg && neg > now && !hint) { stats.bypass++; return upFetch(input, init); }

    const waiting = inflight.get(key);
    if (waiting) {                                     // غيري يجلبها الحين: أنتظر نفس الطلب بدل ما أفتح مسار جديد للمصدر
      const v = await waiting.catch(() => null);
      if (v) { stats.joined++; stats.bytesSaved += v.buf.length; return toResponse(v); }
      return upFetch(input, init);                     // الجالب فشل أو الرد ما ينكاش: نجرب بنفسنا
    }

    let done; const pr = new Promise((r) => { done = r; }); inflight.set(key, pr);
    const finish = (v) => { inflight.delete(key); done(v); };
    const skip = (r) => { if (!hint) { negative.set(key, Date.now() + NEG_TTL); if (negative.size > 2000) negative.delete(negative.keys().next().value); } finish(null); return r; };
    stats.miss++;
    const stale = () => (e && e.kind === 'm' && e.drop > Date.now() ? e.v : null);   // نسخة قائمة قديمة (أقل من STALE)
    try {
      let res;
      try { res = await upFetch(input, init); }
      catch (err) { const s = stale(); if (s) { stats.stale++; finish(s); return toResponse(s); } throw err; }

      if (res.status !== 200 && res.status !== 206) {
        const s = res.status >= 500 ? stale() : null;
        if (s) { try { res.body && res.body.cancel(); } catch (_e) { /* */ } stats.stale++; finish(s); return toResponse(s); }
        finish(null); return res;                       // أخطاء المصدر ما نحكم عليها بـ negative (ممكن تتصلح)
      }
      const len = +res.headers.get('content-length') || 0;
      const ct = res.headers.get('content-type') || '';
      if ((len && len > MAX_ITEM) || /text\/html|json/i.test(ct)) return skip(res);   // صفحات/API: ما تنكاش (القوائم المموّهة تجي css/plain/octet-stream مو html)

      const got = await readCapped(res, MAX_ITEM);
      if (got.passthrough) return skip(got.passthrough);
      const buf = got.buf;
      let kind = sniff(buf);
      if (!kind && hint === 's') kind = 's';            // مقطع مشفّر (AES-128) ما له توقيع واضح: نثق بالامتداد
      if (!kind && !hint && buf.length >= 20000 && !/^text\//i.test(ct)) kind = 's';   // ملف ثنائي كبير باسم مموّه (مقطع مشفّر باسم .jpg مثلًا)
      if (!kind || (kind === 'm' && buf.length > MAX_MANIFEST)) return skip(new Response(buf, { status: res.status, headers: res.headers }));
      const headers = new Headers();
      for (const k of ['content-type', 'content-range', 'accept-ranges']) { const x = res.headers.get(k); if (x) headers.set(k, x); }
      headers.set('content-length', String(buf.length));
      const v = { status: res.status, headers, buf, url: res.url || url };
      const t = Date.now(), ttl = kind === 'm' ? manifestTtl(buf) : SEG_TTL;
      rawLru.set(key, { v, kind, size: buf.length, exp: t + ttl, drop: t + (kind === 'm' ? ttl + STALE : ttl) });
      finish(v);
      return toResponse(v);
    } catch (err) { finish(null); throw err; }
  }
  cachedFetch.__relayCached = true;
  return cachedFetch;
}

// يلف globalThis.__upFetch الحالي (أو fetch العادي لو ما فيه) مرة وحدة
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
  const reqs = stats.hit + stats.joined + stats.miss;
  return {
    enabled: ENABLED, ttl: { masterMs: MASTER_TTL, manifestMs: MAN_TTL, segmentMs: SEG_TTL, staleMs: STALE },
    sourceFetches: stats.miss, servedFromCache: stats.hit, mergedIntoOneFetch: stats.joined,
    hitRatio: reqs ? +((stats.hit + stats.joined) / reqs).toFixed(3) : null,
    staleServed: stats.stale, uncachedPassThrough: stats.bypass,
    decryptedAndPlaylist: { served: stats.memoHit, merged: stats.memoJoined, built: stats.memoMiss },
    trafficSavedFromSourceMB: mb(stats.bytesSaved),
    memoryMB: { raw: mb(rawLru.bytes), decrypted: mb(decLru.bytes), playlists: mb(plLru.bytes) },
  };
}

if (ENABLED) {
  const logger = setInterval(() => {
    const s = getStats(); const total = s.sourceFetches + s.servedFromCache + s.mergedIntoOneFetch;
    if (total === 0) return;
    console.log(`[relay-cache] للمصدر ${s.sourceFetches} | من الكاش ${s.servedFromCache} | مدموج ${s.mergedIntoOneFetch} | نسبة التوفير ${Math.round((s.hitRatio || 0) * 100)}% | وفّرنا ${s.trafficSavedFromSourceMB}MB من المصدر | ذاكرة ${s.memoryMB.raw + s.memoryMB.decrypted}MB`);
  }, 60000);
  if (logger.unref) logger.unref();
}

module.exports = { wrap, install, memo, getStats, _Lru: Lru };
