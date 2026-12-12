'use strict';
// ==================== كاش التمرير: المصدر → السيرفر (طلب واحد) → كل المشاهدين ====================
// المشكلة: كل مشاهد كان يسبب طلب خاص للمصدر (قائمة + مقاطع) = ترافيك ومعالج وتكلفة تتضاعف بعدد المشاهدين.
// الحل (تمرير مو إعادة بث، بدون تأخير): أول طلب يروح للمصدر، والباقي اللي يطلبون نفس الشي بنفس اللحظة
// ينتظرون نفس الطلب (دمج)، واللي بعدهم ياخذون من الذاكرة. ما فيه ffmpeg ولا تخزين على القرص.
//
//   - قائمة الجودات (master) والـ MPD الثابت (VOD): ثابتة، تنكاش طويل (افتراضي 60 ثانية) — تُجلب مرة وحدة للكل.
//   - قوائم المقاطع (media playlist) والـ MPD الحي: تتغير مع كل مقطع جديد، فـ TTL قصير (افتراضي نص ثانية) — المشاهد ياخذ آخر نسخة بعمر نص ثانية بالكثير، فما فيه تأخير يُحس.
//     ولو المصدر وقع/رجّع 5xx والكاش فيه نسخة عمرها أقل من 30 ثانية، نخدمها (البث ما ينقطع بسبب رمشة من المصدر).
//   - المقاطع (ts / m4s / mp4 / aac ...): TTL طويل (افتراضي 60 ثانية)، تُجلب مرة وحدة وتنوزع للكل.
//     المقطع يُمرَّر لكل المشاهدين أول بأول وهو يوصل من المصدر (ما ننتظر يكتمل) وبالخلفية يتجمّع للكاش.
//   - ذاكرة محدودة (LRU): لو انتفخت يطرد الأقدم. الحد الأعلى للملف الواحد 16MB؛ أي رد يتعدى الحد (مثل بث .ts متواصل)
//     يستمر يتمرر لمن بدأ عليه بدون تأخير، ولا ينحفظ.
//
// متغيرات البيئة (كلها اختيارية):
//   RELAY_CACHE=0                 يعطّل الكاش كله
//   RELAY_MASTER_TTL_MS=60000     عمر قائمة الجودات (master) بالكاش
//   RELAY_MANIFEST_TTL_MS=500     عمر قائمة المقاطع (اللي تتغير) بالكاش
//   RELAY_JOIN_WAIT_MS=5000       لو جلب المصدر تأخر، المنتظرون بعد هالمدة يجلبون لأنفسهم (ما يعلقون كلهم مع واحد)
//   RELAY_SEGMENT_TTL_MS=60000    عمر المقطع بالكاش
//   RELAY_STALE_MS=30000          أقصى عمر نسخة قائمة قديمة نخدمها لو المصدر وقع
//   RELAY_CACHE_MB=128            ذاكرة المقاطع والقوائم الخام
//   RELAY_DEC_CACHE_MB=64         ذاكرة المقاطع بعد فك التشفير (روابط /mh)
//   RELAY_CACHE_ITEM_MB=16        أكبر ملف يدخل الكاش
//   RELAY_CACHE_LOCAL=1           (للاختبار فقط) يكاشي localhost أيضًا
const ENABLED = process.env.RELAY_CACHE !== '0';
const MAN_TTL = +process.env.RELAY_MANIFEST_TTL_MS || 500;
const SEG_TTL = +process.env.RELAY_SEGMENT_TTL_MS || 60000;
const MASTER_TTL = +process.env.RELAY_MASTER_TTL_MS || 60000;   // قائمة الجودات (master) ثابتة طول البث
const STALE = +process.env.RELAY_STALE_MS || 30000;
const MB = 1048576;
const MAX_ITEM = (+process.env.RELAY_CACHE_ITEM_MB || 16) * MB;
const MAX_MANIFEST = 4 * MB;
const LOCAL_OK = process.env.RELAY_CACHE_LOCAL === '1';
const JOIN_WAIT = +process.env.RELAY_JOIN_WAIT_MS || 5000;   // أقصى انتظار لجلب غيري قبل ما أجلب بنفسي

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

const sleepTimer = (ms) => { let t; const p = new Promise((r) => { t = setTimeout(() => r('timeout'), ms); }); return { p, clear: () => clearTimeout(t) }; };

// ---------- memo عام (يستخدمه mpd2hls لقوائم /mh والمقاطع المفكوكة) ----------
// ns: 'dec' | 'pl'.  fn تُشغَّل مرة وحدة لكل مفتاح، والباقي ينتظر نتيجتها أو ياخذ من الذاكرة.
// opts.size(v) حجم النتيجة، opts.ok(v) يحدد هل تنحفظ (الأخطاء ما تنحفظ).
async function memo(ns, key, ttl, fn, opts = {}) {
  const lru = LRUS[ns] || decLru;
  const k = ns + '|' + key;
  const e = lru.get(k);
  if (e && e.exp > Date.now()) { stats.memoHit++; if (opts.size) stats.bytesSaved += e.size; return e.v; }
  const p0 = inflight.get(k);
  if (p0) {
    stats.memoJoined++;
    const tm = sleepTimer(JOIN_WAIT);
    try { const r = await Promise.race([p0, tm.p]); if (r !== 'timeout') return r; } finally { tm.clear(); }
    return fn();                                      // الجالب تأخر: نشتغل لوحدنا بدل ما نعلق معه
  }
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

// يكمّل قراءة القائمة (صغيرة) لين سقف معيّن. لو تعدّى السقف يرجّع stream يكمل البث بدون ما يضيع أي بايت.
async function readRest(reader, pre, cap, ended) {
  const chunks = pre.slice(); let total = chunks.reduce((n, c) => n + c.length, 0);
  while (!ended) {
    const { value, done } = await reader.read();
    if (done) break;
    chunks.push(value); total += value.length;
    if (total > cap) {
      let i = 0;
      const rest = new ReadableStream({
        async pull(c) {
          if (i < chunks.length) { c.enqueue(chunks[i++]); return; }
          const r = await reader.read();
          if (r.done) c.close(); else c.enqueue(r.value);
        },
        cancel() { try { reader.cancel(); } catch (_e) { /* */ } },
      });
      return { passthrough: rest };
    }
  }
  return { buf: Buffer.concat(chunks, total) };
}

// ---------- تمرير مباشر: الرد يوصل لكل المشاهدين أول بأول (بدون انتظار اكتمال التحميل) ويتجمّع بالخلفية للكاش ----------
class Tee {
  constructor(cap, onAbort) { this.cap = cap; this.chunks = []; this.total = 0; this.overflow = false; this.done = false; this.err = null; this.subs = new Set(); this.onAbort = onAbort; }
  push(c) {
    if (!this.overflow) { this.chunks.push(c); this.total += c.length; if (this.total > this.cap) { this.overflow = true; this.chunks = []; } }
    for (const sub of this.subs) { try { sub.enqueue(c); } catch (_e) { this.subs.delete(sub); } }
    if (this.overflow && !this.subs.size) this.onAbort();
  }
  end() { this.done = true; for (const sub of this.subs) { try { sub.close(); } catch (_e) { /* */ } } this.subs.clear(); }
  fail(e) { this.err = e; for (const sub of this.subs) { try { sub.error(e); } catch (_e) { /* */ } } this.subs.clear(); }
  // مشترك جديد: يستلم اللي وصل لحد الحين ثم الباقي أول بأول. null لو فات الوقت (الملف كبير ما نقدر نعيد بدايته)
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

    const inf = inflight.get(key);
    if (inf && inf.ready) {                            // غيري يجلبها الحين: أشترك بنفس الجلب بدل ما أفتح مسار جديد للمصدر
      const tm = sleepTimer(JOIN_WAIT);
      let d; try { d = await Promise.race([inf.ready, tm.p]); } finally { tm.clear(); }
      if (d && d !== 'timeout') {
        if (d.tee) { const rs = d.tee.subscribe(); if (rs) { stats.joined++; return mkResp(d.meta, rs); } }
        else if (d.v) { stats.joined++; stats.bytesSaved += d.v.buf.length; return toResponse(d.v); }
      }
      return upFetch(input, init);                     // الجالب تأخر/فشل/الرد ما ينكاش: أجلب بنفسي
    }

    let setReady; const ready = new Promise((r) => { setReady = r; });
    inflight.set(key, { ready });
    let settled = false;
    const settle = (d) => { if (!settled) { settled = true; setReady(d); } };
    const release = () => { const x = inflight.get(key); if (x && x.ready === ready) inflight.delete(key); };
    const markNeg = () => { if (!hint) { negative.set(key, Date.now() + NEG_TTL); if (negative.size > 2000) negative.delete(negative.keys().next().value); } };
    const skip = (r) => { markNeg(); settle(null); release(); return r; };
    const store = (buf, meta, kind) => {
      const headers = new Headers();
      for (const k of ['content-type', 'content-range', 'accept-ranges']) { const x = meta.headers.get(k); if (x) headers.set(k, x); }
      headers.set('content-length', String(buf.length));
      const v = { status: meta.status, headers, buf, url: meta.url };
      const t = Date.now(), ttl = kind === 'm' ? manifestTtl(buf) : SEG_TTL;
      rawLru.set(key, { v, kind, size: buf.length, exp: t + ttl, drop: t + (kind === 'm' ? ttl + STALE : ttl) });
      return v;
    };
    stats.miss++;
    const stale = () => (e && e.kind === 'm' && e.drop > Date.now() ? e.v : null);   // نسخة قائمة قديمة (أقل من STALE)
    try {
      let res;
      try { res = await upFetch(input, init); }
      catch (err) { const s = stale(); if (s) { stats.stale++; settle({ v: s }); release(); return toResponse(s); } settle(null); release(); throw err; }

      if (res.status !== 200 && res.status !== 206) {
        const s = res.status >= 500 ? stale() : null;
        if (s) { try { res.body && res.body.cancel(); } catch (_e) { /* */ } stats.stale++; settle({ v: s }); release(); return toResponse(s); }
        settle(null); release(); return res;            // أخطاء المصدر ما نحكم عليها بـ negative (ممكن تتصلح)
      }
      const len = +res.headers.get('content-length') || 0;
      const ct = res.headers.get('content-type') || '';
      if (!res.body || (len && len > MAX_ITEM) || /text\/html|json/i.test(ct)) return skip(res);   // صفحات/API/ملف كبير: ما تنكاش

      const h = new Headers(res.headers);
      if (h.get('content-encoding')) { h.delete('content-encoding'); h.delete('content-length'); }   // الجسم وصل مفكوك الضغط
      const meta = { status: res.status, headers: h, url: res.url || url };

      const reader = res.body.getReader();
      const pre = []; let preLen = 0, ended = false;    // أول جزء بس (64 بايت) عشان نعرف هل هي قائمة
      while (preLen < 64) { const r = await reader.read(); if (r.done) { ended = true; break; } pre.push(r.value); preLen += r.value.length; }
      const head = Buffer.concat(pre).subarray(0, 64).toString('latin1');

      if (hint === 'm' || /^\s*(#EXTM3U|<\?xml|<MPD|<!--)/.test(head)) {
        // القوائم صغيرة: نجمعها كاملة (وقتها ما يُذكر) لأننا نبي نعرف نوعها ونكاشيها
        const got = await readRest(reader, pre, MAX_MANIFEST, ended);
        if (got.passthrough) return skip(mkResp(meta, got.passthrough));
        const buf = got.buf;
        if (sniff(buf) !== 'm') return skip(mkResp(meta, buf));          // رد 200 مو قائمة (صفحة خطأ مثلًا): يمر بدون كاش
        const v = store(buf, meta, 'm');
        settle({ v }); release();
        return toResponse(v);
      }

      // مقطع (أو شي ما نعرفه): نمرره للكل أول بأول، وبالخلفية نجمعه للكاش
      const tee = new Tee(MAX_ITEM, () => { try { reader.cancel(); } catch (_e) { /* */ } });
      for (const c of pre) tee.push(c);
      const out = tee.subscribe();
      settle({ tee, meta });
      (async () => {
        try {
          if (!ended) for (;;) { const r = await reader.read(); if (r.done) break; tee.push(r.value); }
          tee.end();
          if (!tee.overflow) {
            const buf = Buffer.concat(tee.chunks, tee.total);
            let kind = sniff(buf);
            if (!kind && hint === 's') kind = 's';        // مقطع مشفّر (AES-128) ما له توقيع واضح: نثق بالامتداد
            if (!kind && !hint && buf.length >= 20000 && !/^text\//i.test(ct)) kind = 's';   // ملف ثنائي كبير باسم مموّه (مقطع مشفّر باسم .jpg مثلًا)
            if (kind === 's' || (kind === 'm' && buf.length <= MAX_MANIFEST)) store(buf, meta, kind); else markNeg();
          } else markNeg();
        } catch (err) { tee.fail(err); } finally { release(); }
      })();
      return mkResp(meta, out);
    } catch (err) { settle(null); release(); throw err; }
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
